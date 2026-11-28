import { Suspense } from "react";
import { careerOpsRoot } from "@/lib/career-ops";
import { readAutoConfig, readQueue, budgetCounters, localToday } from "@/lib/auto/queue.mjs";
import { AutoQueueView, type Entry } from "@/components/auto/auto-queue-view";

export const dynamic = "force-dynamic"; // always read fresh local files

export const metadata = { title: "Auto · career-ops" };

export default function AutoPage() {
  const root = careerOpsRoot();
  const cfg = readAutoConfig(root);
  const queue = readQueue(root);
  const counters = budgetCounters(queue, localToday());
  return (
    <Suspense>
      <AutoQueueView
        initial={{
          ok: true,
          config: cfg.ok ? cfg.config : null,
          configError: cfg.ok ? null : cfg.error,
          paused: queue.paused === true,
          entries: queue.entries as Entry[],
          budget: cfg.ok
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
            : null,
        }}
      />
    </Suspense>
  );
}
