import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { careerOpsRoot, type Application, type InboxJob } from "@/lib/career-ops";
import { exploreUrlKey, companyRoleKey } from "@/lib/explore-exclusions.mjs";

export type ExploreExclusions = { urlKeys: string[]; companyRoleKeys: string[] };

type DbRow = { url?: string; url_key?: string; company?: string; role?: string; company_role_key?: string };

/**
 * Canonical "already handled" index for Explore / Fresh matches.
 *
 * Sources, unioned:
 *  - markdown views passed in (applications + done pipeline rows) — covers a
 *    just-written legacy view before career.db syncs;
 *  - career.db applications (any status: evaluated/applied/rejected/…);
 *  - career.db jobs in state done/discarded (dismissed or processed);
 *  - career.db suppressed_offers (tombstones for tracker rows deleted after
 *    Explore had already cached/shown the posting).
 *
 * Everything is keyed by the posting URL key AND the company+role key so a
 * cached offer survives neither a URL param change nor a title suffix.
 */
export function readExploreExclusions(
  applications: Application[] = [],
  inbox: InboxJob[] = [],
): ExploreExclusions {
  const urlKeys = new Set<string>();
  const companyRoleKeys = new Set<string>();
  const addUrl = (raw: unknown) => {
    const key = exploreUrlKey(raw);
    if (key) urlKeys.add(key);
  };
  const addPair = (company: unknown, role: unknown) => {
    const key = companyRoleKey(company, role);
    if (key !== "|") companyRoleKeys.add(key);
  };

  for (const app of applications) {
    addUrl(app.url || app.applyLink);
    addPair(app.company, app.role);
  }
  for (const job of inbox) {
    if (!job.done) continue;
    addUrl(job.url);
    addPair(job.company, job.role);
  }

  const dbPath = process.env.CAREER_OPS_DB || path.join(careerOpsRoot(), "data", "career.db");
  if (fs.existsSync(dbPath)) {
    let db: InstanceType<typeof DatabaseSync> | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const apps = db.prepare("SELECT url, url_key, company, role, company_role_key FROM applications").all() as DbRow[];
      for (const row of apps) {
        if (row.url_key) urlKeys.add(row.url_key);
        else addUrl(row.url);
        if (row.company_role_key) companyRoleKeys.add(row.company_role_key);
        else addPair(row.company, row.role);
      }
      const handled = db
        .prepare("SELECT url, url_key, company, role, company_role_key FROM jobs WHERE state IN ('done','discarded')")
        .all() as DbRow[];
      for (const row of handled) {
        if (row.url_key) urlKeys.add(row.url_key);
        else addUrl(row.url);
        if (row.company_role_key) companyRoleKeys.add(row.company_role_key);
        else addPair(row.company, row.role);
      }
      const suppressed = db
        .prepare("SELECT url_key, company_role_key FROM suppressed_offers")
        .all() as DbRow[];
      for (const row of suppressed) {
        if (row.url_key) urlKeys.add(row.url_key);
        if (row.company_role_key) companyRoleKeys.add(row.company_role_key);
      }
    } catch {
      /* missing/malformed db → markdown views above still apply */
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  return { urlKeys: [...urlKeys], companyRoleKeys: [...companyRoleKeys] };
}
