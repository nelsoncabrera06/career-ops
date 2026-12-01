// lib/field-slots.mjs — the classification layer that lets an answer the user
// gave once be found again no matter how the next ATS words the question.
//
// WHY THIS EXISTS. The bank matches a question by stable id — sha1 of the
// normalized text — plus a short table of canonical aliases. That is the right
// default (see the DETERMINISM OVER FUZZ contract in lib/answers-bank.mjs), but
// it means "Email address", "E-mail" and "Please indicate your email:*" are
// three different questions, and only the spellings someone happened to record
// resolve. In practice that sent almost every form to the planner: 1-3 minutes
// of model time to type a name that sits in config/profile.yml.
//
// WHAT THIS IS NOT. It is not a similarity threshold, and it does not touch
// questionId(). Adding patterns to CANONICAL_ALIASES would change the id of
// every question it matches and orphan the entries already banked under their
// raw text — the hazard that table documents in a comment. SLOT_ALIASES is a
// SEPARATE table with its own job: it classifies a question into a slot
// ("which fact is this asking for?") and never participates in computing an id.
// A slot is a label, not a key. Nothing is orphaned by adding to it.
//
// THE ASYMMETRY THAT MAKES THIS SAFE. Two different mistakes, two different
// severities:
//
//   - Getting the QUESTION wrong is catastrophic. A form asks "Are you
//     authorized to work in the United States?" and we answer with the value
//     recorded for "…in the country where you are applying?" — that is a false
//     statement on an application. So slot patterns are anchored, jurisdiction
//     is part of the slot name, and a miss stays a miss.
//   - Getting the OPTION LABEL wrong is cosmetic. We already know the answer is
//     "Yes"; the only question is whether this dropdown spells it "Yes", "True"
//     or "I am authorized". matchOption() is therefore allowed to be fuzzy —
//     it is choosing a spelling for a fact, not deciding the fact.
//
// ONE SLOT, TWO ANSWERS = NO ANSWER. If the bank holds two different answers for
// one slot (two salary entries in different currencies, two English-level
// spellings), resolveSlot() returns null and the field goes to the planner.
// Guessing between them is the failure this whole layer exists to avoid.
//
// PURE MODULE, NO REPO IMPORTS beyond its sibling, because
// web/src/lib/apply/field-slots.mjs is a byte-for-byte copy of this file (same
// constraint as answers-bank.mjs — web/next.config.mjs pins the Turbopack root
// to web/, so the bundle cannot reach the repo root). The relative import
// `./answers-bank.mjs` resolves in both locations because the copy lives in the
// same directory as the copy of the bank engine.

import { normalizeQuestion, questionId, planWithBank } from './answers-bank.mjs';

// ─────────────────────────────────────────────────────────── the slot table
//
// Every pattern runs against normalizeQuestion() output: lowercased, accents
// and punctuation flattened to spaces ("e-mail" → "e mail", "H-1B" → "h 1b",
// "?" removed). Patterns are anchored where the whole question is known, and
// deliberately left open where real forms append a parenthetical tail.
//
// ORDER IS LOAD-BEARING, most specific first — same rule as CLASSIFIERS in the
// bank engine. "what city are you located in" must be tested before the looser
// "where are you located", and "salary in usd" before the generic salary.

export const SLOT_ALIASES = Object.freeze([
  // ── identity ──────────────────────────────────────────────────────────────
  // "How would you like to be called (First and Last name)?" is a preferred
  // name, not a legal one — but the profile holds no separate preferred name,
  // and answering it with the full name is what the user did by hand.
  { slot: 'identity.full-name', category: 'identity', sensitive: false,
    re: /^(what s |what is )?(your |the )?(full |complete |legal |preferred )?name$|^how would you like to be called\b/ },
  { slot: 'identity.first-name', category: 'identity', sensitive: false,
    re: /^(your )?(first|given) ?name$/ },
  { slot: 'identity.last-name', category: 'identity', sensitive: false,
    re: /^(your )?(last|sur|family) ?name$/ },
  // Nationality is a legal-status question on many forms (Gulf, EU) and a
  // demographic one on others. The bank's own classifier files it as `other`,
  // and the profile carries it, so it is projected rather than left to a
  // planner run. Flip the bank entry to Sensitive if you want it reviewed.
  { slot: 'identity.nationality', category: 'identity', sensitive: false,
    re: /^(please )?(indicate|state|enter|provide) (your )?nationality$|^(your )?nationality$/ },

  // ── contact ───────────────────────────────────────────────────────────────
  { slot: 'contact.email', category: 'contact', sensitive: false,
    re: /^(what s |what is |please )?(indicate |provide |enter |confirm )?(your )?e ?mail( address)?$/ },
  // "phone country code" must not fall into `contact.phone` — it is a different
  // box and the wrong value breaks a masked widget.
  { slot: 'contact.phone', category: 'contact', sensitive: false,
    re: /^(what s |what is |please )?(indicate |provide |enter |confirm )?(your )?(phone|mobile|cell|telephone|contact)( (phone )?number)?$|^(mobile|cell) phone$/ },
  { slot: 'contact.linkedin', category: 'contact', sensitive: false,
    re: /^(your )?linkedin( profile| profile url| url| page)?$/ },
  { slot: 'contact.github', category: 'contact', sensitive: false,
    re: /^(your )?git(hub|lab)( profile| profile url| url| account)?$/ },
  // PERSONAL social accounts are never filled, required or not: they are not
  // professional material, and a form asking for one is collecting a profile it
  // has no business completing on the candidate's behalf. `never` means the
  // field is dropped entirely — not answered, not sent to the planner — so no
  // model can invent a handle. LinkedIn and GitHub above are professional and
  // stay.
  { slot: 'contact.personal-social', category: 'contact', sensitive: false, never: true,
    re: /^(your )?(twitter|instagram|facebook|tiktok|snapchat|threads)( (handle|username|profile|url|account))?$|^(your )?x (handle|username|profile|url)$/ },
  { slot: 'contact.portfolio', category: 'contact', sensitive: false,
    re: /^(your )?(portfolio|personal (website|site)|website|blog|web ?site)( url)?$|^portfolio personal website$/ },

  // ── location ──────────────────────────────────────────────────────────────
  // Three slots, not one. The bank holds a single combined answer
  // ("Buenos Aires, Argentina"); handing that to a Country dropdown writes a
  // city into a country list. Each slot projects its own part of the profile.
  { slot: 'location.city', category: 'location', sensitive: false,
    re: /^(what|which) city\b|^(your |current )?city$|^location city$|^city you (are|live) in$/ },
  { slot: 'location.country', category: 'location', sensitive: false,
    re: /^(what|which) country\b|^in which country\b|^(your |current )?country$|^country of residence$/ },
  { slot: 'location.full', category: 'location', sensitive: false,
    re: /^where (are you|do you live|are you based|are you located)\b|^(your |current )?location$/ },

  // ── availability ──────────────────────────────────────────────────────────
  { slot: 'availability.start-date', category: 'availability', sensitive: false,
    re: /^(what is )?(your )?(earliest )?start date$|^when can you (start|begin)$|^how soon can you start$|^earliest (start|availability)$/ },
  { slot: 'availability.notice-period', category: 'availability', sensitive: false,
    re: /^(what s |what is )?(your )?notice period$/ },
  { slot: 'availability.work-mode', category: 'availability', sensitive: false,
    re: /^(preferred|desired) work (mode|arrangement|setting|environment)$|^work (from home|remote) preference$|^(what is )?your (preferred|desired) work (mode|arrangement|setting)$/ },
  { slot: 'availability.relocate', category: 'availability', sensitive: false,
    re: /^(are you )?(willing|open) to (relocat|mov)e\b|^would you (relocat|mov)e\b|^(are you )?open to relocation$|^relocat(e|ion) (willingness|preference)$/ },

  // ── languages ─────────────────────────────────────────────────────────────
  { slot: 'languages.english-level', category: 'languages', sensitive: false,
    re: /^(your )?english (level|proficiency)$|^how would you rate your english$|^(english|spanish) level$|^rate your (english|spanish)$|^what is your english proficiency level$/ },

  // ── other mechanical facts ────────────────────────────────────────────────
  { slot: 'referral.source', category: 'other', sensitive: false,
    re: /^how did you (hear|find out|learn) about (us|this (role|position|job))$/ },
  { slot: 'referral.name', category: 'other', sensitive: false,
    re: /^were you referred by\b|^(referral|referrer) name$/ },
  { slot: 'employment.current-company', category: 'other', sensitive: false,
    re: /^(your )?(current|present) (company|employer)$/ },
  { slot: 'other.computer-type', category: 'other', sensitive: false,
    re: /^what type of computer (do you have|are you using)$/ },
  { slot: 'education.degree-held', category: 'other', sensitive: false,
    re: /^do you (have|hold) (a )?(technical|college|university|bachelor)\b/ },

  // ── sensitive: identified so they are REVIEWED, never auto-ticked ─────────
  // These resolve to the user's own banked fact, exactly like the benign slots.
  // The difference is `sensitive: true`, which planWithBank turns into
  // needs_confirmation — the panel shows the value and the candidate ticks it.
  //
  // Jurisdiction is part of the slot name on purpose. "authorized to work in
  // the United States" and "…in the country where you are applying" are two
  // different questions with two different answers for a candidate who lives
  // outside the US, and collapsing them is how a tool lies on an application.
  { slot: 'work-authorization.us', category: 'work_authorization', sensitive: true,
    re: /^(are|is) (you|the candidate|the applicant) (legally |lawfully )?(authorized|eligible|able) to work (in|for) (the )?(us|usa|u s a|united states)\b|^do you have (the )?(legal )?(right|authorization) to work (in|for) (the )?(us|usa|u s a|united states)\b/ },
  { slot: 'work-authorization.any', category: 'work_authorization', sensitive: true,
    re: /^(are|is) (you|the candidate|the applicant) (legally |lawfully )?(authorized|eligible|able) to work in (the )?(country|countries) (where|in which) (you are applying|you apply|the role|this role|the (job|position))\b|^(do you have|have you) (the )?(legal )?(right|authorization) to work in (the )?(country|countries) (where|in which) (you are applying|you apply|the role|this role|the (job|position))\b/ },
  // "…where you currently LIVE" is a different fact from "…where you are
  // applying": a candidate can be authorized at home and need sponsorship in
  // the country the role sits in. For a remote role those usually coincide,
  // which is exactly why a merged slot would look right and still be wrong the
  // first time they do not. Projected from `location.authorized_in`, the list
  // of countries the profile declares the candidate may work in.
  { slot: 'work-authorization.living', category: 'work_authorization', sensitive: true,
    re: /^(are|is) (you|the candidate|the applicant) (legally |lawfully )?(authorized|eligible|able) to work in (the )?(country|countries) (where|in which) (you|the candidate) (currently |now )?(live|lives|reside|resides|are based|is based|are located|is located)\b|^(do you have|have you) (the )?(legal )?(right|authorization) to work (in|for) (the )?(country|countries) (where|in which) (you|the candidate) (currently |now )?(live|lives|reside|resides)\b/ },
  { slot: 'work-authorization.us-sponsorship', category: 'work_authorization', sensitive: true,
    re: /^(will|do) (you|the candidate) (now |or in the future )*(require|need) .{0,80}\bsponsorship\b|^do you (now or in the future )?require .{0,40}\bvisa\b/ },
  // Currency is part of the slot for the same reason jurisdiction is: the bank
  // holds "3800" (USD) and "4600000" (ARS). One slot for both is the ambiguity
  // rule firing on every salary question, which is a miss on the one field the
  // user most wants prefilled.
  { slot: 'compensation.expectation.usd', category: 'compensation', sensitive: true,
    re: /^(what is )?(your )?(desired|expected) salary in (usd|us dollars|dollars)$|^(salary|compensation) (expectation|requirement)s? in usd$/ },
  { slot: 'compensation.expectation.local', category: 'compensation', sensitive: true,
    re: /^in (your )?local currency\b/ },
  { slot: 'compensation.expectation', category: 'compensation', sensitive: true,
    re: /^(what is your )?(expected|desired) salary$|^(your )?(salary|compensation) expectation(s)?$|^(expected|desired) salary$|^(salary )?requirements?$|^what (salary|compensation) are you (looking for|expecting)$/ },
  { slot: 'eeo.gender', category: 'eeo', sensitive: true,
    re: /^what is your gender$|^(your )?gender$/ },
  { slot: 'eeo.gender-identity', category: 'eeo', sensitive: true,
    re: /^which gender do you identify as$|^gender identity$/ },
  { slot: 'eeo.hispanic', category: 'eeo', sensitive: true,
    re: /^(are you )?hispanic( latino| latina| latinx)?$|^hispanic latino$/ },
  { slot: 'eeo.race', category: 'eeo', sensitive: true,
    re: /^(please )?(indicate|select|choose) (your )?race( or ethnicity)?$|^(your )?race( or ethnicity)?$|^ethnicity$/ },
  { slot: 'eeo.veteran', category: 'eeo', sensitive: true,
    re: /^(are you a )?(protected )?veteran( status)?$|^(your )?veteran status$/ },
  { slot: 'eeo.disability', category: 'eeo', sensitive: true,
    re: /^(do you (identify as|have) a (person with a )?disability|^disability status|^(any )?disabilit(y|ies)$|^(are you a )?person with a disability)$/ },
]);

// ──────────────────────────────────────────────────────────────── detection

/**
 * Which fact is this question asking for? `null` when the table does not know —
 * which is the correct answer for a free-text prompt ("Describe an agentic or
 * LLM system you shipped…") and for every years-of-experience question, whose
 * number cannot be transferred between skills without inventing one.
 *
 * @param {string} label raw question text from the form
 * @returns {{slot: string, category: string, sensitive: boolean} | null}
 */
export function detectSlot(label) {
  const norm = normalizeQuestion(label);
  if (!norm) return null;
  for (const entry of SLOT_ALIASES) {
    if (entry.re.test(norm)) {
      return { slot: entry.slot, category: entry.category, sensitive: entry.sensitive, never: entry.never === true };
    }
  }
  return null;
}

/**
 * slot → the bank entries that classify into it.
 *
 * Built from `entry.question` on every call, deliberately: storing a `slot`
 * field on each bank entry would mean a migration for the 78 entries already
 * written, plus a field that can silently disagree with the question text it
 * was derived from. 78 regex passes per form is free.
 *
 * Pending entries are indexed separately. They are drafts, not answers — a
 * pending question still goes to the planner — but a slot that resolves from
 * the profile shadows its pending entry, which is how two of this bank's
 * pending location questions stop costing a planner run.
 *
 * @param {{answered?: object[], pending?: object[]}} bank
 * @returns {Map<string, {answered: object[], pending: object[]}>}
 */
export function indexBankBySlot(bank) {
  const index = new Map();
  const add = (list, kind) => {
    for (const entry of list || []) {
      const hit = detectSlot(entry.question);
      if (!hit) continue;
      if (!index.has(hit.slot)) index.set(hit.slot, { answered: [], pending: [] });
      index.get(hit.slot)[kind].push(entry);
    }
  };
  add(bank?.answered, 'answered');
  add(bank?.pending, 'pending');
  return index;
}

// ────────────────────────────────────────────────────────────── resolution
//
// config/profile.yml is authoritative for the fields modes/apply.md Step 4b
// calls authoritative ("Name, email, phone, address, links … never overridden
// by any CV"), because it is the file the user actually edits. The bank's copies
// of those facts were seeded from it once and nothing re-seeds them, so a
// profile edit would otherwise leave a stale answer winning forever.
//
// Every other slot resolves from the bank: those are the user's own recorded
// wording for a form ("C1 — professional working proficiency"), which is shaped
// better than anything the profile holds ("C1").

const firstWord = (s) => String(s ?? '').trim().split(/\s+/)[0] || '';
const lastWord = (s) => {
  const parts = String(s ?? '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : '';
};
// The profile stores links without a scheme ("linkedin.com/in/…"). A URL field
// that validates would reject that, and adding `https://` to a host the user
// already wrote is normalisation, not invention.
const asUrl = (v) => {
  const s = String(v ?? '').trim();
  if (!s) return s;
  return /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, '')}`;
};

/** slot → (profile) => value | undefined. Only slots whose profile value is
 *  directly usable as a form answer; a preference stored as a note ("any",
 *  "maybe") is NOT projected, because a dropdown cannot take it. */
const PROFILE_PROJECTIONS = Object.freeze({
  'identity.full-name': (p) => p?.candidate?.full_name,
  'identity.first-name': (p) => firstWord(p?.candidate?.full_name),
  'identity.last-name': (p) => lastWord(p?.candidate?.full_name),
  'identity.nationality': (p) => p?.personal?.nationality,
  'contact.email': (p) => p?.candidate?.email,
  'contact.phone': (p) => p?.candidate?.phone,
  'contact.linkedin': (p) => asUrl(p?.candidate?.linkedin),
  'contact.github': (p) => asUrl(p?.candidate?.github),
  'contact.portfolio': (p) => asUrl(p?.candidate?.portfolio),
  // The three location parts. `candidate.location` is the combined string a
  // "Where are you located?" field wants; a Country dropdown must get only the
  // country, or it writes a city into a list of countries.
  // Yes/No from the declared authorization list, never a guess about a country
  // the profile does not name. Sensitive, so it always arrives for review.
  'work-authorization.living': (p) => {
    const home = String(p?.location?.country ?? '').trim().toLowerCase();
    const allowed = (Array.isArray(p?.location?.authorized_in) ? p.location.authorized_in : [])
      .map((c) => String(c).trim().toLowerCase())
      .filter(Boolean);
    if (!home || !allowed.length) return undefined;
    return allowed.includes(home) ? 'Yes' : 'No';
  },
  'location.full': (p) => p?.candidate?.location,
  'location.city': (p) => p?.location?.city,
  'location.country': (p) => p?.location?.country,
});

/** Put a known value into a field: as-is for free text, as one of `options` for
 *  a select/radio — or null when this field cannot express it. */
function place(value, source, needsConfirmation, options) {
  if (!options?.length) return { value, source, needsConfirmation };
  const opt = matchOption(value, options);
  return opt ? { value: opt, source, needsConfirmation } : null;
}

/**
 * Resolve one slot to a value, or null when it cannot be done honestly.
 *
 * @param {{slot: string, sensitive?: boolean}} slotInfo from detectSlot()
 * @param {{profile?: object, index?: Map, options?: string[]}} ctx
 * @returns {{value: string, source: 'profile'|'bank', needsConfirmation: boolean} | null}
 */
export function resolveSlot(slotInfo, { profile, index, options } = {}) {
  if (!slotInfo?.slot) return null;

  // 1. The profile, when it holds this fact directly. Authoritative per
  //    modes/apply.md Step 4b ("never overridden by any CV"), and the file the
  //    user actually edits: the bank's copies of these were seeded once and
  //    nothing re-seeds them, so a profile edit would otherwise leave a stale
  //    answer winning forever. Checked BEFORE the bank rather than merged with
  //    it, so the two spellings of the same link ("linkedin.com/in/x" vs
  //    "https://www.linkedin.com/in/x") are not mistaken for two answers.
  const project = PROFILE_PROJECTIONS[slotInfo.slot];
  if (project && profile) {
    const raw = project(profile);
    if (raw !== undefined && raw !== null && String(raw).trim()) {
      return place(String(raw).trim(), 'profile', slotInfo.sensitive === true, options);
    }
  }

  // 2. The bank: the user's own recorded wording for this question family.
  const candidates = (index?.get(slotInfo.slot)?.answered || [])
    .filter((e) => e.answer && String(e.answer).trim())
    .map((e) => ({
      value: String(e.answer).trim(),
      source: 'bank',
      // A sensitive answer, or one the user marked auto-fill: no, rides along
      // for review exactly as planWithBank already does for a direct hit.
      needsConfirmation: e.sensitive === true || e.autoFill === false,
    }));
  if (!candidates.length) return null;

  if (options?.length) {
    const hits = candidates
      .map((c) => ({ ...c, value: matchOption(c.value, options) }))
      .filter((c) => c.value);
    // Two candidates that land on the SAME option are one answer wearing two
    // spellings ("C1 — professional working proficiency" and "Advanced" both
    // become "Advanced"): that is a match, not an ambiguity.
    return new Set(hits.map((h) => h.value)).size === 1 ? hits[0] : null;
  }

  return new Set(candidates.map((c) => c.value)).size === 1 ? candidates[0] : null;
}

// ─────────────────────────────────────────────────────────── option matching
//
// The fuzzy half, and the only place fuzziness is allowed. The answer is
// already known; this picks which of the field's visible options spells it.
// Every strategy is ordered most-certain first and a total miss returns null —
// a dropdown left empty is visible to the candidate, a dropdown holding the
// wrong option is not.

const YES_WORDS = ['yes', 'true', '1', 'y', 'i am', 'i do', 'i have', 'authorized', 'agree', 'accept', 'confirmed'];
const NO_WORDS = ['no', 'false', '0', 'n', 'i am not', 'i do not', 'i have not', 'not authorized', 'disagree', 'decline'];

// Equivalence groups for the vocabularies real ATS forms use for the same fact.
const SYNONYM_GROUPS = Object.freeze([
  ['male', 'man', 'masculine'],
  ['female', 'woman', 'feminine'],
  ['non-binary', 'nonbinary', 'non binary'],
  ['cisgender', 'cis'],
  ['transgender', 'trans'],
  ['heterosexual', 'straight'],
  ['black', 'african american', 'black or african american'],
  ['white', 'caucasian', 'white caucasian'],
  ['asian', 'south asian', 'east asian'],
  ['hispanic', 'latino', 'latina', 'latinx', 'hispanic or latino'],
  ['native american', 'american indian', 'alaska native', 'indigenous'],
  ['pacific islander', 'native hawaiian', 'native hawaiian or pacific islander'],
  ['two or more', 'multiracial', 'mixed', 'two or more races'],
  ['mid-level', 'mid level', 'midlevel', 'intermediate', 'mid'],
  ['senior', 'senior level', 'sr'],
  ['junior', 'junior level', 'entry level', 'entry-level'],
]);

// Privacy-preserving options, longest first so "prefer not to say" wins over
// the bare "decline" it also contains.
const DECLINE_PHRASES = Object.freeze([
  'prefer not to say', 'decline to self identify', 'decline to self-identify',
  'prefer not to answer', 'choose not to disclose', 'i prefer not to say',
  'choose not to answer', 'i don t wish to answer', 'i do not wish to answer',
  'prefer not to specify', 'decline to answer', 'decline to state',
  'rather not say', 'not to disclose', 'not to say', 'decline',
]);

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = (s) => normalizeQuestion(s).split(' ').filter(Boolean);
const hasWord = (haystack, needle) =>
  new RegExp(`(?:^|\\s)${escapeRe(needle)}(?:\\s|$)`).test(haystack);

/**
 * Pick the option that spells `answer`, or null.
 *
 * @param {string} answer the value the bank/profile holds
 * @param {string[]} options the field's visible option texts
 * @returns {string | null} the exact option string, safe to type
 */
export function matchOption(answer, options) {
  const list = (options || []).filter((o) => o != null && String(o).trim());
  if (!list.length || !String(answer ?? '').trim()) return null;
  const wantRaw = String(answer).trim().toLowerCase();
  const want = normalizeQuestion(answer);
  if (!want) return null;

  // 1. exact, case-insensitive
  const exact = list.find((o) => String(o).trim().toLowerCase() === wantRaw);
  if (exact) return String(exact).trim();

  // 2. normalized equality (punctuation, accents, spacing)
  const byNorm = list.find((o) => normalizeQuestion(o) === want);
  if (byNorm) return String(byNorm).trim();

  // 3. synonym group: "Male" → "Man", "Advanced" → "Intermediate"
  for (const group of SYNONYM_GROUPS) {
    if (!group.some((g) => g === want)) continue;
    const hit = list.find((o) => group.includes(normalizeQuestion(o)));
    if (hit) return String(hit).trim();
  }

  // 4. word-boundary containment, both directions. Word boundaries matter:
  //    a plain substring test makes option "no" match the answer "None — …"
  //    and option "yes" match "yesterday".
  const wantWords = words(answer);
  const contained = list.find((o) => {
    const opt = normalizeQuestion(o);
    if (!opt) return false;
    return (opt.length >= 2 && hasWord(want, opt)) || (want.length >= 2 && wantWords.length && hasWord(opt, want));
  });
  if (contained) return String(contained).trim();

  // 5. yes/no semantics, last because it is the loosest: "I am authorized to
  //    work" is a Yes, "I do not require sponsorship" is a No.
  const yes = YES_WORDS.some((w) => hasWord(want, w));
  const no = NO_WORDS.some((w) => hasWord(want, w));
  if (yes !== no) {
    const wanted = yes ? YES_WORDS : NO_WORDS;
    const hit = list.find((o) => wanted.some((w) => normalizeQuestion(o) === w || hasWord(normalizeQuestion(o), w)));
    if (hit) return String(hit).trim();
  }

  return null;
}

/**
 * The "I'd rather not say" option for a voluntary demographic question.
 * @param {string[]} options
 * @returns {string | null}
 */
export function findDeclineOption(options) {
  const list = (options || []).filter((o) => o != null && String(o).trim());
  for (const phrase of DECLINE_PHRASES) {
    const hit = list.find((o) => {
      const norm = normalizeQuestion(o);
      return norm === phrase || hasWord(norm, phrase) || norm.includes(phrase);
    });
    if (hit) return String(hit).trim();
  }
  return null;
}

// ───────────────────────────────────────────────────────────── the entry point
//
// planWithBank, with the slot layer in front of it. Kept as a separate function
// rather than folded into planWithBank so the dependency stays one-directional
// (this file imports the bank engine; the bank engine never imports this file),
// and so the bank engine keeps its "pure, no repo imports" contract that the
// byte-parity copy depends on.

/**
 * @param {Array<{id: string, type: string, label: string, required?: boolean, options?: string[]}>} fields
 * @param {{answered: object[], pending: object[]}} bank
 * @param {{profile?: object}} [ctx] parsed config/profile.yml, for the slots the
 *   profile holds directly (name, contact, the three location parts)
 * @returns {{plannerFields: Array<{id: string, type: string, label: string, required?: boolean, options?: string[]}>, answers: Record<string, {value: string, needs_confirmation: boolean, from_bank?: boolean, from_slot?: 'profile'|'bank'}>, stats: {slot: number, banked: number, prefillReview: number, planner: number}}}
 */
/**
 * A consent/agreement CHECKBOX is the candidate's own legal affirmation, so it
 * is never drafted either: a model writing "Yes" for "I agree to the privacy
 * policy" is the model accepting on their behalf. Dropped before the planner,
 * so the only way it gets ticked is the candidate ticking it.
 *
 * Checkbox-only on purpose. "I agree" as a radio or a text box belongs to some
 * other question; only a checkbox affirms anything. web/src/lib/apply/session.ts
 * keeps its own, blunter copy of this rule as defense-in-depth over what the
 * planner returns (it says so in a comment there) — that one guards the fill,
 * this one guards the drafting, and neither is allowed to be the only guard.
 */
const CONSENT_LABEL_RE = /\b(i (have )?read|i agree|i consent|i accept|i acknowledge|i confirm|i certify|consent to|agree to|privacy (notice|policy)|terms (of|and)|gdpr|data protection)\b/i;

export function planWithSlots(fields, bank, { profile } = {}) {
  const index = indexBankBySlot(bank);

  // A QUESTION asked by more than one field is a structured widget: the MUI
  // phone renders country code / area / number as three boxes all labeled
  // "Phone". Filling each from the slot would put the whole number in all three,
  // which is the exact bug planWithBank's collision logic was written to stop —
  // so those fields go to it untouched and it makes the one safe split.
  //
  // Keyed by questionId, not by slot, deliberately: that is the SAME criterion
  // planWithBank uses, so the two layers can never disagree about what counts as
  // a collision. Two different questions that happen to share a slot ("Phone" and
  // "Phone number") are two real fields, and both may take the same answer.
  const asked = new Map();
  for (const field of fields || []) {
    const label = String(field?.label ?? '').trim();
    if (!label) continue;
    const id = questionId(label);
    asked.set(id, (asked.get(id) || 0) + 1);
  }

  const residual = [];
  const answers = {};
  const stats = { slot: 0, banked: 0, prefillReview: 0, planner: 0 };

  for (const field of fields || []) {
    // A file input cannot be filled by text: the apply session attaches the CV
    // itself, and a drafted answer for an upload field is a wasted model call
    // that also makes the panel show the field as answered. It is neither
    // answered here nor sent to the planner.
    if (String(field?.type ?? '').toLowerCase() === 'file') continue;
    const label = String(field?.label ?? '').trim();
    const slot = label ? detectSlot(label) : null;
    // `never` slots are deliberately left empty and never drafted: a personal
    // social account is not the candidate's profile and no model should invent
    // one. See the slot table.
    if (slot?.never) continue;
    if (String(field?.type ?? '').toLowerCase() === 'checkbox' && CONSENT_LABEL_RE.test(label)) continue;
    if (!slot || (asked.get(questionId(label)) || 0) > 1) { residual.push(field); continue; }
    const resolved = resolveSlot(slot, { profile, index, options: field.options });
    if (!resolved) { residual.push(field); continue; }
    answers[field.id] = {
      value: resolved.value,
      needs_confirmation: resolved.needsConfirmation,
      // `from_bank` is what the panel renders as the "banco" badge, and what it
      // means in practice is "a stored fact, not model prose". A profile
      // projection qualifies; `from_slot` records which store it came from.
      from_bank: true,
      from_slot: resolved.source,
    };
    if (resolved.needsConfirmation) stats.prefillReview += 1;
    else stats.slot += 1;
  }

  const rest = planWithBank(residual, bank);
  Object.assign(answers, rest.answers);
  stats.banked += rest.stats.banked;
  stats.prefillReview += rest.stats.prefillReview;
  stats.planner += rest.stats.planner;
  return { plannerFields: rest.plannerFields, answers, stats };
}
