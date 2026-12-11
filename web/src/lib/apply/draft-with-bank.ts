import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { careerOpsRoot, readMemory } from "@/lib/career-ops";
import { buildAnswerPrompt } from "@/lib/apply/answer-prompt.mjs";
import { parseAnswersBank, recordMisses, formatAnswersBank } from "@/lib/apply/answers-bank.mjs";
import { markUnconfirmedDecisions } from "@/lib/apply/answer-sensitivity.mjs";
import { planWithSlots } from "@/lib/apply/field-slots.mjs";
import { resolveRunModel } from "@/lib/run-model";
import { modelLabel } from "@/lib/cli-model.mjs";
import { resolveCli, detectClis } from "@/lib/clis";
import { pickDefaultInstalled } from "@/lib/cli-pick.mjs";
import { runPlanner } from "@/lib/apply/planner";
import { extractJsonObject } from "@/lib/extract-json-object.mjs";

// draft-with-bank.ts — the ONE bank→planner→merge flow.
//
// The extension answers route grew this shape first; the auto orchestrator
// needs the identical behavior (web/AGENTS.md rule 1: orchestrate the core,
// never reimplement it — a second copy of "which fields the planner drafts,
// how the merge orders provenance, when the bank is written" is how the two
// callers start disagreeing about what the model was allowed to answer).
// Both routes now call this.
//
// The flow, and the guarantees each step carries:
//   1. read data/answers-bank.md — missing is not an error (it starts empty);
//      unparseable is logged and drafting continues WITHOUT the bank, because
//      a hand-edit typo must not cost the whole form.
//   2. planWithSlots — the mechanical fields resolve first, from the profile
//      (name, contact, the three location parts) or from a bank entry reached
//      by SLOT rather than by exact wording; then planWithBank handles the
//      residual: banked benign answers pre-approved (needs_confirmation false),
//      banked sensitive ones ride along for review, the rest go to the planner.
//      Slots are a classification layer in lib/field-slots.mjs — they never
//      change a question's id, and a slot with two disagreeing answers resolves
//      to nothing rather than guessing.
//   3. fully-banked form → NO planner run at all (zero tokens, zero wait).
//   4. planner drafts only the residual fields, through the same fenced,
//      model-pinned runPlanner path every other drafting surface uses.
//   5. recordMisses grows the bank with the new questions this form revealed
//      (sensitive + required unknowns → pending for the user), written
//      atomically, best-effort: a bank write failure must never fail drafting.
//
// The caller owns progress reporting: `log` gets human lines, `onEvent` gets
// the machine events ({t:"run"}, {t:"bank"}) so a stream (extension) and a
// queue updater (orchestrator) can both surface the same facts.

export type DraftField = {
  id: string;
  type: string;
  label: string;
  required?: boolean;
  options?: string[];
};

export type DraftAnswer = {
  value: string;
  needs_confirmation: boolean;
  from_bank?: boolean;
  /** Which store answered without the model: a profile projection or a bank
   *  entry. Diagnostic only — `from_bank` is what the panel badges. */
  from_slot?: "profile" | "bank";
};

export type DraftEvent =
  | { t: "run"; cliId: string; cliName: string; model: string | null; source: string; paid: boolean }
  | { t: "bank"; used: number; planner: number; pendingNew?: number };

export type DraftOk = {
  ok: true;
  answers: Record<string, DraftAnswer>;
  stats: { slot: number; banked: number; prefillReview: number; planner: number };
  plannerUsed: boolean;
  truncated: boolean;
  pendingNew: number;
};

export type DraftResult =
  | DraftOk
  | { ok: false; error: string; detail?: string };

/**
 * config/profile.yml, parsed, for the slots that project a fact straight out of
 * it. Never throws: a missing or malformed profile leaves those slots to the
 * bank, which is exactly the pre-slot behaviour. Same degradation rule as
 * readLanguageConfig in @/lib/career-ops — a broken config must not block the
 * whole form, and `docs/../web/AGENTS.md`'s "a missing file is not a malformed
 * file" rule is about WRITES, which this does not do.
 */
function readProfile(root: string): Record<string, unknown> | null {
  try {
    const parsed = yaml.load(fs.readFileSync(path.join(root, "config", "profile.yml"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Draft answers for one form through the answers bank.
 *
 * @param {{fields: DraftField[], title: string, url?: string, cliId?: string,
 *          scope?: "web" | "extension",
 *          log?: (m: string) => void, onEvent?: (e: DraftEvent) => void}} opts
 */
export async function draftWithBank({
  fields,
  title,
  url = "",
  cliId = "",
  scope = "web",
  log = () => {},
  onEvent = () => {},
}: {
  fields: DraftField[];
  title: string;
  url?: string;
  cliId?: string;
  /** Which surface's saved model to run: the app (`web`) or the Chrome panel
   *  (`extension`). They are separate choices on purpose — see model-prefs.mjs. */
  scope?: "web" | "extension";
  log?: (m: string) => void;
  onEvent?: (e: DraftEvent) => void;
}): Promise<DraftResult> {
  // ── 1. the bank: missing ≠ malformed ───────────────────────────────────
  const root = careerOpsRoot();
  const bankPath = path.join(root, "data", "answers-bank.md");
  let bank: { answered: object[]; pending: object[] } = { answered: [], pending: [] };
  let bankWarning = "";
  try {
    const text = fs.existsSync(bankPath) ? fs.readFileSync(bankPath, "utf-8") : "";
    if (text) {
      const parsed = parseAnswersBank(text);
      bank = { answered: parsed.answered, pending: parsed.pending };
      if (parsed.unreadable.length) {
        bankWarning =
          `⚠ answers-bank has ${parsed.unreadable.length} unreadable piece(s); ` +
          "run `node answers-bank.mjs --list` to see them. Continuing without those entries.";
      }
    }
  } catch (err) {
    bankWarning = `⚠ answers-bank could not be read (${(err as Error).message}); continuing without it.`;
  }

  // ── 2. split through the slots, then the bank ─────────────────────────
  // The slot layer runs first so the mechanical fields (name, contact, the three
  // location parts, any dropdown whose answer is already recorded) resolve
  // without the model. config/profile.yml is read because it is authoritative
  // for those facts and is the file the user actually edits — see
  // lib/field-slots.mjs's resolution comment.
  const plan = planWithSlots(fields, bank, { profile: readProfile(root) ?? undefined });
  const known = plan.stats.slot + plan.stats.banked + plan.stats.prefillReview;
  onEvent({ t: "bank", used: known, planner: plan.stats.planner });
  if (bankWarning) log(bankWarning);

  // ── 3. fully banked: no planner, no cost ───────────────────────────────
  if (plan.plannerFields.length === 0) {
    log(
      plan.stats.slot > 0
        ? `Every answer came from your profile or your bank — no planner run needed (${plan.stats.slot} by field slot).`
        : "Every answer came from your bank — no planner run needed.",
    );
    return {
      ok: true,
      answers: plan.answers,
      stats: plan.stats,
      plannerUsed: false,
      truncated: false,
      pendingNew: 0,
    };
  }

  // ── 4. the planner drafts the residual fields ───────────────────────────
  const requested = cliId || pickDefaultInstalled(detectClis())?.id || "";
  const resolved = requested ? resolveCli(requested) : null;
  if (!resolved) {
    return {
      ok: false,
      error: requested ? `CLI '${requested}' not found on this machine` : "no supported CLI found on this machine",
    };
  }
  const { spec, binPath } = resolved;
  const runModel = resolveRunModel(spec, binPath, scope);
  if (!runModel.ok) return { ok: false, error: runModel.error };

  // Refusing HERE, before any drafting work, is deliberate: a run with no
  // resolved model is what let opencode fall back to a paid default and bill
  // ~$0.90 for five forms.
  onEvent({ t: "run", cliId: requested, cliName: spec.name, model: runModel.model, source: runModel.source, paid: runModel.paid });
  log(`Planner: ${modelLabel(spec.name, runModel)} (${binPath}) — drafting ${plan.plannerFields.length} fields`);

  const memory = readMemory().trim();
  const prompt = buildAnswerPrompt({ title, fields: plan.plannerFields, memory });
  const t0 = Date.now();

  const result = await runPlanner({
    cliId: requested,
    spec,
    binPath,
    model: runModel.model,
    prompt,
    fieldCount: plan.plannerFields.length,
    cwd: root,
    t0,
    log,
  });

  if (result.refused) return { ok: false, error: result.refused };
  if (!result.buf.trim()) {
    return {
      ok: false,
      error: result.signal
        ? "planner was killed before producing any output (try again / smaller form)"
        : "planner produced no output (check the CLI works in this folder)",
    };
  }

  const { obj, truncated } = extractJsonObject(result.buf);
  if (!obj) {
    return {
      ok: false,
      error: result.signal
        ? "planner was killed mid-answer (form too large/slow) — couldn't recover any fields"
        : "couldn't parse the planner's answer as JSON",
      detail: result.buf.slice(-300),
    };
  }

  // Same key namespace (field ids), disjoint by construction.
  const plannerAnswers = obj as Record<string, DraftAnswer>;
  const answers: Record<string, DraftAnswer> = { ...plan.answers, ...plannerAnswers };

  // Sensitivity is OURS to decide, never the model's. A planner that silently
  // ticked "Which location are you applying for?" (San Jose, CA — the candidate
  // lives in Buenos Aires) must not hand the queue an approved fact. Runs before
  // the bank grows below, so an invented decision is recorded as pending rather
  // than as a known answer.
  const marked = markUnconfirmedDecisions(plan.plannerFields, answers);
  if (marked > 0) log(`${marked} respuesta(s) de decisión del planner marcadas para revisar`);

  // ── 5. grow the bank with what this form revealed ───────────────────────
  let pendingNew = 0;
  try {
    const drafts: Record<string, string> = {};
    for (const f of plan.plannerFields) {
      const a = (obj as Record<string, { value?: string; needs_confirmation?: boolean }>)[f.id];
      if (a && a.value && a.needs_confirmation !== true) drafts[f.id] = a.value;
    }
    const host = /^https?:\/\//i.test(url) ? ` (${new URL(url).host})` : "";
    const { added } = recordMisses(bank, plan.plannerFields, drafts, {
      where: `${title}${host}`,
      date: new Date().toISOString().slice(0, 10),
    });
    if (added.length) {
      const tmp = `${bankPath}.tmp-${Date.now()}`;
      fs.writeFileSync(tmp, formatAnswersBank(bank), "utf-8");
      fs.renameSync(tmp, bankPath);
      pendingNew = added.length;
      log(`${pendingNew} pregunta(s) nueva(s) quedaron pendientes en tu banco — node answers-bank.mjs --pending`);
      onEvent({ t: "bank", used: known, planner: plan.stats.planner, pendingNew });
    }
  } catch (err) {
    log(`⚠ could not record new pending questions in the bank: ${(err as Error).message}`);
  }

  log(`Parsed ${Object.keys(answers).length} answers (${known} from your bank)${truncated ? " (recovered from truncated output)" : ""}`);
  return {
    ok: true,
    answers,
    stats: { ...plan.stats, planner: Object.keys(obj).length },
    plannerUsed: true,
    truncated,
    pendingNew,
  };
}
