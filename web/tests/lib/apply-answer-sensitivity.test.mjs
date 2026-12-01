// The model must not decide where the candidate would live.
//
// Bitdeer's Breezy form asked "Which location are you applying for *" with two
// options — San Jose, CA and Austin, TX — while the candidate lives in Buenos
// Aires (and the report itself flagged that the "remote" is limited to those
// two metros). The planner answered "San Jose, CA" and set
// `needs_confirmation: false`, so the approval queue showed an invented fact as
// approved. The same form's sponsorship question WAS marked for review, which is
// what made the gap obvious: the bank's sensitive classifier covers work
// authorization, compensation and EEO, but not a location decision.
//
// The fix is a policy, not a prompt: markUnconfirmedDecisions runs in the one
// shared bank→planner→merge flow, so the extension and /auto get the same rule.
//
// Run: node --test web/tests/lib/apply-answer-sensitivity.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import { markUnconfirmedDecisions, reviewRequired } from "../../src/lib/apply/answer-sensitivity.mjs";

test("the exact Bitdeer location select is review-required", () => {
  assert.equal(reviewRequired("Which location are you applying for*"), true);
});

test("work authorization, compensation and EEO stay review-required", () => {
  for (const label of [
    "Will you require sponsorship, now or in the future, for work authorization in the United States?*",
    "What are your salary expectations?",
    "Gender",
  ]) {
    assert.equal(reviewRequired(label), true, label);
  }
});

test("relocation questions are review-required", () => {
  assert.equal(reviewRequired("Are you willing to relocate?"), true);
  assert.equal(reviewRequired("Preferred office"), true);
  assert.equal(reviewRequired("Would you work on-site three days a week?"), true);
});

test("ordinary fields are not flagged", () => {
  for (const label of ["Full Name*", "Email Address*", "Phone Number", "Cover Letter", "Experience Summary"]) {
    assert.equal(reviewRequired(label), false, label);
  }
});

test("a planner's location answer is marked, the model's claim is overridden", () => {
  const fields = [{ id: "co3", label: "Which location are you applying for*" }];
  const answers = { co3: { value: "San Jose, CA", needs_confirmation: false } };
  assert.equal(markUnconfirmedDecisions(fields, answers), 1);
  assert.equal(answers.co3.needs_confirmation, true);
});

test("banked and profile answers keep their pre-approved state", () => {
  // His city is a fact, not a decision: flagging it would make the badge noise.
  const fields = [
    { id: "a", label: "City" },
    { id: "b", label: "Phone Number" },
  ];
  const answers = {
    a: { value: "Buenos Aires", needs_confirmation: false, from_slot: "location.city" },
    b: { value: "+54 11 2475-7891", needs_confirmation: false, from_bank: true },
  };
  assert.equal(markUnconfirmedDecisions(fields, answers), 0);
  assert.equal(answers.a.needs_confirmation, false);
  assert.equal(answers.b.needs_confirmation, false);
});

test("an already-flagged answer is not double counted", () => {
  const fields = [{ id: "q", label: "Will you require sponsorship?" }];
  const answers = { q: { value: "Yes", needs_confirmation: true } };
  assert.equal(markUnconfirmedDecisions(fields, answers), 0);
});

test("garbage in does not throw", () => {
  assert.equal(markUnconfirmedDecisions(null, null), 0);
  assert.equal(markUnconfirmedDecisions([{ id: "x" }], {}), 0);
  assert.equal(reviewRequired(undefined), false);
});
