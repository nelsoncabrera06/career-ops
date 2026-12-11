#!/usr/bin/env node
/**
 * career-db.mjs — CLI for the canonical SQLite store (data/career.db).
 *
 *   node career-db.mjs init                        create DB from the MD views + render
 *   node career-db.mjs sync                        fold legacy MD edits into the DB, re-render queue
 *   node career-db.mjs status [--json]
 *   node career-db.mjs queue [--state pending|done|all] [--json]
 *   node career-db.mjs set-status <id> <Status> [--note "..."]   DB transaction + render views
 *   node career-db.mjs add-job <url> [--company X] [--role Y] [--location Z]
 *   node career-db.mjs render                      DB → applications.md + pipeline.md
 *   node career-db.mjs export-csv [--out FILE]     applications CSV (backup / spreadsheet)
 *   node career-db.mjs export-jobs-csv [--out FILE]
 *
 * No server to start: SQLite is a file. Opening it (any command, or the UI
 * startup in scripts/ui-server.mjs) creates/migrates it automatically.
 * Override the DB path with CAREER_OPS_DB.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATES_PATH = join(dirname(fileURLToPath(import.meta.url)), 'templates', 'states.yml');

import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { loadCanonicalStates, resolveCanonicalState } from './tracker-utils.mjs';
import {
  addJob, applicationsToCsv, ensureCareerDb, getStats, jobsToCsv,
  listQueue, openCareerDb, renderViews, setApplicationStatus,
} from './lib/career-db.mjs';

const root = getCareerOpsRoot();
const PATHS = {
  dbPath: process.env.CAREER_OPS_DB || join(root, 'data', 'career.db'),
  applicationsPath: resolveTrackerPath(root),
  pipelinePath: join(root, 'data', 'pipeline.md'),
  ledgerPath: join(dirname(resolveTrackerPath(root)), 'status-log.tsv'),
};

const flag = (args, name) => {
  const i = args.indexOf(name);
  if (i !== -1) return args[i + 1] ?? null;
  const kv = args.find((a) => a.startsWith(`${name}=`));
  return kv ? kv.slice(name.length + 1) : null;
};

function die(msg) { console.error(`Error: ${msg}`); process.exit(1); }

const [command, ...args] = process.argv.slice(2);

try {
  if (command === 'init' || command === 'sync' || !command) {
    // Fold the MD views into the DB and re-render only the queue; applications.md
    // stays as the legacy writers left it until a DB-native write renders it.
    const { db, stats } = ensureCareerDb(PATHS);
    console.log(`career.db ready: ${stats.applications} applications, ${stats.pending} pending, ${stats.pruned} queue job(s) pruned because they already have an application.`);
    console.log(`DB: ${PATHS.dbPath}`);
    db.close();
  } else if (command === 'status') {
    const { db } = ensureCareerDb({ ...PATHS, renderPipeline: false });
    const stats = getStats(db);
    console.log(args.includes('--json') ? JSON.stringify(stats, null, 2)
      : `${stats.applications} applications · ${stats.pending} pending · ${stats.jobsDone} done · ${stats.jobsDiscarded} discarded`);
    db.close();
  } else if (command === 'queue') {
    const { db } = ensureCareerDb({ ...PATHS, renderPipeline: false });
    const rows = listQueue(db, flag(args, '--state') || 'pending');
    console.log(args.includes('--json') ? JSON.stringify(rows, null, 2)
      : rows.map((j) => `[${j.state}] ${j.url} | ${j.company} | ${j.role}`).join('\n') || '(queue empty)');
    db.close();
  } else if (command === 'set-status') {
    const [idRaw, statusRaw] = args.filter((a) => !a.startsWith('--'));
    const id = Number.parseInt(idRaw, 10);
    if (!Number.isInteger(id) || !statusRaw) die('Usage: node career-db.mjs set-status <id> <Status> [--note "..."]');
    const states = loadCanonicalStates(STATES_PATH);
    const status = resolveCanonicalState(statusRaw, states) || statusRaw;
    if (!states.some((s) => s.label === status)) die(`unknown status "${statusRaw}"`);
    const { db } = ensureCareerDb({ ...PATHS, renderPipeline: false });
    const app = setApplicationStatus(db, { id, status, note: flag(args, '--note') ?? '' });
    renderViews(db, PATHS);
    console.log(`✅ #${app.id} ${app.company} — ${app.role}: ${status}`);
    db.close();
  } else if (command === 'add-job') {
    const url = args.find((a) => !a.startsWith('--'));
    if (!url) die('Usage: node career-db.mjs add-job <url> [--company X] [--role Y] [--location Z]');
    const { db } = ensureCareerDb({ ...PATHS, renderPipeline: false });
    const job = addJob(db, {
      url, company: flag(args, '--company') ?? '', role: flag(args, '--role') ?? '',
      location: flag(args, '--location') ?? '',
    });
    renderViews(db, PATHS);
    console.log(`job #${job.id} [${job.state}] ${job.url}`);
    db.close();
  } else if (command === 'render') {
    const { db } = ensureCareerDb({ ...PATHS, renderPipeline: false });
    renderViews(db, PATHS);
    console.log('Rendered applications.md + pipeline.md from career.db');
    db.close();
  } else if (command === 'export-csv' || command === 'export-jobs-csv') {
    const db = openCareerDb(PATHS.dbPath);
    const csv = command === 'export-csv' ? applicationsToCsv(db) : jobsToCsv(db);
    const out = flag(args, '--out');
    if (out) { writeFileSync(out, csv); console.error(`Wrote ${out}`); }
    else process.stdout.write(csv);
    db.close();
  } else {
    console.log('Usage: node career-db.mjs <init|sync|status|queue|set-status|add-job|render|export-csv|export-jobs-csv>');
    process.exit(command ? 1 : 0);
  }
} catch (err) {
  die(err.message);
}
