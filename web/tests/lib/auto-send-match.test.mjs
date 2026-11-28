import { test } from "node:test";
import assert from "node:assert/strict";
import { matchAnswers, readableLabel } from "../../src/lib/auto/send-match.mjs";

const field = (id, over = {}) => ({
  id,
  type: "text",
  label: `Label ${id}`,
  required: false,
  nativeId: `nat-${id}`,
  nativeName: `name-${id}`,
  ...over,
});

const answers = (pairs) => Object.fromEntries(pairs.map(([id, v]) => [id, { value: v, needs_confirmation: false }]));

// --- readableLabel -----------------------------------------------------------

test("zero-width and 1-char labels are unreadable; real labels are not", () => {
  assert.equal(readableLabel("Full name"), "Full name");
  assert.equal(readableLabel("\u200BFull\u200B name\u200B"), "Full name");
  assert.equal(readableLabel("\u200B\u200B"), null);
  assert.equal(readableLabel(" "), null);
  assert.equal(readableLabel("x"), null);
  assert.equal(readableLabel(undefined), null);
});

// --- native identity ---------------------------------------------------------

test("values map across different field ids by native name (the ids churn, the form does not)", () => {
  const stored = [field("co0", { nativeName: "first_name", label: "First name" })];
  const fresh = [field("zz9", { nativeName: "first_name", label: "First name" })];
  const r = matchAnswers(stored, answers([["co0", "Nelson"]]), fresh);
  assert.deepEqual(r.answers, { zz9: "Nelson" });
  assert.equal(r.matched, 1);
});

test("native id is the second key when the name is absent", () => {
  const stored = [field("co0", { nativeName: null, nativeId: "app.first" })];
  const fresh = [field("a1", { nativeName: null, nativeId: "app.first" })];
  const r = matchAnswers(stored, answers([["co0", "Nelson"]]), fresh);
  assert.deepEqual(r.answers, { a1: "Nelson" });
});

// --- label matching ----------------------------------------------------------

test("readable labels match; invisible labels never do", () => {
  const stored = [
    field("co0", { label: "Email address", nativeName: null, nativeId: null }),
    field("co1", { label: "\u200B", nativeName: null, nativeId: null, required: true }),
  ];
  const fresh = [
    field("f0", { label: "Email address", nativeName: null, nativeId: null }),
    field("f1", { label: "\u200B", nativeName: null, nativeId: null, required: true }),
  ];
  const r = matchAnswers(stored, answers([["co0", "nelson@example.com"], ["co1", "X"]]), fresh);
  // positional fallback kicks in (same count), so the invisible pair still maps
  assert.deepEqual(r.answers, { f0: "nelson@example.com", f1: "X" });
});

test("invisible labels with DIFFERENT field counts stay blank and named as unmatched required", () => {
  const stored = [field("co0", { label: "\u200B", nativeName: null, nativeId: null })];
  const fresh = [
    field("f0", { label: "\u200B", nativeName: null, nativeId: null, required: true }),
    field("f1", { label: "\u200B", nativeName: null, nativeId: null, required: true }),
  ];
  const r = matchAnswers(stored, answers([["co0", "X"]]), fresh);
  assert.deepEqual(r.answers, {});
  assert.equal(r.matched, 0);
  assert.deepEqual(r.unmatchedRequired.map((u) => u.id), ["f0", "f1"]);
});

// --- positional --------------------------------------------------------------

test("positional mapping only when both extractions agree on the count", () => {
  const stored = [field("co0"), field("co1")];
  const fresh = [field("x0"), field("x1")];
  const r = matchAnswers(stored, answers([["co0", "A"], ["co1", "B"]]), fresh);
  assert.deepEqual(r.answers, { x0: "A", x1: "B" });

  const freshMore = [field("x0"), field("x1"), field("x2")];
  const r2 = matchAnswers(stored, answers([["co0", "A"], ["co1", "B"]]), freshMore);
  assert.deepEqual(r2.answers, {});
  assert.equal(r2.matched, 0);
});

// --- the refusal list ---------------------------------------------------------

test("an unmatched required field is named; an unmatched optional one is silent", () => {
  const stored = [field("co0", { nativeName: "known" })];
  const fresh = [
    field("f0", { nativeName: "known" }),
    field("f1", { nativeName: "unknown", required: true, label: "Why us?" }),
    field("f2", { nativeName: "unknown2", required: false }),
  ];
  const r = matchAnswers(stored, answers([["co0", "A"]]), fresh);
  assert.equal(r.matched, 1);
  assert.deepEqual(r.unmatchedRequired, [{ id: "f1", label: "Why us?" }]);
});

test("empty approved values never map — a blank is not an answer", () => {
  const stored = [field("co0", { nativeName: "n" })];
  const fresh = [field("f0", { nativeName: "n", required: true })];
  const r = matchAnswers(stored, answers([["co0", "   "]]), fresh);
  assert.deepEqual(r.answers, {});
  assert.equal(r.unmatchedRequired.length, 1);
});
