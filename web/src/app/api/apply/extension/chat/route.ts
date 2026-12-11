import { resolveCli, detectClis } from "@/lib/clis";
import { pickDefaultInstalled } from "@/lib/cli-pick.mjs";
import { careerOpsRoot, readMemory } from "@/lib/career-ops";
import { normalizeChatRequest, buildChatPrompt } from "@/lib/apply/chat-request.mjs";
import { streamChatRun } from "@/lib/apply/chat-run";
import { resolveRunModel } from "@/lib/run-model";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Chat endpoint for the Chrome extension's Chat tab (extension/).
//
// Why this exists next to /api/assistant: that one is the dashboard's
// conversational co-pilot — it opens with onboarding, offers action envelopes
// and streams plain text for a page that renders them. The extension needs the
// narrower thing: ONE question, answered from the candidate's own files, in a
// form the panel can render as a chat message. Pointing the panel at the
// dashboard assistant would leak envelopes into a surface that cannot act on
// them and bury the answer under assistant preamble.
//
// It is also deliberately NOT a drafting endpoint: nothing here writes a file,
// fills a field or touches the tracker. The text lands in the panel and the
// candidate pastes it — the same "the human presses send" rule as ever.
//
// Streaming NDJSON, like the answers route: a chat turn is 10–60 seconds of a
// CLI reading cv.md, and the panel shows the answer as it is written.
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }

  const parsed = normalizeChatRequest(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const { message, history, company, role, title, url } = parsed.value;

  const raw = (body ?? {}) as Record<string, unknown>;
  const requested = typeof raw.cliId === "string" ? raw.cliId : "";
  const cliId = requested || pickDefaultInstalled(detectClis())?.id || "";
  const resolved = cliId ? resolveCli(cliId) : null;
  if (!resolved) {
    return Response.json(
      { error: requested ? `CLI '${requested}' not found on this machine` : "no supported CLI found on this machine" },
      { status: 400 },
    );
  }
  const { spec, binPath } = resolved;

  // Refusing HERE, before a stream is opened: a run with no resolved model is
  // what let opencode fall back to a paid default and bill ~$0.90 for five
  // forms. The rule is the same for a chat turn.
  //
  // Scope `extension`: the panel has its own model (chosen in its settings,
  // saved to `extensionModels` in data/web-settings.json), so a chat reply can
  // run on a stronger model than the app's evaluations without changing either.
  const runModel = resolveRunModel(spec, binPath, "extension");
  if (!runModel.ok) return Response.json({ error: runModel.error }, { status: 400 });

  const prompt = buildChatPrompt({ message, history, company, role, title, url, memory: readMemory() });

  return streamChatRun({
    cliId: spec.id,
    spec,
    binPath,
    model: runModel.model,
    source: runModel.source,
    paid: runModel.paid,
    prompt,
    cwd: careerOpsRoot(),
  });
}
