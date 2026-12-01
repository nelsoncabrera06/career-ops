import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Byte-for-byte parity between the canonical slot engine and the web copy.
//
// Same constraint and same remedy as answers-bank-parity.test.mjs: web/ cannot
// import from the repo root (web/next.config.mjs pins the Turbopack root to
// web/), so lib/field-slots.mjs is copied rather than imported. Edit the ROOT
// file and copy it across, never the other way round.
//
// The copy must also stay able to load: field-slots.mjs imports its sibling
// './answers-bank.mjs', which resolves in BOTH locations only because the web
// copy lives in the same directory as the web copy of the bank engine. The
// import check below pins that, so a future move cannot leave the copy pointing
// at a file that does not exist there.
// (If this test fails: cp lib/field-slots.mjs web/src/lib/apply/field-slots.mjs)

const here = dirname(fileURLToPath(import.meta.url));
const rootFile = join(here, "..", "..", "..", "lib", "field-slots.mjs");
const webFile = join(here, "..", "..", "src", "lib", "apply", "field-slots.mjs");

test("the web slot engine is byte-identical to the root engine", () => {
  const root = readFileSync(rootFile, "utf-8");
  const web = readFileSync(webFile, "utf-8");
  assert.equal(web, root);
});

test("the web copy resolves its sibling bank engine", async () => {
  const mod = await import(new URL(webFile, `file://${here}/`).href);
  assert.equal(typeof mod.planWithSlots, "function");
  assert.equal(typeof mod.detectSlot, "function");
  assert.equal(typeof mod.matchOption, "function");
});
