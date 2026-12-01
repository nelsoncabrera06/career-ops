// tests/answers-bank.test.mjs — the bank must answer the SAME question the
// SAME way forever, and must never answer a question nobody asked it to.
//
// The seams pinned here, and why each one matters:
//
//   - normalization + canonical aliases. "Email" and "Your email address" are
//     one entry; "authorized to work in the US" and "...in Canada" are two.
//     A missed alias costs the user one redundant question; a greedy alias
//     answers a visa question with the wrong country's answer.
//
//   - the classify/sensitive split. "What do you expect from this role?" is
//     a motivation question, not compensation — the extension's blunter
//     SENSITIVE regex flags it, and this engine deliberately does not. What
//     the bank marks sensitive is what the approval flow forces a human tick
//     on, so a false positive there is friction but a false negative is an
//     unreviewed salary answer.
//
//   - the fixed-point round trip (same property application-answers pins):
//     parse(format(x)) is stable, hand edits without ids self-heal, and every
//     lossy path (unknown key, stray line, unknown section) is REPORTED in
//     .unreadable instead of silently dropped by the next machine write.
//
//   - provenance protection. A user-stated answer survives a derived write
//     (report import, planner draft): the derived write adds the spelling to
//     "Also seen as" and leaves the answer alone. This is the story-bank rule
//     applied to answers, and it is what keeps planner-drafted numbers from
//     becoming "facts" through repetition.
//
//   - recordMisses' triage. Sensitive misses always queue; required benign
//     misses queue with the planner's draft as a suggestion; optional benign
//     misses do not queue (the planner re-drafts them, correctly, per form);
//     motivation never queues (banking "why Acme?" would replay an answer
//     written for a different employer).
//
//   - the CLI walk a user actually performs: --answer, --lookup, --record,
//     --resolve, --accept, --discard, --import-reports — one file, --bank
//     pointed at a temp dir so the real bank is never touched.

import { pass, fail, run, lastRunFailure, ROOT } from './helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';

console.log('\nanswers-bank.mjs — the cross-application answer store');

const engine = await import(pathToFileURL(join(ROOT, 'lib/answers-bank.mjs')).href);
const {
  normalizeQuestion, questionId, classifyQuestion, parseAnswersBank, formatAnswersBank,
  lookupQuestion, planWithBank, recordMisses, upsertAnswer, acceptPending, resolvePending,
  discardEntry, suggestPending,
} = engine;

let checked = 0;
const eq = (name, actual, expected) => {
  checked += 1;
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(name);
  else fail(`${name} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};
const ok = (name, cond) => { checked += 1; cond ? pass(name) : fail(name); };

try {
  // ── 1. normalization ────────────────────────────────────────────────────
  eq('normalizes accents, case and punctuation', normalizeQuestion('¿Estás AUTORIZADO para trabajar?'), 'estas autorizado para trabajar');
  eq('strips numbering and markdown', normalizeQuestion('**12. What is your full name?**'), 'what is your full name');
  eq('collapses whitespace', normalizeQuestion('  Email   address '), 'email address');
  eq('keeps C++ vs C distinct', normalizeQuestion('Years of C++') !== normalizeQuestion('Years of C'), true);

  // ── 2. canonical aliases ───────────────────────────────────────────────
  eq('email spellings share one id', questionId('Email'), questionId('Your email address'));
  eq('full-name spellings share one id', questionId('Full name'), questionId("What's your full name?"));
  eq('US work-authorization spellings share one id', questionId('Are you legally authorized to work in the United States?'), questionId('Are you eligible to work in the USA?'));
  eq('sponsorship spellings share one id', questionId('Will you now, or in the future, require sponsorship for employment visa status (e.g., H-1B visa)?'), questionId('Will you require sponsorship?'));
  ok('Canada is NOT the US question', questionId('Are you legally authorized to work in Canada?') !== questionId('Are you legally authorized to work in the United States?'));
  ok('the UK is NOT the US question either', questionId('Do you have the right to work in the UK?') !== questionId('Do you have the right to work in the US?'));

  // ── 2b. recorded spellings resolve without a similarity guess ───────────
  // `Also seen as` has always been written; nothing read it back, so the
  // second wording of a question cost a planner run while its answer sat one
  // line below the spelling that would have matched it.
  const variantBank = {
    answered: [{
      id: questionId('Email address'), question: 'Email address', answer: 'nelson@example.com',
      category: 'contact', sensitive: false, autoFill: true,
      provenance: 'user-stated 2026-11-28', updated: '2026-11-28',
      variants: ['E-mail', 'Please indicate your email:*'],
    }],
    pending: [],
  };
  eq('a recorded spelling resolves to its entry',
    lookupQuestion(variantBank, 'E-mail').entry?.answer, 'nelson@example.com');
  eq('a recorded spelling matches on the normalized text, not the raw string',
    lookupQuestion(variantBank, 'Please indicate your email').status, 'answered');
  eq('a spelling nobody recorded is still a miss',
    lookupQuestion(variantBank, 'Personal website').status, 'miss');
  ok('the variant path never invents a near-miss',
    lookupQuestion(variantBank, 'E-mails and other addresses').status === 'miss');

  // ── 3. classification ──────────────────────────────────────────────────
  eq('salary expectation is sensitive compensation', classifyQuestion('What is your salary expectation?'), { category: 'compensation', sensitive: true });
  eq('"expect from this role" is motivation, not compensation', classifyQuestion('What do you expect from this role?'), { category: 'motivation', sensitive: false });
  eq('visa is sensitive', classifyQuestion('Will you require sponsorship?').sensitive, true);
  eq('EEO is sensitive', classifyQuestion('Are you a protected veteran?'), { category: 'eeo', sensitive: true });
  eq('name is identity', classifyQuestion('Full name').category, 'identity');
  eq('start date is availability', classifyQuestion('When can you start?').category, 'availability');

  // ── 4. round-trip fixed point + self-healing ids ────────────────────────
  const corpus = `# Answers Bank

## Answered

### Full name
- **Answer:** Nelson Cabrera
- **Category:** identity
- **Sensitive:** no
- **Auto-fill:** yes
- **Provenance:** user-stated 2026-11-28
- **Updated:** 2026-11-28
- **Also seen as:** "What's your full name?"
- **Seen in:** 2 forms · last 2026-11-30 · acme form

### [deadbeef01] What is your earliest start date?
- **Answer:** Immediately
  available now
- **Category:** availability
- **Sensitive:** no
- **Auto-fill:** yes
- **Provenance:** user-stated 2026-11-28
- **Updated:** 2026-11-28

## Pending

### [cafebabe02] What is your expected salary?
- **Category:** compensation
- **Sensitive:** yes
- **Detail:** target is monthly USD gross
- **Suggested draft:** ~$3,800 USD gross/month
- **Suggested provenance:** derived config/profile.yml · 2026-11-28
- **First seen:** 2026-11-28 · greenhouse form · required
`;
  const once = parseAnswersBank(formatAnswersBank(parseAnswersBank(corpus)));
  const twice = parseAnswersBank(formatAnswersBank(once));
  eq('parse∘format is a fixed point', once, twice);
  eq('hand-written entry without an id gets one', once.answered[0].id, questionId('Full name'));
  eq('multi-line answers survive', once.answered[1].answer, 'Immediately\navailable now');
  eq('pending detail survives', once.pending[0].detail, 'target is monthly USD gross');
  eq('nothing unreadable in the corpus', once.unreadable.length, 0);
  eq('empty bank parses', parseAnswersBank(''), { answered: [], pending: [], unreadable: [] });

  const lossy = parseAnswersBank(`## Answered\n\n### [aaa] Q\n- **Nope:** x\nstray line\n\n## Junk\n\nwhatever\n`);
  ok('unknown key reported', lossy.unreadable.some((u) => u.includes('Nope')));
  ok('stray line reported', lossy.unreadable.some((u) => u.includes('stray')));
  ok('unknown section reported', lossy.unreadable.some((u) => u.includes('Junk')));

  // ── 5. planWithBank merge contract ──────────────────────────────────────
  const bank = {
    answered: [
      { id: questionId('Email'), question: 'Email', answer: 'nelson@example.com', category: 'contact', sensitive: false, autoFill: true, provenance: 'user-stated 2026-11-28', updated: '2026-11-28' },
      { id: questionId('Will you require sponsorship?'), question: 'Will you require sponsorship?', answer: 'No', detail: 'EOR', category: 'work_authorization', sensitive: true, autoFill: true, provenance: 'user-stated 2026-11-28', updated: '2026-11-28' },
      { id: questionId('City'), question: 'City', answer: 'Buenos Aires', category: 'location', sensitive: false, autoFill: false, provenance: 'user-stated 2026-11-28', updated: '2026-11-28' },
      { id: questionId('Phone'), question: 'Phone', answer: '+54 11 2475-7891', category: 'contact', sensitive: false, autoFill: true, provenance: 'user-stated 2026-11-28', updated: '2026-11-28' },
    ],
    pending: [],
  };
  const plan = planWithBank([
    { id: 'co0', type: 'email', label: 'Your email address', required: true },
    { id: 'co1', type: 'radio', label: 'Will you require sponsorship?', required: true },
    { id: 'co2', type: 'text', label: 'City', required: true },
    { id: 'co3', type: 'text', label: 'Why do you want to join?', required: true },
    { id: 'co4', type: 'text', label: '', required: false },
    // the MUI phone: several fields, one label — ambiguity routes to the planner
    { id: 'co5', type: 'text', label: 'Phone', required: true },
    { id: 'co6', type: 'text', label: 'Phone', required: true },
  ], bank);
  eq('banked benign answer pre-ticked', plan.answers.co0, { value: 'nelson@example.com', needs_confirmation: false, from_bank: true });
  eq('sensitive answer prefilled but always reviewed', plan.answers.co1, { value: 'No', needs_confirmation: true, from_bank: true });
  eq('auto-fill: no answers ride along for review', plan.answers.co2, { value: 'Buenos Aires', needs_confirmation: true, from_bank: true });
  ok('motivation goes to the planner', plan.plannerFields.some((f) => f.id === 'co3'));
  ok('unlabeled field goes to the planner', plan.plannerFields.some((f) => f.id === 'co4'));
  eq('a question split across several fields routes to the planner, never the same answer in every box', plan.answers.co5 === undefined && plan.plannerFields.some((f) => f.id === 'co5') && plan.plannerFields.some((f) => f.id === 'co6'), true);
  eq('stats', plan.stats, { banked: 1, prefillReview: 2, planner: 4 });

  // The MUI phone: THREE boxes ("+54 11 2475-7891" → country / area / number)
  // — the one deterministic split ambiguity allows, straight from the bank.
  const plan3 = planWithBank([
    { id: 'p0', type: 'text', label: 'Phone', required: true },
    { id: 'p1', type: 'text', label: 'Phone', required: true },
    { id: 'p2', type: 'text', label: 'Phone', required: true },
  ], bank);
  eq('phone parts split deterministically from the banked number',
    [plan3.answers.p0, plan3.answers.p1, plan3.answers.p2].map((a) => a?.value),
    ['54', '11', '2475-7891']);
  eq('each phone part is the user\'s own fact', plan3.answers.p1.from_bank === true && plan3.answers.p1.needs_confirmation === false, true);
  eq('no planner run needed for the split', plan3.plannerFields.length, 0);

  // FOUR boxes (a hidden master + three parts): first carries the whole
  // banked number, the parts follow — the shape the live MUI form validated.
  const plan4 = planWithBank([
    { id: 'm0', type: 'text', label: 'Phone', required: true },
    { id: 'm1', type: 'text', label: 'Phone', required: true },
    { id: 'm2', type: 'text', label: 'Phone', required: true },
    { id: 'm3', type: 'text', label: 'Phone', required: true },
  ], bank);
  eq('four phone boxes: master gets the full number, parts follow',
    [plan4.answers.m0, plan4.answers.m1, plan4.answers.m2, plan4.answers.m3].map((a) => a?.value),
    ['+54 11 2475-7891', '54', '11', '2475-7891']);

  // ── 6. provenance protection ───────────────────────────────────────────
  const mut = { answered: [], pending: [] };
  upsertAnswer(mut, 'Email address', { answer: 'user@example.com', autoFill: true, provenance: 'user-stated 2026-11-28', date: '2026-11-28' });
  const derived = upsertAnswer(mut, 'Email', { answer: 'planner@example.com', provenance: 'planner-drafted 2026-12-01', date: '2026-12-01' });
  eq('derived write cannot clobber a user-stated answer', derived.outcome, 'kept-user-stated');
  eq('user-stated answer survived', mut.answered[0].answer, 'user@example.com');
  eq('derived write recorded the spelling variant', mut.answered[0].variants, ['Email']);
  const again = upsertAnswer(mut, 'Email address', { answer: 'user2@example.com', provenance: 'user-stated 2026-12-02', date: '2026-12-02' });
  eq('the user can always rewrite their own answer', again.outcome, 'updated');

  // ── 7. recordMisses triage ──────────────────────────────────────────────
  const miss = { answered: [], pending: [] };
  const fields = [
    { id: 'co0', type: 'radio', label: 'Are you legally authorized to work in the United States?', required: false },
    { id: 'co1', type: 'text', label: 'How did you hear about this job?', required: true },
    { id: 'co2', type: 'text', label: 'Middle name (optional)', required: false },
    { id: 'co3', type: 'textarea', label: 'Why do you want to join Acme?', required: true },
    { id: 'co4', type: 'file', label: 'Resume', required: true },
  ];
  const rec = recordMisses(miss, fields, { co1: 'LinkedIn' }, { where: 'acme form', date: '2026-11-28' });
  eq('sensitive miss queues (required or not)', rec.added.filter((e) => e.sensitive).length, 1);
  eq('required benign miss queues with the planner draft', rec.added.find((e) => e.category !== 'work_authorization').suggested, 'LinkedIn');
  eq('optional benign miss does not queue', rec.added.some((e) => /middle name/.test(e.question)), false);
  eq('motivation never queues', rec.added.some((e) => /why do you want/i.test(e.question)), false);
  eq('file fields never queue', rec.added.some((e) => /resume/i.test(e.question)), false);
  const rec2 = recordMisses(miss, fields, { co1: 'LinkedIn' }, { where: 'acme form again', date: '2026-12-01' });
  eq('same question twice updates, not duplicates', rec2.added.length, 0);
  eq('re-seen records the date', rec2.updated.length, 2);

  // ── 8. resolve / accept / discard ───────────────────────────────────────
  const flow = { answered: [], pending: [] };
  const { added } = recordMisses(flow, [{ id: 'co0', type: 'radio', label: 'What is your expected salary?', required: true }], {}, { where: 'x', date: '2026-11-28' });
  suggestPending(flow, added[0].id, { text: '~$3,800', provenance: 'derived profile', date: '2026-11-28' });
  const accepted = acceptPending(flow, added[0].id, { date: '2026-11-29' });
  eq('accept moves the entry to answered', flow.pending.length, 0);
  eq('accept uses the suggestion as the answer', accepted.answer, '~$3,800');
  eq('accept records who stated it', accepted.provenance, 'user-accepted 2026-11-29');
  eq('accept keeps sensitive sensitive', accepted.sensitive, true);
  eq('accept leaves auto-fill off by default', accepted.autoFill, false);

  const flow2 = { answered: [], pending: [] };
  const { added: added2 } = recordMisses(flow2, [{ id: 'co0', type: 'text', label: 'What is your gender?', required: false }], {}, { where: 'x', date: '2026-11-28' });
  const resolved = resolvePending(flow2, added2[0].id, { answer: 'Male', autoFill: true, date: '2026-11-30' });
  eq('resolve records user-stated', resolved.provenance, 'user-stated 2026-11-30');
  eq('resolve can opt an answer into auto-fill', resolved.autoFill, true);
  ok('resolve still keeps sensitive review-forced', resolved.sensitive === true);
  ok('discard removes answered', discardEntry(flow2, resolved.id) !== null && flow2.answered.length === 0);
  const flow3 = { answered: [], pending: [] };
  const { added: added3 } = recordMisses(flow3, [{ id: 'co0', type: 'text', label: 'Junk question?', required: false }], {}, { where: 'x', date: '2026-11-28' });
  // Junk question is optional+benign → not recorded; discard of unknown id → null
  eq('optional benign junk never reached the bank', added3.length, 0);
  ok('discard of a missing id returns null', discardEntry(flow3, 'nonexistent0') === null);

  // ── 9. CLI walk (temp bank, never the real one) ─────────────────────────
  const dir = mkdtempSync(join(tmpdir(), 'answers-bank-'));
  const bankPath = join(dir, 'answers-bank.md');
  const fieldsJson = join(dir, 'fields.json');
  writeFileSync(fieldsJson, JSON.stringify([
    { id: 'co0', type: 'radio', label: 'Are you legally authorized to work in the United States?', required: true },
    { id: 'co1', type: 'text', label: 'How did you hear about this job?', required: true },
  ]));

  run('node', ['answers-bank.mjs', '--bank', bankPath, '--answer', '--question', 'What is your preferred editor?', '--ans', 'nvim', '--date', '2026-11-28']);
  ok('--answer created the bank', readFileSync(bankPath, 'utf-8').includes('user-stated 2026-11-28'));

  const lookup = run('node', ['answers-bank.mjs', '--bank', bankPath, '--lookup', '--question', 'What is your preferred editor?', '--json']);
  ok('--lookup finds the stored answer', lookup !== null && JSON.parse(lookup).status === 'answered');

  run('node', ['answers-bank.mjs', '--bank', bankPath, '--record', '--fields', fieldsJson, '--where', 'acme form', '--date', '2026-11-28']);
  const pendingJson = run('node', ['answers-bank.mjs', '--bank', bankPath, '--pending', '--json']);
  const pendingList = JSON.parse(pendingJson);
  eq('--record queued the sensitive miss', pendingList.filter((e) => e.sensitive).length, 1);
  const usId = pendingList.find((e) => e.sensitive).id;

  const resolveOut = run('node', ['answers-bank.mjs', '--bank', bankPath, '--resolve', usId, '--ans', 'No', '--date', '2026-11-29']);
  ok('--resolve answered the pending question', resolveOut !== null && resolveOut.includes('user-stated'));

  const listJson = JSON.parse(run('node', ['answers-bank.mjs', '--bank', bankPath, '--list', '--json']));
  eq('resolved entry is answered now', listJson.answered.some((e) => e.id === usId && e.answer === 'No'), true);
  eq('resolved entry stayed sensitive', listJson.answered.find((e) => e.id === usId).sensitive, true);

  const discardOut = run('node', ['answers-bank.mjs', '--bank', bankPath, '--discard', usId]);
  ok('--discard removed the entry', discardOut !== null && discardOut.includes('discarded'));
  rmSync(dir, { recursive: true, force: true });

  // ── 10. --import-reports policy on a fixture report ────────────────────
  const { formatApplicationAnswersSection } =
    await import(pathToFileURL(join(ROOT, 'application-answers.mjs')).href);
  const dataRoot = process.env.CAREER_OPS_ROOT;
  const reportsDir = join(dataRoot, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(join(reportsDir, '900-fixture-bank-import.md'), `# Fixture
## Machine Summary
\n` + formatApplicationAnswersSection({
    state: 'filled',
    freeText: [
      { question: 'Why do you want to work at Fixture Co?', answer: 'Because of the platform work.' },
      { question: 'What is your salary expectation?', answer: '$4,000/mo' },
      { question: 'Which city do you live in?', answer: 'Buenos Aires' },
    ],
    selections: [],
    fieldValues: [],
    files: [],
  }));
  const importOut = run('node', ['answers-bank.mjs', '--import-reports', '--json']);
  ok('--import-reports ran', importOut !== null);
  if (importOut) {
    const stats = JSON.parse(importOut);
    eq('motivation answers are never imported', stats.skipped >= 1, true);
    eq('salary import lands as a pending suggestion', stats.pendingSuggested >= 1, true);
    eq('benign answers import as answers', stats.answeredImported >= 1, true);
    const imported = JSON.parse(run('node', ['answers-bank.mjs', '--lookup', '--question', 'What is your salary expectation?', '--json']));
    eq('imported salary is pending, not answered', imported.status, 'pending');
  }
  rmSync(join(reportsDir, '900-fixture-bank-import.md'), { force: true });
} catch (err) {
  fail(`suite crashed: ${err.message}`);
}

// No finish() here on purpose: only test-all.mjs may print the global summary.
// A discovered suite records pass/fail and returns.
