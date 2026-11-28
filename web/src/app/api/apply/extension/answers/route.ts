import fs from "node:fs";
import path from "node:path";
import { resolveCli, detectClis } from "@/lib/clis";
import { pickDefaultInstalled } from "@/lib/cli-pick.mjs";
import { careerOpsRoot, readMemory } from "@/lib/career-ops";
import { buildAnswerPrompt } from "@/lib/apply/answer-prompt.mjs";
import { planWithBank, parseAnswersBank, recordMisses, formatAnswersBank } from "@/lib/apply/answers-bank.mjs";
import { resolveRunModel } from "@/lib/run-model";
import { modelLabel } from "@/lib/cli-model.mjs";
import { normalizeExtensionRequest, planTitle } from "@/lib/apply/extension-request.mjs";
import { runPlanner } from "@/lib/apply/planner";
import { extractJsonObject } from "@/lib/extract-json-object.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 320;

// Drafting endpoint for the Chrome extension (extension/). Same planner, same
// prompt, same fences as /api/apply/prefill — the difference is where the form
// came from and where the answers go. prefill reads a form its own Playwright
// session opened and writes into that session's page; here the form was read by
// a content script in the user's OWN browser tab, so there is no session and no
// page: the extension receives the answers and writes them itself, after the
// user approves each one.
//
// That split is deliberate. The server never drives the user's browser, so it
// cannot fill or submit anything, and the extension never talks to a model
// directly, so cv.md and the reports stay the single source of truth.
//
// Streaming NDJSON for the same reason as prefill: a planner run is a minute or
// three of nothing happening, and the panel shows the live log instead of a
// spinner that looks stuck.
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }

  const raw = (body ?? {}) as Record<string, unknown>;
  const parsed = normalizeExtensionRequest(raw);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const { url, fields } = parsed.value;
  const title = planTitle({
    company: raw.company,
    role: raw.role,
    pageTitle: parsed.value.title,
    url,
  });

  // The panel sends its saved CLI. Fall back to the machine's obvious default
  // rather than failing — the extension cannot know which CLIs exist until it
  // asks, and the user should not have to configure anything to see it work.
  const requested = typeof raw.cliId === "string" ? raw.cliId : "";
  const clis = detectClis();
  const cliId = requested || pickDefaultInstalled(clis)?.id || "";
  const resolved = cliId ? resolveCli(cliId) : null;
  if (!resolved) {
    return Response.json(
      { error: requested ? `CLI '${requested}' not found on this machine` : "no supported CLI found on this machine" },
      { status: 400 },
    );
  }
  const { spec, binPath } = resolved;

  // Which model this run is allowed to use. Refusing HERE, before a stream is
  // opened, is deliberate: a run with no resolved model is what let opencode
  // fall back to a paid OpenRouter default and bill ~$0.90 for five forms.
  const runModel = resolveRunModel(spec, binPath);
  if (!runModel.ok) {
    return Response.json({ error: runModel.error }, { status: 400 });
  }

  // ── The answers bank (data/answers-bank.md) ────────────────────────────
  // Known questions are answered from the user's own banked facts; the planner
  // drafts only what the bank does not know. Two failure modes, deliberately
  // different: a MISSING bank is not an error (it starts empty, exactly like
  // cv.md on a fresh install), but a bank that does not PARSE is surfaced in
  // the panel log and drafting continues without it — a typo in a hand-edited
  // bank must not cost the whole form. Banked sensitive answers (visa, salary,
  // EEO) ride along as prefillReview: the value is the user's own stated fact,
  // but needs_confirmation stays true so the panel never auto-ticks them.
  const bankPath = path.join(careerOpsRoot(), "data", "answers-bank.md");
  const bank: { answered: object[]; pending: object[] } = { answered: [], pending: [] };
  let bankWarning = "";
  try {
    const text = fs.existsSync(bankPath) ? fs.readFileSync(bankPath, "utf-8") : "";
    if (text) {
      const parsed = parseAnswersBank(text);
      bank.answered = parsed.answered;
      bank.pending = parsed.pending;
      if (parsed.unreadable.length) {
        bankWarning =
          `⚠ answers-bank has ${parsed.unreadable.length} unreadable piece(s); ` +
          "run `node answers-bank.mjs --list` to see them. Continuing without those entries.";
      }
    }
  } catch (err) {
    bankWarning = `⚠ answers-bank could not be read (${(err as Error).message}); continuing without it.`;
  }

  const t0 = Date.now();
  const encoder = new TextEncoder();
  const logPath = path.join(careerOpsRoot(), ".career-ops-web", "extension-answers.log");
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
          fs.appendFileSync(logPath, `${new Date(t0 + el).toISOString()} [+${(el / 1000).toFixed(1)}s] ${m}\n`);
        } catch {
          /* ignore */
        }
      };
      // Idempotent, like the sibling routes: more than one path reaches fail().
      let failed = false;
      const fail = (m: string, detail?: string) => {
        if (failed) return;
        failed = true;
        log(`ERROR: ${m}`);
        emit({ t: "error", m, ...(detail ? { detail } : {}) });
        controller.close();
      };

      try {
        fs.appendFileSync(logPath, `\n===== extension ${new Date(t0).toISOString()} cli=${cliId} url=${url} =====\n`);
      } catch {
        /* ignore */
      }

      const mem = readMemory().trim();

      // Split the form through the bank BEFORE drafting: banked fields cost
      // no planner tokens and no minutes, and a fully-banked form skips the
      // CLI run entirely.
      const plan = planWithBank(fields, bank);

      // Say WHICH model, not just which CLI. Two runs that read identically in
      // the log can differ 20x in cost, and the extension panel is the only
      // place the user sees this before approving the answers.
      emit({ t: "run", cliId, cliName: spec.name, model: runModel.model, source: runModel.source, paid: runModel.paid });
      const known = plan.stats.banked + plan.stats.prefillReview;
      log(`Form: "${title}" · ${fields.length} fields · banco: ${known} conocidas · ${plan.stats.planner} a redactar`);
      if (bankWarning) log(bankWarning);
      emit({ t: "bank", used: known, planner: plan.stats.planner });

      if (plan.plannerFields.length === 0) {
        // Fully banked: every answer is the user's own stated fact, already
        // carrying needs_confirmation (false only for benign auto-fill ones).
        // No model, no cost, no wait.
        log("Every answer came from your bank — no planner run needed.");
        emit({ t: "done", answers: plan.answers, truncated: false, count: Object.keys(plan.answers).length });
        controller.close();
        return;
      }

      const prompt = buildAnswerPrompt({ title, fields: plan.plannerFields, memory: mem });
      log(`Planner: ${modelLabel(spec.name, runModel)} (${binPath}) — drafting ${plan.plannerFields.length} fields`);
      emit({ t: "form", title, fields: plan.plannerFields.length });

      const result = await runPlanner({
        cliId,
        spec,
        binPath,
        model: runModel.model,
        prompt,
        fieldCount: plan.plannerFields.length,
        cwd: careerOpsRoot(),
        t0,
        log,
      });

      if (result.refused) return fail(result.refused);

      if (!result.buf.trim()) {
        return fail(
          result.signal
            ? "planner was killed before producing any output (try again / smaller form)"
            : "planner produced no output (check the CLI works in this folder)",
        );
      }

      const { obj, truncated } = extractJsonObject(result.buf);
      if (!obj) {
        return fail(
          result.signal
            ? "planner was killed mid-answer (form too large/slow) — couldn't recover any fields"
            : "couldn't parse the planner's answer as JSON",
          result.buf.slice(-300),
        );
      }

      // Merge: bank answers for the known fields, planner drafts for the rest.
      // Same key namespace (field ids), disjoint by construction.
      const answers = { ...plan.answers, ...obj };

      // ── Grow the bank from what this form revealed ─────────────────────
      // Sensitive unknowns and required benign unknowns become pending
      // entries, so the user answers them ONCE. Motivation questions and
      // optional benign noise are not recorded (recordMisses' triage).
      // Best-effort: a bank that cannot be written is logged, never fatal —
      // the answers the user is waiting for have already been merged above.
      try {
        const drafts: Record<string, string> = {};
        for (const f of plan.plannerFields) {
          const a = (obj as Record<string, { value?: string; needs_confirmation?: boolean }>)[f.id];
          if (a && a.value && a.needs_confirmation !== true) drafts[f.id] = a.value;
        }
        const where = `${title}${/^https?:\/\//i.test(url) ? ` (${new URL(url).host})` : ""}`;
        const { added } = recordMisses(bank, plan.plannerFields, drafts, {
          where,
          date: new Date().toISOString().slice(0, 10),
        });
        if (added.length) {
          const tmp = `${bankPath}.tmp-${Date.now()}`;
          fs.writeFileSync(tmp, formatAnswersBank(bank), "utf-8");
          fs.renameSync(tmp, bankPath);
          log(`${added.length} pregunta(s) nueva(s) quedaron pendientes en tu banco — node answers-bank.mjs --pending`);
          emit({ t: "bank", used: known, planner: plan.stats.planner, pendingNew: added.length });
        }
      } catch (err) {
        log(`⚠ could not record new pending questions in the bank: ${(err as Error).message}`);
      }

      const count = Object.keys(answers).length;
      log(`Parsed ${count} answers (${known} from your bank)${truncated ? " (recovered from truncated output)" : ""}`);
      emit({ t: "done", answers, truncated, count });
      controller.close();
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
