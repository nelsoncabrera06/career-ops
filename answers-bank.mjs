#!/usr/bin/env node

// answers-bank.mjs — CLI over lib/answers-bank.mjs, the cross-application
// answer store (data/answers-bank.md).
//
// The design intent is the pending queue: questions a form asked that the
// bank could not answer — sensitive ones, or required ones the planner had to
// draft blind — land here once. The user resolves them ONE time:
//
//   node answers-bank.mjs --pending
//   node answers-bank.mjs --accept f6e5d4c3b2            # the suggestion was right
//   node answers-bank.mjs --resolve f6e5d4c3b2 --ans "No"   # their own wording
//   node answers-bank.mjs --resolve <id> --ans "..." --auto-fill yes
//
// and no form ever asks that question again. That is the whole product: the
// model drafts less and less, the user types each fact once, and every answer
// carries the provenance line that says who actually stated it.
//
// Writes are atomic (temp file + rename) with a .bak of the previous version.
// A missing bank is NOT an error here (unlike a malformed one): the store
// starts empty and the first --answer creates it. A bank that parses with
// unreadable pieces reports them and refuses to overwrite them silently — the
// write proceeds, but the dropped lines are named first.
//
// Import policy for --import-reports mirrors the source-of-truth tiers:
// report answers are planner drafts, so they never clobber a user-stated
// answer; sensitive ones (visa, salary, EEO) are imported as PENDING
// suggestions, not as answers — acceptance is the only path to an answer.

import { existsSync, readFileSync, writeFileSync, renameSync, readdirSync, copyFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { isMainModule } from './lib/is-main-module.mjs';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { localToday } from './lib/local-today.mjs';
import {
  ANSWERS_BANK_FILE,
  parseAnswersBank,
  formatAnswersBank,
  lookupQuestion,
  classifyQuestion,
  questionId,
  upsertAnswer,
  recordMisses,
  suggestPending,
  acceptPending,
  resolvePending,
  discardEntry,
} from './lib/answers-bank.mjs';
import { parseApplicationAnswersSection } from './application-answers.mjs';

const PROVENANCE_USER = (date) => `user-stated ${date}`;
const DERIVED_TAG = 'planner-drafted';

function bankPathFromArgs(args) {
  return args.bank || join(getCareerOpsRoot(), ANSWERS_BANK_FILE);
}

function loadBank(path) {
  if (!existsSync(path)) return { text: '', bank: { answered: [], pending: [], unreadable: [] }, created: true };
  const text = readFileSync(path, 'utf-8');
  return { text, bank: parseAnswersBank(text), created: false };
}

function saveBank(path, bank, { dryRun = false }) {
  if (bank.unreadable?.length) {
    console.error(`⚠ ${bank.unreadable.length} unreadable piece(s) will be dropped by this write:`);
    for (const piece of bank.unreadable.slice(0, 8)) console.error(`  - ${piece}`);
    if (bank.unreadable.length > 8) console.error(`  … and ${bank.unreadable.length - 8} more`);
  }
  if (dryRun) return;
  const updated = formatAnswersBank(bank);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) copyFileSync(path, `${path}.bak`);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, updated, 'utf-8');
  renameSync(tmp, path);
}

function parseBool(v, fallback = false) {
  if (v === undefined) return fallback;
  return /^(yes|y|true|1)$/i.test(String(v).trim());
}

const BOOLEAN_FLAGS = new Set([
  '--list', '--pending', '--lookup', '--import-reports',
  // Mode flags: they select a command; their inputs arrive as separate
  // value flags (--question, --ans, --fields, …) or as the positional id.
  '--answer', '--resolve', '--suggest', '--accept', '--discard', '--record',
]);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (BOOLEAN_FLAGS.has(arg)) args[arg.slice(2)] = true;
    else if (arg.startsWith('--')) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      args[arg.slice(2)] = value;
      i += 1;
    } else args._.push(arg);
  }
  return args;
}

function usage() {
  return [
    'Answers Bank — the cross-application answer store (data/answers-bank.md).',
    'Questions a form asked once, answered by you, reused forever.',
    '',
    '  node answers-bank.mjs --list [--json]              answered + pending, one line each',
    '  node answers-bank.mjs --pending [--json]            the queue waiting for YOUR answers',
    '  node answers-bank.mjs --lookup --question "..."     does the bank know this question?',
    '',
    '  node answers-bank.mjs --answer --question "..." --ans "..." [--detail "..."] [--auto-fill yes|no]',
    '        store your answer directly (marks it user-stated)',
    '  node answers-bank.mjs --resolve <id> --ans "..." [--detail "..."] [--auto-fill yes|no]',
    '        answer a pending question by id (marks it user-stated)',
    '  node answers-bank.mjs --suggest <id> --text "..."  attach a draft to a pending question',
    '  node answers-bank.mjs --accept <id> [--ans "..."]   accept the suggestion (or your edit of it)',
    '  node answers-bank.mjs --discard <id>                stop tracking a question',
    '',
    '  node answers-bank.mjs --record --fields <fields.json> [--drafts <drafts.json>] --where "acme form"',
    '        record unknown questions as pending (fields: [{id,label,type,required}], drafts: {id: value})',
    '  node answers-bank.mjs --import-reports [--dry-run]',
    '        seed the bank from existing reports/ ## Application Answers sections',
    '',
    '  --bank <path>    operate on a different bank file (tests)',
    '  --date YYYY-MM-DD  pin the date written to provenance lines (tests)',
    '',
    'Sensitive answers (visa, salary, EEO) are always marked sensitive: they are',
    'prefilled for review but never silently ticked, whatever --auto-fill says.',
  ].join('\n');
}

function printBank(bank, args) {
  if (args.json) {
    console.log(JSON.stringify({ answered: bank.answered, pending: bank.pending }, null, 2));
    return;
  }
  if (!bank.answered.length && !bank.pending.length) {
    console.log('The bank is empty. --import-reports seeds it; --answer adds your first fact.');
    return;
  }
  console.log(`Answered (${bank.answered.length}):`);
  for (const e of bank.answered) {
    const flags = [e.sensitive ? 'sensitive' : null, e.autoFill ? 'auto-fill' : 'manual']
      .filter(Boolean).join(', ');
    console.log(`  [${e.id}] ${e.question}`);
    console.log(`      = ${String(e.answer).split('\n')[0].slice(0, 90)}${String(e.answer).split('\n')[0].length > 90 ? '…' : ''}`);
    console.log(`      (${flags} · ${e.provenance})`);
  }
  if (bank.pending.length) {
    console.log(`\nPending — waiting for YOUR answer (${bank.pending.length}):`);
    for (const e of bank.pending) {
      console.log(`  [${e.id}] ${e.question}${e.sensitive ? '  ⚠ sensitive' : ''}`);
      if (e.suggested) console.log(`      suggestion: ${String(e.suggested).split('\n')[0].slice(0, 90)}`);
    }
  }
}

function findEntry(bank, idOrQuestion) {
  const byId = (list) => list.find((e) => e.id === idOrQuestion);
  const hit = byId(bank.answered) || byId(bank.pending);
  if (hit) return hit;
  const id = questionId(idOrQuestion);
  return byId(bank.answered) || byId(bank.pending) || null;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\n\n${usage()}`);
    process.exitCode = 1;
    return;
  }
  if (args.help || Object.keys(args).every((k) => k === '_') && !args._.length) {
    console.log(usage());
    return;
  }

  const bankPath = bankPathFromArgs(args);
  const date = args.date || localToday();
  const { bank } = loadBank(bankPath);

  // ── read-only commands ────────────────────────────────────────────────
  if (args.list) { printBank(bank, args); return; }
  if (args.pending) {
    if (args.json) console.log(JSON.stringify(bank.pending, null, 2));
    else if (!bank.pending.length) console.log('Nothing pending. Every question so far is answered.');
    else {
      console.log(`Pending — waiting for YOUR answer (${bank.pending.length}):`);
      for (const e of bank.pending) {
        console.log(`  [${e.id}] ${e.question}${e.sensitive ? '  ⚠ sensitive' : ''}`);
        if (e.suggested) console.log(`      suggestion: ${String(e.suggested).split('\n')[0]}`);
        if (e.firstSeen?.where) console.log(`      first seen: ${e.firstSeen.date} · ${e.firstSeen.where}${e.firstSeen.required ? ' · required' : ''}`);
      }
    }
    return;
  }
  if (args.lookup) {
    const label = String(args.question ?? args._[0] ?? '');
    if (!label) { console.error('--lookup needs --question "..."'); process.exitCode = 1; return; }
    const hit = lookupQuestion(bank, label);
    const cls = classifyQuestion(label);
    const out = { question: label, id: questionId(label), ...cls, ...hit };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  // ── write commands ────────────────────────────────────────────────────
  if (args.answer) {
    const label = String(args.question ?? '');
    const value = String(args.ans ?? '');
    if (!label || !value) { console.error('--answer needs --question "..." and --ans "..."'); process.exitCode = 1; return; }
    const result = upsertAnswer(bank, label, {
      answer: value,
      detail: args.detail,
      autoFill: parseBool(args['auto-fill'], undefined),
      provenance: PROVENANCE_USER(date),
      date,
    });
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ [${result.entry.id}] ${result.outcome}`);
    return;
  }
  if (args.resolve) {
    const id = String(args._[0] ?? args.id ?? '');
    const value = String(args.ans ?? '');
    if (!id || !value) { console.error('--resolve needs <id> --ans "..." (get ids from --pending)'); process.exitCode = 1; return; }
    const moved = resolvePending(bank, id, {
      answer: value,
      detail: args.detail,
      autoFill: parseBool(args['auto-fill']),
      date,
    });
    if (!moved) { console.error(`no pending entry with id '${id}'`); process.exitCode = 1; return; }
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ resolved [${moved.id}] as user-stated ${date}`);
    return;
  }
  if (args.suggest) {
    const id = String(args._[0] ?? args.id ?? '');
    if (!id || args.text === undefined) { console.error('--suggest needs <id> --text "..."'); process.exitCode = 1; return; }
    const entry = suggestPending(bank, id, { text: args.text, provenance: `suggested by agent ${date}`, date });
    if (!entry) { console.error(`no pending entry with id '${id}'`); process.exitCode = 1; return; }
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ suggestion stored for [${entry.id}]`);
    return;
  }
  if (args.accept) {
    const id = String(args._[0] ?? args.id ?? '');
    if (!id) { console.error('--accept needs <id> (get ids from --pending)'); process.exitCode = 1; return; }
    const moved = acceptPending(bank, id, { answer: args.ans, autoFill: parseBool(args['auto-fill']), date });
    if (!moved) { console.error(`no pending entry with id '${id}' (or no suggestion to accept) — use --resolve <id> --ans "..."`); process.exitCode = 1; return; }
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ accepted [${moved.id}] — recorded as user-accepted ${date}`);
    return;
  }
  if (args.discard) {
    const id = String(args._[0] ?? args.id ?? '');
    if (!id) { console.error('--discard needs <id>'); process.exitCode = 1; return; }
    const removed = discardEntry(bank, id);
    if (!removed) { console.error(`no entry with id '${id}'`); process.exitCode = 1; return; }
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ discarded [${removed.id}] ${removed.question}`);
    return;
  }
  if (args.record) {
    if (!args.fields) { console.error('--record needs --fields <fields.json>'); process.exitCode = 1; return; }
    const fields = JSON.parse(readFileSync(args.fields, 'utf-8'));
    const drafts = args.drafts ? JSON.parse(readFileSync(args.drafts, 'utf-8')) : {};
    const { added, updated } = recordMisses(bank, fields, drafts, { where: args.where || '', date });
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    console.log(args.dryRun ? '(dry run)' : `✔ ${added.length} new pending · ${updated.length} re-seen`);
    for (const e of added) console.log(`  [${e.id}] ${e.question}${e.sensitive ? ' ⚠' : ''}`);
    return;
  }
  if (args['import-reports'] !== undefined) {
    const reportsDir = join(getCareerOpsRoot(), 'reports');
    const files = existsSync(reportsDir)
      ? readdirSync(reportsDir).filter((f) => f.endsWith('.md')).sort()
      : [];
    const stats = { skipped: 0, pendingSuggested: 0, answeredImported: 0, keptExisting: 0, reports: 0 };
    for (const file of files) {
      const text = readFileSync(join(reportsDir, file), 'utf-8');
      const snapshot = parseApplicationAnswersSection(text);
      if (!snapshot) continue;
      stats.reports += 1;
      const pairs = [
        ...snapshot.freeText.map((e) => ({ q: e.question, a: e.answer })),
        ...snapshot.selections.map((e) => ({ q: e.question, a: e.selection })),
        ...snapshot.fieldValues.map((e) => ({ q: e.question, a: e.answer })),
      ];
      for (const { q, a } of pairs) {
        if (!q || !String(a ?? '').trim()) { stats.skipped += 1; continue; }
        const cls = classifyQuestion(q);
        if (cls.category === 'motivation') { stats.skipped += 1; continue; }
        const existing = lookupQuestion(bank, q);
        if (existing.status === 'answered') { stats.keptExisting += 1; continue; }
        if (cls.sensitive || existing.status === 'pending') {
          // A planner-drafted visa/salary/EEO answer is a suggestion for the
          // user to accept, never an answer of record.
          const id = questionId(q);
          if (existing.status === 'pending') {
            suggestPending(bank, existing.entry.id, { text: String(a), provenance: `derived reports/${file} (${DERIVED_TAG})`, date });
          } else {
            bank.pending.push({
              id,
              question: q.trim(),
              category: cls.category,
              sensitive: cls.sensitive,
              suggested: String(a),
              suggestedProvenance: `derived reports/${file} (${DERIVED_TAG})`,
              firstSeen: { date, where: `reports/${file}`, required: false },
            });
          }
          stats.pendingSuggested += 1;
          continue;
        }
        upsertAnswer(bank, q, {
          answer: String(a),
          autoFill: !cls.sensitive,
          provenance: `derived reports/${file} (${DERIVED_TAG})`,
          date,
          category: cls.category,
          sensitive: cls.sensitive,
        });
        stats.answeredImported += 1;
      }
    }
    if (args.json) console.log(JSON.stringify({ files: files.length, ...stats }, null, 2));
    else {
      console.log(`reports scanned: ${files.length} · with an answers section: ${stats.reports}`);
      console.log(`imported as answers: ${stats.answeredImported} (auto-fill off for sensitive)`);
      console.log(`imported as pending suggestions: ${stats.pendingSuggested}`);
      console.log(`kept existing (never clobbered): ${stats.keptExisting} · skipped (empty/motivation): ${stats.skipped}`);
    }
    saveBank(bankPath, bank, { dryRun: args.dryRun });
    return;
  }

  console.error(usage());
  process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
