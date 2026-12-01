// lib/answers-bank.mjs — the one definition of what an answers-bank.md entry is.
//
// data/answers-bank.md is the cross-application answer store this fork's
// auto-apply work stands on: every question a form has ever asked, one
// deterministic answer the user gave (or read and accepted), reused on the next
// form instead of re-drafted. Before this file existed every form paid a full
// planner run, and the answers it produced were per-report at best
// (`## Application Answers` in the report) and ephemeral at worst (the
// extension's panel, discarded on close). The bank is the durable layer.
//
// Design contract, the parts that are load-bearing:
//
//   - DETERMINISM OVER FUZZ. A question matches by stable id — sha1 of the
//     normalized question text — or it does not match. No fuzzy matching, no
//     embedding similarity: a fuzzy hit that silently answers "Are you
//     authorized to work in the US?" with the answer to "Are you authorized
//     to work in Canada?" is worse than a miss, because a miss costs one
//     question to the user and a wrong answer costs an application. Misses
//     queue as pending entries the user resolves once; the next form never
//     asks again.
//
//     The one widening is RECORDED, not inferred: a spelling the bank has
//     already seen on a real form (`Also seen as:`) resolves to the entry that
//     recorded it. That is not a similarity threshold — it is the same fact,
//     observed twice, written down the first time.
//
//   - THE USER IS THE SOURCE OF TRUTH FOR WHAT THEY STATE. Provenance is part
//     of every entry: `user-stated <date>` (typed or accepted by the user)
//     outranks anything derived, and a derived write (report import, planner
//     draft) never clobbers a user-stated answer. Same rule as story-bank
//     provenance, for the same reason: numbers and claims launder themselves
//     into "facts" through confident repetition unless the write path refuses.
//
//   - SENSITIVE QUESTIONS ARE PREFILLED, NEVER SILENTLY TICKED. The bank keeps
//     its own sensitive classifier (work authorization, compensation, EEO,
//     legal). A sensitive answer may be banked and reused — it is the user's
//     own fact — but it always surfaces for review, in the extension panel and
//     later in the approval queue. The extension's SENSITIVE regex stays as a
//     second, blunter gate; this one is finer on purpose ("expect" alone does
//     not make a motivation question a salary question).
//
//   - MOTIVATION ANSWERS ARE COMPANY-SPECIFIC. "Why do you want to work at
//     Acme?" matches only itself, which is correct: banking it for Bumeran
//     would be a lie with good grammar. recordMisses() therefore never queues
//     motivation questions, and report import skips them.
//
//   - PURE MODULE, NO REPO IMPORTS. Imports only node:crypto, because
//     web/src/lib/apply/answers-bank.mjs is a byte-for-byte copy of this file
//     (the web bundle cannot import the repo root — see lib/dir-lock.mjs for
//     the same constraint) and web/tests/lib/answers-bank-parity.test.mjs
//     fails if the two drift. File I/O lives in the callers: the CLI
//     (answers-bank.mjs) and the web route own reads, writes and locking.
//
// File shape (templates/answers-bank.template.md documents it for humans):
//
//   ## Answered
//
//   ### [a1b2c3d4e5] Are you legally authorized to work in the United States?
//   - **Answer:** No
//   - **Detail:** Argentine citizen — US engagements via employer EOR/remote contract.
//   - **Category:** work_authorization
//   - **Sensitive:** yes
//   - **Auto-fill:** no
//   - **Provenance:** user-stated 2026-11-28
//   - **Updated:** 2026-11-28
//   - **Also seen as:** "Are you legally authorized to work in the US?" | ...
//   - **Seen in:** 3 forms · last 2026-12-04 · greenhouse form
//
//   ## Pending
//
//   ### [f6e5d4c3b2] What is your salary expectation?
//   - **Category:** compensation
//   - **Sensitive:** yes
//   - **Suggested draft:** ~$3,800 USD gross/month — open to discussing the total package
//   - **Suggested provenance:** derived config/profile.yml · 2026-11-28
//   - **First seen:** 2026-11-28 · greenhouse form · required
//
// Round-trip contract, same fixed-point property application-answers.mjs pins:
//   parse(format(x)) === parse(format(parse(format(x))))
// Byte-equality with hand-edited input is NOT claimed; every lossy path
// (unknown keys, prose without a field line, unknown ## sections) is reported
// in parse().unreadable instead of vanishing silently.

import { createHash } from 'crypto';

// ─────────────────────────────────────────────────────────── normalization

// Leading numbering and bullets: "12.", "3)", "1 -", "*", "•", "→" — forms and
// report exports decorate labels with all of them.
const LEADING_MARK_RE = /^[\s>]*(?:\d{1,3}\s*[.)\]:-]|[-*•▪◦‣>]+|\([a-z0-9]{1,3}\)|[a-z]\))\s*/i;

// Zero-width and BOM characters: some SPA forms render every label wrapped in
// U+200B (FullStack Connect does), which is invisible everywhere downstream.
// Stripped FIRST so a zero-width-only label normalizes to empty — the caller's
// "no label" path — instead of a garbage question that hashes to its own id.
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

// Punctuation that carries no question identity. Deliberately NOT stripped:
// `+`, `#`, `&` — "c++" and "c#" are different questions from "c".
const PUNCT_RE = /[¿?¡!.,;:()\[\]{}"'“”‘’«»*_|~^%@$€£§/\\-]+/g;

/**
 * Canonical form of a question. Two spellings of the same question must land
 * on the same string, and two different questions must not: lowercase, accents
 * folded (NFD), numbering/bullets/markdown stripped, punctuation dropped to
 * spaces, whitespace collapsed.
 *
 * @param {string} label
 * @returns {string}
 */
export function normalizeQuestion(label) {
  let text = String(label ?? '')
    .replace(/\r\n?/g, ' ')
    .replace(ZERO_WIDTH_RE, ' ')
    .replace(/[*_`]+/g, ' ');
  // Numbering can stack ("* 1. Name"): strip twice, no more — a third pass
  // starts eating real words like "A History of ...".
  for (let i = 0; i < 2; i += 1) text = text.replace(LEADING_MARK_RE, '');
  text = text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(PUNCT_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

/** Stable id for a question spelling: sha1 of the canonical key, 10 hex. */
export function questionId(label) {
  return createHash('sha1').update(canonicalKey(label)).digest('hex').slice(0, 10);
}

// ─────────────────────────────────────────────────── canonical aliases
//
// A FIXED, CODE-REVIEWED table — not fuzzy matching. An alias maps every
// spelling of a question onto one stable key, so "Email" and "Email address"
// are the same bank entry and the user answers a fact once no matter how the
// form words it. What this deliberately is not: a similarity threshold, which
// is how "Are you authorized to work in Canada?" quietly inherits the answer
// to the US question. Every pattern is anchored to the full normalized string
// and jurisdiction words are part of the pattern, so a miss stays a miss.
// Adding an alias is a one-line diff a human reviews.
export const CANONICAL_ALIASES = Object.freeze([
  { key: 'identity.full-name', re: /^(what s|what is)? ?(may i (ask|know) )?(your |the )?(full |complete |legal )?name\??$/ },
  { key: 'identity.first-name', re: /^(your )?(first|given) name\??$/ },
  { key: 'identity.last-name', re: /^(your )?(last|sur)name\??$/ },
  { key: 'contact.email', re: /^(your )?e ?mail( address)?\??$|^email( address)?\??$/ },
  { key: 'contact.phone', re: /^(your )?(phone|mobile|cell|telephone)( number)?\??$|^(your )?contact number\??$/ },
  { key: 'contact.linkedin', re: /^(your )?linkedin( profile| profile url| url| page)?\??$/ },
  { key: 'contact.github', re: /^(your )?git(hub|lab)( profile| profile url| url| account)?\??$/ },
  { key: 'contact.portfolio', re: /^(your )?(portfolio|personal (website|site)|website|blog)( url)?\??$/ },
  { key: 'location.home', re: /^(your |current )?(location|city)\??$|^where (do|are) you (live|based|located)\??$|^(your )?location \(city\)\??$/ },
  { key: 'availability.start-date', re: /^(what is )?(your )?(earliest )?start date\??$|^when can you (start|begin)\??$|^how soon can you start\??$/ },
  { key: 'availability.notice-period', re: /^(your )?notice period\??$/ },
  { key: 'languages.english-level', re: /^(your )?english (level|proficiency)\??$|^how would you rate your english\??$|^(english|spanish) level\??$|^rate your (english|spanish)\??$/ },
  { key: 'availability.work-mode', re: /^(preferred|desired) work (mode|arrangement|setting|environment)\??$|^work (from home|remote) preference\??$|^what is your (preferred|desired) work (mode|arrangement|setting)\??$/ },
  // Jurisdiction-bound on purpose: the Canada and UK spellings of the same
  // question are DIFFERENT entries with different answers. The two visa
  // patterns allow a long legal tail ("...for employment visa status (e.g.,
  // H-1B)") because that is how Greenhouse actually words them; the head is
  // what pins jurisdiction and intent.
  { key: 'work-authorization.us', re: /^(are|is) (you|the candidate|the applicant) (legally )?(authorized|eligible) to work (in|for) (the )?(us|usa|u s a|united states)( (for any employer|without sponsorship))?\??$|^are you (legally )?authorized to work (in|for) (the )?(us|usa|u s a|united states)\??$|^do you have (a )?(legal )?(authorization|work authorization|right to work) (to work )?(in|for) (the )?(us|usa|u s a|united states)\??$/ },
  { key: 'work-authorization.us-sponsorship', re: /^(will|do) (you|the candidate) (now |or in the future )*(require|need) .{0,60}\bsponsorship\b/ },
  { key: 'compensation.expectation', re: /^what is your (expected|desired) salary\??$|^(your )?(salary|compensation) expectation(s)?\??$|^(expected|desired) salary\??$|^(salary )?requirements?\??$|^what (salary|compensation) are you (looking for|expecting)\??$/ },
  { key: 'eeo.gender', re: /^what is your gender\??$|^(your )?gender\??$|^(do you )?identify as\??$|^gender identity\??$/ },
  { key: 'eeo.disability', re: /^do you (identify as|have) a (person with a )?disability\??$|^(any )?disabilit(y|ies)\??$|^(are you a )?person with a disability\??$/ },
  { key: 'eeo.veteran', re: /^(are you a )?(protected )?veteran\??$|^veteran status\??$|^(are you a )?protected veteran\??$/ },
  // NOTE before adding an alias: an alias changes the id of every question it
  // matches. A question already banked under its raw text would be orphaned
  // (its entry keeps the old id; the new spelling computes the alias id and
  // misses). Check the bank (`node answers-bank.mjs --list --json`) does not
  // already carry a matching question, or migrate it in the same change.
  { key: 'availability.relocate', re: /^(are you )?(willing|open) to (relocat|mov)e( .*)?\??$|^would you (relocat|mov)e( .*)?\??$|^(are you )?open to relocation\??$|^relocat(e|ion) (willingness|preference)\??$/ },
]);

/**
 * The identity key of a question: a canonical alias bucket when one matches,
 * the normalized text otherwise.
 *
 * @param {string} label
 * @returns {string}
 */
export function canonicalKey(label) {
  const norm = normalizeQuestion(label);
  for (const { key, re } of CANONICAL_ALIASES) {
    if (re.test(norm)) return `alias:${key}`;
  }
  return norm;
}

// ──────────────────────────────────────────────────────── classification

export const CATEGORIES = Object.freeze([
  'work_authorization',
  'compensation',
  'eeo',
  'availability',
  'identity',
  'contact',
  'location',
  'languages',
  'motivation',
  'other',
]);

// Order matters: the specific categories are tested before the broad ones, and
// "expected salary" must classify as compensation before the word "expect"
// could pull it anywhere else. Kept TIGHTER than the extension's SENSITIVE
// regex on purpose (documented in the module header): bare "expect" is a
// motivation-question false positive this classifier does not share.
const CLASSIFIERS = [
  ['work_authorization', /visa|sponsor|work\s*autho|authoriz|right to work|work permit|citizen(ship)?\b|resid(e|ency|ent)\b|employment eligib|eligib(le|ility) to work/],
  ['compensation', /salary|compensation|pay ?(rate|range|expectation)|expected pay|expect(ed|ation) (pay|salary|comp)|\bwage|remunerat|\bgross\b|ctc\b/],
  ['eeo', /\bgender\b|\bsex\b|ethnic|race\b|veteran|disabilit|diversity|date of birth|birth ?date|\bssn\b|social security|marital|religio|national origin|hispanic|latino|decline to self|self.?identif/],
  ['availability', /notice period|earliest start|start date|when (can|are) you (start|available)|available to (start|begin)|availability|how soon/],
  ['identity', /(^|\s)((your|full|preferred|first|last|given|middle|legal) )?name\b|surname/],
  ['contact', /e-?mail|\bphone|mobile|telephone|linkedin|github|portfolio|website|contact|reach you/],
  ['location', /\bcity\b|location|where (do|are|is) you|based|country of residence|address|time zone|timezone/],
  ['languages', /english level|spanish level|language proficiency|proficien\w* in|level of (english|spanish)|rate your (english|spanish)|\bspeaks?\b.*\benglish\b/],
  ['motivation', /why (do|are|would|should) you|cover letter|motivat|interested in (this|the|joining)|what attracts|why (us|this company|them)|tell us about yourself|describe yourself|introduce yourself|what makes you (a |the )?(great |good )?(fit|candidate)|what do you (expect|want|look for) (from|in)\b/],
];

const SENSITIVE_CATEGORIES = new Set(['work_authorization', 'compensation', 'eeo']);

/**
 * @param {string} label
 * @returns {{category: string, sensitive: boolean}}
 */
export function classifyQuestion(label) {
  const norm = normalizeQuestion(label);
  for (const [category, re] of CLASSIFIERS) {
    if (re.test(norm)) return { category, sensitive: SENSITIVE_CATEGORIES.has(category) };
  }
  return { category: 'other', sensitive: false };
}

// ─────────────────────────────────────────────────────────────── parse

export const ANSWERS_BANK_FILE = 'data/answers-bank.md';
const ANSWERED_HEADING = '## Answered';
const PENDING_HEADING = '## Pending';

const ENTRY_HEADING_RE = /^### (?:\[([0-9a-f]{10})\]\s*)?(.+?)\s*$/;
const FIELD_RE = /^ {0,3}- \*\*([^*]+?):\*\* ?(.*)$/;
const CONTINUATION_RE = /^ {2,}\S/;

// Keys each section accepts; anything else is reported, not kept.
const ANSWERED_KEYS = new Set([
  'Answer', 'Detail', 'Category', 'Sensitive', 'Auto-fill',
  'Provenance', 'Updated', 'Also seen as', 'Seen in',
]);
const PENDING_KEYS = new Set([
  'Category', 'Sensitive', 'Detail', 'Suggested draft', 'Suggested provenance', 'First seen',
]);
// Values that may span multiple indented lines.
const MULTILINE_KEYS = new Set(['Answer', 'Detail', 'Suggested draft']);

const bool = (v) => /^yes|true$/i.test(String(v ?? '').trim());
const inline = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

function splitVariants(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const quoted = [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1].trim()).filter(Boolean);
  if (quoted.length) return quoted;
  return [inline(text)].filter(Boolean);
}

function parseSeen(raw) {
  const text = inline(raw);
  if (!text) return undefined;
  const countHit = /^(\d+)\s*forms?\b/i.exec(text);
  const lastHit = /last\s+(\d{4}-\d{2}-\d{2})/i.exec(text);
  const where = text.split('·').map((p) => p.trim()).find((p) => p && !/^(\d+)\s*forms?$/i.test(p) && !/^last\s+\d{4}-\d{2}-\d{2}$/i.test(p));
  return {
    count: countHit ? Number(countHit[1]) : 1,
    last: lastHit ? lastHit[1] : undefined,
    where: where || undefined,
  };
}

/**
 * Parse an answers-bank.md document.
 *
 * @param {string} content
 * @returns {{answered: object[], pending: object[], unreadable: string[]}}
 *          `unreadable` names every dropped piece (an unknown section, an
 *          unknown key, a stray line) so a hand edit that wandered off-format
 *          is visible instead of vanishing on the next machine write.
 */
export function parseAnswersBank(content) {
  const text = String(content ?? '').replace(/\r\n/g, '\n');
  const answered = [];
  const pending = [];
  const unreadable = [];

  let section = null; // 'answered' | 'pending' | '## <other>'
  let entry = null;
  let kind = null; // 'answered' | 'pending'
  let lastKey = null;

  const closeEntry = () => {
    if (!entry) return;
    const list = kind === 'pending' ? pending : answered;
    list.push(entry);
    entry = null;
    lastKey = null;
  };

  for (const line of text.split('\n')) {
    if (/^##\s/.test(line)) {
      closeEntry();
      const heading = line.trim();
      if (heading === ANSWERED_HEADING) { section = 'answered'; kind = 'answered'; }
      else if (heading === PENDING_HEADING) { section = 'pending'; kind = 'pending'; }
      else {
        closeEntry();
        if (section) unreadable.push(`unknown section: ${heading}`);
        section = null;
        kind = null;
      }
      continue;
    }

    const headingHit = /^###\s/.test(line) ? ENTRY_HEADING_RE.exec(line) : null;
    if (headingHit) {
      closeEntry();
      if (!kind) { unreadable.push(`entry outside a section: ${inline(line)}`); continue; }
      const id = headingHit[1] || questionId(headingHit[2]);
      const question = inline(headingHit[2]);
      if (!question) { unreadable.push('entry with no question text'); continue; }
      entry = kind === 'pending'
        ? { id, question, category: 'other', sensitive: false }
        : { id, question, answer: '', category: 'other', sensitive: false, autoFill: false, provenance: '', updated: '' };
      continue;
    }

    const fieldHit = FIELD_RE.exec(line);
    if (fieldHit && entry) {
      const key = inline(fieldHit[1]);
      const value = fieldHit[2];
      const known = kind === 'pending' ? PENDING_KEYS : ANSWERED_KEYS;
      if (!known.has(key)) { unreadable.push(`unknown key in "${entry.question}": ${key}`); lastKey = null; continue; }
      if (key === 'Category') entry.category = CATEGORIES.includes(value.trim()) ? value.trim() : 'other';
      else if (key === 'Sensitive') entry.sensitive = bool(value);
      else if (key === 'Auto-fill') entry.autoFill = bool(value);
      else if (key === 'Answer') entry.answer = value.replace(/\s+$/, '');
      else if (key === 'Detail') entry.detail = value.replace(/\s+$/, '');
      else if (key === 'Provenance') entry.provenance = inline(value);
      else if (key === 'Updated') entry.updated = inline(value);
      else if (key === 'Also seen as') entry.variants = splitVariants(value);
      else if (key === 'Seen in') entry.seen = parseSeen(value);
      else if (key === 'Suggested draft') entry.suggested = value.replace(/\s+$/, '');
      else if (key === 'Suggested provenance') entry.suggestedProvenance = inline(value);
      else if (key === 'First seen') entry.firstSeen = parseFirstSeen(value);
      lastKey = MULTILINE_KEYS.has(key) ? key : null;
      continue;
    }

    if (entry && lastKey && CONTINUATION_RE.test(line)) {
      const chunk = line.replace(/^ {2,}/, '').replace(/\s+$/, '');
      entry[lastKey === 'Suggested draft' ? 'suggested' : lastKey.toLowerCase()] += `${entry[lastKey === 'Suggested draft' ? 'suggested' : lastKey.toLowerCase()] ? '\n' : ''}${chunk}`;
      continue;
    }

    if (line.trim() && !/^<!--/.test(line.trim()) && !/^#\s/.test(line)) {
      if (entry) unreadable.push(`stray line in "${entry.question}": ${inline(line).slice(0, 60)}`);
      else if (section) unreadable.push(`stray line outside any entry: ${inline(line).slice(0, 60)}`);
    }
  }
  closeEntry();

  // A pending entry never grows an `answer` key; a parser slip that produced
  // one is refused loudly rather than half-moved by a later serializer.
  for (const p of pending) delete p.autoFill;

  return { answered, pending, unreadable };
}

function parseFirstSeen(raw) {
  const text = inline(raw);
  const dateHit = /(\d{4}-\d{2}-\d{2})/.exec(text);
  return {
    date: dateHit ? dateHit[1] : '',
    where: text.split('·').map((p) => p.trim()).find((p) => p && !/^\d{4}-\d{2}-\d{2}$/.test(p) && !/^required$/i.test(p)) || '',
    required: /required/i.test(text),
  };
}

// ──────────────────────────────────────────────────────────── serialize

function escAnswer(value) {
  return String(value ?? '').split('\n').map((l, i) => (i === 0 ? l : `  ${l}`)).join('\n').replace(/\s+$/, '');
}

function renderEntry(entry, kind) {
  const lines = [`### [${entry.id}] ${entry.question}`];
  if (kind === 'answered') {
    lines.push(`- **Answer:** ${escAnswer(entry.answer)}`);
    if (entry.detail) lines.push(`- **Detail:** ${escAnswer(entry.detail)}`);
  }
  lines.push(`- **Category:** ${entry.category}`);
  lines.push(`- **Sensitive:** ${entry.sensitive ? 'yes' : 'no'}`);
  if (kind === 'answered') {
    lines.push(`- **Auto-fill:** ${entry.autoFill ? 'yes' : 'no'}`);
    lines.push(`- **Provenance:** ${entry.provenance || 'not recorded'}`);
    lines.push(`- **Updated:** ${entry.updated || 'not recorded'}`);
    if (entry.variants?.length) {
      lines.push(`- **Also seen as:** ${entry.variants.map((v) => `"${v.replace(/"/g, '')}"`).join(' | ')}`);
    }
    if (entry.seen) {
      const parts = [`${entry.seen.count || 1} form${(entry.seen.count || 1) === 1 ? '' : 's'}`];
      if (entry.seen.last) parts.push(`last ${entry.seen.last}`);
      if (entry.seen.where) parts.push(entry.seen.where);
      lines.push(`- **Seen in:** ${parts.join(' · ')}`);
    }
  } else {
    if (entry.suggested) lines.push(`- **Suggested draft:** ${escAnswer(entry.suggested)}`);
    if (entry.detail) lines.push(`- **Detail:** ${escAnswer(entry.detail)}`);
    if (entry.suggestedProvenance) lines.push(`- **Suggested provenance:** ${entry.suggestedProvenance}`);
    if (entry.firstSeen && (entry.firstSeen.date || entry.firstSeen.where)) {
      const parts = [entry.firstSeen.date, entry.firstSeen.where, entry.firstSeen.required ? 'required' : ''].filter(Boolean);
      lines.push(`- **First seen:** ${parts.join(' · ')}`);
    }
  }
  return lines.join('\n');
}

const BANK_HEADER = `<!--
  data/answers-bank.md — user layer. The cross-application answer store:
  questions a form asked once, answered by you, reused forever. Written by
  answers-bank.mjs and the web app; hand edits are valid (the writer is
  idempotent, and ids in the headings are derived from the question text).
  Format documented in templates/answers-bank.template.md.
  Pending entries wait for YOUR answer: \`node answers-bank.mjs --pending\`,
  then --accept <id> / --resolve <id> --answer "...".
-->
`;

/**
 * Render a parsed bank back to markdown. Canonical output: stable order,
  stable keys, no optional keys when empty.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @returns {string}
 */
export function formatAnswersBank(bank) {
  const parts = [BANK_HEADER];
  if (bank.answered.length) {
    parts.push(`${ANSWERED_HEADING}\n`);
    parts.push(bank.answered.map((e) => renderEntry(e, 'answered')).join('\n\n'));
    parts.push('');
  }
  if (bank.pending.length) {
    parts.push(`${PENDING_HEADING}\n`);
    parts.push(bank.pending.map((e) => renderEntry(e, 'pending')).join('\n\n'));
    parts.push('');
  }
  return `${parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

// ─────────────────────────────────────────────────────────── lookups

/**
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} label
 * @returns {{status: 'answered'|'pending'|'miss', entry?: object}}
 */
export function lookupQuestion(bank, label) {
  const id = questionId(label);
  const answered = (bank.answered || []).find((e) => e.id === id);
  if (answered) return { status: 'answered', entry: answered };
  const pending = (bank.pending || []).find((e) => e.id === id);
  if (pending) return { status: 'pending', entry: pending };

  // A spelling the bank has already recorded resolves to the entry that
  // recorded it. addVariant() has always written these, but nothing read them
  // back — so the second wording of a question paid a full planner run while
  // its answer sat in the file one line below `Also seen as`.
  //
  // Compared on the normalized text, not the raw string: a variant is stored
  // exactly as the page rendered it ("Please indicate your nationality:*"),
  // while the next form asks it without the asterisk. `answered` is searched
  // before `pending` so a spelling seen in both keeps the stronger status.
  const norm = normalizeQuestion(label);
  if (norm) {
    for (const [status, list] of [['answered', bank.answered], ['pending', bank.pending]]) {
      const hit = (list || []).find((e) =>
        (e.variants || []).some((v) => normalizeQuestion(v) === norm));
      if (hit) return { status, entry: hit };
    }
  }
  return { status: 'miss' };
}

/**
 * Split a form's fields into banked answers and the residual the planner must
 * draft. The merge contract the extension route (and later the orchestrator)
 * relies on:
 *
 *   - banked       → answered, auto-fill yes, NOT sensitive → needs_confirmation:false
 *                   (the panel pre-ticks it; the user can still untick)
 *   - prefillReview→ answered but sensitive (or auto-fill no) → the value rides
 *                   along with needs_confirmation:true so the panel shows it
 *                   and the user ticks it themselves, every time
 *   - planner      → miss or pending → drafted by the model as today
 *
 * Unlabeled fields (no question text) always go to the planner: there is no
 * question to bank.
 *
 * @param {Array<{id: string, type: string, label: string, required?: boolean}>} fields
 * @param {{answered: object[], pending: object[]}} bank
 * @returns {{plannerFields: Array<{id: string, type: string, label: string, required?: boolean}>, answers: Record<string, {value: string, needs_confirmation: boolean, from_bank?: boolean}>, stats: {banked: number, prefillReview: number, planner: number}}}
 */
export function planWithBank(fields, bank) {
  const plannerFields = [];
  const answers = {};
  const stats = { banked: 0, prefillReview: 0, planner: 0 };

  // A banked question that matches MULTIPLE fields is ambiguous: either one
  // fact asked twice, or a structured widget split into parts — the MUI phone
  // renders country code / area / number as several fields all labeled
  // "Phone", and the first run filled all four with the full phone string.
  // The ONE deterministic split we can make: when the shared label is a phone
  // and the bank holds the full number, cut it on its separators and hand
  // each part to its box in order — or, when there is one MORE box than parts,
  // the first box carries the whole number and the parts follow (that shape
  // is the widget's hidden master input, and the live form validated it).
  // Anything else routes to the planner.
  const splitPhoneParts = (value, count) => {
    const parts = String(value ?? '').trim().split(/[\s()+]+/).filter(Boolean);
    if (parts.length === count) return parts;
    if (parts.length + 1 === count) return [String(value ?? '').trim(), ...parts];
    return null;
  };
  // id -> every field that resolved to it (ALL of them, including the first —
  // a collision list that misses its own first member splits one box short).
  const byId = new Map();
  for (const field of fields) {
    const label = String(field?.label ?? '').trim();
    if (!label) continue;
    const hit = lookupQuestion(bank, label);
    if (hit.status === 'answered' && hit.entry.answer && hit.entry.answer !== 'Not recorded') {
      const id = questionId(label);
      const rec = byId.get(id) ?? { fields: [], entry: hit.entry };
      rec.fields.push(field);
      byId.set(id, rec);
    }
  }
  const ambiguous = new Map();
  for (const [id, rec] of byId) if (rec.fields.length > 1) ambiguous.set(id, rec);

  for (const field of fields) {
    const label = String(field?.label ?? '').trim();
    if (!label) { plannerFields.push(field); stats.planner += 1; continue; }

    const id = questionId(label);
    const collision = ambiguous.get(id);
    if (collision && collision.fields.length >= 1) {
      // Phone parts: deterministic split of the banked number across the
      // colliding boxes (country code / area / local), in form order.
      if (/phone|tel(e|efono)?|mobile|celular/i.test(label) && collision.entry.category === 'contact') {
        const parts = splitPhoneParts(collision.entry.answer, collision.fields.length);
        if (parts) {
          const mine = collision.fields.findIndex((f) => f.id === field.id);
          if (mine >= 0 && parts[mine] !== undefined) {
            answers[field.id] = { value: parts[mine], needs_confirmation: false, from_bank: true };
            stats.banked += 1;
            continue;
          }
        }
      }
      plannerFields.push(field);
      stats.planner += 1;
      continue;
    }

    const hit = lookupQuestion(bank, label);
    if (hit.status === 'answered' && hit.entry.answer && hit.entry.answer !== 'Not recorded') {
      if (hit.entry.autoFill && !hit.entry.sensitive) {
        answers[field.id] = { value: hit.entry.answer, needs_confirmation: false, from_bank: true };
        stats.banked += 1;
        continue;
      }
      answers[field.id] = { value: hit.entry.answer, needs_confirmation: true, from_bank: true };
      stats.prefillReview += 1;
      continue;
    }
    plannerFields.push(field);
    stats.planner += 1;
  }
  return { plannerFields, answers, stats };
}

// ──────────────────────────────────────────────────────── mutations

function today(date) {
  return inline(date) || new Date().toISOString().slice(0, 10);
}

function addVariant(entry, label) {
  const raw = inline(label);
  if (!raw || raw === entry.question) return;
  entry.variants = entry.variants || [];
  if (entry.variants.includes(raw)) return;
  entry.variants.push(raw);
  if (entry.variants.length > 6) entry.variants.shift(); // FIFO: keep the recent spellings
}

function markSeen(entry, { where, date }) {
  if (!entry) return;
  const iso = today(date);
  if (!entry.seen || entry.seen.count < 1) {
    entry.seen = { count: 1, last: iso, where: inline(where) || undefined };
    return;
  }
  entry.seen.count += 1;
  entry.seen.last = iso;
  if (inline(where)) entry.seen.where = inline(where);
}

/**
 * Add or update an ANSWERED entry. A user-stated write may overwrite a
 * derived answer; a derived write never overwrites a user-stated one (it only
 * adds the spelling to `Also seen as`). Answering a pending entry resolves it.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} label question as asked
 * @param {{answer: string, detail?: string, autoFill?: boolean, provenance: string, date?: string, category?: string, sensitive?: boolean}} opts
 * @returns {{entry: object, outcome: 'created'|'updated'|'resolved-from-pending'|'kept-user-stated'}}
 */
export function upsertAnswer(bank, label, opts) {
  const id = questionId(label);
  const cls = classifyQuestion(label);
  const iso = today(opts.date);
  const userStated = /user-(stated|accepted)/.test(String(opts.provenance || ''));

  let entry = (bank.answered || []).find((e) => e.id === id);

  if (entry) {
    if (!userStated && /user-(stated|accepted)/.test(String(entry.provenance || ''))) {
      addVariant(entry, label);
      markSeen(entry, opts);
      return { entry, outcome: 'kept-user-stated' };
    }
    entry.answer = opts.answer;
    if (opts.detail !== undefined) entry.detail = opts.detail;
    else if (userStated) delete entry.detail;
    if (opts.autoFill !== undefined) entry.autoFill = Boolean(opts.autoFill);
    entry.provenance = opts.provenance;
    entry.updated = iso;
    addVariant(entry, label);
    markSeen(entry, opts);
    return { entry, outcome: 'updated' };
  }

  const pendingIdx = (bank.pending || []).findIndex((e) => e.id === id);
  if (pendingIdx >= 0) {
    const [moved] = bank.pending.splice(pendingIdx, 1);
    entry = {
      ...moved,
      answer: opts.answer,
      detail: opts.detail,
      sensitive: opts.sensitive !== undefined ? Boolean(opts.sensitive) : moved.sensitive,
      autoFill: opts.autoFill !== undefined ? Boolean(opts.autoFill) : false,
      provenance: opts.provenance,
      updated: iso,
    };
    delete entry.suggested;
    delete entry.suggestedProvenance;
    delete entry.firstSeen;
    bank.answered.push(entry);
    markSeen(entry, opts);
    return { entry, outcome: 'resolved-from-pending' };
  }

  entry = {
    id,
    question: inline(label) || '(unlabeled question)',
    answer: opts.answer,
    detail: opts.detail,
    category: opts.category || cls.category,
    sensitive: opts.sensitive !== undefined ? Boolean(opts.sensitive) : cls.sensitive,
    autoFill: opts.autoFill !== undefined ? Boolean(opts.autoFill) : false,
    provenance: opts.provenance,
    updated: iso,
  };
  bank.answered.push(entry);
  return { entry, outcome: 'created' };
}

/**
 * Record questions the bank could not answer as pending entries. The queue the
 * user reads once and never sees again:
 *
 *   - a sensitive miss is ALWAYS recorded (required or not) — those are the
 *     questions only the candidate may answer;
 *   - a required benign miss is recorded with the planner's draft as a
 *     suggestion when one exists (accept-or-edit, never auto);
 *   - motivation questions are never recorded (company-specific: banking one
 *     would replay an answer written for a different employer);
 *   - optional benign misses are not recorded — the planner re-drafts them
 *     per form, which is correct because they are unforced.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {Array<{id: string, label: string, required?: boolean, type?: string}>} fields
 * @param {Record<string, string>} drafts planner answers by field id (may be empty)
 * @param {{where?: string, date?: string}} context
 * @returns {{added: object[], updated: object[]}} pending entries touched
 */
export function recordMisses(bank, fields, drafts, context) {
  const added = [];
  const updated = [];
  const iso = today(context?.date);

  for (const field of fields) {
    const label = inline(field?.label);
    if (!label || field?.type === 'file') continue;

    const hit = lookupQuestion(bank, label);
    if (hit.status === 'answered') { markSeen(hit.entry, context); continue; }

    const cls = classifyQuestion(label);
    const required = field?.required === true;

    if (hit.status === 'pending') {
      markSeen(hit.entry, context);
      updated.push(hit.entry);
      continue;
    }

    if (cls.category === 'motivation') continue;
    if (!cls.sensitive && !required) continue;

    const draft = drafts?.[field.id] ? String(drafts[field.id]).trim() : '';
    const entry = {
      id: questionId(label),
      question: label,
      category: cls.category,
      sensitive: cls.sensitive,
      ...(draft && !cls.sensitive
        ? { suggested: draft, suggestedProvenance: `planner-drafted ${iso}` }
        : {}),
      firstSeen: { date: iso, where: inline(context?.where) || '', required },
    };
    bank.pending.push(entry);
    added.push(entry);
  }
  return { added, updated };
}

/**
 * Attach (or replace) a suggested draft on a pending entry. Suggestions are
 * drafts for the user to accept or edit — never auto-applied answers.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} id
 * @param {{text: string, provenance?: string, date?: string}} opts
 */
export function suggestPending(bank, id, opts) {
  const entry = (bank.pending || []).find((e) => e.id === id);
  if (!entry) return null;
  entry.suggested = String(opts.text ?? '');
  entry.suggestedProvenance = inline(opts.provenance) || `suggested ${today(opts.date)}`;
  return entry;
}

/**
 * Accept a pending entry: the suggested draft (or an explicit answer) becomes
 * the banked answer, recorded as user-stated — acceptance IS the user stating
 * it. Sensitive stays sensitive: accepting does not flip auto-fill.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} id
 * @param {{answer?: string, autoFill?: boolean, date?: string}} opts
 */
export function acceptPending(bank, id, opts) {
  const idx = (bank.pending || []).findIndex((e) => e.id === id);
  if (idx < 0) return null;
  const iso = today(opts?.date);
  const [entry] = bank.pending.splice(idx, 1);
  const answer = opts?.answer !== undefined ? opts.answer : entry.suggested;
  if (answer === undefined || String(answer).trim() === '') return null;

  const moved = {
    id: entry.id,
    question: entry.question,
    answer: String(answer).trim(),
    // The nuance the suggestion carried survives acceptance: it is what the
    // approval queue shows beside the answer.
    detail: opts?.detail !== undefined ? opts.detail : entry.detail,
    category: entry.category,
    sensitive: entry.sensitive,
    autoFill: opts?.autoFill !== undefined ? Boolean(opts.autoFill) : false,
    provenance: `user-accepted ${iso}`,
    updated: iso,
  };
  bank.answered.push(moved);
  return moved;
}

/**
 * Resolve a pending entry with the user's own answer, bypassing any
 * suggestion. This is the "the user typed it" path.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} id
 * @param {{answer: string, detail?: string, autoFill?: boolean, date?: string}} opts
 */
export function resolvePending(bank, id, opts) {
  const idx = (bank.pending || []).findIndex((e) => e.id === id);
  if (idx < 0) return null;
  const iso = today(opts?.date);
  const [entry] = bank.pending.splice(idx, 1);
  const moved = {
    id: entry.id,
    question: entry.question,
    answer: String(opts.answer).trim(),
    detail: opts.detail,
    category: entry.category,
    sensitive: entry.sensitive,
    autoFill: opts?.autoFill !== undefined ? Boolean(opts.autoFill) : false,
    provenance: `user-stated ${iso}`,
    updated: iso,
  };
  bank.answered.push(moved);
  return moved;
}

/**
 * Remove an entry the user does not want tracked (junk question, retired
 * answer). Returns the removed entry or null.
 *
 * @param {{answered: object[], pending: object[]}} bank
 * @param {string} id
 */
export function discardEntry(bank, id) {
  for (const key of ['answered', 'pending']) {
    const idx = (bank[key] || []).findIndex((e) => e.id === id);
    if (idx >= 0) return bank[key].splice(idx, 1)[0];
  }
  return null;
}
