/**
 * career-db.mjs — canonical SQLite store for career-ops state (Phase 2, RFC #918).
 *
 * `data/career.db` is the single source of truth for applications and the job
 * queue. `applications.md` and `pipeline.md` are RENDERED VIEWS of it, never
 * handwritten state: the queue is `jobs WHERE state = 'pending'`, so a job
 * with an application can never reappear as pending (the old drift bug).
 *
 * SQLite needs no server — opening the file creates it, which is why the same
 * startup command (`npm run ui`, `node career-db.mjs …`) brings the app and
 * its database up together. Uses `node:sqlite` (built in, no dependencies).
 *
 * Transition: legacy writers (merge-tracker, scan) still edit the MD views.
 * `syncFromLegacy()` folds those views back into the DB idempotently
 * (applications win over the queue on conflict) and re-renders the queue.
 * DB-native mutations (`setApplicationStatus`, `addJob`) write the DB in a
 * transaction and then render both views.
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { normalizeUrl } from '../url-key.mjs';
import { extractCellUrl, parseTrackerRow, resolveColumns } from '../tracker-parse.mjs';

export const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  url_key TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','discarded')),
  raw TEXT NOT NULL DEFAULT '',
  company_role_key TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  score TEXT NOT NULL DEFAULT '—',
  status TEXT NOT NULL DEFAULT '',
  pdf TEXT NOT NULL DEFAULT '❌',
  report TEXT NOT NULL DEFAULT '—',
  notes TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  url_key TEXT NOT NULL DEFAULT '',
  company_role_key TEXT NOT NULL DEFAULT '',
  job_id INTEGER REFERENCES jobs(id),
  location TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS status_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL REFERENCES applications(id),
  status TEXT NOT NULL,
  date TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'career-db'
);
CREATE TABLE IF NOT EXISTS suppressed_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url_key TEXT NOT NULL DEFAULT '',
  company_role_key TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS idx_suppressed_urlkey ON suppressed_offers(url_key);
CREATE INDEX IF NOT EXISTS idx_suppressed_crkey ON suppressed_offers(company_role_key);
CREATE INDEX IF NOT EXISTS idx_jobs_crkey ON jobs(company_role_key);
CREATE INDEX IF NOT EXISTS idx_apps_urlkey ON applications(url_key);
CREATE INDEX IF NOT EXISTS idx_apps_crkey ON applications(company_role_key);
CREATE INDEX IF NOT EXISTS idx_events_app ON status_events(app_id);
INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');
INSERT OR IGNORE INTO meta(key, value) VALUES ('source_of_truth', 'career.db');
`;

const cleanCell = (v) => String(v ?? '').replace(/\|/g, '│').replace(/\r?\n/g, ' ');
const normKeyPart = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
export const companyRoleKey = (company, role) => `${normKeyPart(company)}|${normKeyPart(role)}`;
const today = () => new Date().toISOString().slice(0, 10);

/** Dedup key for a posting URL ('' when no usable URL). */
export function urlKey(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  return normalizeUrl(raw) || normalizeUrl(extractCellUrl(raw)) || raw.toLowerCase().replace(/\/+$/, '');
}

export function openCareerDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  return db;
}

function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Parse applications.md rows via the shared tracker parser (layout-aware). */
export function parseApplicationsMd(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const colmap = resolveColumns(lines);
  const rows = [];
  for (const line of lines) {
    const row = parseTrackerRow(line, colmap);
    if (row) rows.push(row);
  }
  return rows;
}

/** Parse pipeline.md checkbox lines: `- [ ] url | company | role | location …`. */
export function parsePipelineMd(text) {
  const jobs = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^- \[([ xX])\]\s*(.*)$/);
    if (!m) continue;
    const done = m[1].toLowerCase() === 'x';
    const tokens = m[2].split('|').map((s) => s.trim());
    // URL is the first token containing one; anything before it (#069, —, #?)
    // is a report/status annotation kept in `raw`.
    const i = tokens.findIndex((tok) => /https?:\/\//.test(tok));
    if (i === -1) continue;
    const url = (extractCellUrl(tokens[i]) || tokens[i].match(/https?:\/\/\S+/)?.[0] || '').replace(/^~~+/, '').replace(/~~+$/, '');
    if (!url) continue;
    jobs.push({
      url,
      company: tokens[i + 1] ?? '',
      role: tokens[i + 2] ?? '',
      location: tokens[i + 3] ?? '',
      state: done ? 'done' : 'pending',
      reportRef: i > 0 ? tokens[0].replace('#', '') : '',
      raw: line,
    });
  }
  return jobs;
}

function parseStatusLog(text) {
  const events = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [num, date, , to, source] = line.split('\t');
    const id = Number.parseInt(num, 10);
    if (Number.isInteger(id) && to) events.push({ appId: id, date: date ?? '', status: to.trim(), source: (source ?? '').trim() || 'ledger' });
  }
  return events;
}

/**
 * Fold the legacy MD views into the DB (idempotent). Applications win over
 * the queue: any pending job matching an application by URL or company+role
 * becomes 'done'. Rebuilds ledger-imported events; career-db events persist.
 */
export function syncFromLegacy(db, { mdText = '', pipelineText = '', ledgerText = '' } = {}) {
  const apps = parseApplicationsMd(mdText);
  const jobs = parsePipelineMd(pipelineText);
  const day = today();
  const stats = withTx(db, () => {
    const upsertJob = db.prepare(`INSERT INTO jobs
      (url, url_key, company, role, location, state, raw, company_role_key, first_seen, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_key) DO UPDATE SET company=excluded.company, role=excluded.role,
        location=excluded.location, raw=excluded.raw, company_role_key=excluded.company_role_key,
        updated_at=excluded.updated_at,
        state = CASE WHEN jobs.state='discarded' THEN jobs.state ELSE excluded.state END`);
    for (const j of jobs) {
      upsertJob.run(j.url, urlKey(j.url), j.company, j.role, j.location, j.state, j.raw,
        companyRoleKey(j.company, j.role), day, day);
    }

    const jobByKey = db.prepare('SELECT id FROM jobs WHERE url_key = ?');
    const jobByCr = db.prepare("SELECT id FROM jobs WHERE company_role_key = ? AND state = 'pending' ORDER BY id LIMIT 1");
    const upsertApp = db.prepare(`INSERT INTO applications
      (id, date, company, role, score, status, pdf, report, notes, url, url_key, company_role_key, job_id, location, via)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET date=excluded.date, company=excluded.company, role=excluded.role,
        score=excluded.score, status=excluded.status, pdf=excluded.pdf, report=excluded.report,
        notes=excluded.notes, url=excluded.url, url_key=excluded.url_key,
        company_role_key=excluded.company_role_key, job_id=excluded.job_id,
        location=excluded.location, via=excluded.via`);
    for (const a of apps) {
      const key = urlKey(a.url);
      const job = (key && jobByKey.get(key)) || jobByCr.get(companyRoleKey(a.company, a.role));
      upsertApp.run(a.num, a.date, a.company, a.role, a.score, a.status, a.pdf, a.report, a.notes,
        a.url, key, companyRoleKey(a.company, a.role), job?.id ?? null, a.location ?? '', a.via ?? '');
    }

    // A row removed from applications.md (tracker.mjs delete) must not linger
    // in the DB as a phantom application. Keep a suppression tombstone so the
    // deleted posting stays out of Explore/Fresh even if a cached result or
    // scan-history row still names it. Skipped when mdText is empty (missing
    // view) so a data-less call can never wipe the tracker.
    if (mdText.trim()) {
      const liveIds = new Set(apps.map((a) => String(a.num)));
      const existingApps = db.prepare('SELECT id, url_key, company_role_key FROM applications').all();
      const wasSuppressed = db.prepare(
        'SELECT 1 FROM suppressed_offers WHERE url_key = ? AND company_role_key = ? AND reason = ? LIMIT 1',
      );
      const addSuppression = db.prepare(
        'INSERT INTO suppressed_offers (url_key, company_role_key, reason, created_at) VALUES (?, ?, ?, ?)',
      );
      const delEvents = db.prepare('DELETE FROM status_events WHERE app_id = ?');
      const delApp = db.prepare('DELETE FROM applications WHERE id = ?');
      for (const old of existingApps) {
        if (liveIds.has(String(old.id))) continue;
        if ((old.url_key || old.company_role_key) && !wasSuppressed.get(old.url_key, old.company_role_key, 'tracker-deleted')) {
          addSuppression.run(old.url_key || '', old.company_role_key || '', 'tracker-deleted', day);
        }
        delEvents.run(old.id);
        delApp.run(old.id);
      }
    }

    // Events: rebuild the imported ones from the ledger + current status.
    db.exec("DELETE FROM status_events WHERE source IN ('import', 'ledger-import')");
    const insEvent = db.prepare('INSERT INTO status_events (app_id, status, date, source) VALUES (?, ?, ?, ?)');
    const seen = new Set();
    for (const e of parseStatusLog(ledgerText)) {
      if (!db.prepare('SELECT 1 FROM applications WHERE id = ?').get(e.appId)) continue;
      insEvent.run(e.appId, e.status, e.date, 'ledger-import');
      seen.add(e.appId);
    }
    for (const a of apps) {
      if (!seen.has(a.num) && a.status) insEvent.run(a.num, a.status, a.date || day, 'import');
    }

    const pruned = reconcileQueue(db, day);
    db.prepare("INSERT INTO meta(key, value) VALUES ('imported_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(new Date().toISOString());
    db.prepare("INSERT INTO meta(key, value) VALUES ('legacy_md_sha256', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(createHash('sha256').update(`${mdText}\n---\n${pipelineText}`).digest('hex'));
    return { applications: apps.length, jobs: jobs.length, pruned };
  });
  return { ...stats, ...getStats(db) };
}

/** Mark every pending job that already has an application as done. */
export function reconcileQueue(db, day = today()) {
  const res = db.prepare(`UPDATE jobs SET state='done', updated_at=? WHERE state='pending' AND (
      (url_key <> '' AND url_key IN (SELECT url_key FROM applications WHERE url_key <> ''))
      OR company_role_key IN (SELECT company_role_key FROM applications WHERE company_role_key <> '|'))`)
    .run(day);
  return Number(res.changes ?? 0);
}

export function getStats(db) {
  const one = (sql) => Number(db.prepare(sql).get().n);
  return {
    applications: one('SELECT COUNT(*) AS n FROM applications'),
    pending: one("SELECT COUNT(*) AS n FROM jobs WHERE state='pending'"),
    jobsDone: one("SELECT COUNT(*) AS n FROM jobs WHERE state='done'"),
    jobsDiscarded: one("SELECT COUNT(*) AS n FROM jobs WHERE state='discarded'"),
  };
}

export function listQueue(db, state = 'pending') {
  const sql = state === 'all'
    ? 'SELECT * FROM jobs ORDER BY state, id'
    : 'SELECT * FROM jobs WHERE state = ? ORDER BY id';
  return state === 'all' ? db.prepare(sql).all() : db.prepare(sql).all(state);
}

/** Add a job to the queue; instantly 'done' if it already has an application. */
export function addJob(db, { url, company = '', role = '', location = '', source = '' }) {
  const key = urlKey(url);
  if (!key) throw new Error('addJob: a usable url is required');
  const day = today();
  return withTx(db, () => {
    const hasApp = db.prepare('SELECT 1 FROM applications WHERE url_key = ? OR company_role_key = ? LIMIT 1')
      .get(key, companyRoleKey(company, role));
    db.prepare(`INSERT INTO jobs (url, url_key, company, role, location, source, state, company_role_key, first_seen, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_key) DO UPDATE SET company=excluded.company, role=excluded.role, updated_at=excluded.updated_at`)
      .run(url, key, company, role, location, source, hasApp ? 'done' : 'pending', companyRoleKey(company, role), day, day);
    return db.prepare('SELECT * FROM jobs WHERE url_key = ?').get(key);
  });
}

/** DB-native status change: one transaction over app + event + queue. */
export function setApplicationStatus(db, { id, status, note = '', date = today() }) {
  if (!status) throw new Error('setApplicationStatus: status is required');
  return withTx(db, () => {
    const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
    if (!app) throw new Error(`setApplicationStatus: no application #${id}`);
    const notes = note ? [app.notes, note].filter(Boolean).join(' ') : app.notes;
    db.prepare('UPDATE applications SET status = ?, notes = ? WHERE id = ?').run(status, notes, id);
    db.prepare('INSERT INTO status_events (app_id, status, date, source) VALUES (?, ?, ?, ?)')
      .run(id, status, date, 'career-db');
    if (app.url_key) db.prepare("UPDATE jobs SET state='done', updated_at=? WHERE url_key=? AND state='pending'").run(date, app.url_key);
    db.prepare("UPDATE jobs SET state='done', updated_at=? WHERE company_role_key=? AND state='pending'").run(date, app.company_role_key);
    return db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
  });
}

export function renderApplicationsMd(db) {
  const rows = db.prepare('SELECT * FROM applications ORDER BY id').all();
  const body = rows.map((r) => `| ${r.id} | ${cleanCell(r.date)} | ${cleanCell(r.company)} | ${cleanCell(r.role)} | ${cleanCell(r.score)} | ${cleanCell(r.status)} | ${cleanCell(r.pdf)} | ${cleanCell(r.report)} | ${r.url ? cleanCell(r.url) : '—'} | ${cleanCell(r.notes)} |`);
  return ['# Applications Tracker', '', '| # | Date | Company | Role | Score | Status | PDF | Report | URL | Notes |', '|---|------|---------|------|-------|--------|-----|--------|-----|-------|', ...body, ''].join('\n');
}

export function renderPipelineMd(db) {
  const pending = listQueue(db, 'pending');
  const done = listQueue(db, 'done');
  // Preserve the original line (salary, posted date, Processed annotations)
  // when the job came from pipeline.md; only the checkbox follows the DB state.
  const line = (j, mark) => (j.raw && j.raw.startsWith('- [')
    ? j.raw.replace(/^- \[[ xX]\]/, `- [${mark}]`)
    : `- [${mark}] ${cleanCell(j.url)}${j.company ? ` | ${cleanCell(j.company)}` : ''}${j.role ? ` | ${cleanCell(j.role)}` : ''}${j.location ? ` | ${cleanCell(j.location)}` : ''}`);
  return [
    '# Pipeline — Pending URLs', '',
    'Generated from `data/career.db` (`node career-db.mjs render`). Do not edit by hand — pending = jobs without an application.',
    '', '## Pending', '', ...pending.map((j) => line(j, ' ')),
    '', '## Processed', '', ...done.map((j) => line(j, 'x')), '',
  ].join('\n');
}

function writeAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export function renderViews(db, { applicationsPath, pipelinePath } = {}) {
  if (applicationsPath) writeAtomic(applicationsPath, renderApplicationsMd(db));
  if (pipelinePath) writeAtomic(pipelinePath, renderPipelineMd(db));
}

const readIfExists = (p) => (p && existsSync(p) ? readFileSync(p, 'utf-8') : '');

/**
 * Open (creating if needed) and bring the store current with the legacy views.
 * This is the startup hook: same command that launches the app prepares the DB.
 */
export function ensureCareerDb({ dbPath, applicationsPath, pipelinePath, ledgerPath, renderPipeline = true }) {
  const db = openCareerDb(dbPath);
  const stats = syncFromLegacy(db, {
    mdText: readIfExists(applicationsPath),
    pipelineText: readIfExists(pipelinePath),
    ledgerText: readIfExists(ledgerPath),
  });
  if (renderPipeline && pipelinePath) writeAtomic(pipelinePath, renderPipelineMd(db));
  return { db, stats };
}

const csvField = (v) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function applicationsToCsv(db) {
  const rows = db.prepare('SELECT * FROM applications ORDER BY id').all();
  const head = 'id,date,company,role,score,status,pdf,report,url,notes';
  return [head, ...rows.map((r) => [r.id, r.date, r.company, r.role, r.score, r.status, r.pdf, r.report, r.url, r.notes].map(csvField).join(','))].join('\n') + '\n';
}

export function jobsToCsv(db) {
  const rows = db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const head = 'id,state,url,company,role,location,source,first_seen';
  return [head, ...rows.map((r) => [r.id, r.state, r.url, r.company, r.role, r.location, r.source, r.first_seen].map(csvField).join(','))].join('\n') + '\n';
}
