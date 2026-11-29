"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Bot, Loader2, Pause, Play, RefreshCw, Send, Square, X } from "lucide-react";
import { cn } from "@/lib/cn";

// The auto queue as a review surface, not a launcher: everything here is the
// "you already decided / the tool already prepared" state, and the ONE action
// that would send anything (Enviar) stays disabled until its phase ships.
// Prepare writes into your own off-screen browser only — the queue's job is
// to show you exactly what would be sent, field by field, before you say so.

type DraftAnswer = { value: string; needs_confirmation: boolean; from_bank?: boolean };
type FillStep = { fieldId: string; label: string; ok: boolean };
type Issue = { level: string; code: string; message: string; field?: string };

export type Entry = {
  id: string;
  company: string;
  role: string;
  url: string;
  portal: string | null;
  rowN: string;
  score: number | null;
  stage: string;
  attempts: number;
  prep: null | {
    kind?: "form" | "one-click";
    cta?: string;
    title: string;
    fieldCount: number;
    answers: Record<string, DraftAnswer>;
    bankStats: { banked: number; prefillReview: number; planner: number };
    plannerUsed: boolean;
    pendingNew: number;
    issues: Issue[];
    fillSteps: FillStep[];
    cvAttached: boolean;
    cvPath: string | null;
    screenshot: string | null;
    preparedAt: string;
  };
  blocked: string | null;
  error: string | null;
  sentAt: string | null;
  discardedAt: string | null;
};

type QueueData = {
  ok: boolean;
  config: null | { mode: string; daily_cap: number; prepare_min_score: number; portal_caps: Record<string, number> };
  configError: string | null;
  paused: boolean;
  entries: Entry[];
  budget: null | { cap: number; remaining: number; submittedToday: number; byPortal: Record<string, { cap: number; remaining: number }> };
};

type BuildSummary = {
  ok: boolean;
  mode?: string;
  note?: string;
  added: Entry[];
  retired?: { id: string; company: string; role: string; reason: string }[];
  held: { row: { company: string; role: string; n?: string }; reason: string }[];
  skipped: { row: { company: string; role: string; n?: string }; reason: string }[];
};

const STAGE_ORDER: Record<string, number> = {
  prepared: 0,
  "needs-you": 1,
  preparing: 2,
  queued: 3,
  failed: 4,
  sent: 5,
  discarded: 6,
};

function ScoreBadge({ score }: { score: number | null }) {
  if (score == null) return null;
  const tone = score >= 4.5 ? "text-emerald-600 dark:text-emerald-400" : score >= 4 ? "text-brand" : "text-muted";
  return <span className={cn("shrink-0 rounded bg-surface-hover px-1.5 py-px text-xs font-semibold tabular-nums", tone)}>{score}/5</span>;
}

function answerTag(a: DraftAnswer) {
  if (a.from_bank) return <span className="rounded bg-brand-soft px-1 py-px text-[10px] font-medium text-brand">banco</span>;
  if (a.needs_confirmation) return <span className="rounded bg-surface-hover px-1 py-px text-[10px] font-medium text-amber-600 dark:text-amber-400">revisar</span>;
  return <span className="rounded bg-surface-hover px-1 py-px text-[10px] font-medium text-muted">planner</span>;
}

export function AutoQueueView({ initial }: { initial: QueueData }) {
  const [data, setData] = useState<QueueData>(initial);
  const [buildSummary, setBuildSummary] = useState<BuildSummary | null>(null);
  const [building, setBuilding] = useState(false);
  const [running, setRunning] = useState<{ at: number; total: number; current: string; logs: string[] } | null>(null);
  const [sending, setSending] = useState<{ id: string; current: string; logs: string[] } | null>(null);
  const [cliId, setCliId] = useState("");
  const stopRef = useRef(false);

  // The CLI the user picked on the Config page — the same key every other AI
  // surface reads (`career-ops:config`). Passed explicitly to /api/auto/prepare
  // so drafting uses the pinned model, never the detection default (which
  // picked an unpinned claude and got refused).
  useEffect(() => {
    try {
      const c = localStorage.getItem("career-ops:config");
      if (c) {
        const parsed = JSON.parse(c) as { cliId?: string };
        if (parsed.cliId) setCliId(parsed.cliId);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/auto/queue", { cache: "no-store" });
      if (res.ok) setData(await res.json());
    } catch {
      /* offline is fine — the page keeps its snapshot */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const build = async () => {
    setBuilding(true);
    setBuildSummary(null);
    try {
      const res = await fetch("/api/auto/queue/build", { method: "POST" });
      const json = (await res.json()) as BuildSummary;
      setBuildSummary(json);
      await refresh();
    } catch {
      setBuildSummary({ ok: false, added: [], held: [], skipped: [], note: "build failed — is the app running?" });
    } finally {
      setBuilding(false);
    }
  };

  const togglePause = async () => {
    try {
      const res = await fetch("/api/auto/queue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: !data.paused }),
      });
      if (res.ok) await refresh();
    } catch {
      /* ignore */
    }
  };

  const discard = async (id: string) => {
    try {
      await fetch("/api/auto/queue/discard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      await refresh();
    } catch {
      /* ignore */
    }
  };

  /** One NDJSON prepare run; resolves when the entry settles. */
  const prepareOne = async (entry: Entry, onLog: (line: string) => void) => {
    try {
      const res = await fetch("/api/auto/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // show: the window comes on-screen for the whole run — review mode.
        body: JSON.stringify({ id: entry.id, cliId, show: true }),
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: "prepare failed" }));
        onLog(`✖ ${err.error ?? "prepare failed"}`);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line) as { t: string; m?: string };
            if (evt.t === "log" && evt.m) onLog(evt.m);
          } catch {
            /* partial line */
          }
        }
      }
    } catch (err) {
      onLog(`✖ ${(err as Error).message}`);
    }
  };

  const prepareAll = async () => {
    const queued = data.entries
      .filter((e) => e.stage === "queued" || e.stage === "failed" || e.stage === "needs-you")
      .sort((a, b) => (a.attempts ?? 0) - (b.attempts ?? 0));
    if (!queued.length) return;
    stopRef.current = false;
    let at = 0;
    for (const entry of queued) {
      if (stopRef.current) break;
      at += 1;
      setRunning({ at, total: queued.length, current: `${entry.company} · ${entry.role}`, logs: [] });
      await prepareOne(entry, (line) =>
        setRunning((r) => (r ? { ...r, logs: [...r.logs.slice(-4), line] } : r)),
      );
      await refresh();
    }
    setRunning(null);
  };

  const reprepareSingle = async (entry: Entry) => {
    stopRef.current = false;
    setRunning({ at: 1, total: 1, current: `${entry.company} · ${entry.role}`, logs: [] });
    await prepareOne(entry, (line) =>
      setRunning((r) => (r ? { ...r, logs: [...r.logs.slice(-4), line] } : r)),
    );
    await refresh();
    setRunning(null);
  };

  const stop = () => {
    stopRef.current = true;
  };

  /** One NDJSON send run — the approval click. */
  const sendOne = async (entry: Entry) => {
    setSending({ id: entry.id, current: `${entry.company} · ${entry.role}`, logs: [] });
    const onLog = (line: string) =>
      setSending((s) => (s && s.id === entry.id ? { ...s, logs: [...s.logs.slice(-4), line] } : s));
    try {
      const res = await fetch("/api/auto/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: entry.id }),
      });
      if (!res.ok || !res.body) {
        const err = await res.json().catch(() => ({ error: "send failed" }));
        onLog(`✖ ${err.error ?? "send failed"}`);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line) as { t: string; m?: string };
            if (evt.t === "log" && evt.m) onLog(evt.m);
          } catch {
            /* partial line */
          }
        }
      }
    } catch (err) {
      onLog(`✖ ${(err as Error).message}`);
    } finally {
      setSending(null);
      await refresh();
    }
  };

  const byStage = (stage: string) => data.entries.filter((e) => e.stage === stage);
  const active = data.entries.filter((e) => !["sent", "discarded"].includes(e.stage));
  active.sort((a, b) => (STAGE_ORDER[a.stage] ?? 9) - (STAGE_ORDER[b.stage] ?? 9));

  return (
    <div className="mx-auto max-w-6xl px-4 pb-24 pt-8 sm:px-6">
      {/* ── header ─────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-3">
        <Bot className="size-6 text-brand" />
        <h1 className="font-display text-xl">Auto — la cola de aprobación</h1>
        {data.config && (
          <span className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-xs font-medium text-muted">
            {data.config.mode === "off" ? "apagado" : `score ≥ ${data.config.prepare_min_score}`}
          </span>
        )}
        <button
          type="button"
          onClick={togglePause}
          className={cn(
            "ml-auto inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors max-sm:min-h-[44px]",
            data.paused
              ? "border-red-300 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
              : "border-border bg-surface text-foreground hover:border-red-300 hover:text-red-600",
          )}
        >
          {data.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          {data.paused ? "Reanudar" : "Pausar todo"}
        </button>
      </div>

      {/* budget chips */}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
        {data.budget && (
          <span className="rounded-full bg-surface-hover px-2.5 py-1 tabular-nums">
            {data.budget.remaining} de {data.budget.cap} envíos hoy
          </span>
        )}
        {data.config?.portal_caps &&
          Object.entries(data.config.portal_caps).map(([portal, cap]) => {
            const st = data.budget?.byPortal?.[portal];
            if (!st) return null;
            return (
              <span key={portal} className="rounded-full bg-surface-hover px-2.5 py-1 tabular-nums">
                {portal}: {st.remaining} de {cap}
              </span>
            );
          })}
        {data.paused && (
          <span className="rounded-full bg-red-100 px-2.5 py-1 font-medium text-red-700 dark:bg-red-950 dark:text-red-300">
            ⏸ pausado — nada corre hasta que reanudes
          </span>
        )}
      </div>

      {data.configError && (
        <div className="mt-4 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{data.configError}</span>
        </div>
      )}

      {/* ── action bar ─────────────────────────────────────────────── */}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={build}
          disabled={building || data.config?.mode === "off"}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-sm font-medium text-brand-foreground transition-colors hover:opacity-90 disabled:opacity-50 max-sm:min-h-[44px]"
        >
          {building ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
          Construir cola
        </button>
        {running ? (
          <button
            type="button"
            onClick={stop}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 py-2 text-sm font-medium hover:border-red-300 hover:text-red-600 max-sm:min-h-[44px]"
          >
            <Square className="size-3.5" /> Detener ({running.at}/{running.total})
          </button>
        ) : (
          <button
            type="button"
            onClick={prepareAll}
            disabled={!active.some((e) => ["queued", "failed", "needs-you"].includes(e.stage))}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 py-2 text-sm font-medium hover:border-brand/40 hover:text-brand disabled:opacity-50 max-sm:min-h-[44px]"
          >
            <Play className="size-4" /> Preparar pendientes
          </button>
        )}
        {running && (
          <span className="text-xs text-muted">
            {running.current}
            {running.logs.length > 0 && <span className="ml-2 text-faint">{running.logs[running.logs.length - 1]}</span>}
          </span>
        )}
        {sending && (
          <span className="text-xs text-muted">
            ⏩ {sending.current}
            {sending.logs.length > 0 && <span className="ml-2 text-faint">{sending.logs[sending.logs.length - 1]}</span>}
          </span>
        )}
      </div>

      {/* ── build summary ──────────────────────────────────────────── */}
      {buildSummary && (
        <div className="mt-4 rounded-2xl border border-border bg-surface/40 px-4 py-3 text-sm">
          {buildSummary.mode === "off" ? (
            <p className="text-muted">{buildSummary.note}</p>
          ) : (
            <>
              <p>
                <span className="font-medium text-brand">+{buildSummary.added.length}</span> a preparar ·{" "}
                <span className="font-medium text-amber-600 dark:text-amber-400">{buildSummary.held.length}</span> retenidas ·{" "}
                <span className="font-medium text-muted">{buildSummary.skipped.length}</span> descartadas por política
                {buildSummary.retired && buildSummary.retired.length > 0 && (
                  <>
                    {" · "}
                    <span className="font-medium text-muted">{buildSummary.retired.length}</span> retiradas (la fila del tracker ya
                    avanzó)
                  </>
                )}
              </p>
              {buildSummary.retired && buildSummary.retired.length > 0 && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-muted">ver retiradas</summary>
                  <ul className="mt-2 space-y-1 text-xs text-muted">
                    {buildSummary.retired.map((r) => (
                      <li key={r.id}>· {r.company} · {r.role} — {r.reason}</li>
                    ))}
                  </ul>
                </details>
              )}
              {(buildSummary.held.length > 0 || buildSummary.skipped.length > 0) && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-muted">ver razones</summary>
                  <ul className="mt-2 space-y-1 text-xs text-muted">
                    {buildSummary.held.map((h, i) => (
                      <li key={`h${i}`}>⚠ {h.row.company} · {h.row.role} — {h.reason}</li>
                    ))}
                    {buildSummary.skipped.map((s, i) => (
                      <li key={`s${i}`}>· {s.row.company} · {s.row.role} — {s.reason}</li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      )}

      {/* ── the queue ──────────────────────────────────────────────── */}
      {active.length === 0 ? (
        <div className="mt-8 rounded-2xl border border-dashed border-border bg-surface/30 px-6 py-12 text-center">
          <p className="font-display text-lg">La cola está vacía</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted">
            «Construir cola» revisa tu tracker: todo lo <span className="font-medium">Evaluated</span> con score ≥{" "}
            {data.config?.prepare_min_score ?? 4.0}, dentro del presupuesto del día, pasa acá para prepararse.
          </p>
        </div>
      ) : (
        <ul className="mt-6 space-y-3">
          {active.map((entry) => (
            <li key={entry.id} className="overflow-hidden rounded-2xl border border-border bg-surface/40">
              <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
                <ScoreBadge score={entry.score} />
                <div className="min-w-0 flex-1">
                  {entry.rowN ? (
                    <Link href={`/pipeline/${entry.rowN}`} className="block truncate text-sm font-medium hover:text-brand hover:underline">
                      {entry.company} <span className="text-muted">· {entry.role}</span>
                    </Link>
                  ) : (
                    <span className="block truncate text-sm font-medium">
                      {entry.company} <span className="text-muted">· {entry.role}</span>
                    </span>
                  )}
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-faint">
                    <span className="rounded bg-surface-hover px-1 py-px font-medium text-muted">{entry.stage}</span>
                    {entry.portal && <span>{entry.portal}</span>}
                    {entry.attempts > 0 && <span>intento {entry.attempts + 1}</span>}
                    {entry.prep?.plannerUsed === false && <span>100% banco — 0 tokens</span>}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void reprepareSingle(entry)}
                    disabled={running != null || sending != null}
                    title="Abrir el formulario en pantalla y ver cómo la AI lo autocompleta campo por campo (sin enviar)."
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-brand/50 hover:text-brand disabled:opacity-50 max-sm:min-h-[44px]"
                  >
                    {running?.current === `${entry.company} · ${entry.role}` ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                    {entry.stage === "queued" ? "Completar form" : "Recompletar"}
                  </button>
                  {entry.stage === "prepared" && (
                    <button
                      type="button"
                      onClick={() => void sendOne(entry)}
                      disabled={sending != null || running != null}
                      title="Enviar esta aplicación con el payload revisado — usa la ventana abierta (o reabre y rellena), clickea submit y exige confirmación."
                      className="inline-flex items-center gap-1.5 rounded-md bg-brand px-2.5 py-1 text-xs font-medium text-brand-foreground transition-colors hover:opacity-90 disabled:opacity-50 max-sm:min-h-[44px]"
                    >
                      {sending?.id === entry.id ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                      Enviar
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => discard(entry.id)}
                    aria-label={`Descartar ${entry.company}`}
                    className="rounded-md p-1 text-faint transition-colors hover:bg-surface-hover hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px]"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>

              {/* blocked / error strip */}
              {entry.stage === "needs-you" && (
                <p className="border-t border-border bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                  <AlertTriangle className="mr-1.5 inline size-3.5" />
                  {entry.error} <span className="text-amber-600/70">({entry.blocked})</span>
                </p>
              )}
              {entry.stage === "failed" && entry.error && (
                <p className="border-t border-border bg-surface-hover/50 px-4 py-2 text-xs text-muted">
                  <AlertTriangle className="mr-1.5 inline size-3.5" />
                  {entry.error}
                </p>
              )}

              {/* prepared payload: the review surface */}
              {entry.stage === "prepared" && entry.prep && (
                <div className="border-t border-border">
                  <details className="group">
                    <summary className="cursor-pointer select-none px-4 py-2 text-xs text-muted hover:text-foreground">
                      {entry.prep.kind === "one-click" ? (
                        <>
                          sin formulario · este portal se aplica con el botón «{entry.prep.cta}»
                        </>
                      ) : (
                        <>
                          revisar payload · {Object.keys(entry.prep.answers).length} respuestas ·{" "}
                          {entry.prep.bankStats.banked + entry.prep.bankStats.prefillReview} del banco
                          {entry.prep.cvAttached ? " · CV adjuntado" : " · sin CV"}
                        </>
                      )}
                    </summary>
                    <div className="grid gap-4 px-4 pb-4 sm:grid-cols-[1fr_320px]">
                      {entry.prep.kind !== "one-click" && (
                      <div className="overflow-hidden rounded-xl border border-border">
                        <table className="w-full text-left text-xs">
                          <tbody>
                            {Object.entries(entry.prep.answers).map(([fid, a]) => {
                              const label = entry.prep?.fillSteps.find((st) => st.fieldId === fid)?.label ?? fid;
                              const fill = entry.prep?.fillSteps.find((st) => st.fieldId === fid)?.ok;
                              return (
                                <tr key={fid} className="border-b border-border/60 last:border-0">
                                  <td className="max-w-[180px] truncate px-3 py-1.5 text-muted" title={label}>
                                    {label}
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <span className={cn(fill === false && "text-red-600 dark:text-red-400")}>
                                      {a.value.length > 80 ? `${a.value.slice(0, 80)}…` : a.value || "(vacío)"}
                                    </span>
                                  </td>
                                  <td className="px-3 py-1.5 text-right">{answerTag(a)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      )}
                      {entry.prep.kind === "one-click" && (
                        <p className="text-xs text-muted">
                          Este portal no tiene formulario: tu CV ya está en tu cuenta y la postulación es un solo botón.
                          <span className="text-foreground"> Enviar lo aprieta por vos</span> — y si el portal no lo confirma,
                          la ventana queda abierta en vez de marcarlo como enviado.
                        </p>
                      )}
                      {entry.prep.screenshot && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={`/api/auto/shot?entry=${entry.id}`}
                          alt={`Formulario llenado — ${entry.company}`}
                          loading="lazy"
                          className="w-full rounded-xl border border-border object-top"
                        />
                      )}
                    </div>
                    {entry.prep.issues.length > 0 && (
                      <ul className="px-4 pb-3 text-[11px] text-muted">
                        {entry.prep.issues.slice(0, 6).map((issue, i) => (
                          <li key={i}>
                            {issue.level === "warn" ? "⚠" : "·"} {issue.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </details>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* history footnote */}
      {(byStage("sent").length > 0 || byStage("discarded").length > 0) && (
        <p className="mt-4 text-center text-xs text-faint">
          {byStage("sent").length} enviadas · {byStage("discarded").length} descartadas — el historial vive en{" "}
          <code className="rounded bg-surface-hover px-1">data/auto-queue.json</code>
        </p>
      )}
    </div>
  );
}
