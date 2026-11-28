import { NextResponse } from "next/server";
import { careerOpsRoot } from "@/lib/career-ops";
import { discardEntry } from "@/lib/auto/queue.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Remove an entry from the working set. Discard RETIRES the entry (stage →
// discarded, kept in the history) — it never deletes the tracker row, the
// report, or anything else. The queue's history is part of the audit trail:
// what was prepared, what was discarded, stays answerable.
export async function POST(req: Request) {
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });

  const removed = await discardEntry(careerOpsRoot(), id);
  if (!removed) return NextResponse.json({ error: `no queue entry '${id}'` }, { status: 404 });
  return NextResponse.json({ ok: true, entry: removed });
}
