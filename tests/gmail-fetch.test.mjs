/**
 * gmail-fetch — Gmail API message → reply-watch candidate normalization and
 * dedup. Pure paths only: no network, no real mailbox. The fetch itself
 * (node gmail-fetch.mjs) is exercised manually against a dry run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from './helpers.mjs';
import {
  buildCompanyQueries, buildQuery, existingCandidateIds, gmailGetWithRetry, htmlToText,
  messageToCandidate, parseEnvFile, readState, selectNew, writeState,
} from '../gmail-fetch.mjs';
import { buildAuthUrl, REDIRECT_URI, SCOPE, upsertEnvText } from '../gmail-auth.mjs';
import { appendCandidate } from '../paste-reply.mjs';

const b64url = (s) => Buffer.from(s, 'utf-8').toString('base64url');

// A Gmail API `format=full` message: rejection mail, plain-text part.
const MESSAGE = {
  id: '19c0ffee',
  payload: {
    headers: [
      { name: 'Subject', value: 'Your application to Acme' },
      { name: 'From', value: 'Acme Recruiting <jobs@acme.example>' },
      { name: 'Date', value: 'Mon, 8 Dec 2026 10:00:00 +0000' },
      { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=acme.example' },
    ],
    body: { data: b64url('Hi, we decided to move forward with other candidates for the Software Engineer role. Thanks for applying.') },
  },
};

test('buildQuery scopes to one label and a lookback window', () => {
  assert.equal(buildQuery({ label: 'Career', daysBack: 14 }), 'label:Career newer_than:14d');
  assert.equal(buildQuery({ label: 'Job Search', daysBack: 7 }), 'label:"Job Search" newer_than:7d');
  assert.equal(buildQuery({ label: 'Career', daysBack: 0 }), 'label:Career');
});

test('messageToCandidate produces the reply-watch shape with a stable gmail id', () => {
  const c = messageToCandidate(MESSAGE);
  assert.equal(c.message_id, 'gmail-19c0ffee');
  assert.equal(c.gmail_id, '19c0ffee');
  assert.match(c.from, /jobs@acme\.example/);
  assert.equal(c.subject, 'Your application to Acme');
  assert.match(c.body_snippet, /other candidates/);
  assert.equal(c.signal, null);
  assert.equal(c.received_at, '2026-12-08T10:00:00.000Z');
  assert.equal(c.authenticated, true);
});

test('messageToCandidate decodes multipart bodies', () => {
  const msg = {
    id: 'm2',
    payload: {
      headers: [],
      parts: [
        { mimeType: 'text/html', body: { data: b64url('<p>html only</p>') } },
        { mimeType: 'text/plain', body: { data: b64url('plain body here') } },
      ],
    },
  };
  assert.match(messageToCandidate(msg).body_snippet, /plain body here/);
});

test('selectNew dedupes by stable message_id (candidates file + cursor)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'co-gmail-fetch-'));
  try {
    const candidatesPath = join(dir, 'reply-candidates.json');
    writeFileSync(candidatesPath, JSON.stringify([{ message_id: 'gmail-19c0ffee' }, { message_id: 'pasted-1' }]));
    const known = existingCandidateIds(candidatesPath);
    const a = messageToCandidate(MESSAGE);
    const b = messageToCandidate({ ...MESSAGE, id: 'new1' });
    assert.deepEqual(selectNew([a, b], known).map((c) => c.message_id), ['gmail-new1']);

    const statePath = join(dir, 'state.json');
    writeState(statePath, ['gmail-new1']);
    assert.deepEqual(readState(statePath).processedIds, ['gmail-new1']);
    assert.deepEqual(readState(join(dir, 'missing.json')).processedIds, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appendCandidate round-trip: gmail candidate lands without disturbing existing entries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'co-gmail-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const candidatesPath = join(dir, 'reply-candidates.json');
  await appendCandidate(messageToCandidate(MESSAGE), candidatesPath);
  const parsed = JSON.parse(readFileSync(candidatesPath, 'utf-8'));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].message_id, 'gmail-19c0ffee');
});

test('parseEnvFile + upsertEnvText round-trip (auth writes never clobber other keys)', () => {
  const parsed = parseEnvFile('A=1\n# comment\nB="two words"\nexport C=3\n');
  assert.deepEqual(parsed, { A: '1', B: 'two words', C: '3' });
  const updated = upsertEnvText('A=1\nOTHER=keep\n', { A: '9', GMAIL_REFRESH_TOKEN: 'tok' });
  assert.match(updated, /A=9/);
  assert.match(updated, /OTHER=keep/);
  assert.match(updated, /GMAIL_REFRESH_TOKEN=tok/);
});

test('htmlToText strips markup so classification sees words', () => {
  const html = '<html><head><style>body{color:red}</style></head><body><p>Gracias por &nbsp;postularte</p></body></html>';
  assert.equal(htmlToText(html), 'Gracias por postularte');
});

test('buildCompanyQueries batches companies and excludes own sent mail', () => {
  const qs = buildCompanyQueries(['Acme', 'Beta Co', 'Acme'], { daysBack: 90, batchSize: 1 });
  assert.equal(qs.length, 2);
  assert.match(qs[0], /"Acme"/);
  assert.match(qs[0], /-from:me newer_than:90d/);
  assert.match(qs[1], /"Beta Co"/);
});

test('gmailGetWithRetry rides out a transient quota 403 and returns the payload', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 403, text: async () => 'Quota exceeded for quota metric Total Query Cost per minute' };
    }
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'x' }] }) };
  };
  const out = await gmailGetWithRetry('/messages?q=x', 'token', fakeFetch);
  assert.equal(calls, 2);
  assert.deepEqual(out, { messages: [{ id: 'x' }] });
});

test('auth URL asks for read-only scope and offline access (refresh token)', () => {
  const url = buildAuthUrl('my-client');
  assert.match(url, /scope=https%3A%2F%2Fwww\.googleapis\.com%2Fauth%2Fgmail\.readonly/);
  assert.equal(SCOPE, 'https://www.googleapis.com/auth/gmail.readonly');
  assert.match(url, new RegExp(`redirect_uri=${encodeURIComponent(REDIRECT_URI).replace(/\//g, '\\/')}`));
  assert.match(url, /access_type=offline/);
});
