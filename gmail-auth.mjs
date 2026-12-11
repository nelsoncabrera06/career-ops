#!/usr/bin/env node
/**
 * gmail-auth.mjs — one-time OAuth setup for gmail-fetch.mjs (read-only).
 *
 * Mints a refresh token scoped to `gmail.readonly` ONLY: the resulting token
 * can read mail and can never send, label, archive or delete. You create the
 * OAuth client yourself in your own Google Cloud project, so the token
 * belongs to your account and this code never sees your password.
 *
 * Steps:
 *   1. https://console.cloud.google.com — create/select a project.
 *   2. APIs & Services → enable "Gmail API".
 *   3. OAuth consent screen → External → add yourself as a test user.
 *   4. Credentials → Create OAuth client ID → Desktop app.
 *   5. Run: node gmail-auth.mjs --client-id ….apps.googleusercontent.com --client-secret … --write
 *      Open the printed URL, consent, copy the `code` from the browser
 *      address bar (redirect to 127.0.0.1 — nothing needs to be running).
 *   6. Run: node gmail-auth.mjs --code <code> --write
 *      → writes GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN
 *        to ./.env (gitignored), mode 0600.
 *
 * Revoke anytime: https://myaccount.google.com/permissions
 *
 * Usage:
 *   node gmail-auth.mjs [--client-id ID] [--client-secret SECRET] [--write]
 *   node gmail-auth.mjs --code CODE [--client-id ID] [--client-secret SECRET] [--write]
 */

import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvFile } from './gmail-fetch.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = join(CODE_ROOT, '.env');
export const REDIRECT_URI = 'http://127.0.0.1:53682/';
export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function buildAuthUrl(clientId) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Upsert KEY=VALUE lines into env-file text, preserving everything else. */
export function upsertEnvText(text, updates) {
  const lines = String(text ?? '').split(/\r?\n/);
  const seen = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && Object.hasOwn(updates, m[1])) {
      seen.add(m[1]);
      return `${m[1]}=${updates[m[1]]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) out.push(`${k}=${v}`);
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

export function writeEnv(updates, envPath = ENV_PATH) {
  const text = existsSync(envPath) ? readFileSync(envPath, 'utf-8') : '';
  writeFileSync(envPath, upsertEnvText(text, updates));
  chmodSync(envPath, 0o600);
}

async function exchangeCode({ code, clientId, clientSecret }, fetchImpl = fetch) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret,
      redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`Code exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (!data.refresh_token) throw new Error('No refresh_token returned — re-run the consent URL with prompt=consent (this script\'s URL already does).');
  return data.refresh_token;
}

const flag = (args, name) => {
  const i = args.indexOf(name);
  if (i !== -1) return args[i + 1] ?? null;
  const kv = args.find((a) => a.startsWith(`${name}=`));
  return kv ? kv.slice(name.length + 1) : null;
};

async function main() {
  const args = process.argv.slice(2);
  const envFromFile = existsSync(ENV_PATH) ? parseEnvFile(readFileSync(ENV_PATH, 'utf-8')) : {};
  const clientId = flag(args, '--client-id') || envFromFile.GMAIL_CLIENT_ID || process.env.GMAIL_CLIENT_ID;
  const clientSecret = flag(args, '--client-secret') || envFromFile.GMAIL_CLIENT_SECRET || process.env.GMAIL_CLIENT_SECRET;
  const code = flag(args, '--code');
  const write = args.includes('--write');

  if (!clientId) {
    console.error([
      'First create your OAuth client (steps in this file\'s header), then:',
      '  node gmail-auth.mjs --client-id <ID>.apps.googleusercontent.com --client-secret <SECRET> --write',
      '  → open the printed URL, consent, copy the code from the address bar',
      '  → node gmail-auth.mjs --code <CODE> --write',
    ].join('\n'));
    process.exit(1);
  }

  if (!code) {
    console.log('Open this URL in your browser and consent (scope: read-only Gmail):\n');
    console.log(buildAuthUrl(clientId));
    console.log('\nAfter consenting, copy the `code` parameter from the browser address bar, then run:');
    console.log(`  node gmail-auth.mjs --code <CODE>${write ? ' --write' : ''}`);
    return;
  }

  if (!clientSecret) {
    console.error('Error: --client-secret (or GMAIL_CLIENT_SECRET in .env) is required to exchange the code.');
    process.exit(1);
  }
  const refreshToken = await exchangeCode({ code, clientId, clientSecret });
  if (write) {
    writeEnv({ GMAIL_CLIENT_ID: clientId, GMAIL_CLIENT_SECRET: clientSecret, GMAIL_REFRESH_TOKEN: refreshToken });
    console.log(`Wrote Gmail credentials to ${ENV_PATH} (mode 0600, gitignored).`);
  } else {
    console.log(`GMAIL_REFRESH_TOKEN=${refreshToken}`);
    console.log('Re-run with --write to store it in .env, or paste it yourself.');
  }
  console.log('Done. Test with: node gmail-fetch.mjs --dry-run');
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => { console.error(`Error: ${err.message}`); process.exit(1); });
}
