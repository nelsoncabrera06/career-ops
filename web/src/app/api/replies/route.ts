import { NextResponse } from "next/server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
  let body: { action?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  if (body.action !== "fetch") {
    return NextResponse.json({ error: "action must be 'fetch'" }, { status: 400 });
  }
  const root = careerOpsRoot();
  try {
    const { stdout, stderr } = await execFileP(
      process.execPath,
      [rootScript("gmail-fetch"), "--from-tracker"],
      { cwd: root, timeout: FETCH_TIMEOUT_MS },
    ).catch((e: unknown) => {
      const err = e as { stderr?: string; message?: string };
      throw new Error((err.stderr || err.message || "gmail fetch failed").trim());
    });
    const items = await loadDigest();
    return NextResponse.json({ items, fetched: stdout.trim(), note: stderr.trim() || undefined });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "gmail fetch failed" },
      { status: 503 },
    );
  }
}
