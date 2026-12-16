// Pure exclusion-key helpers shared by the server (explore page reads
// career.db) and the client (ExplorerView filters its results). No node
// imports so both sides can import the same matching rules.
import { normalizeUrl } from "./core/url-key.mjs";

/** Same company+role key as lib/career-db.mjs companyRoleKey(). */
export function companyRoleKey(company, role) {
  const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return `${norm(company)}|${norm(role)}`;
}

/** Posting URL key — core normalizeUrl, tolerating markdown link cells. */
export function exploreUrlKey(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  const linked = value.match(/\]\((https?:\/\/[^)]+)\)/)?.[1];
  if (linked) value = linked;
  return normalizeUrl(value) || value.toLowerCase().replace(/\/+$/, "");
}

/**
 * @param {{urlKeys?: Set<string>|string[], companyRoleKeys?: Set<string>|string[]}} excluded
 * @param {{url?: string, company?: string, title?: string}} offer
 */
export function isOfferExcluded(offer, excluded) {
  if (!offer) return false;
  const urlKey = exploreUrlKey(offer.url);
  if (urlKey && excluded?.urlKeys?.has?.(urlKey)) return true;
  const crKey = companyRoleKey(offer.company, offer.title);
  if (crKey !== "|" && excluded?.companyRoleKeys?.has?.(crKey)) return true;
  return false;
}

/**
 * Set-backed index from the arrays the server passes to the page.
 * @param {{urlKeys?: string[], companyRoleKeys?: string[]}|null|undefined} snapshot
 * @returns {{urlKeys: Set<string>, companyRoleKeys: Set<string>}}
 */
export function makeExclusionIndex(snapshot) {
  return {
    urlKeys: new Set((Array.isArray(snapshot?.urlKeys) ? snapshot.urlKeys : []).filter(Boolean).map(String)),
    companyRoleKeys: new Set((Array.isArray(snapshot?.companyRoleKeys) ? snapshot.companyRoleKeys : []).filter(Boolean).map(String)),
  };
}
