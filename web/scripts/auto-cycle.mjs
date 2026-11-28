#!/usr/bin/env node

// auto-cycle.mjs — the unattended driver for the auto queue.
//
// The /auto page drives the same three endpoints with buttons; this script
// drives them with fetch, so attended and unattended runs are ONE code path —
// the scheduler can never drift from what the user sees in the queue.
//
//   POST /api/auto/queue/build   decide what deserves preparation
//   POST /api/auto/prepare {id} one entry at a time (each its own request,
//                               so a crash loses one entry's progress)
//   GET  /api/auto/queue        the summary we print at the end
//
// It refuses politely when the web app is not running: launchd will try
// again tomorrow, and a missing app must not read as "prepare everything
// failed". Paused mode is honored by the endpoints themselves.
//
// Env:
//   CO_WEB_BASE   base URL of the local web app (default http://localhost:3000)
//   CO_CLI_ID     the CLI to draft with (the one your Config page selected,
//                 e.g. opencode) — the same cliId the /auto page passes.
//                 Without it the route falls back to the detection default,
//                 which can pick an unpinned CLI and get refused.
//
// Exit codes: 0 ran (even if zero entries prepared), 1 the app is
// unreachable or refused every step, 2 usage.

const BASE = (process.env.CO_WEB_BASE || "http://localhost:3000").replace(/\/+$/, "");

async function main() {
  const alive = await fetch(`${BASE}/api/auto/queue`, { cache: "no-store" }).then((r) => r.ok).catch(() => false);
  if (!alive) {
    console.error(`the web app is not reachable at ${BASE} — run it first (npm --prefix web run dev), or let launchd retry tomorrow`);
    process.exit(1);
  }

  const build = await fetch(`${BASE}/api/auto/queue/build`, { method: "POST" }).then((r) => r.json()).catch(() => null);
  if (!build || build.ok !== true) {
    console.error("build failed:", build?.error ?? build?.note ?? "unknown");
    process.exit(1);
  }
  console.log(`build: +${build.added.length} a preparar · ${build.held.length} retenidas · ${build.skipped.length} fuera de política`);

  for (const entry of build.added) {
    console.log(`\n=== ${entry.company} · ${entry.role} (${entry.id}) ===`);
    const res = await fetch(`${BASE}/api/auto/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: entry.id, ...(process.env.CO_CLI_ID ? { cliId: process.env.CO_CLI_ID } : {}) }),
    }).catch(() => null);
    if (!res || !res.ok || !res.body) {
      const err = res ? await res.json().catch(() => ({})) : {};
      console.error(`  ✖ ${err.error ?? "unreachable"}`);
      continue; // one entry's failure never stops the batch
    }
    // Stream the NDJSON log lines as they come — the same lines the queue
    // page shows live.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const evt = JSON.parse(line);
          if (evt.t === "log") console.log(`  ${evt.m}`);
          if (evt.t === "error") console.error(`  ✖ ${evt.m}`);
        } catch {
          /* partial line */
        }
      }
    }
  }

  const final = await fetch(`${BASE}/api/auto/queue`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
  if (final) {
    const byStage = {};
    for (const e of final.entries ?? []) byStage[e.stage] = (byStage[e.stage] ?? 0) + 1;
    console.log("\nqueue:", JSON.stringify(byStage));
    if (final.budget) console.log(`budget: ${final.budget.remaining}/${final.budget.cap} envíos hoy`);
  }
  process.exit(0);
}

main();
