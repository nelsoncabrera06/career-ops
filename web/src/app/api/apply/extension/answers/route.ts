import fs from "node:fs";
import path from "node:path";
import { resolveCli, detectClis } from "@/lib/clis";
import { pickDefaultInstalled } from "@/lib/cli-pick.mjs";
import { careerOpsRoot } from "@/lib/career-ops";
import { normalizeExtensionRequest, planTitle } from "@/lib/apply/extension-request.mjs";
import { draftWithBank } from "@/lib/apply/draft-with-bank";
import { resolveRunModel } from "@/lib/run-model";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 320;

// Drafting endpoint for the Chrome extension (extension/). The form was read
// by a content script in the user's OWN browser tab, so there is no session
// and no page: the extension receives the answers and writes them itself,
// after the user approves each one. That split is deliberate — the server
// never drives the user's browser, so it cannot fill or submit anything, and
// the extension never talks to a model directly, so cv.md and the reports
// stay the single source of truth.
//
// The bank→planner→merge flow itself lives in draft-with-bank.ts, shared
// with the auto orchestrator: one implementation of "which fields the
// planner drafts and how the bank grows", so the two surfaces cannot drift.
// Streaming NDJSON for the same reason as ever: a planner run is a minute
// or three of nothing happening, and the panel shows the live log.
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
  //
  // Scope `extension`: this route IS the panel, so it reads the model the panel
  // saved (`extensionModels`), never the app's. That is the whole point of
  // separating them — drafting one form field can use a different model than an
  // evaluation, without either choice moving.
  const runModel = resolveRunModel(spec, binPath, "extension");
  if (!runModel.ok) {
    return Response.json({ error: runModel.error }, { status: 400 });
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

      log(`Form: "${title}" · ${fields.length} fields`);
      emit({ t: "form", title, fields: fields.length });

      try {
        const result = await draftWithBank({
          fields,
          title,
          url,
          cliId,
          scope: "extension",
          log,
          onEvent: (e) => emit(e),
        });
        if (!result.ok) return fail(result.error, result.detail);

        const count = Object.keys(result.answers).length;
        emit({ t: "done", answers: result.answers, truncated: result.truncated, count });
        controller.close();
      } catch (err) {
        fail((err as Error).message);
      }
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
