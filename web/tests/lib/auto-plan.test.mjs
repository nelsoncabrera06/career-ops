import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_AUTO_CONFIG, normalizeAutoConfig, planQueue, staleActiveEntries } from "../../src/lib/auto/plan.mjs";

const row = (over = {}) => ({
  n: "141",
  company: "Acme",
  role: "Platform Engineer",
  url: "https://job-boards.greenhouse.io/acme/123",
  status: "Evaluated",
  score: 4.2,
  portal: "greenhouse",
  ...over,
});

const counters = () => ({ submittedToday: 0, portalSubmittedToday: {} });

// --- normalizeAutoConfig ----------------------------------------------------

test("a missing config yields the pact defaults", () => {
  const r = normalizeAutoConfig(undefined);
  assert.equal(r.ok, true);
  assert.deepEqual(r.config, { mode: "queue", daily_cap: 12, prepare_min_score: 3.0, portal_caps: { linkedin: 5 } });
});

test("defaults are the pact: 12/day global, 5/day LinkedIn, threshold 3.0", () => {
  assert.equal(DEFAULT_AUTO_CONFIG.daily_cap, 12);
  assert.equal(DEFAULT_AUTO_CONFIG.portal_caps.linkedin, 5);
  assert.equal(DEFAULT_AUTO_CONFIG.prepare_min_score, 3.0);
});

test("a malformed config is refused, never silently defaulted", () => {
  for (const bad of [
    { mode: "full-auto" },
    { daily_cap: "12" },
    { daily_cap: -1 },
    { daily_cap: 3.5 },
    { prepare_min_score: 9 },
    { portal_caps: { linkedin: "5" } },
    "not an object",
    [1, 2],
  ]) {
    const r = normalizeAutoConfig(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.error, /must be/i);
  }
});

test("a partial config fills only what it overrides", () => {
  const r = normalizeAutoConfig({ daily_cap: 30 });
  assert.equal(r.ok, true);
  assert.equal(r.config.daily_cap, 30);
  assert.equal(r.config.mode, "queue");
  assert.equal(r.config.portal_caps.linkedin, 5);
});

// --- planQueue: eligibility gates --------------------------------------------

test("an eligible evaluated row is prepared", () => {
  const r = planQueue({ rows: [row()], config: {}, counters: counters() });
  assert.equal(r.prepare.length, 1);
  assert.deepEqual(r.held, []);
  assert.deepEqual(r.skipped, []);
});

test("the threshold is inclusive: 3.0 prepares, 2.9 is held", () => {
  const r = planQueue({
    rows: [
      row({ score: 3.0 }),
      // distinct URL: the dedup would otherwise collapse this row into the
      // first one before the threshold even runs (one posting, one decision).
      row({ n: "142", score: 2.9, url: "https://job-boards.greenhouse.io/acme/456" }),
    ],
    config: {},
    counters: counters(),
  });
  assert.equal(r.prepare.length, 1);
  assert.equal(r.held.length, 1);
  assert.match(r.held[0].reason, /below the 3 threshold/);
});

test("rows already in the queue are skipped, not re-prepared", () => {
  const r = planQueue({ rows: [row()], config: {}, counters: counters(), queueUrls: [row().url] });
  assert.equal(r.prepare.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /already in the auto queue/);
});

test("a row without a URL cannot be prepared", () => {
  const r = planQueue({ rows: [row({ url: "" })], config: {}, counters: counters() });
  assert.equal(r.prepare.length, 0);
  assert.match(r.skipped[0].reason, /no posting URL/);
});

test("only Evaluated rows are eligible — Applied/Rejected/Discarded never re-prepare", () => {
  for (const status of ["Applied", "Responded", "Interview", "Rejected", "Discarded", "SKIP", "Offer", "Hired"]) {
    const r = planQueue({ rows: [row({ status })], config: {}, counters: counters() });
    assert.equal(r.prepare.length, 0, status);
    assert.match(r.skipped[0].reason, new RegExp(status));
  }
});

test("unscored rows are skipped with an actionable reason", () => {
  const r = planQueue({ rows: [row({ score: null })], config: {}, counters: counters() });
  assert.equal(r.prepare.length, 0);
  assert.match(r.skipped[0].reason, /not scored/);
});

// --- planQueue: the caps ------------------------------------------------------

test("the global cap applies within the batch — a backlog fills the remaining budget only", () => {
  const rows = Array.from({ length: 10 }, (_, i) => row({ n: String(141 + i), url: `https://x.example/j/${i}` }));
  const r = planQueue({ rows, config: { daily_cap: 12 }, counters: { submittedToday: 8, portalSubmittedToday: {} } });
  assert.equal(r.prepare.length, 4);
  assert.equal(r.held.length, 6);
  assert.match(r.held[0].reason, /daily cap reached/);
});

test("the LinkedIn portal cap is its own ceiling, whatever global room is left", () => {
  const rows = Array.from({ length: 8 }, (_, i) => row({ n: String(141 + i), url: `https://linkedin.com/jobs/view/${i}`, portal: "linkedin" }));
  const r = planQueue({ rows, config: {}, counters: counters() });
  assert.equal(r.prepare.length, 5); // portal cap 5, global 12 — LinkedIn wins
  assert.equal(r.held.length, 3);
  assert.match(r.held[0].reason, /linkedin cap reached/);
});

test("portal submissions already made today count against the portal cap", () => {
  const r = planQueue({
    rows: [row({ url: "https://linkedin.com/jobs/view/99", portal: "linkedin" })],
    config: {},
    counters: { submittedToday: 2, portalSubmittedToday: { linkedin: 5 } },
  });
  assert.equal(r.prepare.length, 0);
  assert.match(r.held[0].reason, /linkedin cap reached/);
});

test("budget is reported so the UI can show what is left", () => {
  const r = planQueue({
    rows: [row({ portal: "linkedin" }), row({ n: "142", url: "https://x.example/j/2" })],
    config: {},
    counters: { submittedToday: 3, portalSubmittedToday: { linkedin: 2 } },
  });
  assert.deepEqual(r.budget, { global: 7, byPortal: { linkedin: 2 } });
});

// --- planQueue: mode off ------------------------------------------------------

test("mode off prepares nothing and says why on every row", () => {
  const r = planQueue({ rows: [row()], config: { mode: "off" }, counters: counters() });
  assert.equal(r.prepare.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /auto-apply is off/);
  assert.equal(r.budget.global, 0);
});

// --- planQueue: dedup ---------------------------------------------------------

test("two tracker rows with the same posting URL prepare once", () => {
  const same = row().url;
  const r = planQueue({ rows: [row(), row({ n: "142" })], config: {}, counters: counters() });
  assert.equal(r.prepare.length, 1);
  assert.equal(r.skipped.some((s) => s.row.n === "142"), true);
  assert.equal(same, r.prepare[0].url);
});

// --- staleActiveEntries: a queued entry whose tracker row moved on ------------

test("an entry whose row is Applied is retired: it can never be sent, so it must not read as pending work", () => {
  const r = staleActiveEntries(
    [{ id: "q-1", rowN: "145", stage: "prepared" }],
    [{ n: "145", status: "Applied" }],
  );
  assert.equal(r.length, 1);
  assert.equal(r[0].entry.id, "q-1");
  assert.match(r[0].reason, /#145 is Applied/);
});

test("an entry whose row is still Evaluated stays put", () => {
  const r = staleActiveEntries(
    [{ id: "q-1", rowN: "145", stage: "prepared" }],
    [{ n: "145", status: "Evaluated" }],
  );
  assert.deepEqual(r, []);
});

test("every active stage is eligible for retirement, and terminal stages are not touched", () => {
  const rows = [{ n: "1", status: "Rejected" }];
  for (const stage of ["queued", "prepared", "needs-you", "failed", "preparing"]) {
    assert.equal(staleActiveEntries([{ id: "q", rowN: "1", stage }], rows).length, 1, stage);
  }
  for (const stage of ["sent", "discarded"]) {
    assert.equal(staleActiveEntries([{ id: "q", rowN: "1", stage }], rows).length, 0, stage);
  }
});

test("a missing tracker row is a hiccup, not a verdict — the entry is left alone", () => {
  assert.deepEqual(staleActiveEntries([{ id: "q-1", rowN: "999", stage: "prepared" }], [{ n: "1", status: "Applied" }]), []);
});

test("an entry with no row number cannot be judged, so it is never retired", () => {
  assert.deepEqual(staleActiveEntries([{ id: "q-1", rowN: "", stage: "prepared" }], [{ n: "1", status: "Applied" }]), []);
});
