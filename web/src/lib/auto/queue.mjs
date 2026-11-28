// web/src/lib/auto/queue.mjs — the auto queue store (data/auto-queue.json).
//
// The orchestrator's persistent side: which postings are queued for
// preparation, what was prepared for each (the exact answers payload, the
// screenshot, the issues), and what was sent when. Everything the approval
// flow needs to be honest — the queue entry IS the record of what the tool
// intends to do in your name, which is why it is a user-layer file under
// data/, not web-private state.
//
// Store mechanics follow the two in-repo precedents exactly (job-notes.mjs,
// model-prefs.mjs): an in-process promise chain serializes every
// read-modify-write; the write itself is a unique tmp file + rename in the
// same directory; a .bak-YYYYMMDD beside the file keeps one recoverable copy
// per day. A missing OR unparseable file reads as an EMPTY queue — the .bak
// is right there to recover from, and a broken JSON file must not brick the
// page that shows the queue.
//
// Session handles (sessionId) are recorded for the live window only; sessions
// are in-memory (15-min prune), so a "prepared" entry is fully self-contained
// (answers + cv path + screenshot) and the send step re-opens and re-fills.
// The answers bank makes that refill deterministic, which is what lets the
// queue survive restarts without lying about what it holds.
//
// Plain .mjs so `node --test` can exercise it against a temp dir.

import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { randomUUID } from "node:crypto";
import * as yaml from "js-yaml";
import { normalizeAutoConfig } from "./plan.mjs";

export const AUTO_QUEUE_FILE = join("data", "auto-queue.json");
export const AUTO_CONFIG_FILE = join("config", "auto-apply.yml");

export const STAGES = Object.freeze([
  "queued", // plan says prepare; nothing done yet
  "preparing", // a prepare run holds it
  "prepared", // form filled + verified + screenshot — WAITING FOR YOUR CLICK
  "needs-you", // blocked: captcha, login wall, unanswerable question
  "failed", // preparation failed; retryable
  "sent", // approved and submitted (Fase 2c fills sentAt)
  "discarded", // you removed it
]);
const ACTIVE_STAGES = new Set(["queued", "preparing", "prepared", "needs-you", "failed"]);

// ─────────────────────────────────────────────────────────── small helpers

/** Local calendar day as YYYY-MM-DD — same rule as the core's
 *  lib/local-today.mjs (#2765): "today" is where the user is, not UTC. */
export function localToday(now = new Date()) {
  return new Date(now).toLocaleDateString("sv");
}

/** Portal key for the caps. Extends sourceFromUrl (greenhouse/lever/ashby/
 *  workday) with the two families it returns null for: LinkedIn (the 5/day
 *  Easy-Apply pact) and the Navent boards (zonajobs/bumeran/computrabajo). */
export function portalOfUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const under = (base) => host === base || host.endsWith(`.${base}`);
  if (/(^|\.)linkedin\.com$/.test(host)) return "linkedin";
  if (under("greenhouse.io")) return "greenhouse";
  if (under("lever.co")) return "lever";
  if (under("ashbyhq.com")) return "ashby";
  if (under("myworkdayjobs.com") || under("workday.com")) return "workday";
  if (under("zonajobs.com") || under("zonajobs.com.ar") || under("bumeran.com") || under("bumeran.com.ar") || under("computrabajo.com") || under("computrabajo.com.ar")) return "navent";
  return null;
}

/** data/blacklist.md → lowercase company tokens (opt-in, never auto-written;
 *  an absent file is an empty list). A blacklist line may be a bare name or a
 *  checklist row; both are stripped to the company text. */
export function readBlacklist(root) {
  const file = join(root, "data", "blacklist.md");
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf-8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith("<!--")) continue;
    const stripped = t.replace(/^-\s*(?:\[[ xX]\]\s*)?/, "").replace(/\*+/g, "").trim();
    if (!stripped || stripped.startsWith("#")) continue;
    out.push(stripped.toLowerCase());
  }
  return out;
}

export function blacklisted(company, list) {
  if (!list.length) return false;
  const c = String(company ?? "").toLowerCase();
  return list.some((entry) => (entry.length >= 3 && c.includes(entry)) || c === entry);
}

/** Tracker score cell ("4.2/5", "N/A", "—", "") → number | null. The cell is
 *  the raw markdown string; anything that does not read as X[.Y]/5 is "not
 *  scored", which planQueue holds with a reason instead of guessing. */
export function parseScoreCell(cell) {
  const hit = /^\s*(\d+(?:\.\d+)?)\s*\/\s*5/.exec(String(cell ?? ""));
  if (!hit) return null;
  const value = Number(hit[1]);
  return Number.isFinite(value) ? value : null;
}

// ────────────────────────────────────────────── config (auto-apply.yml)

/**
 * @typedef {Object} AutoConfig
 * @property {string} mode                 "queue" | "off"
 * @property {number} daily_cap
 * @property {number} prepare_min_score
 * @property {Record<string, number>} portal_caps
 */

/**
 * @typedef {Object} AutoQueue
 * @property {number} version
 * @property {boolean} paused
 * @property {object[]} entries
 */

/**
 * Read config/auto-apply.yml. Missing file → defaults (the queue mode is
 * SAFE to default to: it prepares but never sends). Malformed YAML or a
 * malformed shape → refused with a message the UI shows, because a policy
 * that silently defaults is worse than an error ("a missing file is not a
 * malformed file").
 *
 * @param {string} root
 * @returns {{ok: true, config: AutoConfig, file: string} | {ok: false, error: string}}
 */
export function readAutoConfig(root) {
  const file = join(root, AUTO_CONFIG_FILE);
  if (!existsSync(file)) return { ok: true, config: normalizeAutoConfig(undefined).config, file };
  let raw;
  try {
    raw = yaml.load(readFileSync(file, "utf-8"));
  } catch (err) {
    return { ok: false, error: `config/auto-apply.yml does not parse: ${err.message}` };
  }
  const normalized = normalizeAutoConfig(raw);
  if (!normalized.ok) return { ok: false, error: `config/auto-apply.yml: ${normalized.error}` };
  return { ok: true, config: normalized.config, file };
}

// ────────────────────────────────────────────────────── the queue store

/**
 * Tolerant read, the job-notes precedent: missing OR unparseable → empty
 *  (the daily .bak beside it is the recovery path, and the page must not
 *  brick). Unknown stages are kept as-is so a newer build's entries survive
 *  an older reader without being rewritten.
 *
 * @param {string} root
 * @returns {AutoQueue}
 */
export function readQueue(root) {
  const file = join(root, AUTO_QUEUE_FILE);
  if (!existsSync(file)) return { version: 1, paused: false, entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return {
      version: 1,
      paused: parsed?.paused === true,
      entries: Array.isArray(parsed?.entries) ? parsed.entries : [],
    };
  } catch {
    return { version: 1, paused: false, entries: [] };
  }
}

const chain = { current: Promise.resolve() };
/** Serialize every read-modify-write; the routes' handlers all funnel their
 *  writes through this so two tabs (or a scheduled cycle mid-prepare) cannot
 *  interleave an add and an update. */
export function serialize(fn) {
  const run = chain.current.then(fn, fn);
  chain.current = run.catch(() => {});
  return run;
}

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function backupOnce(file, today) {
  const bak = `${file}.bak-${today.replaceAll("-", "")}`;
  if (!existsSync(bak) && existsSync(file)) {
    try {
      writeFileSync(bak, readFileSync(file));
    } catch {
      /* best-effort */
    }
  }
}

/** Write under the serialize chain: daily .bak, then atomic tmp+rename.
 *
 * @param {string} root
 * @param {(queue: AutoQueue) => object} mutate
 *   Read-modify-write: receives the freshly read queue, returns the next one.
 * @returns {Promise<AutoQueue>} the queue as written.
 */
export function writeQueue(root, mutate) {
  const file = join(root, AUTO_QUEUE_FILE);
  const today = localToday();
  return serialize(() => {
    const queue = readQueue(root);
    const next = mutate(queue);
    const data = next ?? queue;
    backupOnce(file, today);
    atomicWriteJson(file, data);
    return data;
  });
}

export function newEntryId() {
  return `q-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

/**
 * @param {string} root
 * @param {Array<{company: string, role: string, url: string, portal: string|null, rowN: string|number, score: number|null}>} items
 * @returns {Promise<{queue: AutoQueue, added: object[]}>}
 */
export async function addEntries(root, items) {
  /** @type {object[]} */
  const added = [];
  const queue = await writeQueue(root, (current) => {
    const active = new Set(activeUrls(current));
    for (const item of items ?? []) {
      if (!item?.url || active.has(item.url)) continue;
      const entry = {
        id: newEntryId(),
        createdAt: new Date().toISOString(),
        company: String(item.company ?? ""),
        role: String(item.role ?? ""),
        url: String(item.url),
        portal: item.portal ?? null,
        rowN: item.rowN != null ? String(item.rowN) : "",
        score: typeof item.score === "number" ? item.score : null,
        stage: "queued",
        attempts: 0,
        prep: null,
        blocked: null,
        error: null,
        sentAt: null,
        discardedAt: null,
      };
      current.entries.push(entry);
      added.push(entry);
      active.add(entry.url);
    }
    return current;
  });
  return { queue, added };
}

/** Patch one entry (stage transitions, prep payload, errors). Returns the
 *  updated entry or null when the id is unknown. */
export function updateEntry(root, id, patch) {
  return writeQueue(root, (queue) => {
    const idx = queue.entries.findIndex((e) => e.id === id);
    if (idx < 0) return queue;
    queue.entries[idx] = { ...queue.entries[idx], ...patch, id: queue.entries[idx].id };
    return queue;
  }).then((queue) => queue.entries.find((e) => e.id === id) ?? null);
}

/** Remove an entry from the working set (stage → discarded, never deleted:
 *  the queue's history is part of the audit trail). */
export function discardEntry(root, id) {
  return updateEntry(root, id, { stage: "discarded", discardedAt: new Date().toISOString() });
}

/** URLs an active decision still owns — re-planning skips these. */
export function activeUrls(queue) {
  return (queue?.entries ?? []).filter((e) => ACTIVE_STAGES.has(e.stage)).map((e) => e.url);
}

/** Today's consumption, for planQueue's counters. Only the queue's own sends
 *  count: an application you sent by hand through the tracker is not the
 *  orchestrator's budget to spend or see.
 *
 * @param {{entries?: object[]}} queue
 * @param {string} [today]
 * @returns {{submittedToday: number, portalSubmittedToday: Record<string, number>}}
 */
export function budgetCounters(queue, today = localToday()) {
  const counters = { submittedToday: 0, portalSubmittedToday: {} };
  for (const e of queue?.entries ?? []) {
    if (e.stage !== "sent" || !e.sentAt) continue;
    if (String(e.sentAt).slice(0, 10) !== today) continue;
    counters.submittedToday += 1;
    if (e.portal) counters.portalSubmittedToday[e.portal] = (counters.portalSubmittedToday[e.portal] ?? 0) + 1;
  }
  return counters;
}
