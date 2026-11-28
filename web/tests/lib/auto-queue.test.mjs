import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readQueue,
  writeQueue,
  addEntries,
  updateEntry,
  discardEntry,
  activeUrls,
  budgetCounters,
  readAutoConfig,
  portalOfUrl,
  readBlacklist,
  blacklisted,
  localToday,
  parseScoreCell,
  AUTO_QUEUE_FILE,
  AUTO_CONFIG_FILE,
} from "../../src/lib/auto/queue.mjs";

const root = mkdtempSync(join(tmpdir(), "auto-queue-"));
test.after(() => rmSync(root, { recursive: true, force: true }));

const item = (over = {}) => ({
  company: "Acme",
  role: "Platform Engineer",
  url: "https://job-boards.greenhouse.io/acme/123",
  portal: "greenhouse",
  rowN: "141",
  score: 4.2,
  ...over,
});

// --- read/write round-trip ---------------------------------------------------

test("a missing queue reads as empty, not as an error", () => {
  assert.deepEqual(readQueue(root), { version: 1, paused: false, entries: [] });
});

test("addEntries persists to data/auto-queue.json with the full entry shape", async () => {
  const { added } = await addEntries(root, [item()]);
  assert.equal(added.length, 1);
  const entry = added[0];
  assert.equal(entry.stage, "queued");
  assert.equal(entry.company, "Acme");
  assert.equal(entry.rowN, "141");
  assert.match(entry.id, /^q-[0-9a-f]{8}$/);
  const onDisk = JSON.parse(readFileSync(join(root, AUTO_QUEUE_FILE), "utf-8"));
  assert.equal(onDisk.entries.length, 1);
  assert.equal(onDisk.entries[0].id, entry.id);
});

test("re-adding the same URL does not duplicate the active entry", async () => {
  const { added } = await addEntries(root, [item()]);
  assert.equal(added.length, 0);
  assert.equal(readQueue(root).entries.length, 1);
});

test("an unparseable queue reads as empty — the daily .bak is the recovery", () => {
  const brokenRoot = mkdtempSync(join(tmpdir(), "auto-queue-brk-"));
  try {
    mkdirSync(join(brokenRoot, "data"), { recursive: true });
    writeFileSync(join(brokenRoot, AUTO_QUEUE_FILE), "{broken", "utf-8");
    assert.deepEqual(readQueue(brokenRoot).entries, []);
  } finally {
    rmSync(brokenRoot, { recursive: true, force: true });
  }
});

// --- stages and activeUrls ---------------------------------------------------

test("updateEntry patches, discardEntry retires, activeUrls tracks the working set", async () => {
  const { added } = await addEntries(root, [item({ url: "https://x/j/9", rowN: "142" })]);
  const id = added[0].id;
  const patched = await updateEntry(root, id, { stage: "prepared", prep: { fieldCount: 3 } });
  assert.equal(patched.stage, "prepared");
  assert.equal(patched.prep.fieldCount, 3);
  assert.equal(patched.id, id);

  assert.deepEqual(activeUrls(readQueue(root)).length, 2);
  await discardEntry(root, id);
  const after = readQueue(root);
  assert.equal(after.entries.find((e) => e.id === id).stage, "discarded");
  assert.equal(after.entries.find((e) => e.id === id).discardedAt != null, true);
  // discarded keeps the record — activeUrls lets the URL back into planning
  assert.equal(activeUrls(after).length, 1);
});

test("updateEntry of an unknown id returns null and writes nothing", async () => {
  const before = readFileSync(join(root, AUTO_QUEUE_FILE), "utf-8");
  assert.equal(await updateEntry(root, "q-nope", { stage: "sent" }), null);
  assert.equal(readFileSync(join(root, AUTO_QUEUE_FILE), "utf-8"), before);
});

// --- budget counters -----------------------------------------------------------

test("budgetCounters counts only TODAY's sends, per portal", () => {
  const today = "2026-11-28";
  const queue = {
    entries: [
      { stage: "sent", sentAt: "2026-11-28T08:01:00.000Z", portal: "linkedin" },
      { stage: "sent", sentAt: "2026-11-28T09:00:00.000Z", portal: "linkedin" },
      { stage: "sent", sentAt: "2026-11-27T09:00:00.000Z", portal: "linkedin" }, // yesterday
      { stage: "sent", sentAt: null, portal: "greenhouse" }, // never actually sent
      { stage: "prepared", sentAt: "2026-11-28T10:00:00.000Z", portal: "greenhouse" }, // not sent yet
    ],
  };
  assert.deepEqual(budgetCounters(queue, today), {
    submittedToday: 2,
    portalSubmittedToday: { linkedin: 2 },
  });
});

test("localToday is the local calendar day, injectable for tests", () => {
  // 2026-11-28 23:30 in UTC-3 is still Nov 28 locally; the sv format is YYYY-MM-DD.
  assert.equal(localToday(new Date("2026-11-28T23:30:00-03:00")), "2026-11-28");
});

// --- config ---------------------------------------------------------------------

test("a missing config reads as the defaults; a malformed one is refused", () => {
  const missing = readAutoConfig(root);
  assert.equal(missing.ok, true);
  assert.equal(missing.config.daily_cap, 12);

  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(join(root, AUTO_CONFIG_FILE), "mode: full-auto\n", "utf-8");
  const bad = readAutoConfig(root);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /mode must be one of/);

  writeFileSync(join(root, AUTO_CONFIG_FILE), "daily_cap: 30\n", "utf-8");
  const partial = readAutoConfig(root);
  assert.equal(partial.ok, true);
  assert.equal(partial.config.daily_cap, 30);
  assert.equal(partial.config.portal_caps.linkedin, 5);
});

// --- portal classification --------------------------------------------------------

test("parseScoreCell reads the tracker's raw score cell honestly", () => {
  assert.equal(parseScoreCell("4.2/5"), 4.2);
  assert.equal(parseScoreCell("3/5"), 3);
  assert.equal(parseScoreCell("N/A"), null);
  assert.equal(parseScoreCell("—"), null);
  assert.equal(parseScoreCell(""), null);
  assert.equal(parseScoreCell(undefined), null);
  assert.equal(parseScoreCell("not a score"), null);
});

test("portalOfUrl classifies LinkedIn and the ATS four; lookalikes cannot spoof", () => {
  assert.equal(portalOfUrl("https://www.linkedin.com/jobs/view/123"), "linkedin");
  assert.equal(portalOfUrl("https://job-boards.greenhouse.io/acme/1"), "greenhouse");
  assert.equal(portalOfUrl("https://jobs.lever.co/acme/2"), "lever");
  assert.equal(portalOfUrl("https://jobs.ashbyhq.com/acme/3"), "ashby");
  assert.equal(portalOfUrl("https://acme.wd1.myworkdayjobs.com/x"), "workday");
  assert.equal(portalOfUrl("https://www.zonajobs.com.ar/a/1"), "navent");
  assert.equal(portalOfUrl("https://www.bumeran.com.ar/empleo/1"), "navent");
  // lookalikes: substring hosts are NOT their base
  assert.equal(portalOfUrl("https://greenhouse.io.evil.com/1"), null);
  assert.equal(portalOfUrl("https://notlinkedin.example.com/1"), null);
  assert.equal(portalOfUrl("not a url"), null);
});

// --- blacklist ---------------------------------------------------------------------

test("blacklist: checklist rows and bare names both read; matching is contains-based", () => {
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "data", "blacklist.md"), "# Do not apply\n\n- [x] Acme Corp\n- Spammy Startup SA\n", "utf-8");
  const list = readBlacklist(root);
  assert.deepEqual(list, ["acme corp", "spammy startup sa"]);
  assert.equal(blacklisted("Acme Corp Argentina", list), true);
  assert.equal(blacklisted("Other Co", list), false);
});

test("an absent blacklist reads as empty and blocks nothing", () => {
  const otherRoot = mkdtempSync(join(tmpdir(), "auto-queue-bla-"));
  try {
    assert.deepEqual(readBlacklist(otherRoot), []);
    assert.equal(blacklisted("Anyone", readBlacklist(otherRoot)), false);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

// --- the serialize chain ------------------------------------------------------------

test("concurrent writers serialize: every entry survives", async () => {
  const otherRoot = mkdtempSync(join(tmpdir(), "auto-queue-conc-"));
  try {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => addEntries(otherRoot, [item({ url: `https://x/j/${i}`, rowN: String(200 + i) })])),
    );
    assert.equal(readQueue(otherRoot).entries.length, 10);
    assert.equal(existsSync(join(otherRoot, AUTO_QUEUE_FILE)), true);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
});
