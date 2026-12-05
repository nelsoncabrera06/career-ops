import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import { CAPS } from "@/lib/worker-capabilities.mjs";
import { claudeModelArgs, scopeFrom } from "@/lib/claude-invocation.mjs";
import { fencingReport } from "@/lib/cli-fencing.mjs";
import type { CliSpec } from "@/lib/clis";

/**
 * chat-run.ts — spawn the read-only chat CLI and stream its answer as NDJSON.
 *
 * The extension's Chat tab is a conversation, not a form: the answer has to
 * appear while it is being written, or a 40-second turn looks like a dead
 * panel. So this streams instead of buffering (which is what runPlanner does
 * for the answers route, where the whole form is one JSON object anyway).
 *
 * The permission story is the planner's, unchanged: the chat only READS the
 * user's files, so it runs under CAPS.localReadOnly, the Claude branch allows
 * exactly Read/Glob/Grep and denies every write and network tool, and a runtime
 * with no verified fencing mechanism is still spawned — but the panel is told
 * so, via the log event, rather than being left to infer it (same rule as
 * /api/assistant, #2507).
 */

// Deny list DERIVED from the allow list, never hand-written: a write tool left
// "unmentioned" is auto-approved by --permission-mode acceptEdits.
const ADVISOR_SCOPE = scopeFrom("Read,Glob,Grep");

const KILL_MS = 180_000;

export type ChatRunOptions = {
  cliId: string;
  spec: CliSpec;
  binPath: string;
  /** From resolveRunModel(). Never undefined by accident: a run with no model
   *  resolved is the billable default this policy exists to close. */
  model: string | null;
  source: string;
  paid: boolean;
  prompt: string;
  cwd: string;
};

export type ChatEvent =
  | { t: "run"; cliId: string; cliName: string; model: string | null; source: string; paid: boolean }
  | { t: "log"; m: string }
  | { t: "delta"; m: string }
  | { t: "done" }
  | { t: "error"; m: string; detail?: string };

export function streamChatRun(opts: ChatRunOptions): Response {
  const { cliId, spec, binPath, model, source, paid, prompt, cwd } = opts;

  // Claude needs its own structured argv (stream-json + partial messages) for
  // token-level deltas; a CLI that ships a parser gets its structured argv; the
  // rest emit plain text and are passed through as it arrives.
  const isClaude = spec.id === "claude";
  const parseEvent = isClaude ? null : spec.parseEvent;
  const structured = Boolean(spec.streamArgs && parseEvent);
  const args = isClaude
    ? [
        ...claudeModelArgs(model),
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        "acceptEdits",
        // Zero MCP servers, so the tool lists below describe everything this
        // run can reach — required for a non-writing worker to be certifiable.
        "--strict-mcp-config",
        "--allowedTools",
        ADVISOR_SCOPE.allowed,
        "--disallowedTools",
        ADVISOR_SCOPE.disallowed,
      ]
    : structured
      ? (spec.streamArgs ?? spec.args)(prompt, model)
      : spec.args(prompt, model);

  let child;
  try {
    child = spawnHeadlessCli(
      binPath,
      args,
      { cwd, env: process.env },
      { cliId: spec.id, capabilities: CAPS.localReadOnly },
    );
  } catch (e) {
    // Fencing refused the argv (or the spawn failed outright): answer in this
    // route's own shape instead of escaping as an unstructured 500.
    return Response.json({ error: e instanceof Error ? e.message : "failed to start the CLI" }, { status: 500 });
  }

  const encoder = new TextEncoder();
  // `closed` and the killer live in the OUTER scope so cancel() can flip them
  // before a late child handler enqueues onto an already-closed controller.
  let closed = false;
  let killer: ReturnType<typeof setTimeout> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (evt: ChatEvent): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(evt) + "\n"));
          return true;
        } catch {
          closed = true;
          return false;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        if (killer) clearTimeout(killer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      let buf = "";
      let text = "";
      let stderrTail = "";
      let parseError = "";

      // Who is answering, with which model — before the tokens are spent.
      emit({ t: "run", cliId, cliName: spec.name, model, source, paid });
      const fencing = fencingReport({ cliId, cliName: spec.name, capabilities: CAPS.localReadOnly });
      if (fencing.notice) emit({ t: "log", m: `⚠️ ${fencing.notice}` });

      killer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, KILL_MS);

      const push = (s: string) => {
        if (!s) return;
        text += s;
        emit({ t: "delta", m: s });
      };

      child.stdout.on("data", (d: Buffer) => {
        if (closed) return;
        if (!isClaude && !structured) {
          push(d.toString());
          return;
        }
        // Line-buffered NDJSON → only assistant text reaches the panel.
        buf += d.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          if (isClaude) {
            try {
              const obj = JSON.parse(line);
              if (obj.type === "stream_event" && obj.event?.type === "content_block_delta") {
                const delta = obj.event.delta?.text;
                if (typeof delta === "string") push(delta);
              }
            } catch {
              /* partial / non-json line — skip */
            }
            continue;
          }
          // The parser is the only place that knows this CLI's frame schema
          // (see clis.ts's INVARIANT note).
          const ev = parseEvent?.(line) ?? null;
          if (ev?.text) push(ev.text);
          if (ev?.error && !parseError) parseError = ev.error;
        }
      });

      child.stderr.on("data", (d: Buffer) => {
        const s = d.toString();
        const kept = s.trim();
        if (kept) stderrTail = `${stderrTail}\n${kept}`.slice(-1200).trim();
        if (/error|not found|denied|fatal/i.test(s)) emit({ t: "log", m: `[${spec.name}] ${kept.slice(0, 300)}` });
      });

      child.on("error", (e) => {
        emit({ t: "error", m: `no pude lanzar ${spec.name}: ${e.message}` });
        safeClose();
      });

      child.on("close", (code, signal) => {
        if (!text.trim()) {
          // Say what actually happened. "No output" alone sends people hunting
          // for an auth problem that may not exist.
          const status = signal ? `detenido con ${signal} (límite de tiempo)` : `salió con código ${code ?? "?"}`;
          const detail = parseError || stderrTail;
          emit({
            t: "error",
            m: detail
              ? `${spec.name} no devolvió respuesta — ${status}.`
              : `${spec.name} no devolvió respuesta — ${status}. Si no fue un timeout, revisa que \`${spec.bin}\` esté autenticado.`,
            ...(detail ? { detail: detail.slice(-800) } : {}),
          });
          safeClose();
          return;
        }
        emit({ t: "done" });
        safeClose();
      });
    },
    cancel() {
      closed = true;
      if (killer) clearTimeout(killer);
      try {
        child?.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
