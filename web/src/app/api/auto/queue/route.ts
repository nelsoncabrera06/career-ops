import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { readAutoConfig, readQueue, writeQueue, budgetCounters, localToday } from "@/lib/auto/queue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET: everything the /auto page needs in one read — the queue, the policy,
// and the budget as the user experiences it ("N of 12 left today"). A config
// that does not parse is surfaced as configError, not defaulted silently.
export async function GET() {
  const root = careerOpsRoot();
  const cfg = readAutoConfig(root);
  const queue = readQueue(root);
  const counters = budgetCounters(queue, localToday());
  const budget = cfg.ok
    ? {
        cap: cfg.config.daily_cap,
        remaining: Math.max(0, cfg.config.daily_cap - counters.submittedToday),
        submittedToday: counters.submittedToday,
        byPortal: Object.fromEntries(
          Object.entries(cfg.config.portal_caps).map(([portal, cap]) => [
            portal,
            { cap, remaining: Math.max(0, cap - (counters.portalSubmittedToday[portal] ?? 0)) },
          ]),
        ),
      }
    : null;
  return NextResponse.json({
    ok: true,
    config: cfg.ok ? cfg.config : null,
    configError: cfg.ok ? null : cfg.error,
    paused: queue.paused === true,
    entries: queue.entries,
    budget,
  });
}

// PATCH: the kill switch. Pausing stops the working loop AND makes
// /api/auto/prepare refuse new work — one button, no flags to remember.
export async function PATCH(req: Request) {
  let body: { paused?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  if (typeof body.paused !== "boolean") {
    return NextResponse.json({ error: "paused must be a boolean" }, { status: 400 });
  }
  const root = careerOpsRoot();
  const queue = await writeQueue(root, (q) => ({ ...q, paused: body.paused === true }));
  return NextResponse.json({ ok: true, paused: queue.paused === true });
}
