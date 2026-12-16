/**
 * career-db (Phase 2) — career.db is the source of truth; the MD files are
 * rendered views. The headline invariant: a job that already has an
 * application can never sit in the pending queue (the old dual-MD drift).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from './helpers.mjs';

const HAS_SQLITE = await import('node:sqlite').then(() => true, () => false);
const SQLITE = HAS_SQLITE ? {} : { skip: 'node:sqlite unavailable' };

const {
  addJob, ensureCareerDb, getStats, listQueue, openCareerDb,
  renderApplicationsMd, renderPipelineMd, setApplicationStatus, syncFromLegacy,
} = await import('../lib/career-db.mjs').catch(() => ({}));

const TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | URL | Notes |
|---|------|---------|------|-------|--------|-----|--------|-----|-------|
| 1 | 2026-01-01 | Acme | Engineer | 4.0/5 | Applied | ❌ | [1](reports/001-acme.md) | https://jobs.example.com/acme/1 | seed |
| 2 | 2026-01-02 | Beta | Analyst | 3.5/5 | Evaluated | ❌ | [2](reports/002-beta.md) | https://jobs.example.com/beta/2 | keep |
`;

const PIPELINE = `# Pipeline

## Pending

- [ ] https://jobs.example.com/acme/1 | Acme | Engineer | Remote
- [ ] https://jobs.example.com/gamma/3 | Gamma | SRE | Remote
- [ ] https://jobs.example.com/beta/999 | Beta | Analyst | Remote

## Processed

- [x] #002 | https://jobs.example.com/beta/2 | Beta | Analyst | 3.5/5
`;

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'co-career-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dbPath: join(dir, 'data', 'career.db'),
    applicationsPath: join(dir, 'data', 'applications.md'),
    pipelinePath: join(dir, 'data', 'pipeline.md'),
    ledgerPath: join(dir, 'data', 'status-log.tsv'),
  };
}

test('syncFromLegacy prunes pending jobs that already have an application (by URL and by company+role)', SQLITE, (t) => {
  const p = sandbox(t);
  const db = openCareerDb(p.dbPath);
  const stats = syncFromLegacy(db, { mdText: TRACKER, pipelineText: PIPELINE, ledgerText: '1\t2026-01-03\tEvaluated\tApplied\tset-status\t\n' });
  assert.equal(stats.applications, 2);
  assert.equal(stats.pruned, 2); // Acme by URL, Beta by company+role
  const pending = listQueue(db, 'pending');
  assert.deepEqual(pending.map((j) => j.company), ['Gamma']);
  const rendered = renderPipelineMd(db);
  assert.match(rendered, /- \[ \] https:\/\/jobs\.example\.com\/gamma\/3/);
  assert.doesNotMatch(rendered, /- \[ \] https:\/\/jobs\.example\.com\/acme\/1/);
  // Done lines keep their original annotations (score, report ref, …).
  assert.match(rendered, /- \[x\] #002 \| https:\/\/jobs\.example\.com\/beta\/2 \| Beta \| Analyst \| 3\.5\/5/);
  db.close();
});

test('syncFromLegacy is idempotent', SQLITE, (t) => {
  const p = sandbox(t);
  const db = openCareerDb(p.dbPath);
  const input = { mdText: TRACKER, pipelineText: PIPELINE, ledgerText: '' };
  syncFromLegacy(db, input);
  const second = syncFromLegacy(db, input);
  assert.equal(second.applications, 2);
  assert.equal(getStats(db).pending, 1);
  db.close();
});

test('setApplicationStatus writes app + event + queue in one go and renders', SQLITE, (t) => {
  const p = sandbox(t);
  const db = openCareerDb(p.dbPath);
  syncFromLegacy(db, { mdText: TRACKER, pipelineText: PIPELINE, ledgerText: '' });
  const job = addJob(db, { url: 'https://jobs.example.com/gamma/3', company: 'Gamma', role: 'SRE' });
  assert.equal(job.state, 'pending');
  setApplicationStatus(db, { id: 2, status: 'Applied', note: 'sent', date: '2026-02-01' });
  const app = db.prepare('SELECT * FROM applications WHERE id = 2').get();
  assert.equal(app.status, 'Applied');
  assert.match(app.notes, /sent/);
  const ev = db.prepare("SELECT * FROM status_events WHERE app_id = 2 AND source = 'career-db'").get();
  assert.equal(ev.status, 'Applied');
  assert.match(renderApplicationsMd(db), /\| 2 \| 2026-01-02 \| Beta \| Analyst \| 3\.5\/5 \| Applied \|/);
  db.close();
});

test('syncFromLegacy drops applications removed from the tracker and records a suppression tombstone', SQLITE, (t) => {
  const p = sandbox(t);
  const db = openCareerDb(p.dbPath);
  syncFromLegacy(db, { mdText: TRACKER, pipelineText: PIPELINE, ledgerText: '' });
  const trimmed = TRACKER.split('\n').filter((line) => !line.startsWith('| 2 |')).join('\n');
  const stats = syncFromLegacy(db, { mdText: trimmed, pipelineText: PIPELINE, ledgerText: '' });
  assert.equal(stats.applications, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM applications').get().n, 1);
  const suppressed = db.prepare('SELECT * FROM suppressed_offers').all();
  assert.equal(suppressed.length, 1);
  assert.match(suppressed[0].url_key, /beta\/2/);
  assert.match(suppressed[0].company_role_key, /^beta\|analyst$/);
  assert.equal(suppressed[0].reason, 'tracker-deleted');
  // Idempotent: a second sync must not duplicate the tombstone.
  syncFromLegacy(db, { mdText: trimmed, pipelineText: PIPELINE, ledgerText: '' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM suppressed_offers').get().n, 1);
  // A missing view (empty mdText) must never wipe existing applications.
  const missing = syncFromLegacy(db, { mdText: '', pipelineText: PIPELINE, ledgerText: '' });
  assert.equal(missing.applications, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM applications').get().n, 1);
  db.close();
});

test('ensureCareerDb creates the DB from nothing and renders the pruned queue view', SQLITE, (t) => {
  const p = sandbox(t);
  mkdirSync(join(p.dbPath, '..'), { recursive: true });
  writeFileSync(p.applicationsPath, TRACKER);
  writeFileSync(p.pipelinePath, PIPELINE);
  const { db, stats } = ensureCareerDb(p);
  assert.equal(stats.pending, 1);
  assert.ok(existsSync(p.dbPath));
  assert.doesNotMatch(readFileSync(p.pipelinePath, 'utf-8'), /- \[ \] https:\/\/jobs\.example\.com\/acme\/1/);
  db.close();
});
