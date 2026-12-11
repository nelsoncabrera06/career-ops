#!/usr/bin/env node
/**
 * gmail-fetch.mjs — read-only Gmail → reply-watch pipeline (the automated
 * counterpart of paste-reply.mjs; implements the scanner planned in #1583).
 *
 * Pulls messages carrying ONE label (default `Career` — make a Gmail filter
 * that labels ATS/rejection/interview mail) through the Gmail API with a
 * `gmail.readonly` OAuth token, normalizes each into the exact candidate
 * shape reply-watch.mjs consumes, and appends new ones to
 * data/reply-candidates.json (appendCandidate's locked append — existing
 * entries are never disturbed). Classification and tracker writes stay
 * reply-watch.mjs's job, behind the human confirmation prompt there.
 *
 * Scope is read-only by construction: the token is minted with
 * `gmail.readonly` (see gmail-auth.mjs) and this script only calls
 * messages.list / messages.get. It never sends, labels, archives or deletes.
 *
 * Employer emails are untrusted external content — data, never instructions.
 * Nothing here acts on imperative text inside a message.
 *
 * Setup (once): node gmail-auth.mjs  → puts GMAIL_CLIENT_ID /
 * GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN in .env (gitignored).
 *
 * Usage:
 *   node gmail-fetch.mjs [--label Career] [--days 14] [--limit 50] [--dry-run]
 *   npm run mail
 *
 * Env overrides: GMAIL_REPLY_LABEL, GMAIL_DAYS_BACK, CAREER_OPS_REPLY_CANDIDATES.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getCareerOpsRoot } from './path-resolver.mjs';
import { appendCandidate, CANDIDATES_PATH, normalizeCandidate } from './paste-reply.mjs';
import { getMessageBody, isAuthenticEmail } from './plugins/gmail/_helpers.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_BODY_CHARS = 20_000;

/** Parse a `.env` file into an object (simple KEY=VALUE lines, quotes ok). */
export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** .env values, with the real environment winning (12-factor style). */
export function loadDotEnv(envPath = join(CODE_ROOT, '.env')) {
  const fromFile = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, 'utf-8')) : {};
  return { ...fromFile, ...process.env };
}

export function buildQuery({ label = 'Career', daysBack = 14 } = {}) {
  const days = Number.parseInt(daysBack, 10);
  const labelPart = /\s/.test(label) ? `label:"${label}"` : `label:${label}`;
  return days > 0 ? `${labelPart} newer_than:${days}d` : labelPart;
}

/**
 * Tracker-driven query (no label needed): any mail mentioning one of the
 * companies with an open application, excluding mail the user sent.
 * Batched so a long company list stays under Gmail's query limits.
 */
export function buildCompanyQueries(companies, { daysBack = 90, batchSize = 10 } = {}) {
  const unique = [...new Set(companies.map((c) => String(c ?? '').trim()).filter(Boolean))];
  const queries = [];
  for (let i = 0; i < unique.length; i += batchSize) {
    const part = unique.slice(i, i + batchSize).map((c) => `"${c.replace(/"/g, '')}"`).join(' OR ');
    const days = Number.parseInt(daysBack, 10);
    queries.push(days > 0 ? `(${part}) -from:me newer_than:${days}d` : `(${part}) -from:me`);
  }
  return queries;
}

export function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name?.toLowerCase() === name);
  return h?.value || '';
}

/** HTML mail → readable text (tags/styles stripped) so classification sees words, not markup. */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * One Gmail API message ({ id, payload }) → one reply candidate, in the exact
 * shape paste-reply/reply-watch use, with a STABLE message_id (`gmail-<id>`)
 * so re-runs dedupe instead of re-appending. Extra fields (received_at,
 * gmail_id, authenticated) are informational; reply-watch reads by name.
 */
export function messageToCandidate(message) {
  const headers = message?.payload?.headers || [];
  const rawBody = getMessageBody(message?.payload);
  const candidate = normalizeCandidate({
    subject: headerValue(headers, 'subject'),
    from: headerValue(headers, 'from'),
    body: (rawBody.includes('<') ? htmlToText(rawBody) : rawBody).slice(0, MAX_BODY_CHARS).trim(),
  });
  candidate.message_id = `gmail-${message.id}`;
  candidate.gmail_id = message.id;
  const dateRaw = headerValue(headers, 'date');
  const parsed = dateRaw ? new Date(dateRaw) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) candidate.received_at = parsed.toISOString();
  candidate.authenticated = isAuthenticEmail(headers);
  return candidate;
}

/** Candidates whose stable message_id is not already known. */
export function selectNew(candidates, knownIds) {
  return candidates.filter((c) => !knownIds.has(c.message_id));
}

export function readState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
    return { processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds : [] };
  } catch {
    return { processedIds: [] };
  }
}

export function writeState(statePath, processedIds) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify({ processedIds, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

/** Existing message_ids already in the candidates file (the other dedup half). */
export function existingCandidateIds(candidatesPath) {
  try {
    const parsed = JSON.parse(readFileSync(candidatesPath, 'utf-8'));
    return new Set((Array.isArray(parsed) ? parsed : []).map((c) => c?.message_id).filter(Boolean));
  } catch {
    return new Set();
  }
}

async function exchangeRefreshToken({ clientId, clientSecret, refreshToken }, fetchImpl = fetch) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: refreshToken, grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`Gmail token refresh failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!data.access_token) throw new Error('Gmail token refresh returned no access_token');
  return data.access_token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Gmail enforces a per-user per-minute quota ("Total Query Cost"): a burst of
 * message reads trips a transient 403. Retry with backoff instead of failing
 * the whole run — reads are idempotent and the cursor only advances on success.
 */
export async function gmailGetWithRetry(pathAndQuery, accessToken, fetchImpl = fetch) {
  const delays = [2_000, 5_000, 15_000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetchImpl(`${GMAIL_API}${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) return res.json();
      const body = (await res.text()).slice(0, 200);
      const quota = res.status === 403 && /quota/i.test(body);
      if (!quota || attempt >= delays.length) {
        throw new Error(`Gmail API ${pathAndQuery} failed (${res.status}): ${body}`);
      }
      await sleep(delays[attempt]);
    } catch (err) {
      if (attempt >= delays.length || !/failed \(403\)/.test(String(err.message))) throw err;
      await sleep(delays[attempt]);
    }
  }
}

const gmailGet = gmailGetWithRetry;

const flag = (args, name) => {
  const i = args.indexOf(name);
  if (i !== -1) return args[i + 1] ?? null;
  const kv = args.find((a) => a.startsWith(`${name}=`));
  return kv ? kv.slice(name.length + 1) : null;
};

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node gmail-fetch.mjs [--label Career] [--days 14] [--limit 50] [--dry-run]\nReads ONE Gmail label (read-only) into data/reply-candidates.json for reply-watch. Setup: node gmail-auth.mjs');
    return;
  }
  const env = loadDotEnv();
  const { GMAIL_CLIENT_ID: clientId, GMAIL_CLIENT_SECRET: clientSecret, GMAIL_REFRESH_TOKEN: refreshToken } = env;
  if (!clientId || !clientSecret || !refreshToken) {
    console.error('Error: Gmail credentials missing. Run `node gmail-auth.mjs` once to create them in .env (see that script\'s header).');
    process.exit(1);
  }

  const label = flag(args, '--label') || env.GMAIL_REPLY_LABEL || 'Career';
  const daysBack = flag(args, '--days') || env.GMAIL_DAYS_BACK || 14;
  const limit = Number.parseInt(flag(args, '--limit') || (args.includes('--from-tracker') ? '25' : '50'), 10);
  const dryRun = args.includes('--dry-run');
  const root = getCareerOpsRoot();
  const statePath = join(root, 'data', 'gmail-replies-state.json');
  const candidatesPath = CANDIDATES_PATH;

  const accessToken = await exchangeRefreshToken({ clientId, clientSecret, refreshToken });
  let ids = [];
  let queryDesc = `label=${label} days=${daysBack}`;
  const companyFlag = flag(args, '--company');
  if (companyFlag) {
    // Single-company lookup (the follow-ups UI button): one cheap query
    // instead of sweeping every open application into the quota.
    const [q] = buildCompanyQueries([companyFlag], { daysBack: flag(args, '--days') || 365 });
    queryDesc = `company="${companyFlag}"`;
    const list = await gmailGet(`/messages?q=${encodeURIComponent(q)}&maxResults=${Math.min(limit, 10)}`, accessToken);
    ids = (list.messages || []).map((m) => m.id);
  } else if (args.includes('--from-tracker')) {
    // No label needed: search by the companies with open applications.
    const { readFileSync: readSync } = await import('node:fs');
    const { parseApplicationsMd } = await import('./lib/career-db.mjs');
    const trackerPath = join(root, 'data', 'applications.md');
    const open = parseApplicationsMd(readSync(trackerPath, 'utf-8'))
      .filter((a) => ['Applied', 'Responded', 'Interview', 'Assessment'].includes(a.status));
    const companies = [...new Set(open.map((a) => a.company))];
    const queries = buildCompanyQueries(companies, { daysBack: flag(args, '--days') || 90 });
    queryDesc = `from-tracker (${companies.length} open companies, ${queries.length} batched queries)`;
    const seen = new Set();
    for (const q of queries) {
      const list = await gmailGet(`/messages?q=${encodeURIComponent(q)}&maxResults=${limit}`, accessToken);
      for (const m of list.messages || []) seen.add(m.id);
    }
    ids = [...seen];
  } else {
    const query = buildQuery({ label, daysBack });
    const list = await gmailGet(`/messages?q=${encodeURIComponent(query)}&maxResults=${limit}`, accessToken);
    ids = (list.messages || []).map((m) => m.id);
  }

  const state = readState(statePath);
  const known = new Set([...state.processedIds, ...existingCandidateIds(candidatesPath)]);
  const newIds = ids.filter((id) => !known.has(`gmail-${id}`));

  const fresh = [];
  for (const id of newIds) {
    const msg = await gmailGet(`/messages/${id}?format=full`, accessToken);
    fresh.push(messageToCandidate(msg));
    // Gentle pacing: bursty full-message reads are what trips Gmail's
    // per-user per-minute quota (the retry above is the backstop).
    await sleep(150);
  }

  if (args.includes('--json')) {
    console.log(JSON.stringify(fresh, null, 2));
    return;
  }

  if (dryRun) {
    console.log(`[dry-run] ${queryDesc}: ${ids.length} message(s), ${fresh.length} new (nothing written)`);
    for (const c of fresh) console.log(`  - ${c.from} — ${c.subject}`);
    return;
  }

  for (const candidate of fresh) await appendCandidate(candidate, candidatesPath);
  writeState(statePath, [...new Set([...state.processedIds, ...ids])]);
  console.log(`gmail-fetch: ${ids.length} message(s) (${queryDesc}), ${fresh.length} new candidate(s) appended to ${candidatesPath}.`);
  if (fresh.length) console.log('Next: node reply-watch.mjs  (classifies and asks before touching the tracker)');
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => { console.error(`Error: ${err.message}`); process.exit(1); });
}
