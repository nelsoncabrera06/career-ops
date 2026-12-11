/**
 * reply-digest.mjs — JSON digest builder behind the web /replies page.
 * Pure: candidates + tracker rows in, digest items out. No writes anywhere.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest } from '../reply-digest.mjs';

const APPS = [
  { num: 1, date: '2026-01-01', company: 'Acme', role: 'Platform Engineer', score: '4.0/5', status: 'Applied', pdf: '❌', report: '—', notes: '', url: 'https://jobs.example.com/acme/1' },
];

const REJECTION = {
  message_id: 'gmail-1',
  from: 'Acme Recruiting <jobs@acme.example>',
  subject: 'Your application to Acme',
  body_snippet: 'Thank you for applying. After reviewing your application for the Platform Engineer role, we will not be moving forward with your candidacy at this time.',
  received_at: '2026-02-01T10:00:00.000Z',
  authenticated: true,
  signal: null,
};

test('buildDigest classifies, quotes evidence, and links the tracker row', () => {
  const [item] = buildDigest([REJECTION], APPS, []);
  assert.equal(item.message_id, 'gmail-1');
  assert.equal(item.type, 'Rejected');
  assert.equal(item.suggested, 'Rejected');
  assert.ok(item.evidence.length > 0, 'digest must carry textual evidence for confirmation');
  assert.equal(item.matches.length, 1);
  assert.equal(item.matches[0].num, 1);
  assert.equal(item.matches[0].status, 'Applied');
});

test('buildDigest never invents a match for unrelated mail', () => {
  const [item] = buildDigest(
    [{ message_id: 'x', from: 'Someone <a@b.example>', subject: 'Lunch?', body_snippet: 'pizza today?', signal: null }],
    APPS, [],
  );
  assert.equal(item.matches.length, 0);
});
