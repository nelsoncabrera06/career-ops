import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { careerOpsRoot } from "@/lib/career-ops";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Serve one queue-review screenshot. The id is validated against the entry-id
// shape the store mints (`q-` + 8 hex) and the file is read from exactly one
// directory — this route must never become an arbitrary-file reader.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const id = (url.searchParams.get("entry") ?? "").trim();
  if (!/^q-[0-9a-f]{8}$/.test(id)) {
    return NextResponse.json({ error: "bad entry id" }, { status: 400 });
  }
  const file = path.join(careerOpsRoot(), ".career-ops-web", "auto", `${id}.jpg`);
  try {
    const buf = fs.readFileSync(file);
    return new NextResponse(new Uint8Array(buf), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ error: "no screenshot for this entry" }, { status: 404 });
  }
}
