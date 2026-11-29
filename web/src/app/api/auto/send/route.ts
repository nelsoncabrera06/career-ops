import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { careerOpsRoot, readApplications, rootScript } from "@/lib/career-ops";
import { cellUrl } from "@/lib/job-pipeline-link.mjs";
import { openSession, getSession, fillSession, closeSession, handoffSession, submitSession } from "@/lib/apply/session";
import { matchAnswers, readableLabel } from "@/lib/auto/send-match.mjs";
import { readAutoConfig, readQueue, updateEntry, budgetCounters, localToday } from "@/lib/auto/queue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const execFileAsync = promisify(execFile);

// THE APPROVAL CLICK. The one route in this fork that submits a job
// application (FORK.md § Auto-apply; web/AGENTS.md rule 3's fork amendment:
// "the orchestrator may submit only on an explicit approval click in the queue
// UI or an explicit per-portal + score opt-in" — this is the first of those
// two; the second, config `portals.auto`, is Fase 3 and stays unread here).
//
// The contract that makes this safe to exist:
//   - only a "prepared" entry can be sent: the payload was reviewed;
//   - the payload sent is the payload approved — re-opened form, answers
//     mapped deterministically (native identity → label → position), never
//     re-drafted, never model-decided;
//   - every gate re-checks at send time: the tracker row must still be
//     Evaluated, the budget must still have room (this click is the point
//     the daily/portal caps are actually spent), the queue must not be
//     paused;
//   - "sent" is EARNED: a confirmation signal (or a clean navigation with no
//     error text) must be observed. An unconfirmed click lands in needs-you
//     with the window on-screen — never silently marked sent.
//   - Ashby never auto-submits (its anti-bot rejects it — modes/apply.md's
//     catalog): the entry goes straight to needs-you without a browser run.
//
// On a confirmed send: the tracker row moves to Applied through the canonical
// writer (set-status.mjs, the same execFile /api/whats-new/applied uses), and
// its status hook seeds the follow-up for free. The queue records the
// evidence: what was clicked, where it landed, the after-shot.

type PrepField = {
  id: string; type: string; label: string; required: boolean;
  options: string[] | null; nativeId: string | null; nativeName: string | null;
  combobox?: boolean;
};
type DraftAnswer = { value: string; needs_confirmation: boolean; from_bank?: boolean };
type QueueEntry = {
  id: string; company: string; role: string; url: string; portal: string | null;
  rowN: string; score: number | null; stage: string;
  prep: null | {
    title: string; sessionId?: string; fieldCount: number; fields: PrepField[];
    answers: Record<string, DraftAnswer>; cvPath: string | null;
  };
  blocked: string | null; error: string | null; sentAt: string | null;
};

const LOCK_WAIT_CEILING_MS = 25_000;

export async function POST(req: Request) {
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  const root = careerOpsRoot();
  const cfg = readAutoConfig(root);
  if (!cfg.ok) return Response.json({ error: cfg.error }, { status: 400 });
  if (cfg.config.mode === "off") return Response.json({ error: "auto-apply is off" }, { status: 409 });

  const queue = readQueue(root);
  if (queue.paused === true) return Response.json({ error: "the auto queue is paused" }, { status: 409 });

  const entry = queue.entries.find((e) => (e as QueueEntry).id === id) as QueueEntry | undefined;
  if (!entry) return Response.json({ error: `no queue entry '${id}'` }, { status: 404 });
  if (entry.stage !== "prepared") {
    return Response.json({ error: `entry is ${entry.stage}, not prepared — nothing to send` }, { status: 409 });
  }
  if (!entry.prep) return Response.json({ error: "this entry has no prepared payload" }, { status: 400 });
  const prep = entry.prep;

  // The documented quirk: Ashby rejects automated submissions. Honest refusal
  // BEFORE a browser run, so the entry's reason says what to do instead.
  if (entry.portal === "ashby") {
    await updateEntry(root, id, {
      stage: "needs-you",
      blocked: "ashby-anti-bot",
      error: "Ashby rejects automated submissions (documented quirk) — apply by hand from the report page.",
    });
    return Response.json({ error: "Ashby rejects automated submissions — apply by hand" }, { status: 409 });
  }

  // The tracker is the present. If the row moved since the prepare, the
  // approval is stale: the click was for a state that no longer exists.
  const app = readApplications().find((a) => a.n === entry.rowN);
  const state = String(app?.status ?? "missing").toLowerCase();
  if (state !== "evaluated") {
    await updateEntry(root, id, {
      stage: "failed",
      error: `tracker row #${entry.rowN} is ${state}, not Evaluated — the approval is stale, nothing was sent`,
    });
    return Response.json({ error: `tracker row #${entry.rowN} is ${state}` }, { status: 409 });
  }

  // The click is where the budget is spent. Re-check now, not at prepare time.
  const counters = budgetCounters(readQueue(root), localToday());
  if (counters.submittedToday >= cfg.config.daily_cap) {
    return Response.json({ error: `daily cap reached (${cfg.config.daily_cap}) — this can go out tomorrow` }, { status: 409 });
  }
  const portalCap = cfg.config.portal_caps[entry.portal ?? ""];
  if (portalCap !== undefined && (counters.portalSubmittedToday[entry.portal ?? ""] ?? 0) >= portalCap) {
    return Response.json({ error: `${entry.portal} cap reached for today (${portalCap})` }, { status: 409 });
  }

  const url = cellUrl(entry.url).trim();
  if (!/^https?:\/\//i.test(url)) {
    return Response.json({ error: "the entry's URL is not usable" }, { status: 400 });
  }

  const t0 = Date.now();
  const encoder = new TextEncoder();
  const logPath = path.join(root, ".career-ops-web", "auto-send.log");
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  } catch {
    /* ignore */
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch {
          /* client gone */
        }
      };
      const log = (m: string) => {
        const el = Date.now() - t0;
        emit({ t: "log", m, el });
        try {
          fs.appendFileSync(logPath, `${new Date(t0 + el).toISOString()} [+${(el / 1000).toFixed(1)}s] [${entry.company}] ${m}\n`);
        } catch {
          /* ignore */
        }
      };
      const finish = async (stage: string, patch: Record<string, unknown>, message: string) => {
        log(`ERROR: ${message}`);
        const updated = await updateEntry(root, id, { ...patch, error: message }).catch(() => null);
        emit({ t: "error", m: message, entry: updated });
        controller.close();
      };

      try {
        fs.appendFileSync(logPath, `\n===== send ${entry.id} ${new Date(t0).toISOString()} ${url} =====\n`);
      } catch {
        /* ignore */
      }

      // Re-use the live review session if it is still open on-screen; otherwise
      // re-open and re-fill deterministically from the approved payload.
      const existing = prep.sessionId ? getSession(prep.sessionId) : undefined;
      if (existing) {
        log(`Using live open window (${existing.id}) — clicking submit directly`);
        try {
          await handoffSession(existing.id);
        } catch {
          /* ignore */
        }
        const result = await submitSession(existing.id);
        const shotRel = path.join(".career-ops-web", "auto", `${entry.id}-sent.jpg`);
        if (result.shot) {
          try {
            fs.mkdirSync(path.join(root, ".career-ops-web", "auto"), { recursive: true });
            fs.writeFileSync(path.join(root, shotRel), result.shot);
          } catch {
            /* best-effort evidence */
          }
        }
        if (!result.confirmed) {
          const why = result.navigated
            ? "The form moved but no confirmation was found — verify in the window (nothing was marked sent)."
            : `The form did not react to the submit click${result.blockers.length ? ` — it flagged: ${result.blockers.slice(0, 4).join(" / ")}` : ""} — finish it in the window by hand.`;
          await finish("needs-you", { stage: "needs-you", blocked: result.navigated ? "no-confirmation" : "no-reaction" }, why);
          return;
        }
        const statusScript = rootScript("set-status");
        if (statusScript) {
          try {
            const requested = Number(process.env.CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS);
            const env = {
              ...process.env,
              CAREER_OPS_ROOT: root,
              CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: String(
                Number.isFinite(requested) && requested > 0 ? Math.min(requested, LOCK_WAIT_CEILING_MS) : 10_000,
              ),
            };
            await execFileAsync(
              process.execPath,
              [statusScript, "--row", entry.rowN, "Applied", "--source", "web", "--note", "sent via auto-apply queue", "--json"],
              { cwd: path.dirname(statusScript), env, timeout: 60_000, maxBuffer: 2_000_000 },
            );
            log(`Tracker row #${entry.rowN} → Applied (follow-up seeded by the status hook)`);
          } catch (err) {
            const msg = (err as Error).message;
            log(`⚠ application sent, but the tracker write failed: ${msg}`);
            const updated = await updateEntry(root, id, {
              stage: "sent",
              sentAt: new Date().toISOString(),
              submit: { clicked: result.clicked, navigated: result.navigated, confirmed: result.confirmed, shot: shotRel, sentAt: new Date().toISOString() },
              error: `sent — but the tracker row did not move to Applied: ${msg.slice(0, 120)}`,
            });
            emit({ t: "done", entry: updated });
            controller.close();
            return;
          }
        }
        const updated = await updateEntry(root, id, {
          stage: "sent",
          sentAt: new Date().toISOString(),
          error: null,
          blocked: null,
          submit: { clicked: result.clicked, navigated: result.navigated, confirmed: result.confirmed, shot: shotRel, sentAt: new Date().toISOString() },
        });
        log(`SENT ✔ (${result.clicked}) — confirmation detected, evidence at ${shotRel}`);
        emit({ t: "done", entry: updated });
        controller.close();
        return;
      }

      try {
        // ── 1. re-open the form ─────────────────────────────────────────
        log(`Opening ${entry.company} · ${entry.role}`);
        const opened = await openSession(url);
        const block = opened.issues.find((i) => i.level === "block");
        if (block || opened.fields.length === 0) {
          if (block) {
            try {
              await handoffSession(opened.id);
            } catch {
              /* ignore */
            }
          } else {
            await closeSession(opened.id).catch(() => {});
          }
          await finish("needs-you", { stage: "needs-you", blocked: block?.code ?? "no-form" },
            block?.message ?? "The form could not be reopened — nothing was sent.");
          return;
        }

        // The same unreadable-labels guard as prepare: if the fresh form reads
        // worse than the prepared one did, something changed — refuse blind.
        const unreadable = opened.fields.filter((f) => !readableLabel(f.label)).length;
        if (unreadable > opened.fields.length / 2) {
          await closeSession(opened.id).catch(() => {});
          await finish("needs-you", { stage: "needs-you", blocked: "form-labels-unreadable" },
            `The re-opened form's labels are unreadable (${unreadable}/${opened.fields.length}) — nothing was sent.`);
          return;
        }

        // ── 2. map the approved payload, never re-draft ─────────────────
        const { answers, matched, unmatchedRequired } = matchAnswers(prep.fields, prep.answers, opened.fields);
        log(`Approved payload mapped: ${matched}/${opened.fields.length} fields`);
        if (unmatchedRequired.length > 0) {
          try {
            await handoffSession(opened.id);
          } catch {
            /* ignore */
          }
          await finish("needs-you", { stage: "needs-you", blocked: "unmapped-required" },
            `${unmatchedRequired.length} required question(s) could not be mapped from your approved payload (${unmatchedRequired.slice(0, 3).map((u) => u.label).join(", ")}) — the form changed. Window on-screen: answer them and press send yourself.`);
          return;
        }

        // ── 3. fill + verify ────────────────────────────────────────────
        const cvPath = prep.cvPath ? path.join(root, prep.cvPath) : null;
        log("Filling the approved answers…");
        const fill = await fillSession(opened.id, answers, opened.fields, cvPath ?? undefined);
        if (fill.navigated) {
          try {
            await handoffSession(opened.id);
          } catch {
            /* ignore */
          }
          await finish("failed", { stage: "failed" },
            "The form navigated during the refill — possible accidental submit. Window on-screen for a manual check.");
          return;
        }
        const requiredEmpty = fill.issues.filter((i) => /required-empty|fill-mismatch/i.test(i.code));
        if (requiredEmpty.length > 0) {
          try {
            await handoffSession(opened.id);
          } catch {
            /* ignore */
          }
          await finish("needs-you", { stage: "needs-you", blocked: "verify-failed" },
            `The refill did not verify (${requiredEmpty.length} issue(s)) — nothing was sent. Window on-screen: check it and press send yourself.`);
          return;
        }

        // ── 4. THE deterministic submit ──────────────────────────────────
        log("Clicking submit — the approval you gave");
        const result = await submitSession(opened.id);

        // ── 5. earn the "sent" ──────────────────────────────────────────
        const shotRel = path.join(".career-ops-web", "auto", `${entry.id}-sent.jpg`);
        if (result.shot) {
          try {
            fs.mkdirSync(path.join(root, ".career-ops-web", "auto"), { recursive: true });
            fs.writeFileSync(path.join(root, shotRel), result.shot);
          } catch {
            /* best-effort evidence */
          }
        }

        if (!result.confirmed) {
          // Never mark sent without evidence. The window is on-screen with the
          // form already filled — the human finishes by hand if it is real.
          try {
            await handoffSession(opened.id);
          } catch {
            /* ignore */
          }
          const why = result.navigated
            ? "The form moved but no confirmation was found — verify in the window (nothing was marked sent)."
            : `The form did not react to the submit click${result.blockers.length ? ` — it flagged: ${result.blockers.slice(0, 4).join(" / ")}` : ""} — finish it in the window by hand.`;
          await finish("needs-you", { stage: "needs-you", blocked: result.navigated ? "no-confirmation" : "no-reaction" }, why);
          return;
        }

        // ── 6. confirmed: tracker Applied (the canonical writer), then the
        // queue records the evidence. set-status.mjs's own hook seeds the
        // follow-up on the transition into Applied.
        const statusScript = rootScript("set-status");
        if (statusScript) {
          try {
            const requested = Number(process.env.CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS);
            const env = {
              ...process.env,
              CAREER_OPS_ROOT: root,
              CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: String(
                Number.isFinite(requested) && requested > 0 ? Math.min(requested, LOCK_WAIT_CEILING_MS) : 10_000,
              ),
            };
            await execFileAsync(
              process.execPath,
              [statusScript, "--row", entry.rowN, "Applied", "--source", "web", "--note", "sent via auto-apply queue", "--json"],
              { cwd: path.dirname(statusScript), env, timeout: 60_000, maxBuffer: 2_000_000 },
            );
            log(`Tracker row #${entry.rowN} → Applied (follow-up seeded by the status hook)`);
          } catch (err) {
            // The application WENT OUT — the tracker write failing must not
            // undo it. Record everything and surface it loudly.
            const msg = (err as Error).message;
            log(`⚠ application sent, but the tracker write failed: ${msg}`);
            const updated = await updateEntry(root, id, {
              stage: "sent",
              sentAt: new Date().toISOString(),
              submit: { clicked: result.clicked, navigated: result.navigated, confirmed: result.confirmed, shot: shotRel, sentAt: new Date().toISOString() },
              error: `sent — but the tracker row did not move to Applied: ${msg.slice(0, 120)}`,
            });
            emit({ t: "done", entry: updated });
            controller.close();
            return;
          }
        }

        const updated = await updateEntry(root, id, {
          stage: "sent",
          sentAt: new Date().toISOString(),
          error: null,
          blocked: null,
          submit: { clicked: result.clicked, navigated: result.navigated, confirmed: result.confirmed, shot: shotRel, sentAt: new Date().toISOString() },
        });
        log(`SENT ✔ (${result.clicked}) — confirmation detected, evidence at ${shotRel}`);
        emit({ t: "done", entry: updated });
        controller.close();
      } catch (err) {
        const m = (err as Error).message || "send failed";
        await updateEntry(root, id, { stage: "failed", error: m }).catch(() => {});
        log(`ERROR: ${m}`);
        emit({ t: "error", m });
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
