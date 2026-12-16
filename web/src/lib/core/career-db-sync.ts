import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { careerOpsRoot } from "@/lib/career-ops";

/**
 * Fold legacy MD edits into data/career.db right away (fork canonical store).
 * Best-effort and synchronous so callers can report/continue after the MD write
 * has already landed; absent on an upstream root it is simply a no-op.
 */
export function syncCareerDb(root: string = careerOpsRoot()): boolean {
  try {
    const script = path.join(root, "career-db.mjs");
    if (!fs.existsSync(script)) return false;
    const res = spawnSync(process.execPath, [script, "sync"], {
      cwd: root,
      timeout: 15_000,
      stdio: "ignore",
      env: process.env,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}
