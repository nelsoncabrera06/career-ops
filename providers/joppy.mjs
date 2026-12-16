// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Joppy provider — reads the candidate's Joppy opportunities through Joppy's
// MCP server (https://mcp.joppy.me/mcp/candidates). Joppy is account-scoped:
// the OAuth token is the one OpenCode stores when the user runs
// `opencode mcp auth joppy` (credential row label/connector_id "joppy" in
// ~/.local/share/opencode/opencode.db). Set JOPPY_ACCESS_TOKEN to override
// (useful for tests / CI / a different MCP client); OPENCODE_DB_PATH overrides
// the database location.
//
// Wire in via a `job_boards:` entry with `provider: joppy`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const MCP_URL = 'https://mcp.joppy.me/mcp/candidates';
const TOKEN_ENDPOINT = 'https://api.joppy.me/_agent/oauth/token';
const JOB_URL_BASE = 'https://app.joppy.me/job';
const PROTOCOL_VERSION = '2025-03-26';
const CLIENT_INFO = { name: 'career-ops', version: '0.1.0' };

const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_CAP = 50;
const PAGE_SIZE = 50;
const REFRESH_MARGIN_MS = 120_000;
const MAX_EXTERNAL_LINKS = 30;
const LOCK_PATH = path.join(os.tmpdir(), 'career-ops-joppy-token-refresh.lock');

function opencodeDbPath() {
  return process.env.OPENCODE_DB_PATH || path.join(os.homedir(), '.local/share/opencode/opencode.db');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the Joppy OAuth row from OpenCode's credential table. */
async function readCredentialRow() {
  const db = opencodeDbPath();
  if (!fs.existsSync(db)) return null;
  const sql = "select id, value from credential where connector_id = 'joppy' or label = 'joppy' limit 1;";
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      const row = conn.prepare(sql).get();
      return row && row.value ? { id: String(row.id), value: String(row.value) } : null;
    } finally {
      conn.close();
    }
  } catch {
    // Older Node or sqlite unavailable — fall back to the sqlite3 CLI.
    try {
      const out = execFileSync('sqlite3', ['-json', db, sql], { encoding: 'utf8', timeout: 5000 });
      const parsed = JSON.parse(out || '[]');
      const row = Array.isArray(parsed) ? parsed[0] : null;
      return row && row.value ? { id: String(row.id), value: String(row.value) } : null;
    } catch {
      return null;
    }
  }
}

/** Persist a refreshed token back so OpenCode and this provider stay in sync. */
async function writeCredentialRow(id, value) {
  const db = opencodeDbPath();
  if (!id || !fs.existsSync(db)) return false;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const conn = new DatabaseSync(db);
    try {
      conn.exec('pragma busy_timeout = 5000');
      conn.prepare('update credential set value = ?, time_updated = ? where id = ?').run(value, Date.now(), id);
    } finally {
      conn.close();
    }
    return true;
  } catch {
    try {
      // sqlite3 CLI has no parameter binding; escape the JSON for SQL.
      const escaped = value.replace(/'/g, "''");
      execFileSync('sqlite3', [db, `update credential set value='${escaped}', time_updated=${Date.now()} where id='${id.replace(/'/g, "''")}';`], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
}

/** Run fn under a tiny cross-process lock so two scans don't rotate the refresh token twice. */
async function withRefreshLock(fn) {
  let fd = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      fd = fs.openSync(LOCK_PATH, 'wx');
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') break;
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.unlinkSync(LOCK_PATH); } catch { /* ignore */ }
    }
  }
}

function missingTokenError() {
  return new Error(
    'joppy: no Joppy OAuth token found. Run `opencode mcp auth joppy` (or set JOPPY_ACCESS_TOKEN) and scan again.',
  );
}

function isFresh(cred) {
  const expires = Number(cred?.expires) || 0;
  return Boolean(cred?.access) && (!expires || expires - Date.now() >= REFRESH_MARGIN_MS);
}

/**
 * Return a usable Joppy access token. Proactively refreshes an OpenCode OAuth
 * credential that is about to expire (or is already expired) and writes the new
 * tokens back to the credential row.
 */
async function loadAccessToken(ctx, { forceRefresh = false } = {}) {
  if (process.env.JOPPY_ACCESS_TOKEN) return process.env.JOPPY_ACCESS_TOKEN;

  const first = await readCredentialRow();
  if (!first) throw missingTokenError();
  let row = first;
  let cred;
  try {
    cred = JSON.parse(row.value);
  } catch {
    throw new Error('joppy: the stored Joppy credential is not valid JSON — run `opencode mcp auth joppy` again.');
  }
  if (!cred?.access && !cred?.refresh) throw missingTokenError();
  if (!forceRefresh && isFresh(cred)) return cred.access;

  return withRefreshLock(async () => {
    // Someone else may have refreshed while we waited for the lock.
    const latest = await readCredentialRow();
    if (latest) {
      try {
        const fresh = JSON.parse(latest.value);
        if (fresh?.access && fresh.access !== cred.access && isFresh(fresh)) return fresh.access;
        if (!forceRefresh && isFresh(fresh)) return fresh.access;
        if (latest.id) { row = latest; cred = fresh; }
      } catch { /* keep ours */ }
    }

    const metadata = cred?.metadata || {};
    const refreshToken = cred?.refresh;
    if (!refreshToken) {
      if (cred?.access && !forceRefresh) return cred.access;
      throw new Error('joppy: Joppy token expired and no refresh token is stored — run `opencode mcp auth joppy` again.');
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: metadata?.client?.client_id || '',
    });
    const tok = await ctx.fetchJson(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
    });
    if (!tok || typeof tok.access_token !== 'string' || !tok.access_token) {
      throw new Error('joppy: token refresh returned no access token — run `opencode mcp auth joppy` again.');
    }
    cred.access = tok.access_token;
    if (typeof tok.refresh_token === 'string' && tok.refresh_token) cred.refresh = tok.refresh_token;
    const expiresIn = Number(tok.expires_in);
    cred.expires = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000;
    if (typeof tok.scope === 'string' && tok.scope) cred.scope = tok.scope;
    if (row?.id) await writeCredentialRow(row.id, JSON.stringify(cred));
    return cred.access;
  });
}

/** Parse one JSON-RPC response body, plain JSON or a single/streamed SSE event. */
function parseRpcBody(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) return parsed;
    } catch { /* keep scanning events */ }
  }
  throw new Error('joppy: MCP server returned an unreadable response.');
}

function resultText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

async function mcpPost(ctx, headers, body) {
  const res = await ctx.fetchResponse(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
  });
  const text = await res.text();
  return { res, text };
}

/** Open an MCP session and return the headers to reuse for tool calls. */
async function openSession(ctx, token) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  const init = await mcpPost(ctx, headers, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  });
  const initParsed = parseRpcBody(init.text);
  if (initParsed?.error) throw new Error(`joppy: MCP initialize failed: ${initParsed.error.message || 'unknown error'}`);
  const sid = init.res.headers.get('mcp-session-id');
  if (sid) headers['mcp-session-id'] = sid;
  await mcpPost(ctx, headers, { jsonrpc: '2.0', method: 'notifications/initialized' });
  return headers;
}

let nextRpcId = 2;

async function callTool(ctx, headers, name, args) {
  const { text } = await mcpPost(ctx, headers, {
    jsonrpc: '2.0',
    id: nextRpcId++,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const parsed = parseRpcBody(text);
  if (parsed?.error) throw new Error(`joppy: ${name} failed: ${parsed.error.message || 'MCP error'}`);
  const result = parsed?.result;
  if (!result) throw new Error(`joppy: ${name} returned no result.`);
  if (result.isError) {
    const msg = resultText(result).trim().slice(0, 400);
    throw new Error(`joppy: ${name} failed: ${msg || 'tool error'}`);
  }
  return result;
}

function mapWorkplaceModel(workModels) {
  if (!Array.isArray(workModels) || workModels.length === 0) return undefined;
  const mapped = new Set();
  for (const m of workModels) {
    const s = String(m).toLowerCase();
    if (s === 'remote') mapped.add('remote');
    else if (s === 'hybrid') mapped.add('hybrid');
    else if (s === 'office' || s === 'onsite' || s === 'on-site') mapped.add('onsite');
  }
  // Only a single unambiguous model maps to Job.workplaceType; multiple models
  // (e.g. remote+hybrid) are left unset rather than guessed.
  return mapped.size === 1 ? [...mapped][0] : undefined;
}

function mapSalary(opp) {
  if (!opp?.salaryPublished) return undefined;
  const min = typeof opp.salaryMin === 'number' && Number.isFinite(opp.salaryMin) ? opp.salaryMin : undefined;
  const max = typeof opp.salaryMax === 'number' && Number.isFinite(opp.salaryMax) ? opp.salaryMax : undefined;
  if (min === undefined && max === undefined) return undefined;
  const out = { period: 'year' };
  if (min !== undefined) out.min = min;
  if (max !== undefined) out.max = max;
  return out;
}

/** Execute list_opportunities across pages and map the result to the Job shape. */
async function fetchJoppyJobs(entry, ctx, headers) {
  const probe = Number(ctx?.maxPages) > 0;
  const configured = Number(entry?.max_pages);
  const maxPages = Math.max(
    1,
    Math.min(
      MAX_PAGES_CAP,
      probe ? Number(ctx.maxPages) : Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_PAGES,
    ),
  );

  /** @type {any[]} */
  const opportunities = [];
  let cursor;
  let pages = 0;
  while (pages < maxPages) {
    const args = { limit: PAGE_SIZE };
    if (cursor) args.cursor = cursor;
    const result = await callTool(ctx, headers, 'list_opportunities', args);
    const sc = result.structuredContent || {};
    const batch = Array.isArray(sc.opportunities) ? sc.opportunities : [];
    opportunities.push(...batch);
    pages += 1;
    if (!sc.hasMore || !sc.nextCursor) break;
    cursor = String(sc.nextCursor);
  }

  const jobs = [];
  const seenUrls = new Set();
  let externalLinks = 0;

  for (const opp of opportunities) {
    const uid = typeof opp?.jobUid === 'string' ? opp.jobUid.trim() : '';
    const title = typeof opp?.title === 'string' ? opp.title.trim() : '';
    if (!uid || !title) continue;
    const company = typeof opp?.company === 'string' && opp.company.trim() ? opp.company.trim() : 'Joppy';
    const fallbackUrl = `${JOB_URL_BASE}/${encodeURIComponent(uid)}/web`;

    let url = fallbackUrl;
    if (opp.source === 'external' && !probe && externalLinks < MAX_EXTERNAL_LINKS) {
      externalLinks += 1;
      try {
        const linkResult = await callTool(ctx, headers, 'get_apply_link', { jobUid: uid });
        const text = resultText(linkResult);
        const urls = text.match(/https?:\/\/[^\s<>"'`]+/g) || [];
        const candidate = urls.length ? urls[urls.length - 1].replace(/[),.;]+$/, '') : '';
        if (/^https?:\/\//i.test(candidate)) url = candidate;
      } catch { /* keep the Joppy job page as a fallback link */ }
    }

    if (seenUrls.has(url)) continue;
    seenUrls.add(url);

    const cities = Array.isArray(opp.cities)
      ? opp.cities.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim())
      : [];
    const workModels = Array.isArray(opp.workModels)
      ? opp.workModels.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
      : [];
    const locationParts = [...cities];
    if (locationParts.length === 0 && workModels.length) locationParts.push(workModels.join(', '));
    const postedMs = typeof opp.publishedAt === 'string' ? Date.parse(opp.publishedAt) : NaN;
    const workplaceType = mapWorkplaceModel(workModels);
    const salary = mapSalary(opp);

    jobs.push({
      title,
      url,
      company,
      location: locationParts.join(' · '),
      ...(workplaceType ? { workplaceType } : {}),
      ...(Number.isFinite(postedMs) ? { postedAt: postedMs } : {}),
      ...(salary ? { salary } : {}),
      externalId: uid,
      listingIdentity: { ats_provider: 'joppy', board_slug: 'candidates', posting_id: uid },
    });
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'joppy',

  detect(entry) {
    return entry?.provider === 'joppy' ? { url: MCP_URL } : null;
  },

  async fetch(entry, ctx) {
    let token = await loadAccessToken(ctx);
    let headers;
    try {
      headers = await openSession(ctx, token);
    } catch (err) {
      if (err && err.status === 401 && !process.env.JOPPY_ACCESS_TOKEN) {
        token = await loadAccessToken(ctx, { forceRefresh: true });
        headers = await openSession(ctx, token);
      } else {
        throw err;
      }
    }
    try {
      return await fetchJoppyJobs(entry, ctx, headers);
    } catch (err) {
      if (err && err.status === 401 && !process.env.JOPPY_ACCESS_TOKEN) {
        token = await loadAccessToken(ctx, { forceRefresh: true });
        headers = await openSession(ctx, token);
        return await fetchJoppyJobs(entry, ctx, headers);
      }
      throw err;
    }
  },
};
