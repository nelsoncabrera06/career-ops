#!/usr/bin/env node
// web/scripts/open-debug-browser.mjs — open YOUR browser, with YOUR sessions,
// for the automation to drive.
//
// Why this exists: boards like computrabajo apply with a single "Postularme"
// button BECAUSE the account already holds the CV. There is no form to fill —
// only a session to be inside. An isolated Playwright profile is a brand-new
// browser with no cookies, so every such posting starts at a login wall.
//
// This launches a real Chromium (Edge by default) with the DevTools protocol
// listening, using a DEDICATED profile directory:
//
//   node web/scripts/open-debug-browser.mjs           # Edge
//   node web/scripts/open-debug-browser.mjs --chrome  # Chrome
//   node web/scripts/open-debug-browser.mjs --port 9333 --profile ~/somewhere
//
// The dedicated directory is required, not laziness: Chromium 136+ refuses
// --remote-debugging-port on the default user-data-dir (a real security fix).
// Log into the boards you use ONCE, in the window this opens — the login lives
// in that directory and survives restarts.
//
// Leave it running while you prepare/send from /auto. The app attaches to it
// automatically (or to CAREER_OPS_BROWSER_CDP if you set one).

import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const port = flag("--port", "9222");
const profile = flag("--profile", join(homedir(), ".career-ops-browser"));
const want = args.includes("--chrome") ? "chrome" : "edge";

const CANDIDATES = {
  edge: [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
    "/usr/bin/microsoft-edge",
  ],
  chrome: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ],
};

function findBinary() {
  for (const name of [want, want === "edge" ? "chrome" : "edge"]) {
    for (const path of CANDIDATES[name]) {
      try {
        accessSync(path, constants.X_OK);
        return path;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

async function alive(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(700) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const endpoint = `http://127.0.0.1:${port}`;
const already = await alive(`${endpoint}/json/version`);
if (already) {
  console.log(`✔ Already listening on ${endpoint} — ${already.Browser ?? "a browser"}`);
  console.log("  The app will attach to it. Nothing else to do.");
  process.exit(0);
}

const bin = findBinary();
if (!bin) {
  console.error("✖ No Edge or Chrome found. Install one, or pass --chrome / --profile / --port.");
  process.exit(1);
}

mkdirSync(profile, { recursive: true });
const child = spawn(bin, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check"], {
  detached: true,
  stdio: "ignore",
});
child.unref();

// Wait for the port, then say what is missing in plain words.
let version = null;
for (let i = 0; i < 25 && !version; i++) {
  await new Promise((r) => setTimeout(r, 200));
  version = await alive(`${endpoint}/json/version`);
}

if (!version) {
  console.error(`✖ Launched, but nothing answered on ${endpoint} after 5s.`);
  console.error("  Check the window that opened (a first-run dialog blocks the port until dismissed).");
  process.exit(1);
}

console.log(`✔ ${version.Browser ?? "browser"} on ${endpoint}`);
console.log(`  profile: ${profile}`);
console.log("");
console.log("  Log into the boards you apply through (computrabajo, Indeed, …) IN THIS WINDOW.");
console.log("  That is one-time: the session lives in the profile directory, not in a tab.");
console.log("  Leave it running while you prepare/send from /auto.");
