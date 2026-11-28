import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Byte-for-byte parity between the canonical engine and the web copy.
//
// web/src/lib/apply/answers-bank.mjs is a COPY of the repo-root
// lib/answers-bank.mjs, not an import: web/next.config.mjs pins the Turbopack
// root to web/, so the web bundle cannot reach the repo root. That is the
// same constraint lib/dir-lock.mjs documents, solved the same way — one
// canonical file, a byte-identical copy, and a test that fails on the first
// byte of drift, so the two halves can never disagree about what a bank entry
// means. Edit the ROOT file and copy it across, never the other way round.
// (If this test fails: cp lib/answers-bank.mjs web/src/lib/apply/answers-bank.mjs)

const here = dirname(fileURLToPath(import.meta.url));
const rootFile = join(here, "..", "..", "..", "lib", "answers-bank.mjs");
const webFile = join(here, "..", "..", "src", "lib", "apply", "answers-bank.mjs");

test("the web engine is byte-identical to the root engine", () => {
  const root = readFileSync(rootFile, "utf-8");
  const web = readFileSync(webFile, "utf-8");
  assert.equal(web, root);
});
