#!/usr/bin/env node
/**
 * reply-digest.mjs — machine-readable reply digest for the web UI.
 *
 * Same classification + matching as reply-watch.mjs (reply-matcher.mjs),
 * but JSON out and NO prompt, NO writes: the web layer renders the digest
 * with evidence and confirmation buttons, and accepted updates go through
 * the existing /api/status → set-status.mjs path. This script is read-only.
 *
 * Usage:
 *   node reply-digest.mjs [--json] [--candidates PATH] [--tracker PATH]
 *
 * Output items: { message_id, from, subject, received_at, authenticated,
 *   type, evidence[], suggested, snippet,
 *   matches: [{ num, company, role, status, confidence }] }
 * `suggested` is the tracker status the classifier proposes ('none' /
 * 'Needs Review' when it has no confident proposal).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { parseApplicationsMd } from './lib/career-db.mjs';
import { parseFollowups } from './followup-cadence.mjs';
import { classifyReply, matchCandidates } from './reply-matcher.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
void CODE_ROOT;

/** Pure digest builder (unit-tested): candidates + tracker rows → items. */
export function buildDigest(candidates, apps, followups = []) {
  const byNum = new Map(apps.map((a) => [a.num, a]));
  const matched = matchCandidates(candidates, apps, followups);
  const byId = new Map(matched.map((m) => [m.message_id, m]));
  return candidates.map((cand) => {
    const classification = classifyReply(cand);
    const match = byId.get(cand.message_id);
    const nums = match
      ? (Array.isArray(match.application_nums) ? match.application_nums
        : (match.application_num != null ? [match.application_num] : []))
      : [];
    return {
      message_id: cand.message_id,
      from: cand.from || '',
      subject: cand.subject || '',
      received_at: cand.received_at || null,
      authenticated: cand.authenticated ?? null,
      type: classification.type,
      evidence: classification.evidence || [],
      suggested: classification.suggestedTrackerUpdate || 'none',
      snippet: String(cand.body_snippet || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      matches: nums
        .map((num) => byNum.get(num))
        .filter(Boolean)
        .map((a) => ({
          num: a.num, company: a.company, role: a.role, status: a.status,
          confidence: match.confidence || null,
        })),
    };
  });
}

const flag = (args, name) => {
  const i = args.indexOf(name);
  if (i !== -1) return args[i + 1] ?? null;
  const kv = args.find((a) => a.startsWith(`${name}=`));
  return kv ? kv.slice(name.length + 1) : null;
};

function main() {
  const args = process.argv.slice(2);
  const root = getCareerOpsRoot();
  const candidatesPath = flag(args, '--candidates')
    || process.env.CAREER_OPS_REPLY_CANDIDATES
    || join(root, 'data', 'reply-candidates.json');
  const trackerPath = flag(args, '--tracker') || resolveTrackerPath(root);
  const followupsPath = join(root, 'data', 'follow-ups.md');

  const candidates = existsSync(candidatesPath)
    ? JSON.parse(readFileSync(candidatesPath, 'utf-8'))
    : [];
  const apps = existsSync(trackerPath)
    ? parseApplicationsMd(readFileSync(trackerPath, 'utf-8'))
    : [];
  const followups = existsSync(followupsPath)
    ? parseFollowups(readFileSync(followupsPath, 'utf-8'))
    : [];

  const digest = buildDigest(Array.isArray(candidates) ? candidates : [], apps, followups);
  if (args.includes('--json')) {
    console.log(JSON.stringify(digest, null, 2));
    return;
  }
  for (const item of digest) {
    const target = item.matches.map((m) => `#${m.num} ${m.company} — ${m.role} (${m.status})`).join('; ');
    console.log(`${item.type} | ${item.from} | ${item.subject}${target ? ` → ${target}` : ''} → suggested: ${item.suggested}`);
    if (item.evidence.length) console.log(`  evidence: ${item.evidence.join('; ')}`);
  }
  console.log(`\n${digest.length} candidate(s)`);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
