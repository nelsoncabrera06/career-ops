import fs from "node:fs";
import path from "node:path";
import { careerOpsRoot, readApplications } from "@/lib/career-ops";
import { cellUrl } from "@/lib/job-pipeline-link.mjs";
import { draftWithBank } from "@/lib/apply/draft-with-bank";
import { openSession, getSession, fillSession, closeSession, handoffSession, extractCurrent, isApplicationFormFn, finalizeDrivenSession } from "@/lib/apply/session";
import { driveSession } from "@/lib/apply/drive";
import { resolveTailoredCv, userCvPath } from "@/lib/apply/cv";
import {
  readAutoConfig, readQueue, updateEntry, budgetCounters,
  localToday, AUTO_QUEUE_FILE, portalOfUrl,
} from "@/lib/auto/queue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

// Prepare ONE queue entry: open the posting's form in the off-screen headed
// browser, answer it from the user's bank (planner drafts only the residual),
// fill, verify, screenshot, CLOSE. The entry lands in "prepared" — the exact
// payload that would be sent, waiting for the approval click. Nothing here
// submits: fillSession has no submit path, and this route adds none.
//
// What can stop a preparation, and where each one lands:
//   - the tracker row changed since the build (you applied by hand, it was
//     rejected…) → "failed" with the state named. Re-checking at prepare time
//     is the difference between a queue that trusts its snapshot and one that
//     trusts the present.
//   - login walls, CAPTCHAs, bot checks → "needs-you" and the window is
//     repositioned on-screen (handoffSession) so the human can finish. Never
//     evaded, never retried against the site's defenses.
//   - the form navigated during fill → "failed": that is the submit-detection
//     belt, and a form that moved under us is a form we do not trust blind.
//   - planner trouble (refused, no output, unparseable) → "failed", retryable.
//
// One entry per call on purpose: the caller (queue page or the scheduler
// script) drives the loop, so a crash loses one entry's progress, not the
// batch, and every entry is an independent, resumable unit.

type QueueEntry = {
  id: string;
  company: string;
  role: string;
  url: string;
  portal: string | null;
  rowN: string;
  score: number | null;
  stage: string;
  attempts: number;
  prep: unknown;
  blocked: string | null;
  error: string | null;
};

const BLOCK_HANDOFF = new Set(["bot-challenge", "login-wall", "auth-required", "bot-block", "captcha"]);

export async function POST(req: Request) {
  let body: { id?: unknown; cliId?: unknown; show?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });
  // The CLI the caller's Config chose. Passed explicitly (the /api/run pattern)
  // so drafting uses the pinned model; the detection default can pick an
  // unpinned CLI and get refused by the model policy.
  const cliId = typeof body.cliId === "string" ? body.cliId : "";
  // Review mode: bring the window ON-SCREEN for the whole run so the human
  // can watch the fill happen. Attended reviews pass true; the unattended
  // scheduler never does (5 windows popping at 7:30 is nobody's morning).
  const show = body.show === true;

  const root = careerOpsRoot();
  const cfg = readAutoConfig(root);
  if (!cfg.ok) return Response.json({ error: cfg.error }, { status: 400 });
  if (cfg.config.mode === "off") return Response.json({ error: "auto-apply is off" }, { status: 409 });

  const queue = readQueue(root);
  if (queue.paused === true) return Response.json({ error: "the auto queue is paused" }, { status: 409 });

  const entry = queue.entries.find((e) => (e as QueueEntry).id === id) as QueueEntry | undefined;
  if (!entry) return Response.json({ error: `no queue entry '${id}'` }, { status: 404 });
  // needs-you and prepared are retryable: the human fixed the block (logged
  // in, solved the check), updated the answers bank, or wants to re-prepare and
  // watch the fill live before sending.
  if (entry.stage !== "queued" && entry.stage !== "failed" && entry.stage !== "needs-you" && entry.stage !== "prepared") {
    return Response.json({ error: `entry is ${entry.stage}, not queued` }, { status: 409 });
  }

  // Defense in depth: entries are created with a cleaned URL, but the queue
  // file is user-layer and hand-editable — refuse garbage BEFORE launching a
  // browser at it (a markdown cell as a URL is exactly how that happened once).
  const url = cellUrl(entry.url).trim();
  if (!/^https?:\/\//i.test(url)) {
    await updateEntry(root, id, {
      stage: "failed",
      error: `the entry's URL is not usable: ${entry.url.slice(0, 80)}`,
    });
    return Response.json({ error: `the entry's URL is not usable (see the entry's error)` }, { status: 400 });
  }

  // The tracker is the present; the queue entry is a snapshot. If the row
  // moved since the build, the snapshot is stale and preparation stops.
  const app = readApplications().find((a) => a.n === entry.rowN);
  const state = String(app?.status ?? "missing").toLowerCase();
  if (state !== "evaluated") {
    await updateEntry(root, id, {
      stage: "failed",
      error: `tracker row #${entry.rowN} is ${state}, not Evaluated — nothing was prepared`,
    });
    return Response.json({ error: `tracker row #${entry.rowN} is ${state}, not Evaluated` }, { status: 409 });
  }

  // Budget re-check at prepare time: a send since the build can have spent
  // the day's cap, and the queue must not stock more than can be sent.
  const counters = budgetCounters(readQueue(root), localToday());
  if (counters.submittedToday >= cfg.config.daily_cap) {
    return Response.json({ error: "daily cap reached — the queue never stocks more than can be sent today" }, { status: 409 });
  }

  await updateEntry(root, id, { stage: "preparing", attempts: (entry.attempts ?? 0) + 1, error: null, blocked: null });

  const t0 = Date.now();
  const encoder = new TextEncoder();
  const logPath = path.join(root, ".career-ops-web", "auto-prepare.log");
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
      let failed = false;
      const fail = async (m: string, patch: Record<string, unknown>) => {
        if (failed) return;
        failed = true;
        log(`ERROR: ${m}`);
        const updated = await updateEntry(root, id, { ...patch, error: m }).catch(() => null);
        emit({ t: "error", m, entry: updated });
        controller.close();
      };

      try {
        fs.appendFileSync(logPath, `\n===== prepare ${entry.id} ${new Date(t0).toISOString()} ${entry.url} =====\n`);
      } catch {
        /* ignore */
      }

      // ── 1. open the form ──────────────────────────────────────────────
      let opened: Awaited<ReturnType<typeof openSession>>;
      try {
        log(`Opening ${entry.company} · ${entry.role}`);
        // noApplyBtn on the one-click boards: computrabajo / zonajobs / bumeran
        // apply from a single "Postularme" whose click IS the submission (the
        // CV is already in the account — that is the whole point of the board).
        // openSession's reveal click exists to open a form behind an Apply
        // button; on these boards it would send the application instead, which
        // is exactly what the approval click is supposed to gate. So the reveal
        // is disabled there: prepare may describe the page, never apply from it.
        opened = await openSession(url, undefined, false, portalOfUrl(url) === "navent");
      } catch (err) {
        const m = (err as Error).message || "could not open the page";
        await fail(m, { stage: "failed" });
        return;
      }

      log(`Form: "${opened.title}" · ${opened.fields.length} fields`);
      // The form we will actually fill. openSession's answer, unless the drive
      // loop below reaches a better one (then it is the driven form).
      let fields = opened.fields;
      let formTitle = opened.title;
      let drivenIssues: typeof opened.issues = [];
      if (opened.browser) {
        log(
          opened.browser === "attached"
            ? "Browser: your own (attached over CDP — your sessions are in play)"
            : "Browser: isolated profile (no sessions — a login wall here means: run `node web/scripts/open-debug-browser.mjs`)",
        );
      }
      emit({ t: "session", title: opened.title, fields: opened.fields.length });
      if (show) {
        await handoffSession(opened.id).catch(() => {});
        log("Window on-screen — watch it fill in real time");
      }

      // Hard blocks the OPEN already diagnosed: the pact's handoff path.
      const block = opened.issues.find((i) => i.level === "block");
      if (block) {
        if (BLOCK_HANDOFF.has(block.code)) {
          try {
            await handoffSession(opened.id);
            log("Window moved on-screen for you — finish it by hand.");
          } catch {
            /* the window may already be gone */
          }
        } else {
          await closeSession(opened.id).catch(() => {});
        }
        await fail(block.message, { stage: "needs-you", blocked: block.code });
        return;
      }

      if (opened.needsDrive) {
        // The page is not a form YET, but an agent can get there. openSession
        // already followed up to two apply hops; past that, this is the case it
        // was built to hand over — and handing it back to the human ("use the
        // assisted flow") is what made a two-hop posting look like a dead end.
        // The drive loop reads a ref-tagged snapshot, picks ONE action, and WE
        // execute it: the vocabulary has no "submit" (drive.ts), so this can
        // navigate but never send. Reaching a real form hands control back to
        // the deterministic fill below.
        const s = getSession(opened.id);
        if (!cliId || !s) {
          await closeSession(opened.id).catch(() => {});
          await fail(
            "No form found by the extractor, and no CLI is configured to navigate there — use the assisted flow (extension or /apply) for this one.",
            { stage: "needs-you", blocked: "needs-drive" },
          );
          return;
        }
        log("Sin formulario todavía — el agente va a navegar hasta él (sin enviar nada)…");
        const isFormReady = async () => {
          const cur = getSession(opened.id);
          if (!cur) return false;
          try {
            return isApplicationFormFn((await extractCurrent(cur.page, url)).form);
          } catch {
            return false;
          }
        };
        const drive = await driveSession(
          s.page,
          cliId,
          "reach",
          isFormReady,
          (step) => {
            log(`paso ${step.turn}: ${step.action}${step.detail ? ` — ${step.detail}` : ""}${step.note ? ` (${step.note})` : ""}`);
            emit({ t: "step", ...step });
          },
          5,
        );
        if (!drive.reached) {
          await handoffSession(opened.id).catch(() => {});
          await fail(
            `El agente no llegó al formulario (${drive.reason}). La ventana quedó abierta para que lo termines a mano — nada se envió.`,
            { stage: "needs-you", blocked: "drive-stuck" },
          );
          return;
        }
        const fin = await finalizeDrivenSession(opened.id, cliId);
        if (!fin) {
          await handoffSession(opened.id).catch(() => {});
          await fail("El agente llegó a una página sin un formulario llenable — revisala a mano, nada se envió.", {
            stage: "needs-you", blocked: "drive-no-form",
          });
          return;
        }
        fields = fin.fields;
        formTitle = fin.title;
        drivenIssues = fin.issues;
        log(`Formulario alcanzado por el agente: "${formTitle}" · ${fields.length} campos`);
        emit({ t: "session", title: formTitle, fields: fields.length });
      }

      // Unreadable labels: some SPA forms render every label as a zero-width
      // space (FullStack Connect does). A form whose questions the extractor
      // cannot read is not something the planner may draft blind or the queue
      // may present as reviewable — the honest verdict is needs-you.
      const unreadable = (l: string) => l.replace(/[\u200B-\u200D\uFEFF]/g, "").trim().length < 2;
      const unreadableCount = fields.filter((f) => unreadable(String(f.label ?? ""))).length;
      if (unreadableCount > fields.length / 2) {
        await closeSession(opened.id).catch(() => {});
        await fail(
          `The form's field labels are unreadable (${unreadableCount}/${fields.length} invisible) — the planner would draft blind. Use the assisted flow (your extension) for this one.`,
          { stage: "needs-you", blocked: "form-labels-unreadable" },
        );
        return;
      }

      // ── 1b. one-click boards ──────────────────────────────────────────
      // No form because the account already holds the CV: the application IS
      // the button. The honest payload is the button's name — NOT a fake field
      // list built from the site's own search box (that is what a "prepared"
      // entry for computrabajo showed before this branch existed).
      if (opened.oneClick) {
        if (show) {
          await handoffSession(opened.id).catch(() => {});
          log("Window on-screen — the apply button is there for you to see");
        }
        const shotDir = path.join(root, ".career-ops-web", "auto");
        const shotRel = path.join(".career-ops-web", "auto", `${entry.id}.jpg`);
        try {
          const s = getSession(opened.id);
          if (s) {
            fs.mkdirSync(shotDir, { recursive: true });
            fs.writeFileSync(path.join(root, shotRel), await s.page.screenshot({ type: "jpeg", quality: 60 }));
          }
        } catch (err) {
          log(`⚠ screenshot failed: ${(err as Error).message}`);
        }
        const prep = {
          kind: "one-click",
          cta: opened.oneClick,
          title: formTitle,
          sessionId: opened.id,
          fieldCount: 0,
          fields: [],
          answers: {},
          bankStats: { banked: 0, prefillReview: 0, planner: 0 },
          plannerUsed: false,
          truncated: false,
          pendingNew: 0,
          issues: [],
          fillSteps: [],
          cvAttached: false,
          cvPath: null,
          screenshot: shotRel,
          preparedAt: new Date().toISOString(),
        };
        const updated = await updateEntry(root, id, { stage: "prepared", prep, blocked: null, error: null });
        log(`Sin formulario — este portal se aplica con el botón «${opened.oneClick}». Nada se envió.`);
        emit({ t: "done", entry: updated });
        controller.close();
        return;
      }

      // ── 2. answers: bank first, planner for the residual ─────────────
      const draft = await draftWithBank({
        fields,
        title: formTitle,
        url,
        cliId,
        log,
        onEvent: (e) => emit(e),
      });
      if (!draft.ok) {
        await closeSession(opened.id).catch(() => {});
        await fail(draft.error, { stage: "failed" });
        return;
      }

      // ── 3. the CV: the user's own file by explicit config first, the
      // report's tailored PDF as fallback ─────────────────────────────────
      const cv = userCvPath() ?? (await resolveTailoredCv(entry.company, entry.rowN || undefined));
      const cvPath = cv ?? null;
      if (cvPath) log(`CV: ${path.basename(cvPath)} attached to resume fields`);
      else log("No CV configured (application.cv_path) and no tailored PDF for this report");

      // ── 4. fill + verify ─────────────────────────────────────────────
      const answers: Record<string, string> = {};
      for (const [fid, a] of Object.entries(draft.answers)) {
        const value = String(a.value ?? "");
        if (value.trim()) answers[fid] = value;
      }
      log(`Filling ${Object.keys(answers).length} answers…`);
      const fill = await fillSession(opened.id, answers, fields, cvPath ?? undefined);

      if (fill.navigated) {
        // The belt-and-suspenders detection: fillSession never clicks submit,
        // so a navigation here means the form moved under us. Never trust it
        // blind — bring it on-screen and let the human look.
        try {
          await handoffSession(opened.id);
        } catch {
          /* ignore */
        }
        await fail("The form navigated during fill — possible accidental submit. Window on-screen for a manual check.", {
          stage: "failed",
        });
        return;
      }

      // ── 5. the review screenshot ─────────────────────────────────────
      const shotRel = path.join(".career-ops-web", "auto", `${entry.id}.jpg`);
      try {
        const s = getSession(opened.id);
        if (s) {
          fs.mkdirSync(path.join(root, ".career-ops-web", "auto"), { recursive: true });
          const buf = await s.page.screenshot({ type: "jpeg", quality: 60 });
          fs.writeFileSync(path.join(root, shotRel), buf);
          log("Screenshot saved for the queue review");
        }
      } catch (err) {
        log(`⚠ screenshot failed: ${(err as Error).message}`);
      }

      if (show) {
        await handoffSession(opened.id).catch(() => {});
        log("Review mode: the window stays open on-screen — inspect it; it self-closes in ~15 min (nothing was sent)");
      } else {
        await closeSession(opened.id).catch(() => {});
      }

      const prep = {
        title: formTitle,
        sessionId: opened.id,
        fieldCount: fields.length,
        // Full field metadata: the send step re-opens the form and maps the
        // approved payload by native name/id → label → position, so the
        // identity keys ride along — without them the send would have to
        // re-draft, and what gets sent must be what was approved.
        fields: fields.map((f) => ({
          id: f.id, type: f.type, label: f.label, required: f.required,
          options: f.options ?? null, nativeId: f.nativeId ?? null, nativeName: f.nativeName ?? null,
          combobox: f.combobox === true,
        })),
        answers: draft.answers,
        bankStats: draft.stats,
        plannerUsed: draft.plannerUsed,
        truncated: draft.truncated,
        pendingNew: draft.pendingNew,
        issues: [...drivenIssues, ...fill.issues],
        fillSteps: fill.steps.map((st) => ({ fieldId: st.fieldId, label: st.label, ok: st.ok })),
        cvAttached: Boolean(cvPath),
        cvPath: cvPath ? path.relative(root, cvPath) : null,
        screenshot: shotRel,
        preparedAt: new Date().toISOString(),
      };
      const updated = await updateEntry(root, id, { stage: "prepared", prep, blocked: null, error: null });
      log(`Prepared — waiting for your click (${prep.fieldCount} fields · ${Object.keys(answers).length} filled)`);
      emit({ t: "done", entry: updated });
      controller.close();
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}

// The queue file is named for the parity with the other auto routes; unused
// import guard (kept explicit so the data path stays greppable).
export const AUTO_QUEUE_PATH = AUTO_QUEUE_FILE;
