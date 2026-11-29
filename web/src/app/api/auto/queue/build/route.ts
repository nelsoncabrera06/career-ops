import { NextResponse } from "next/server";
import { careerOpsRoot, readApplications } from "@/lib/career-ops";
import { planQueue, staleActiveEntries } from "@/lib/auto/plan.mjs";
import { cellUrl } from "@/lib/job-pipeline-link.mjs";
import {
  readAutoConfig, readQueue, addEntries, budgetCounters, activeUrls,
  portalOfUrl, readBlacklist, blacklisted, parseScoreCell, localToday, updateEntry,
} from "@/lib/auto/queue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Build the queue: decide which tracked postings deserve preparation, and
// record them. Pure policy — openSession/fillSession never run here — so
// this endpoint is cheap, idempotent (URLs already active are skipped) and
// safe to call as often as the user likes.
//
// The plan is the pact, executable: Evaluated rows above the threshold,
// within the remaining daily budget, under the per-portal caps (LinkedIn
// 5/day), minus the blacklist, minus whatever is already queued. Every row
// NOT prepared gets a reason — held (policy says not now) or skipped (policy
// says not ever) — because a queue that silently drops candidates is a queue
// the user cannot trust.
export async function POST() {
  const root = careerOpsRoot();
  const cfg = readAutoConfig(root);
  if (!cfg.ok) return NextResponse.json({ ok: false, error: cfg.error }, { status: 400 });
  if (cfg.config.mode === "off") {
    return NextResponse.json({
      ok: true, added: [], held: [], skipped: [], budget: null, mode: "off",
      note: "auto-apply is off (config/auto-apply.yml mode: off)",
    });
  }

  const queue = readQueue(root);
  const counters = budgetCounters(queue, localToday());
  const blacklist = readBlacklist(root);

  // Tracker rows → plan rows. The score cell is the raw "4.2/5" string; N/A
  // and — parse to null, which planQueue holds as "not scored yet".
  // Application.url carries the RAW markdown cell (`[host](https://…)`),
  // so every URL passes through cellUrl — the same mirror the jobs page
  // uses — before it is stored anywhere the browser will navigate to.
  const allRows = readApplications()
    .map((a) => ({ ...a, url: cellUrl(String(a.url ?? "")) }))
    .filter((a) => /^https?:\/\//i.test(a.url))
    .map((a) => ({
      n: a.n,
      company: a.company,
      role: a.role,
      url: a.url,
      status: String(a.status ?? ""),
      score: parseScoreCell(a.score),
      portal: portalOfUrl(a.url),
    }));

  const blocked = allRows.filter((r) => blacklisted(r.company, blacklist));
  const allowed = allRows.filter((r) => !blacklisted(r.company, blacklist));

  const plan = planQueue({
    rows: allowed,
    config: cfg.config,
    counters,
    queueUrls: activeUrls(queue),
  });

  const { added } = await addEntries(
    root,
    plan.prepare.map((r) => ({
      company: r.company, role: r.role, url: r.url,
      portal: r.portal ?? null, rowN: r.n, score: r.score,
    })),
  );

  // Retire the zombies BEFORE reporting: an entry whose tracker row left
  // Evaluated (applied by hand, rejected, discarded) can never be prepared or
  // sent again, so leaving it in the list misrepresents it as work in progress.
  const stale = staleActiveEntries(
    readQueue(root).entries as { id: string; rowN?: string; stage: string }[],
    readApplications(),
  );
  const retired: { id: string; company: string; role: string; reason: string }[] = [];
  for (const { entry, reason } of stale) {
    const e = entry as { id: string; company: string; role: string };
    const updated = await updateEntry(root, e.id, {
      stage: "discarded",
      discardedAt: new Date().toISOString(),
      blocked: "row-moved",
      error: reason,
    }).catch(() => null);
    if (updated) retired.push({ id: e.id, company: e.company, role: e.role, reason });
  }

  return NextResponse.json({
    ok: true,
    mode: "queue",
    added,
    retired,
    held: plan.held,
    skipped: [
      ...plan.skipped,
      ...blocked.map((row) => ({ row, reason: "company is in data/blacklist.md" })),
    ],
    budget: plan.budget,
  });
}
