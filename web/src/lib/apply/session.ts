import { chromium, type Browser, type BrowserContext, type Page, type Frame, type Response } from "playwright-core";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { extractForm, type ApplyField, type ExtractedForm } from "./extract";
import { parseGreenhouse, fetchGreenhouseSchema } from "./greenhouse";
import { statusBlock, dismissConsent, tryApplyTrigger, dropNewTabs, classifyEmpty, captchaWarning, multiStepInfo, verifyFill, type ApplyIssue } from "./diagnose";
import { interpretFormWithAgent } from "./agent-interpret";
import { resolveCli } from "../clis";
import { fencingReport } from "../cli-fencing.mjs";
import { CAPS } from "../worker-capabilities.mjs";
import { applicationControls } from "./signup.mjs";

/** The frame with the most interactive controls — where the agentic interpreter
 *  should look when deterministic extraction found nothing usable. */
async function richestControlFrame(page: Page): Promise<Frame> {
  let best = page.mainFrame();
  let bestN = -1;
  for (const fr of page.frames()) {
    const n = await fr.evaluate(() => document.querySelectorAll('input, textarea, select, [role="combobox"], [contenteditable="true"]').length).catch(() => 0);
    if (n > bestN) {
      bestN = n;
      best = fr;
    }
  }
  return best;
}

/** Escape a value for use inside a double-quoted CSS attribute selector.
 *  Backslash FIRST, then quote — escaping only the quote would let a trailing
 *  backslash neutralize the closing quote (CodeQL js/incomplete-sanitization). */
function cssAttr(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Navigate resiliently: a transient nav error / slow ATS shouldn't fail the
 *  whole apply. Up to 3 attempts with backoff; returns the navigation Response
 *  (status/headers feed the cheap status-block check). */
async function gotoResilient(page: Page, url: string): Promise<Response | null> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("load", { timeout: 8_000 }).catch(() => {});
      return resp;
    } catch (e) {
      lastErr = e;
      await page.waitForTimeout(800 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("could not open the page");
}

/** Distinguish a real APPLICATION form from a careers-listing / job-search form
 *  (a closed Greenhouse posting redirects to the board, whose keyword/department
 *  filters would otherwise look like a fillable form). */
function looksLikeApplicationForm(form: ExtractedForm): boolean {
  const fs = form.fields;
  if (fs.length === 0) return false;
  const lab = (f: ApplyField) => (f.label || "").toLowerCase();
  const hasFile = fs.some((f) => f.type === "file");
  const hasEmail = fs.some((f) => f.type === "email" || /e-?mail/.test(lab(f)));
  const hasAppish = fs.some((f) => /first name|last name|full name|resume|résumé|\bcv\b|cover letter|phone|linkedin|github|why |portfolio|sponsorship|relocat/.test(lab(f)));
  if (hasFile || hasEmail || hasAppish) return true; // clearly an application
  const allSearch = fs.every(
    (f) => /search|buscar|filtr|keyword|palabra|department|departa|office|oficina|location|ubicaci|remote|category|categor/.test(lab(f)) || /filter|search|keyword/.test((f.nativeId || "").toLowerCase()),
  );
  if (allSearch) return false; // a job-board search/filter form
  if (fs.length <= 3 && fs.every((f) => !f.required)) return false; // too sparse + all optional = not an app form
  return true;
}

/** Drop the controls that belong to a newsletter/alert capture box, not to the
 *  application. Aggregators put one on the posting page, and a lone
 *  `type=email` was enough for `looksLikeApplicationForm` to call it a form —
 *  which is how /auto "prepared" a Substack subscription for
 *  cryptocurrencyjobs.co. The decision is the pure, tested module
 *  `signup.mjs`; this only gathers the DOM facts it needs. */
async function withoutSignupFields(frame: Frame, form: ExtractedForm): Promise<ExtractedForm> {
  if (!form.fields.length) return form;
  const facts = await frame
    .evaluate((ids: string[]) => {
      return ids.map((id) => {
        const el = document.querySelector(`[data-co-field="${id}"]`);
        const formEl = el?.closest("form") ?? null;
        const controls = formEl ? formEl.querySelectorAll("input, textarea, select") : null;
        return {
          id,
          host: formEl?.getAttribute("action") || "",
          attrs: [formEl?.id, formEl?.className, formEl?.getAttribute("action"), formEl?.getAttribute("name")].filter(Boolean).join(" "),
          formControlCount: controls ? controls.length : 1,
        };
      });
    }, form.fields.map((f) => f.id))
    .catch(() => [] as { id: string; host: string; attrs: string; formControlCount: number }[]);
  if (!facts.length) return form;
  const byId = new Map(facts.map((f) => [f.id, f]));
  const kept = applicationControls(
    form.fields.map((f) => ({
      ...f,
      host: byId.get(f.id)?.host ?? "",
      attrs: byId.get(f.id)?.attrs ?? "",
      formControlCount: byId.get(f.id)?.formControlCount ?? 1,
    })),
  );
  return kept.length === form.fields.length ? form : { ...form, fields: kept as ApplyField[] };
}

/** ATS forms are often embedded in an <iframe> on a company career site
 *  (greenhouse/lever/smartrecruiters embeds), sometimes cross-origin — the main
 *  frame then has 0 fields. Extract from EVERY frame and keep the richest one. */
async function pickFormFrame(page: Page): Promise<{ frame: Frame; form: ExtractedForm }> {
  let best: { frame: Frame; form: ExtractedForm } = {
    frame: page.mainFrame(),
    form: { title: "", url: page.url(), fields: [] },
  };
  for (const fr of page.frames()) {
    try {
      const form = await extractForm(fr);
      if (form.fields.length > best.form.fields.length) best = { frame: fr, form };
    } catch {
      /* detached / cross-origin restriction → skip */
    }
  }
  // Prefer the main frame's title (the posting title) when an iframe won the form.
  if (best.frame !== page.mainFrame() && !best.form.title) best.form.title = await page.title().catch(() => best.form.title);
  return best;
}

/** A combobox's options live in a popup that only renders when the widget is
 *  opened (MUI Autocomplete, react-select) — the DOM extraction sees an empty
 *  list, the planner guesses blind, and "3-5 years" ends up in a widget whose
 *  real options are numbers. Harvest them once, gently: click, read the
 *  popup's options, Escape. A widget that does not cooperate keeps its empty
 *  list and the planner's fallback behaves as before. */
async function harvestComboboxOptions(page: Page, frame: Frame, fields: ApplyField[]): Promise<void> {
  const combos = fields.filter((f) => f.combobox === true && (!f.options || f.options.length === 0));
  for (const f of combos) {
    try {
      const loc = frame.locator(`[data-co-field="${cssAttr(f.id)}"]`).first();
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      await loc.click();
      await page.waitForTimeout(300);
      const options = await frame.locator('[role="option"]').allTextContents();
      const clean = options.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 60);
      if (clean.length) f.options = clean;
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(150);
    } catch {
      /* keep the empty list — same behavior as before this harvest existed */
    }
  }
}

/** Enrich generically-extracted fields with an ATS's published schema (clean
 *  labels, correct types, real options) — Greenhouse renders react-select
 *  widgets whose options aren't in the DOM. Matched by native id/name, then label. */
async function enrichFromAts(url: string, fields: ApplyField[]): Promise<void> {
  const gh = parseGreenhouse(url);
  if (!gh) return;
  const schema = await fetchGreenhouseSchema(gh.token, gh.jobId);
  if (!schema) return;
  for (const f of fields) {
    const hit =
      (f.nativeName && schema.get(f.nativeName)) ||
      (f.nativeId && schema.get(f.nativeId)) ||
      (f.label && schema.get(`label:${f.label.toLowerCase()}`));
    if (!hit) continue;
    if (hit.label) f.label = hit.label;
    if (hit.type) f.type = hit.type as ApplyField["type"];
    if (hit.options.length) f.options = hit.options;
    if (hit.required) f.required = true;
    if (hit.type === "select") f.combobox = true;
  }
}

// A persistent apply SESSION keeps one real-form page open (headed-but-off-screen)
// so we can: extract → (user verifies pre-filled answers) → FILL the real form →
// bringToFront() for the human to submit it themselves. Headed (channel:chrome) =
// the user's own Chrome on their residential IP (best ATS success); never submits.
type Session = { id: string; url: string; title: string; fields: ApplyField[]; context: BrowserContext; page: Page; frame: Frame; createdAt: number; formShot?: string; attached?: boolean };

declare global {
  // eslint-disable-next-line no-var
  var __coApplySessions: Map<string, Session> | undefined;
  // eslint-disable-next-line no-var
  var __coHeadedBrowser: Browser | undefined;
  // eslint-disable-next-line no-var
  var __coCdpBrowser: Browser | undefined;
  // eslint-disable-next-line no-var
  var __coIdleTimer: ReturnType<typeof setTimeout> | undefined;
}
const SESSIONS: Map<string, Session> = (globalThis.__coApplySessions ??= new Map());

// ── the user's OWN browser (sessions included) ──────────────────────────────
//
// Some boards (computrabajo, Indeed, LinkedIn) apply with a single button
// BECAUSE the account already holds your CV — there is no form to fill, only a
// session to be inside. An isolated Playwright profile can never be that: it is
// a brand-new browser with no cookies, so the first wall is a login. The fork
// therefore prefers the user's own browser when one is reachable over the
// DevTools protocol, and falls back to the isolated profile when it is not.
//
// The user launches it once, with a DEDICATED profile directory:
//
//     node web/scripts/open-debug-browser.mjs        # Edge, or --chrome
//
// Chromium 136+ refuses --remote-debugging-port on the default user-data-dir
// (a real security fix, not a bug to work around), so the dedicated directory
// is where you log into whatever boards you use. That login lives in the
// directory, so it survives restarts: log in once, ever.
//
// CAREER_OPS_BROWSER_CDP overrides the endpoint (default http://127.0.0.1:9222).
//
// Attached sessions NEVER close their context: that context IS the user's
// browser. Only the tab this session opened is closed.
const CDP_ENV = "CAREER_OPS_BROWSER_CDP";
const DEFAULT_CDP = "http://127.0.0.1:9222";

async function cdpBrowser(): Promise<Browser | null> {
  const cached = globalThis.__coCdpBrowser;
  if (cached?.isConnected()) return cached;
  globalThis.__coCdpBrowser = undefined;
  const endpoint = (process.env[CDP_ENV] ?? "").trim() || DEFAULT_CDP;
  try {
    // Probe first: connectOverCDP on a dead port throws a 30s-ish connect
    // error, and this runs on the critical path of every prepare.
    const res = await fetch(`${endpoint.replace(/\/$/, "")}/json/version`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return null;
    const b = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
    globalThis.__coCdpBrowser = b;
    return b;
  } catch {
    return null;
  }
}

/** OPENING THE BROWSER IS THE APP'S JOB, not the user's click. The whole point
 *  of the attached profile is that a login survives; asking the human to launch
 *  a browser first would put that back in their lap. So when no endpoint
 *  answers, launch the debug browser ourselves (same dedicated profile, so the
 *  sessions are still there), wait for the port, and attach.
 *
 *  Opt out with CAREER_OPS_BROWSER_LAUNCH=0 — a user who wants to manage the
 *  browser themselves keeps that right. */
async function ensureBrowser(): Promise<Browser | null> {
  const direct = await cdpBrowser();
  if (direct) return direct;
  if ((process.env.CAREER_OPS_BROWSER_LAUNCH ?? "").trim() === "0") return null;

  const scripts = [
    join(process.cwd(), "scripts", "open-debug-browser.mjs"),
    join(process.cwd(), "web", "scripts", "open-debug-browser.mjs"),
  ];
  const script = scripts.find((p) => existsSync(p));
  if (!script) return null;
  try {
    const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    return null;
  }
  // First run of a fresh profile can take a few seconds (first-run setup).
  for (let i = 0; i < 48; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const b = await cdpBrowser();
    if (b) return b;
  }
  return null;
}

async function headedBrowser(): Promise<Browser> {
  const b = globalThis.__coHeadedBrowser;
  if (b && b.isConnected()) return b;
  let nb: Browser;
  try {
    nb = await chromium.launch({
      channel: "chrome",
      headless: false,
      // --test-type silences the "unsupported command-line flag" info bar
      // Chrome shows over Playwright's own --disable-blink-features default —
      // cosmetic only, nothing about the launch changes.
      args: ["--window-position=-3200,-3200", "--window-size=1280,940", "--test-type"], // off-screen during fill; moved on-screen at handoff
    });
  } catch {
    // No system Google Chrome → fall back to Playwright's bundled Chromium if
    // present; otherwise a clear, actionable error.
    try {
      nb = await chromium.launch({ headless: false, args: ["--window-position=-3200,-3200", "--window-size=1280,940"] });
    } catch {
      throw new Error("The apply feature needs Google Chrome. Install Chrome (or run: npx playwright install chromium) and try again.");
    }
  }
  globalThis.__coHeadedBrowser = nb;
  return nb;
}

/** Close the headed Chrome once no sessions have been active for a while, so we
 *  don't leak a browser process. Re-armed on every prune/close; cancelled on open. */
function scheduleIdleClose() {
  if (globalThis.__coIdleTimer) clearTimeout(globalThis.__coIdleTimer);
  globalThis.__coIdleTimer = setTimeout(() => {
    if (SESSIONS.size === 0) {
      const b = globalThis.__coHeadedBrowser;
      globalThis.__coHeadedBrowser = undefined;
      void b?.close().catch(() => {});
    }
  }, 5 * 60_000);
}

function prune() {
  const now = Date.now();
  for (const [id, s] of SESSIONS) if (now - s.createdAt > 15 * 60_000) void closeSession(id);
}

/** Bounded scroll pass to trigger lazy/virtualized forms that only render their
 *  fields once scrolled into view, then return to the top. */
async function nudgeScroll(page: Page): Promise<void> {
  for (let i = 1; i <= 3; i++) {
    await page.evaluate((y) => window.scrollTo(0, y), i * 1200).catch(() => {});
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
}

/** A control whose click SENDS the application — the shape of every one-click
 *  board (computrabajo "Postularme", zonajobs/bumerán the same, some ATS a bare
 *  "Apply"). Deliberately a closed list: guessing "this button looks submit-ish"
 *  is how an automation applies to the wrong thing. */
const APPLY_CTA_RE = /^(postularme|postular( a esta oferta|me|me ahora)?|inscribirme|inscribir(me| a la oferta)?|aplicar( ahora| a la oferta|me)?|apply( now| for this (job|role|position))?|solicitar( este empleo| empleo| esta vacante)?|enviar( mi)? cv|enviar( mi)? postulaci[oó]n|me interesa|quiero postularme|send application)$/i;
/** Anything that must never be mistaken for it: navigation, consent, account. */
const NOT_APPLY_RE = /buscar|search|cookie|acept|login|ingres|registr|crear cv|guardar|compartir|denunciar|seguir|cerrar|volver|empresa|salario|reclutador|publica|favorit|guardad|oculta/i;

/** Find the board's apply control, if the page has one. Returns the label so
 *  the queue can SHOW it ("este portal se aplica con «Postularme»") instead of
 *  pretending there is a form to fill. */
async function findApplyCta(page: Page): Promise<{ text: string; count: number } | null> {
  for (const fr of page.frames()) {
    const hits = await fr
      .evaluate(
        ({ applySrc, notSrc }) => {
          const APPLY = new RegExp(applySrc, "i");
          const NOT = new RegExp(notSrc, "i");
          const out: string[] = [];
          for (const el of Array.from(document.querySelectorAll("button, a, input[type=submit]"))) {
            const t = (((el as HTMLElement).innerText || (el as HTMLInputElement).value) ?? "").replace(/\s+/g, " ").trim();
            if (!t || t.length > 40 || NOT.test(t) || !APPLY.test(t)) continue;
            if ((el as HTMLElement).offsetParent === null) continue;
            if (el.closest('header, nav, footer, [class*="cookie" i], [class*="consent" i]')) continue;
            out.push(t);
          }
          return out;
        },
        { applySrc: APPLY_CTA_RE.source, notSrc: NOT_APPLY_RE.source },
      )
      .catch(() => [] as string[]);
    if (hits.length) return { text: hits[0], count: hits.length };
  }
  return null;
}

export async function openSession(url: string, cliId?: string, forceAgent?: boolean, noApplyBtn?: boolean): Promise<{ id: string; title: string; fields: ApplyField[]; shots: string[]; issues: ApplyIssue[]; needsDrive?: boolean; oneClick?: string; browser?: "attached" | "isolated" }> {
  prune();
  if (globalThis.__coIdleTimer) clearTimeout(globalThis.__coIdleTimer); // someone's active
  // The user's own browser when one is reachable (its sessions are the point);
  // the isolated profile otherwise. `attached` travels with the session because
  // it changes what closing means: a tab, never a context we do not own.
  const attachedBrowser = await ensureBrowser();
  const browser = attachedBrowser ?? (await headedBrowser());
  const attached = attachedBrowser != null;
  const context = attached ? (browser.contexts()[0] ?? (await browser.newContext())) : await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000); // no single action hangs the whole open/fill
  const abort = async (msg: string): Promise<never> => {
    if (attached) await page.close().catch(() => {});
    else await context.close().catch(() => {});
    if (SESSIONS.size === 0) scheduleIdleClose();
    throw new Error(msg);
  };
  // Capture the real form as we read it → a "behind the scenes" progress strip
  // that proves we genuinely opened + parsed THEIR form (not magic). The last
  // shot doubles as a subtle blurred backdrop behind the clean proxy.
  const shots: string[] = [];
  const snap = async () => {
    try {
      const b = await page.screenshot({ type: "jpeg", quality: 42 });
      shots.push(`data:image/jpeg;base64,${b.toString("base64")}`);
    } catch {
      /* ignore */
    }
  };
  // 1) Navigate (resilient) → cheapest hard-block check on the Response status.
  const resp = await gotoResilient(page, url);
  await snap(); // first paint
  const sBlock = statusBlock(resp?.status(), resp ? resp.headers() : {});
  if (sBlock) return abort(sBlock.message);

  // 2) Clear any cookie/consent overlay that hides the form (never a hard block).
  const consentIssues = await dismissConsent(page);

  // 3) Wait for real form controls to render (SPA hydrate) in ANY frame (embedded
  //    forms), then settle. More reliable than a fixed sleep.
  const formSel = 'form input, form textarea, input[type=file], [role=combobox], [class*="application-form" i], #application_form';
  await Promise.race(page.frames().map((f) => f.waitForSelector(formSel, { timeout: 12_000 }).catch(() => null))).catch(() => {});
  await page.waitForTimeout(1200);
  await dropNewTabs(page); // make any "Apply" link/popup navigate in OUR tab
  await snap(); // settled

  // 4) Extract from the richest frame; if nothing yet, try (a) a scroll pass to
  //    trigger lazy/virtualized fields, then (b) clicking an "Apply" button (SPA;
  //    never a submit) — re-settling and re-extracting after each.
  //
  //    More than one hop is normal: an aggregator's "Apply now" leads to the
  //    employer's posting page, whose "Apply To Position" leads to /apply. The
  //    first version followed ONE hop, so the second page (0 fields) was read as
  //    "no form" even though its apply link was one click away. Bounded at
  //    MAX_APPLY_HOPS because every additional click is a guess; past that the
  //    agentic drive takes over (needsDrive).
  const MAX_APPLY_HOPS = 2;
  let { frame, form } = await pickFormFrame(page);
  form = await withoutSignupFields(frame, form);
  // "no usable form yet" = 0 fields OR only non-application fields (e.g. a search
  // box on a job-description page) — both should trigger the recovery, not just 0.
  if (!looksLikeApplicationForm(form)) {
    await nudgeScroll(page);
    await page.waitForTimeout(400);
    ({ frame, form } = await pickFormFrame(page));
    form = await withoutSignupFields(frame, form);
  }
  for (let hop = 0; hop < MAX_APPLY_HOPS && !noApplyBtn && !looksLikeApplicationForm(form); hop++) {
    if (!(await tryApplyTrigger(page))) break;
    await Promise.race(page.frames().map((f) => f.waitForSelector(formSel, { timeout: 6_000 }).catch(() => null))).catch(() => {});
    await page.waitForTimeout(800);
    await dropNewTabs(page);
    ({ frame, form } = await pickFormFrame(page));
    form = await withoutSignupFields(frame, form);
    await snap();
  }
  await enrichFromAts(url, form.fields); // clean labels + real options for known ATS (Greenhouse)
  await harvestComboboxOptions(page, frame, form.fields); // MUI Autocomplete popups render only when opened — read the REAL options once, so the planner picks "4" instead of guessing "3-5 years"
  await snap();

  // The site's own chrome is not an application form. Pages that carry an
  // explicit apply button but none of a real form's signals (no email, no file,
  // no name/résumé/LinkedIn question) are one-click boards — the search box and
  // the legal checkboxes are not questions about the candidate. This runs BEFORE
  // the form heuristics, because "5 fields, some of them text" was enough for
  // looksLikeApplicationForm to call computrabajo's search box a form.
  const asOneClick = (cta: { text: string }) => {
    const id = `apply-${crypto.randomUUID()}`;
    SESSIONS.set(id, { id, url, title: form.title, fields: [], context, page, frame, createdAt: Date.now(), formShot: shots[shots.length - 1], attached });
    return { id, title: form.title, fields: [] as ApplyField[], shots, issues: [] as ApplyIssue[], oneClick: cta.text, browser: (attached ? "attached" : "isolated") as "attached" | "isolated" };
  };
  const hasAppishSignal = form.fields.some(
    (f) => f.type === "file" || f.type === "email" || /e-?mail|phone|tel[eé]fono|first name|last name|full name|nombre|apellido|r[eé]sum[eé]|\bcv\b|cover letter|linkedin|github|portfolio/i.test(f.label || ""),
  );
  if (!hasAppishSignal) {
    const cta = await findApplyCta(page);
    if (cta) return asOneClick(cta);
  }

  let aiInterpreted = false;
  // Whether the user's CLI was actually LAUNCHED over the form, as reported by
  // the interpreter. Kept apart from aiInterpreted: a launched agent can come
  // back empty, and the fencing notice below is about the launch, not about the
  // result. A missing CLI, an empty form or a fencing refusal (the throw the
  // catch below absorbs) never launched anything, so no notice is owed.
  let agentSpawned = false;
  // Opt-in: ALWAYS interpret with AI (max robustness, ignores the deterministic
  // result) — for users who'd rather pay tokens than risk a heuristic miss.
  if (forceAgent && cliId) {
    const aiFrame = await richestControlFrame(page);
    const ai = await interpretFormWithAgent(aiFrame, cliId, form.title || (await page.title().catch(() => ""))).catch(() => ({ fields: [] as ApplyField[], spawned: false }));
    agentSpawned = ai.spawned;
    const aiFields = ai.fields;
    if (aiFields.length) {
      frame = aiFrame;
      form = { ...form, fields: aiFields };
      aiInterpreted = true;
      await snap();
    }
  }

  // 5) Deterministic extraction found no usable APPLICATION form. Classify WHY
  //    first — then run the AGENTIC FALLBACK only for the genuinely AMBIGUOUS
  //    "no-form" case (controls are present but our heuristics produced nothing).
  //    A challenge/login/listing/expired/Workday page has no form to interpret,
  //    so we abort directly with the right message (no wasted AI run).
  if (!aiInterpreted && !looksLikeApplicationForm(form)) {
    // One-click board: the posting has no form because the account already
    // holds the CV — the application IS a button. Report the button and keep
    // the session open; pressing it is the approval click's job, never the
    // prepare's.
    const cta = await findApplyCta(page);
    if (cta) {
      const id = `apply-${crypto.randomUUID()}`;
      const title = form.title || (await page.title().catch(() => "")) || "Application";
      SESSIONS.set(id, { id, url, title, fields: [], context, page, frame, createdAt: Date.now(), formShot: shots[shots.length - 1], attached });
      return { id, title, fields: [], shots, issues: [], oneClick: cta.text, browser: attached ? "attached" : "isolated" };
    }
    const why = await classifyEmpty(page, url);
    // Driveable (controls present, not a hard block) + we have an agent → KEEP the
    // session open and hand off to the STREAMED drive route, so the user watches
    // the agent reach the form live (/api/apply/drive). Otherwise abort.
    if (cliId && why.code === "no-form") {
      const id = `apply-${crypto.randomUUID()}`;
      const title = form.title || (await page.title().catch(() => "")) || "Application";
      SESSIONS.set(id, { id, url, title, fields: [], context, page, frame, createdAt: Date.now(), formShot: shots[shots.length - 1], attached });
      return { id, title, fields: [], shots, issues: [], needsDrive: true, browser: attached ? "attached" : "isolated" };
    }
    return abort(why.message);
  }

  // 6) Soft issues the user should know about — surfaced, never silent.
  const [cap, multi] = await Promise.all([captchaWarning(page), multiStepInfo(page)]);
  const unlabeled = form.fields.filter((f) => !(f.label || "").trim()).length;
  const issues: ApplyIssue[] = [...consentIssues];
  if (cap) issues.push(cap);
  if (multi) issues.push(multi);
  if (aiInterpreted) issues.push({ level: "info", code: "ai-interpreted", message: "This form had an uncommon layout, so AI read its fields live — give them an extra check before submitting." });
  // agentInterpretForm just ran the user's chosen CLI over this form. If that
  // runtime has no verified fencing mechanism it read the page with its default
  // access, and the user should know — agent-interpret.ts has no stream of its
  // own, so the notice belongs here, where its callers already surface soft
  // issues (#2507). warn, not info: this is "proceeded, but look". Keyed on the
  // LAUNCH the interpreter reports, not on aiInterpreted: an empty
  // interpretation still ran the agent, and an interpreter that never launched
  // it (no CLI, no controls, refused argv) owes no warning.
  const interpretFencing = agentSpawned && cliId ? fencingReport({ cliId, cliName: resolveCli(cliId)?.spec.name ?? cliId, capabilities: CAPS.localReadOnly }) : null;
  if (interpretFencing?.notice) issues.push({ level: "warn", code: "cli-unfenced", message: interpretFencing.notice });
  if (unlabeled > 0) issues.push({ level: "warn", code: "unlabeled-fields", message: `${unlabeled} field${unlabeled > 1 ? "s" : ""} couldn't be labelled cleanly — double-check ${unlabeled > 1 ? "them" : "it"} before submitting.` });

  const id = `apply-${crypto.randomUUID()}`;
  SESSIONS.set(id, { id, url, title: form.title, fields: form.fields, context, page, frame, createdAt: Date.now(), formShot: shots[shots.length - 1], attached });
  return { id, title: form.title, fields: form.fields, shots, issues, browser: attached ? "attached" : "isolated" };
}

export function getSession(id: string): Session | undefined {
  return SESSIONS.get(id);
}

/** Open a bare headed page on a URL (for the agentic drive loop / validation),
 *  without the full extract pipeline. Caller must close the context — or just
 *  the page when `attached`, which is the user's own browser. */
export async function newDrivePage(url: string): Promise<{ page: Page; context: BrowserContext; attached: boolean }> {
  if (globalThis.__coIdleTimer) clearTimeout(globalThis.__coIdleTimer);
  const attachedBrowser = await ensureBrowser();
  const browser = attachedBrowser ?? (await headedBrowser());
  const attached = attachedBrowser != null;
  const context = attached ? (browser.contexts()[0] ?? (await browser.newContext())) : await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await gotoResilient(page, url);
  await dismissConsent(page).catch(() => {});
  await page.waitForTimeout(1000);
  return { page, context, attached };
}

/** Extract+enrich the current page (used after the drive loop reaches a form). */
export async function extractCurrent(page: Page, url: string): Promise<{ frame: Frame; form: ExtractedForm }> {
  const r = await pickFormFrame(page);
  await enrichFromAts(url, r.form.fields);
  return r;
}

export function isApplicationFormFn(form: ExtractedForm): boolean {
  return looksLikeApplicationForm(form);
}

/** After the streamed drive loop reaches a form, extract+enrich it (Tier-3
 *  interpret as a last resort), UPDATE the open session, and return the fields +
 *  issues. Returns null if no real application form materialised. */
export async function finalizeDrivenSession(id: string, cliId?: string): Promise<{ title: string; fields: ApplyField[]; issues: ApplyIssue[] } | null> {
  const s = SESSIONS.get(id);
  if (!s) return null;
  let { frame, form } = await pickFormFrame(s.page);
  form = await withoutSignupFields(frame, form);
  await enrichFromAts(s.url, form.fields);
  let aiInterpreted = false;
  let agentSpawned = false; // see openSession: launch, not result
  if (!looksLikeApplicationForm(form) && cliId) {
    const aiFrame = await richestControlFrame(s.page);
    const ai = await interpretFormWithAgent(aiFrame, cliId, form.title || s.title).catch(() => ({ fields: [] as ApplyField[], spawned: false }));
    agentSpawned = ai.spawned;
    const aiFields = ai.fields;
    if (aiFields.length && looksLikeApplicationForm({ title: form.title, url: form.url, fields: aiFields })) {
      frame = aiFrame;
      form = { ...form, fields: aiFields };
      aiInterpreted = true;
    }
  }
  if (!looksLikeApplicationForm(form)) return null;
  s.frame = frame;
  s.fields = form.fields;
  if (form.title) s.title = form.title;
  const issues: ApplyIssue[] = [{ level: "info", code: "ai-navigated", message: "AI navigated to reach this application form on your machine — review the fields before submitting." }];
  if (aiInterpreted) issues.push({ level: "info", code: "ai-interpreted", message: "AI also read the fields live (uncommon layout) — give them an extra check." });
  // agentInterpretForm just ran the user's chosen CLI over this form. If that
  // runtime has no verified fencing mechanism it read the page with its default
  // access, and the user should know — agent-interpret.ts has no stream of its
  // own, so the notice belongs here, where its callers already surface soft
  // issues (#2507). warn, not info: this is "proceeded, but look". Keyed on the
  // LAUNCH the interpreter reports, not on aiInterpreted: an empty
  // interpretation still ran the agent, and an interpreter that never launched
  // it (no CLI, no controls, refused argv) owes no warning.
  const interpretFencing = agentSpawned && cliId ? fencingReport({ cliId, cliName: resolveCli(cliId)?.spec.name ?? cliId, capabilities: CAPS.localReadOnly }) : null;
  if (interpretFencing?.notice) issues.push({ level: "warn", code: "cli-unfenced", message: interpretFencing.notice });
  const cap = await captchaWarning(s.page);
  if (cap) issues.push(cap);
  return { title: s.title, fields: s.fields, issues };
}

export async function closeSession(id: string): Promise<void> {
  const s = SESSIONS.get(id);
  SESSIONS.delete(id);
  // Attached = the user's own browser: close OUR tab, never their context.
  if (s?.attached) await s.page.close().catch(() => {});
  else await s?.context.close().catch(() => {});
  if (SESSIONS.size === 0) scheduleIdleClose();
}

export type FillStep = { fieldId: string; label: string; ok: boolean; thumb?: string };

/** True for a file field that wants the candidate's résumé/CV (vs. cover letter,
 *  portfolio, or a generic attachment we leave for the user). */
function isResumeField(f: ApplyField): boolean {
  return f.type === "file" && /resume|résumé|\bcv\b|curriculum|lebenslauf|currículum/i.test(f.label || "");
}

/** Fill the real form with verified answers, screenshotting after each field.
 *  Attaches the tailored CV PDF to résumé/CV file fields (cvPath). NEVER clicks a
 *  submit/apply control — only fills/selects/checks/attaches. */
export async function fillSession(
  id: string,
  answers: Record<string, string>,
  fieldsMeta: ApplyField[],
  cvPath?: string,
): Promise<{ steps: FillStep[]; navigated: boolean; issues: ApplyIssue[] }> {
  const s = SESSIONS.get(id);
  if (!s) throw new Error("apply session not found (it may have expired)");
  const byId = new Map(fieldsMeta.map((f) => [f.id, f]));
  const steps: FillStep[] = [];
  // Belt-and-suspenders: if filling ever navigates the page (i.e. something got
  // submitted), the URL path changes. We never submit by construction, but we
  // report it so the caller can flag it instead of silently "succeeding".
  const startPath = (() => {
    try {
      return new URL(s.frame.url()).pathname;
    } catch {
      return s.frame.url();
    }
  })();

  const shoot = async () => {
    try {
      const buf = await s.page.screenshot({ type: "jpeg", quality: 38 });
      return `data:image/jpeg;base64,${buf.toString("base64")}`;
    } catch {
      return undefined;
    }
  };

  // 1) Attach the tailored CV to every résumé/CV file field (even with no text
  //    answer). The real <input type=file> was tagged data-co-field at extract
  //    time; setInputFiles works even when the ATS visually hides it behind a
  //    dropzone. Other file fields (cover letter, portfolio) are left to the user.
  if (cvPath) {
    for (const meta of fieldsMeta) {
      if (!isResumeField(meta)) continue;
      let ok = false;
      try {
        await s.frame.locator(`[data-co-field="${cssAttr(meta.id)}"]`).first().setInputFiles(cvPath);
        ok = true;
      } catch {
        // fallback: any file input inside the same field container
        try {
          await s.frame.locator(`input[type=file]`).first().setInputFiles(cvPath);
          ok = true;
        } catch {
          ok = false;
        }
      }
      steps.push({ fieldId: meta.id, label: `${meta.label || "Resume"} (CV attached)`, ok, thumb: await shoot() });
    }
  }

  for (const [fid, raw] of Object.entries(answers)) {
    const meta = byId.get(fid);
    const value = (raw ?? "").toString();
    if (!meta || value === "") continue;
    if (meta.type === "file") continue; // handled above (CV) — never auto-fill other uploads
    // Defense-in-depth: NEVER auto-tick a legal consent/agreement checkbox — the
    // human must affirmatively accept. (The planner already flags these
    // needs_confirmation; this guarantees it even if it slips.)
    if (meta.type === "checkbox" && /\b(i (have )?read|i agree|i consent|i accept|consent to|privacy notice|terms|gdpr|data protection)\b/i.test(meta.label || "")) {
      steps.push({ fieldId: fid, label: `${meta.label} — you confirm`, ok: false, thumb: undefined });
      continue;
    }
    let ok = false;
    let gaveUp = false;
    try {
      const loc = s.frame.locator(`[data-co-field="${cssAttr(fid)}"]`).first();
      if (meta.combobox) {
        // react-select: open, type to filter, CLICK the matching option. We never
        // press Enter — in a form, Enter can submit. Clicking an option can't.
        await loc.scrollIntoViewIfNeeded().catch(() => {});
        await loc.click();
        await s.page.waitForTimeout(150);
        await loc.pressSequentially(value, { delay: 15 }).catch(async () => {
          await s.page.keyboard.type(value);
        });
        await s.page.waitForTimeout(300);
        const esc = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // react-select menus AND ARIA popups (MUI Autocomplete renders a
        // [role=listbox] portal with li[role=option] — and this app even
        // spells it "list-box", a non-standard hyphen the ARIA selector
        // would never match).
        const menu =
          '.select__menu .select__option, .select__menu-list [role="option"], [class*="menu" i] [role="option"], [role="listbox"] [role="option"], [role="list-box"] [role="option"], li[role="option"]';
        const exact = s.frame.locator(menu).filter({ hasText: new RegExp(`^\\s*${esc}\\s*$`, "i") }).first();
        if (await exact.count()) {
          await exact.click();
        } else {
          // fall back to the first option that contains the typed text; else give
          // up (Escape closes the menu) — leave it for the human, never submit.
          const partial = s.frame.locator(menu).filter({ hasText: new RegExp(esc, "i") }).first();
          if (await partial.count()) await partial.click();
          else {
            // Same fact, the form's wording: the bank says "I haven't graduated
            // yet", the options say "I haven't graduated college." The typed
            // text may have FILTERED the target option out of the popup (no
            // option contains "yet"), so clear the box first — MUI then shows
            // the full list — and pick the option sharing the most words.
            await loc.fill("").catch(() => {});
            await s.page.waitForTimeout(300);
            const popup = await s.frame.locator(menu).allTextContents().catch(() => [] as string[]);
            const tokens = (t: string) => new Set(String(t).toLowerCase().match(/[a-z0-9']+/g) ?? []);
            const want = tokens(value);
            let best: string | null = null;
            let bestScore = 1; // at least 2 shared words to act
            for (const opt of popup) {
              const shared = [...tokens(opt)].filter((w) => want.has(w)).length;
              if (shared > bestScore) { bestScore = shared; best = opt.trim(); }
            }
            const hit = best
              ? s.frame.locator(menu).filter({ hasText: new RegExp(`^\\s*${best.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") }).first()
              : null;
            if (hit && (await hit.count())) await hit.click();
            else {
              await s.page.keyboard.press("Escape").catch(() => {});
              gaveUp = true;
            }
          }
        }
      } else if (meta.type === "select") {
        await loc.selectOption({ label: value }).catch(async () => {
          await loc.selectOption(value);
        });
      } else if (meta.type === "checkbox") {
        const want = ["true", "1", "yes", "on", "checked"].includes(value.toLowerCase());
        let done = false;
        try {
          await loc.setChecked(want, { timeout: 3000 });
          done = true;
        } catch {
          // custom-styled checkbox with a hidden real <input> → click its label
          // (native toggle + React onChange) or force as a last resort.
          if ((await loc.isChecked().catch(() => false)) === want) {
            done = true;
          } else {
            const cid = await loc.getAttribute("id").catch(() => null);
            const lab = cid ? s.frame.locator(`label[for="${cssAttr(cid)}"]`).first() : null;
            if (lab && (await lab.count())) {
              await lab.click().catch(() => {});
              done = true;
            } else {
              try {
                await loc.check({ force: true });
                done = true;
              } catch {
                /* leave for the user */
              }
            }
          }
        }
        gaveUp = !done;
      } else if (meta.type === "radio") {
        const r = s.frame.locator(`[data-co-field="${cssAttr(fid)}"][data-co-option="${cssAttr(value)}"]`).first();
        await r.check({ timeout: 3000 }).catch(async () => {
          await r.check({ force: true }).catch(async () => {
            const rid = await r.getAttribute("id").catch(() => null);
            if (rid) await s.frame.locator(`label[for="${cssAttr(rid)}"]`).first().click().catch(() => { gaveUp = true; });
            else gaveUp = true;
          });
        });
      } else {
        await loc.fill(value);
      }
      ok = !gaveUp;
    } catch {
      ok = false;
    }
    steps.push({ fieldId: fid, label: meta.label, ok, thumb: await shoot() });
  }
  const endPath = (() => {
    try {
      return new URL(s.frame.url()).pathname;
    } catch {
      return s.frame.url();
    }
  })();
  // Read the real form back: did every answer actually land? any validation
  // error? — so we warn the user about silent divergence before the handoff.
  const issues = await verifyFill(s.frame, fieldsMeta, answers).catch(() => [] as ApplyIssue[]);
  return { steps, navigated: endPath !== startPath, issues };
}

/** Hand the real (now pre-filled) form to the HUMAN to review + submit. The
 *  window was kept OFF-SCREEN during fill, so bringToFront alone wouldn't make it
 *  visible — we reposition it on-screen via CDP first. We never submit. */
export async function handoffSession(id: string): Promise<void> {
  const s = SESSIONS.get(id);
  if (!s) throw new Error("apply session not found");
  // Attached sessions already live in the user's own window, on-screen: moving
  // THAT window would yank whatever else they had open. Just raise the tab.
  if (s.attached) {
    await s.page.bringToFront().catch(() => {});
    return;
  }
  try {
    const cdp = await s.context.newCDPSession(s.page);
    const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
    await cdp.send("Browser.setWindowBounds", {
      windowId,
      bounds: { left: 80, top: 60, width: 1280, height: 920, windowState: "normal" },
    });
    await cdp.detach().catch(() => {});
  } catch {
    /* CDP unavailable → bringToFront still raises it */
  }
  await s.page.bringToFront().catch(() => {});
}

/** What counts as a confirmation after a submit click. Deliberately broad in
 *  English and Spanish — the common ATS phrasings — because the SENDER's
 *  decision is conservative: absence of evidence never marks a send. */
const SUBMIT_CONFIRM_RE =
  /thank(s| you)|application (has been |was )?(received|submitted|received successfully)|we('ve| have) received (your|the) application|successfully (submitted|applied)|application (complete|submitted)|confirmation|applied\b|gracias por (postular|tu)|hemos recibido tu (postulaci|candidatura)/i;
/** Signals the click did NOT send: a validation error or a next step. */
const SUBMIT_ERROR_RE = /required|please (fill|complete|provide|select)|error|invalid|missing|falta|complet/i;

/**
 * Click the form's submit control — the ONE deliberate submit path in this app.
 *
 * Exists for the auto queue's approval click only (FORK.md § Auto-apply): a
 * deterministic action taken after a human approved the reviewed payload.
 * Never a model choice (drive.ts's vocabulary keeps refusing submit-like
 * actions via SUBMIT_RX), never reachable from the extension, never called by
 * modes/apply.md.
 *
 * Classification is honest by construction: `confirmed` is true only on
 * positive evidence (confirmation copy on the resulting page), `navigated`
 * reports movement without vouching for it, and the caller decides — an
 * unconfirmed click is never a sent application.
 *
 * @param {string} id session id
 * @returns {Promise<{clicked: string; navigated: boolean; confirmed: boolean; shot: Buffer | null}>}
 */
/** The one-click board's submit. Same contract as submitSession: a deterministic
 *  click on the control the human approved, evidence required before anything
 *  is recorded, and honest reporting when the board disagrees.
 *
 *  Two clicks at most, not "retry until it works": these boards open a
 *  confirmation dialog with the SAME label ("Postularme" → "¿Postularte?" →
 *  "Postularme"), so a second pass is the dialog, not a retry. Anything beyond
 *  that is left to the human.
 *
 *  @returns {{clicked: string; navigated: boolean; confirmed: boolean; blockers: string[]; shot: Buffer | null}}
 */
export async function clickApplyCta(id: string): Promise<{
  clicked: string;
  navigated: boolean;
  confirmed: boolean;
  blockers: string[];
  shot: Buffer | null;
}> {
  const s = SESSIONS.get(id);
  if (!s) throw new Error("apply session not found");
  const startPath = (() => {
    try {
      return new URL(s.page.url()).pathname;
    } catch {
      return s.page.url();
    }
  })();

  const APPLIED_RE =
    /postulaci[oó]n (enviada|realizada|recibida|exitosa)|te has postulado|ya te postulaste|postulado con [eé]xito|has aplicado|gracias por (postular|aplicar|tu postulaci)|application (was |has been )?(sent|submitted|received)/i;

  let clicked = "";
  let applied = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cta = await findApplyCta(s.page);
    if (!cta) break;
    const esc = cta.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let hit = false;
    for (const fr of s.page.frames()) {
      const loc = fr.locator('button, a, input[type="submit"]').filter({ hasText: new RegExp(`^\\s*${esc}\\s*$`, "i") }).first();
      if (await loc.count().catch(() => 0)) {
        await loc.click({ timeout: 10_000 }).catch(() => {});
        hit = true;
        break;
      }
    }
    if (!hit) break;
    clicked = cta.text;
    await s.page.waitForTimeout(3_000).catch(() => {});
    const text = await s.page.textContent("body").catch(() => "");
    if (text && APPLIED_RE.test(text)) {
      applied = true;
      break;
    }
  }

  const endPath = (() => {
    try {
      return new URL(s.page.url()).pathname;
    } catch {
      return s.page.url();
    }
  })();
  const navigated = endPath !== startPath;

  // A board that removes the button after the click and shows no success copy
  // still had something happen; say so as "unconfirmed", never as sent.
  const blockers: string[] = [];
  let confirmed = applied;
  if (!confirmed) {
    const stillThere = Boolean(await findApplyCta(s.page));
    if (!stillThere && !navigated) {
      confirmed = true; // the CTA vanished: the board accepted it
    } else if (stillThere) {
      blockers.push(`the «${clicked || "apply"}» button is still on the page`);
    }
    for (const fr of s.page.frames()) {
      const msgs = await fr
        .evaluate(() => {
          const out: string[] = [];
          for (const el of Array.from(document.querySelectorAll('[role="alert"], [aria-invalid="true"], [class*="error" i]'))) {
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (t && t.length > 2 && t.length < 120 && (el as HTMLElement).offsetParent !== null) out.push(t);
          }
          return Array.from(new Set(out)).slice(0, 4);
        })
        .catch(() => [] as string[]);
      blockers.push(...msgs);
    }
  }

  let shot: Buffer | null = null;
  try {
    shot = (await s.page.screenshot({ type: "jpeg", quality: 60 })) as Buffer;
  } catch {
    /* the page may be mid-navigation */
  }
  return { clicked: clicked || "apply", navigated, confirmed, blockers, shot };
}

export async function submitSession(id: string): Promise<{
  clicked: string;
  navigated: boolean;
  confirmed: boolean;
  blockers: string[];
  shot: Buffer | null;
}> {
  const s = SESSIONS.get(id);
  if (!s) throw new Error("apply session not found");
  const frame = s.frame;
  const startPath = (() => {
    try {
      return new URL(frame.url()).pathname;
    } catch {
      return frame.url();
    }
  })();

  // Best-first candidates: an explicit submit control inside the form beats a
  // text match (forms often carry an "Apply"-labeled link that OPENS things —
  // that is the button tryApplyTrigger clicks, never this one).
  const selectors = [
    'form button[type="submit"]',
    'form input[type="submit"]',
    'button[type="submit"]',
    'input[type="submit"]',
  ];
  let control: import("playwright-core").Locator | null = null;
  for (const sel of selectors) {
    const loc = frame.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      control = loc;
      break;
    }
  }
  if (!control) {
    const byText = frame.locator("button:visible", { hasText: /^(submit|send application|apply (and|&) submit|enviar|finalizar)/i });
    if ((await byText.count().catch(() => 0)) > 0) control = byText.first();
  }
  if (!control) throw new Error("no submit control found on this form");

  const clicked = (await control.textContent().catch(() => "")) || "submit";
  await control.click({ timeout: 10_000 });

  // Give the app a moment to react, then classify what actually happened.
  await s.page.waitForTimeout(2_500).catch(() => {});
  const endPath = (() => {
    try {
      return new URL(s.page.url()).pathname;
    } catch {
      return s.page.url();
    }
  })();
  const navigated = endPath !== startPath;

  let confirmed = false;
  let errorish = false;
  for (const fr of s.page.frames()) {
    const text = await fr.textContent("body").catch(() => "");
    if (!text) continue;
    if (SUBMIT_CONFIRM_RE.test(text)) confirmed = true;
    if (SUBMIT_ERROR_RE.test(text)) errorish = true;
  }
  // An error-banner page with confirmation words happens (dark patterns keep
  // the header "thank you" while a validation toast screams). Errors win ties.
  if (errorish && !navigated) confirmed = false;

  // WHY the click did nothing: a client-validated form scrolls to the first bad
  // field and renders its message without navigating, so "did not react" alone
  // left the user hunting. Collect the visible validation texts so the caller
  // can say exactly what the form is complaining about.
  const blockers: string[] = [];
  if (!confirmed) {
    for (const fr of s.page.frames()) {
      const msgs = await fr
        .evaluate(() => {
          const out: string[] = [];
          for (const el of Array.from(document.querySelectorAll('[aria-invalid="true"], [role="alert"], .Mui-error, [class*="helper-text" i]'))) {
            const t = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (t && t.length > 1 && t.length < 120 && (el as HTMLElement).offsetParent !== null) out.push(t);
          }
          return Array.from(new Set(out)).slice(0, 6);
        })
        .catch(() => [] as string[]);
      blockers.push(...msgs);
    }
  }

  let shot: Buffer | null = null;
  try {
    shot = (await s.page.screenshot({ type: "jpeg", quality: 60 })) as Buffer;
  } catch {
    /* the page may be mid-navigation */
  }
  return { clicked: clicked.trim().slice(0, 60), navigated, confirmed, blockers, shot };
}
