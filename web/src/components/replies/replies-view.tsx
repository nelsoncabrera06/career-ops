"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, Mail, RefreshCw } from "lucide-react";

type DigestMatch = { num: number; company: string; role: string; status: string; confidence: string | null };
type DigestItem = {
  message_id: string;
  from: string;
  subject: string;
  received_at: string | null;
  authenticated: boolean | null;
  type: string;
  evidence: string[];
  suggested: string;
  snippet: string;
  matches: DigestMatch[];
};

const NO_ACTION = new Set(["none", "Needs Review"]);

export function RepliesView() {
  const [items, setItems] = useState<DigestItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [doneKey, setDoneKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/replies");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't load replies.");
      setItems(data.items ?? []);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load replies.");
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const fetchNew = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/replies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "fetch" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Gmail fetch failed.");
      setItems(data.items ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gmail fetch failed.");
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (item: DigestItem, match: DigestMatch) => {
    const key = `${item.message_id}:${match.num}`;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n: match.num, status: item.suggested }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't update the tracker.");
      setDoneKey(key);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update the tracker.");
    } finally {
      setBusy(false);
    }
  };

  const confirmable = (items ?? []).flatMap((item) =>
    item.matches
      .filter((m) => !NO_ACTION.has(item.suggested) && m.status !== item.suggested)
      .map((m) => ({ item, match: m })),
  );
  const rest = (items ?? []).filter(
    (item) => !item.matches.some((m) => !NO_ACTION.has(item.suggested) && m.status !== item.suggested),
  );

  return (
    <div className="mx-auto max-w-3xl px-5 py-8 md:px-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2.5 text-3xl font-bold tracking-tight text-foreground">
            <Mail className="size-7 text-brand" /> Mail replies
          </h1>
          <p className="mt-1 max-w-xl text-sm text-muted">
            Read-only Gmail scan of your open applications. Nothing changes in the tracker until you confirm below.
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={fetchNew}
          className="flex shrink-0 items-center gap-2 rounded-lg border border-border bg-surface px-3.5 py-2 text-sm font-medium text-foreground transition hover:bg-surface-hover disabled:opacity-50"
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
          Buscar mails nuevos
        </button>
      </header>

      {error && <p className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-600">{error}</p>}
      {items === null && !error && <p className="text-sm text-faint">Loading…</p>}

      {items !== null && confirmable.length === 0 && (
        <p className="mb-6 text-sm text-faint">No deterministic updates waiting. {rest.length} mail(s) classified below.</p>
      )}

      <div className="space-y-4">
        {confirmable.map(({ item, match }) => {
          const key = `${item.message_id}:${match.num}`;
          const applied = doneKey === key;
          return (
            <article key={key} className="rounded-xl border border-border bg-surface/40 p-4">
              <div className="flex items-center gap-2 text-[11px]">
                <span className="rounded border border-border px-1.5 py-0.5 font-semibold text-muted">{item.type}</span>
                {item.received_at && <span className="text-faint">{item.received_at.slice(0, 10)}</span>}
                <span className="ml-auto text-faint">{item.from}</span>
              </div>
              <p className="mt-2 text-sm font-medium text-foreground">{item.subject}</p>
              <p className="mt-1 text-sm text-muted">
                #{match.num} {match.company} — {match.role}: <span className="text-faint line-through">{match.status}</span> →{" "}
                <span className="font-semibold text-foreground">{item.suggested}</span>
              </p>
              {item.evidence.length > 0 && (
                <blockquote className="mt-2 border-l-2 border-brand/50 pl-3 text-sm italic text-muted">
                  “{item.evidence.join("; ")}”
                </blockquote>
              )}
              <p className="mt-2 line-clamp-2 text-xs text-faint">{item.snippet}</p>
              <button
                type="button"
                disabled={busy || applied}
                onClick={() => confirm(item, match)}
                className="mt-3 flex items-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {applied ? <Check className="size-4" /> : null}
                {applied ? "Applied" : `Confirmar: marcar ${item.suggested}`}
              </button>
            </article>
          );
        })}
      </div>

      {rest.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 text-sm font-semibold text-muted">Classified, no action proposed ({rest.length})</h2>
          <ul className="divide-y divide-border rounded-xl border border-border">
            {rest.map((item) => (
              <li key={item.message_id} className="flex items-baseline gap-2 px-3.5 py-2.5 text-sm">
                <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted">{item.type}</span>
                <span className="min-w-0 flex-1 truncate text-foreground">{item.subject || item.from}</span>
                <span className="shrink-0 text-xs text-faint">{item.matches.map((m) => `#${m.num}`).join(", ") || item.from}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
