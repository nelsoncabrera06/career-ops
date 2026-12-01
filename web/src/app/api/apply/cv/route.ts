import fs from "node:fs";
import path from "node:path";
import { userCvPath } from "@/lib/apply/cv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The user's OWN CV, for the Chrome extension.
//
// A content script cannot read a path on disk — that is a deliberate browser
// boundary, not a gap to work around — so the file is served as bytes by the
// app that already knows where it is (config/profile.yml →
// application.cv_path, resolved by userCvPath()). The extension turns those
// bytes back into a File and attaches it to the form's resume input.
//
// Deliberately NOT the tailored CV: this route answers "attach the document I
// always attach", which is the same file the Playwright apply session uses.
// A generated CV has its own resolution path and its own consent story.
//
// The gated prefix matters: /api is behind web/src/proxy.ts, so this is
// same-origin/loopback only and answers CORS solely for an origin the user
// allowlisted in CAREER_OPS_ALLOWED_ORIGINS. Without that, a random page could
// not read it.

/** 10 MB. A CV is a few hundred KB; anything past this is not a CV, and the
 *  response is base64 in a JSON body, which inflates it by a third again. */
const MAX_BYTES = 10 * 1024 * 1024;

export async function GET() {
  const file = userCvPath();
  if (!file) {
    return Response.json(
      {
        error:
          "No hay CV configurado. Poné la ruta del archivo en config/profile.yml → application.cv_path.",
      },
      { status: 404 },
    );
  }
  // userCvPath() accepts a URL as well; this route only ever reads a local file,
  // and pretending otherwise would silently upload whatever the URL served.
  if (/^https?:/i.test(file)) {
    return Response.json(
      { error: "application.cv_path apunta a una URL. Para adjuntarlo desde la extensión tiene que ser un archivo local." },
      { status: 400 },
    );
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    return Response.json(
      { error: `No pude leer ${path.basename(file)}: ${(err as Error).message}` },
      { status: 500 },
    );
  }
  if (buf.length > MAX_BYTES) {
    return Response.json({ error: "El CV supera los 10 MB." }, { status: 413 });
  }

  return Response.json({
    ok: true,
    name: path.basename(file),
    mime: file.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
    bytes: buf.length,
    base64: buf.toString("base64"),
  });
}
