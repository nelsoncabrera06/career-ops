// tests/field-slots.test.mjs — the slot layer must widen what the bank can
// answer WITHOUT widening what it is willing to assert.
//
// The seams pinned here, and why each one matters:
//
//   - JURISDICTION NEVER COLLAPSES. "authorized to work in the United States"
//     and "…in the country where you are applying" are two slots with two
//     different answers for a candidate who lives outside the US. A table that
//     "simplifies" them into one lies on an application, and the lie is
//     invisible until a rejection arrives. Same for salary in USD vs local
//     currency.
//
//   - LOCATION IS THREE SLOTS. The bank holds one combined string. Handing it
//     to a Country dropdown writes a city into a list of countries.
//
//   - ONE SLOT, TWO ANSWERS = NO ANSWER. If two recorded answers disagree, the
//     field goes to the planner. The option list may disambiguate (two
//     spellings of one answer landing on the same option is a match), but
//     nothing else may.
//
//   - SLOTS DO NOT MOVE questionId(). The slot table is a classification layer,
//     not an identity: adding a pattern must never orphan an entry already
//     banked under its raw text.
//
//   - SENSITIVE STAYS REVIEWABLE. A slot resolving a visa, salary or EEO answer
//     must arrive with needs_confirmation: true, exactly as the bank's own
//     entries do.

import { join } from 'path';
import { pathToFileURL } from 'url';
import { readFileSync } from 'fs';
import { pass, fail, ROOT } from './helpers.mjs';

console.log('\nfield-slots.mjs — deterministic question → slot → answer');

const slots = await import(pathToFileURL(join(ROOT, 'lib/field-slots.mjs')).href);
const bankEngine = await import(pathToFileURL(join(ROOT, 'lib/answers-bank.mjs')).href);
const { detectSlot, indexBankBySlot, resolveSlot, matchOption, findDeclineOption, planWithSlots } = slots;
const { questionId, parseAnswersBank } = bankEngine;

let checked = 0;
const eq = (name, actual, expected) => {
  checked += 1;
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass(name);
  else fail(`${name} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};
const ok = (name, cond) => { checked += 1; cond ? pass(name) : fail(name); };
const slotOf = (label) => detectSlot(label)?.slot ?? null;

try {
  // ── 1. jurisdiction and currency never collapse ─────────────────────────
  eq('US work authorization is its own slot',
    slotOf('Are you legally authorized to work in the United States?'), 'work-authorization.us');
  eq('"the country where you are applying" is a DIFFERENT slot',
    slotOf('Are you legally authorized to work in the country where you are applying?'), 'work-authorization.any');
  ok('the two authorization questions are not the same slot',
    slotOf('Are you legally authorized to work in the United States?') !==
    slotOf('Are you legally authorized to work in the country where you are applying?'));
  eq('a UK right-to-work question is neither of them',
    slotOf('Do you have the right to work in the UK?'), null);
  eq('"where you currently LIVE" is a THIRD authorization slot', 
    slotOf('Are you legally authorized to work in the country where you currently live?'),
    'work-authorization.living');
  ok('living and applying are not the same question',
    slotOf('Are you legally authorized to work in the country where you currently live?') !==
    slotOf('Are you legally authorized to work in the country where you are applying?'));
  eq('Ashby\u2019s sponsorship wording is the sponsorship slot',
    slotOf('Will you now or in the future require employer sponsorship for a work visa or permit?'),
    'work-authorization.us-sponsorship');
  eq('sponsorship is its own slot',
    slotOf('Will you now, or in the future, require sponsorship for employment visa status (e.g., H-1B visa)?'),
    'work-authorization.us-sponsorship');
  eq('salary in USD is its own slot', slotOf('What is your desired salary in USD?'), 'compensation.expectation.usd');
  eq('salary in local currency is its own slot',
    slotOf('In your LOCAL CURRENCY, what is your desired gross salary (Gross salary means before taxes and withholding application)?'),
    'compensation.expectation.local');
  eq('a bare salary question is the generic slot', slotOf('What is your expected salary?'), 'compensation.expectation');

  // ── 2. location is three slots, not one ────────────────────────────────
  eq('where are you located → the combined slot', slotOf('Where are you located?'), 'location.full');
  eq('what city → the city slot', slotOf('What city are you located in? (Please also add State/Province when applicable)'), 'location.city');
  eq('what country → the country slot', slotOf('What country are you located in?'), 'location.country');
  eq('"in which country do you currently work" is the country slot',
    slotOf('In which country do you currently work?*'), 'location.country');
  eq('a bare Country field is the country slot', slotOf('Country'), 'location.country');

  // ── 3. the questions that must stay with the planner ───────────────────
  eq('a years-of-experience question is not a slot', slotOf('Years of professional experience with AWS?'), null);
  eq('a long free-text prompt is not a slot',
    slotOf('Describe an agentic or LLM system you shipped. What did it decide on its own, which tools or APIs did it call?'), null);
  eq('a resume upload is not a slot', slotOf('Resume/CV'), null);
  eq('a cover letter upload is not a slot', slotOf('Cover Letter'), null);
  eq('an empty label is not a slot', slotOf(''), null);
  eq('a zero-width-only label is not a slot', slotOf('\u200B\u200B'), null);

  // ── 4. slots are a classification layer, never an identity ─────────────
  const bankText = readFileSync(join(ROOT, 'data', 'answers-bank.md'), 'utf-8');
  const realBank = parseAnswersBank(bankText);
  const idsBefore = [...realBank.answered, ...realBank.pending].map((e) => e.id).sort();
  // Recomputing the id from the question must still agree with the stored one:
  // that is what would break if a slot pattern ever leaked into canonicalKey().
  const drift = [...realBank.answered, ...realBank.pending]
    .filter((e) => e.id && questionId(e.question) !== e.id);
  eq('no banked entry has an id that disagrees with its question', drift.map((e) => e.question), []);
  ok('the slot table classifies a meaningful share of the real bank',
    [...realBank.answered, ...realBank.pending].filter((e) => detectSlot(e.question)).length >= 35);
  eq('indexing the bank does not mutate it',
    [...realBank.answered, ...realBank.pending].map((e) => e.id).sort(), idsBefore);

  // ── 5. one slot, two answers = no answer ───────────────────────────────
  const twoAnswers = {
    answered: [
      { id: 'x1', question: 'What is your gender?', answer: 'Male', category: 'eeo', sensitive: true, autoFill: true },
      { id: 'x2', question: 'Gender', answer: 'Non-binary', category: 'eeo', sensitive: true, autoFill: true },
    ],
    pending: [],
  };
  const twoIdx = indexBankBySlot(twoAnswers);
  eq('two disagreeing answers for one slot resolve to nothing',
    resolveSlot(detectSlot('What is your gender?'), { index: twoIdx }), null);
  eq('two answers that both fit the dropdown are STILL ambiguous',
    resolveSlot(detectSlot('What is your gender?'), { index: twoIdx, options: ['Man', 'Woman', 'Non-binary'] }), null);
  eq('but a dropdown that fits only one of them disambiguates',
    resolveSlot(detectSlot('What is your gender?'), { index: twoIdx, options: ['Woman', 'Non-binary', 'Prefer not to say'] })?.value,
    'Non-binary');

  // ── 6. matchOption: exact, synonym, containment, and honest misses ─────
  eq('exact option wins', matchOption('Yes', ['Yes', 'No']), 'Yes');
  eq('case and punctuation are ignored', matchOption('yes', ['Yes.', 'No.']), 'Yes.');
  eq('synonym: Male → Man', matchOption('Male', ['Man', 'Woman', 'Non-binary']), 'Man');
  eq('synonym: Mid-level → Intermediate', matchOption('Mid-level', ['Basic', 'Intermediate', 'Expert']), 'Intermediate');
  eq('a level the options do not offer is a miss', matchOption('Advanced', ['Basic', 'Expert']), null);
  eq('a long answer still finds its Yes option',
    matchOption('Yes — but only to the US, and only with employer sponsorship.', ['Yes', 'No']), 'Yes');
  eq('word boundaries: "None — immediately available" is NOT a No',
    matchOption('None — immediately available', ['Yes', 'No']), null);
  eq('an option the answer does not support is a miss, not a near-miss',
    matchOption('Argentina', ['Brasil', 'Chile']), null);
  eq('an ATS-specific answer that no option can express stays unfilled',
    matchOption('Still Studying', ['Yes', 'No']), null);
  eq('no options is a miss', matchOption('Yes', []), null);
  eq('no answer is a miss', matchOption('', ['Yes', 'No']), null);

  // ── 7. decline options for voluntary demographic questions ─────────────
  eq('decline is found among the demographic options',
    findDeclineOption(['Man', 'Woman', 'Decline to self-identify']), 'Decline to self-identify');
  eq('the longest privacy phrase wins over the bare "decline"',
    findDeclineOption(['Decline', 'Prefer not to say']), 'Prefer not to say');
  eq('no decline option is a miss', findDeclineOption(['Yes', 'No']), null);

  // ── 8. planWithSlots: the end-to-end contract ──────────────────────────
  const profile = {
    candidate: {
      full_name: 'Nelson Cabrera', email: 'nelson@example.com', phone: '+54 11 2475-7891',
      location: 'Buenos Aires, Argentina', linkedin: 'linkedin.com/in/nelson', github: 'github.com/nelson',
    },
    location: { city: 'Buenos Aires', country: 'Argentina', authorized_in: ['Argentina'] },
    personal: { nationality: 'Argentina' },
  };
  const formBank = {
    answered: [
      { id: questionId('What is your gender?'), question: 'What is your gender?', answer: 'Male', category: 'eeo', sensitive: true, autoFill: true, provenance: 'user-stated 2026-11-28' },
      { id: questionId('Preferred work arrangement'), question: 'Preferred work arrangement', answer: 'Remote strongly preferred; hybrid possible', category: 'availability', sensitive: false, autoFill: true, provenance: 'user-stated 2026-11-28' },
    ],
    pending: [],
  };

  const mechanical = planWithSlots([
    { id: 'm0', type: 'text', label: 'First Name*' },
    { id: 'm1', type: 'text', label: 'Last Name*' },
    { id: 'm2', type: 'email', label: 'Email Address*' },
    { id: 'm3', type: 'text', label: 'LinkedIn Profile' },
    { id: 'm4', type: 'select', label: 'Country', options: ['Argentina', 'Brasil'] },
    { id: 'm5', type: 'text', label: 'What city are you located in?' },
    { id: 'm6', type: 'select', label: 'Preferred work arrangement', options: ['Remote', 'Hybrid', 'On-site'] },
  ], formBank, { profile });

  eq('a mechanical form needs no planner at all', mechanical.plannerFields.length, 0);
  eq('first name comes from the profile', mechanical.answers.m0.value, 'Nelson');
  eq('last name comes from the profile', mechanical.answers.m1.value, 'Cabrera');
  eq('a schemeless profile link becomes a usable URL', mechanical.answers.m3.value, 'https://linkedin.com/in/nelson');
  eq('the country dropdown gets ONLY the country', mechanical.answers.m4.value, 'Argentina');
  eq('the city field gets only the city', mechanical.answers.m5.value, 'Buenos Aires');
  eq('a dropdown answer is placed as the exact option text', mechanical.answers.m6.value, 'Remote');
  eq('stats account for the slot pass', mechanical.stats.planner, 0);
  ok('stats name the slot path', mechanical.stats.slot >= 6);

  const sensitive = planWithSlots([
    { id: 's0', type: 'select', label: 'What is your gender?', options: ['Man', 'Woman', 'Decline to self-identify'] },
  ], formBank, { profile });
  eq('a sensitive slot is prefilled with the exact option', sensitive.answers.s0.value, 'Man');
  eq('a sensitive slot is NEVER pre-ticked', sensitive.answers.s0.needs_confirmation, true);

  // The MUI phone: three boxes, one question. The slot pass must NOT fill each
  // with the whole number — planWithBank's split owns this shape.
  const phone = planWithSlots([
    { id: 'p0', type: 'text', label: 'Phone' },
    { id: 'p1', type: 'text', label: 'Phone' },
    { id: 'p2', type: 'text', label: 'Phone' },
  ], {
    answered: [{ id: questionId('Phone'), question: 'Phone', answer: '+54 11 2475-7891', category: 'contact', sensitive: false, autoFill: true }],
    pending: [],
  }, { profile });
  eq('a split phone widget still splits, never duplicates the full number',
    [phone.answers.p0?.value, phone.answers.p1?.value, phone.answers.p2?.value],
    ['54', '11', '2475-7891']);

  // A consent checkbox is the candidate's own affirmation: never drafted.
  const consent = planWithSlots([
    { id: 'c0', type: 'checkbox', label: 'I agree' },
    { id: 'c1', type: 'checkbox', label: 'Please confirm that you have read our Privacy Policy' },
    { id: 'c2', type: 'checkbox', label: 'I would like to receive job alerts' },
    { id: 'c3', type: 'radio', label: 'I agree' },
  ], { answered: [], pending: [] }, { profile });
  ok('a consent checkbox is never drafted or ticked',
    ['c0', 'c1'].every((id) => consent.plannerFields.every((f) => f.id !== id) && consent.answers[id] === undefined));
  ok('a marketing checkbox is left to the planner too (it still has to be a choice)',
    consent.plannerFields.some((f) => f.id === 'c2'));
  ok('the consent rule is checkbox-only', consent.plannerFields.some((f) => f.id === 'c3'));

  // Personal social accounts are never filled and never drafted.
  const socials = planWithSlots([
    { id: 'y0', type: 'text', label: 'Twitter' },
    { id: 'y1', type: 'text', label: 'Twitter handle' },
    { id: 'y2', type: 'text', label: 'Instagram' },
    { id: 'y3', type: 'text', label: 'Linkedin' },
    { id: 'y4', type: 'text', label: 'GitHub' },
  ], { answered: [], pending: [] }, { profile });
  ok('personal social fields are never drafted',
    ['y0', 'y1', 'y2'].every((id) => socials.plannerFields.every((f) => f.id !== id) && socials.answers[id] === undefined));
  eq('professional profiles are still filled', socials.answers.y3?.value, 'https://linkedin.com/in/nelson');
  eq('GitHub is still filled', socials.answers.y4?.value, 'https://github.com/nelson');

  // A file input is never text-drafted and never sent to the planner.
  const withUpload = planWithSlots([
    { id: 'z0', type: 'text', label: 'Name' },
    { id: 'z1', type: 'file', label: 'Resume' },
    { id: 'z2', type: 'file', label: 'Cover Letter' },
  ], { answered: [], pending: [] }, { profile });
  ok('a file input is not drafted by the planner',
    withUpload.plannerFields.every((f) => f.type !== 'file'));
  ok('a file input gets no text answer', withUpload.answers.z1 === undefined);

  // "authorized where you live" is derived from the declared list, not guessed.
  const living = planWithSlots([
    { id: 'w0', type: 'select', label: 'Are you legally authorized to work in the country where you currently live?', options: ['Yes', 'No'] },
  ], { answered: [], pending: [] }, { profile });
  eq('living authorization comes from location.authorized_in', living.answers.w0?.value, 'Yes');
  eq('and it still arrives for review', living.answers.w0?.needs_confirmation, true);

  // A slot the profile holds but the field cannot express goes to the planner
  // rather than being forced into a wrong option.
  const unplaceable = planWithSlots([
    { id: 'u0', type: 'select', label: 'Country', options: ['Brasil', 'Chile'] },
  ], { answered: [], pending: [] }, { profile });
  ok('a country the dropdown does not list goes to the planner',
    unplaceable.answers.u0 === undefined && unplaceable.plannerFields.some((f) => f.id === 'u0'));
} catch (err) {
  fail(`suite crashed: ${err.message}`);
}

// No finish() here on purpose: only test-all.mjs may print the global summary.
