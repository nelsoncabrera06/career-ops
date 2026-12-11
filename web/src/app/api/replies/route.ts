import { NextResponse } from "next/server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { careerOpsRoot, rootScript } from "@/lib/career-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Mail replies digest (fork): GET returns the classified digest from the core
// reply-digest.mjs (read-only). POST {action:"fetch"} runs the core
// gmail-fetch.mjs --from-tracker first (read-only Gmail, tracker companies),
// then returns the refreshed digest. Confirming a status update is NOT here:
// the client calls /api/status, which delegates to set-status.mjs as always.
const execFileP = promisify(execFile);
const FETCH_TIMEOUT_MS = 180_000;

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
  matches: { num: number; company: string; role: string; status: string; confidence: string | null }[];
};

async function loadDigest(): Promise<DigestItem[]> {
  const root = careerOpsRoot();
  const { stdout } = await execFileP(process.execPath, [rootScript("reply-digest"), "--json"], {
    cwd: root,
    timeout: 30_000,
  });
  return JSON.parse(stdout) as DigestItem[];
}

export async function GET() {
  try {
    return NextResponse.json({ items: await loadDigest() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "digest failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let body: { action?: unknown; company?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const root = careerOpsRoot();
  try {
    let stdout = "";
    let stderr = "";
    if (body.action === "fetch") {
      ({ stdout, stderr } = await execFileP(
        process.execPath,
        [rootScript("gmail-fetch"), "--from-tracker"],
        { cwd: root, timeout: FETCH_TIMEOUT_MS },
      ));
    } else if (body.action === "search-company") {
      // One cheap, targeted query (the follow-ups row button) instead of a
      // full sweep — this is what keeps Gmail's per-minute quota alive.
      const company = typeof body.company === "string" ? body.company.trim() : "";
      if (!company) return NextResponse.json({ error: "company is required" }, { status: 400 });
      ({ stdout, stderr } = await execFileP(
        process.execPath,
        [rootScript("gmail-fetch"), "--company", company],
        { cwd: root, timeout: FETCH_TIMEOUT_MS },
      ));
    } else {
      return NextResponse.json({ error: "action must be 'fetch' or 'search-company'" }, { status: 400 });
    }
    let items = await loadDigest();
    if (body.action === "search-company") {
      // Scope to this company using the FULL candidate text: the digest
      // snippet is truncated, and a company name can sit deep in the body
      // (e.g. in a LinkedIn footer's related-jobs block) past the cutoff.
      const company = String(body.company ?? "").trim().toLowerCase();
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(root, "data", "reply-candidates.json"), "utf8")) as {
          message_id: string; from?: string; subject?: string; body_snippet?: string;
        }[];
        const full = new Map(raw.map((c) => [c.message_id, `${c.from ?? ""} ${c.subject ?? ""} ${c.body_snippet ?? ""}`.toLowerCase()]));
        // Noise (job alerts, newsletters) is never a response about this
        // application — it only mentions the company in a listings footer.
        items = items.filter((i) => i.type !== "Noise" && full.get(i.message_id)?.includes(company));
      } catch {
        // Candidates file unreadable: return the unfiltered digest.
      }
    }
    return NextResponse.json({ items, fetched: stdout.trim(), note: stderr.trim() || undefined });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const message = (err.stderr || err.message || "gmail fetch failed").trim();
    return NextResponse.json({ error: message }, { status: 503 });
  }
}
