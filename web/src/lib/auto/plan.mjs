// web/src/lib/auto/plan.mjs — the orchestrator's decision core. PURE.
//
// Decides WHICH tracked postings deserve preparation, never HOW anything is
// done. The split is the same one the inbox learned the hard way: the value
// of an automation surface is that its policy is visible and testable, so
// the rules live here — thresholds, caps, dedup, state gates — and everything
// else (sessions, planners, browsers) only executes what this file decides.
//
// The rules encode the pact the user set with the fork (config/auto-apply.yml):
//   - queue mode: everything is prepared and waits for the click;
//   - daily_cap (default 12, adjustable): preparation never exceeds the
//     REMAINING budget, so the queue cannot stockpile more than can be sent;
//   - LinkedIn Easy Apply: its own ceiling, 5/day, whatever room is left;
//   - prepare_min_score 4.0: the project's own "discouraged below" line.
//
// What this module deliberately does NOT decide:
//   - whether a report is good enough (the evaluation already did);
//   - which ATS quirks apply (the session layer owns that);
//   - what "submitted" means (the queue store records it; this only counts).
//
// Plain .mjs, no imports, so `node --test` loads it with no build step.

export const DEFAULT_AUTO_CONFIG = Object.freeze({
  mode: "queue",
  daily_cap: 12,
  // The owner's line (2026-11-28): upstream's 4.0 "discouraged below" felt
  // too strict for this fork's volume. The explicit config file is what
  // governs; this default is the missing-file fallback and follows it.
  prepare_min_score: 3.0,
  portal_caps: Object.freeze({ linkedin: 5 }),
});

const VALID_MODES = new Set(["queue", "off"]);

const number = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Validate and normalize a raw config object (parsed YAML). Missing file →
 * the caller passes nothing and gets DEFAULTS; a malformed file is NOT
 * silently defaulted ("a missing file is not a malformed file") — it is
 * refused with a message the user can act on, because a policy that
 * pretends to be 12/day while the file says 30 is worse than an error.
 *
 * @param {unknown} raw
 * @returns {{ok: true, config: object} | {ok: false, error: string}}
 */
export function normalizeAutoConfig(raw) {
  if (raw == null) return { ok: true, config: { ...DEFAULT_AUTO_CONFIG } };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "auto-apply config must be a mapping" };

  const mode = raw.mode === undefined ? DEFAULT_AUTO_CONFIG.mode : String(raw.mode);
  if (!VALID_MODES.has(mode)) return { ok: false, error: `mode must be one of: ${[...VALID_MODES].join(", ")} (got '${mode}')` };

  const daily_cap = raw.daily_cap === undefined ? DEFAULT_AUTO_CONFIG.daily_cap : number(raw.daily_cap);
  if (daily_cap == null || !Number.isInteger(daily_cap) || daily_cap < 0 || daily_cap > 200) {
    return { ok: false, error: "daily_cap must be an integer between 0 and 200" };
  }

  const prepare_min_score = raw.prepare_min_score === undefined ? DEFAULT_AUTO_CONFIG.prepare_min_score : number(raw.prepare_min_score);
  if (prepare_min_score == null || prepare_min_score < 0 || prepare_min_score > 5) {
    return { ok: false, error: "prepare_min_score must be a number between 0 and 5" };
  }

  const capsIn = raw.portal_caps && typeof raw.portal_caps === "object" && !Array.isArray(raw.portal_caps) ? raw.portal_caps : null;
  // Partial-override semantics: an omitted key inherits the default cap, so
  // a config that only tunes daily_cap does not silently uncap LinkedIn.
  const portal_caps = { ...DEFAULT_AUTO_CONFIG.portal_caps };
  if (capsIn) {
    for (const [portal, cap] of Object.entries(capsIn)) {
      const value = number(cap);
      if (value == null || !Number.isInteger(value) || value < 0) {
        return { ok: false, error: `portal_caps.${portal} must be a non-negative integer` };
      }
      portal_caps[portal] = value;
    }
  }

  return { ok: true, config: { mode, daily_cap, prepare_min_score, portal_caps } };
}

/**
 * @typedef {Object} PlanRow — a tracked posting, already evaluated.
 * @property {string} n              tracker row number
 * @property {string} company
 * @property {string} role
 * @property {string} url            the posting URL (apply target)
 * @property {string} status         canonical tracker status
 * @property {number|null} score    A–F score, null when not scored
 * @property {string|null} [portal] ATS source key (sourceFromUrl's value)
 */

/**
 * @typedef {Object} PlanCounters — what today already consumed.
 * @property {number} submittedToday
 * @property {Record<string, number>} portalSubmittedToday
 */

/**
 * Decide which rows the orchestrator may prepare.
 *
 * `prepare` fills the remaining daily budget in row order — the cap applies
 * WITHIN the batch, so a 40-row backlog with budget 2 prepares 2 and HOLDS
 * the rest with the reason, not silently drops them.
 *
 * @param {{rows: PlanRow[], config: object, counters: PlanCounters, queueUrls?: Iterable<string>}} input
 * @returns {{prepare: PlanRow[], held: {row: PlanRow, reason: string}[], skipped: {row: PlanRow, reason: string}[], budget: {global: number, byPortal: Record<string, number>}}}
 */
export function planQueue({ rows, config, counters, queueUrls = [] }) {
  const cfg = normalizeAutoConfig(config).config;
  const queued = new Set(queueUrls);
  const held = [];
  const skipped = [];
  const prepare = [];

  const globalRemaining = Math.max(0, cfg.daily_cap - (counters?.submittedToday ?? 0));
  const byPortal = {};
  for (const [portal, cap] of Object.entries(cfg.portal_caps)) {
    byPortal[portal] = Math.max(0, cap - (counters?.portalSubmittedToday?.[portal] ?? 0));
  }
  let budget = globalRemaining;

  if (cfg.mode === "off") {
    return {
      prepare: [],
      held: [],
      skipped: (rows ?? []).map((row) => ({ row, reason: "auto-apply is off (config mode: off)" })),
      budget: { global: 0, byPortal },
    };
  }

  for (const row of rows ?? []) {
    const url = String(row?.url ?? "").trim();
    const score = number(row?.score);
    const status = String(row?.status ?? "").trim();
    const portal = String(row?.portal ?? "").trim().toLowerCase();

    if (!url) { skipped.push({ row, reason: "no posting URL — the form cannot be opened" }); continue; }
    if (queued.has(url)) { skipped.push({ row, reason: "already in the auto queue" }); continue; }
    if (status && status.toLowerCase() !== "evaluated") {
      skipped.push({ row, reason: `state is ${status}, not Evaluated — applications in flight or closed are never re-prepared` });
      continue;
    }
    if (score == null) { skipped.push({ row, reason: "not scored yet — run the evaluation first" }); continue; }
    if (score < cfg.prepare_min_score) { held.push({ row, reason: `score ${score} below the ${cfg.prepare_min_score} threshold` }); continue; }
    if (budget <= 0) { held.push({ row, reason: "daily cap reached — the queue never stocks more than can be sent today" }); continue; }
    if (cfg.portal_caps[portal] !== undefined && byPortal[portal] <= 0) {
      held.push({ row, reason: `${portal} cap reached for today (portal_caps.${portal})` });
      continue;
    }

    prepare.push(row);
    // Intra-batch dedup: two tracker rows carrying the same posting URL are
    // one application; the second is skipped, not prepared twice.
    queued.add(url);
    budget -= 1;
    if (cfg.portal_caps[portal] !== undefined) byPortal[portal] -= 1;
  }

  return { prepare, held, skipped, budget: { global: budget, byPortal } };
}

/**
 * Queue entries whose reason to exist has expired.
 *
 * An entry is queued FOR a tracker row that is Evaluated. The moment the row
 * moves on — you applied by hand, the company rejected you, you discarded it —
 * the entry is a zombie: prepare and send both refuse it (they re-check the
 * row), so it cannot be acted on, but it keeps sitting in the list looking like
 * work in progress. That is exactly what happened to the first real
 * application: submitted by hand, tracker set to Applied, entry still "active".
 *
 * Retiring it is also the double-application guard: a row that already went out
 * must never be re-prepared, and it will never come back here because the state
 * is no longer Evaluated.
 *
 * Pure over (entries, rows) so the policy is testable without a browser or a
 * clock. An entry with no rowN, or whose row is missing entirely, is left
 * ALONE: a tracker hiccup must not silently discard queued work.
 *
 * @param {Array<{id: string, rowN?: string, stage: string}>} entries
 * @param {Array<{n: string, status: string}>} rows
 * @returns {Array<{entry: object, reason: string}>}
 */
export function staleActiveEntries(entries, rows) {
  const byN = new Map((rows ?? []).map((r) => [String(r?.n ?? ""), r]));
  const stale = [];
  for (const entry of entries ?? []) {
    if (!["queued", "preparing", "prepared", "needs-you", "failed"].includes(String(entry?.stage ?? ""))) continue;
    const n = String(entry?.rowN ?? "").trim();
    if (!n) continue;
    const row = byN.get(n);
    if (!row) continue;
    const status = String(row.status ?? "").trim();
    if (!status || status.toLowerCase() === "evaluated") continue;
    stale.push({ entry, reason: `tracker row #${n} is ${status} — the queue entry is retired (nothing was sent)` });
  }
  return stale;
}
