// sidepanel.js — the whole UI of the extension.
//
// Three responsibilities, in this order: talk to the local career-ops app, show
// what came back, and write ONLY what the user ticked into the page. There is no
// submit button anywhere in this file, and the content script it talks to has no
// code path to one either.

const DEFAULT_SERVER = "http://localhost:3000";
// What "Dar acceso" asks for. Chrome shows ONE dialog for the whole set, and the
// grant is durable — which is the point: `activeTab` dies on navigation and on
// a panel that was already open, and an ATS form is exactly where you notice.
const SITE_ORIGINS = ["https://*/*", "http://*/*"];
const STORE_KEY = "co:settings";

// Questions that must never be answered by a model on the user's behalf: they
// are legal, financial or demographic statements only the candidate can make.
// The server already refuses them (see answer-prompt.mjs); this is the second
// gate, because a skipped gate upstream must not become an auto-filled visa
// answer here.
const SENSITIVE =
  /(visa|sponsor|work\s*authori|authoriz|right to work|salary|compensation|expect|notice period|gender|ethnic|race\b|veteran|disabilit|date of birth|\bssn\b|social security|criminal|clearance|diversity)/i;

const state = {
  server: DEFAULT_SERVER,
  cliId: "",
  clis: [],
  connected: false,
  busy: false,
  title: "",
  url: "",
  frames: 0,
  fields: [],
  answers: {},
  approved: new Set(),
  // Chat tab: what was said so far, oldest first. Kept in memory only — a
  // conversation is context for the next question, not a record to persist.
  chat: [],
  // Best-effort company/role read off the open tab (see refreshPageContext).
  pageContext: null,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- settings

async function loadSettings() {
  try {
    const saved = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] || {};
    if (typeof saved.server === "string" && saved.server) state.server = saved.server.replace(/\/+$/, "");
    if (typeof saved.cliId === "string") state.cliId = saved.cliId;
  } catch {
    /* storage unavailable — defaults are fine */
  }
  $("serverUrl").value = state.server;
}

async function saveSettings() {
  try {
    await chrome.storage.local.set({ [STORE_KEY]: { server: state.server, cliId: state.cliId } });
  } catch {
    /* private mode */
  }
}

// -------------------------------------------------------------- connection

function setStatus(text, kind) {
  $("statusText").textContent = text;
  const dot = $("statusDot");
  dot.className = `dot${kind ? ` ${kind}` : ""}`;
}

async function connect({ quiet = false } = {}) {
  if (!quiet) setStatus("conectando…");
  try {
    const res = await fetch(`${state.server}/api/clis?scope=extension`, { cache: "no-store" });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `la app respondió ${res.status}`);
    }
    const { clis } = await res.json();
    state.clis = (clis || []).filter((c) => c.installed);
    state.connected = true;
    setStatus("conectada", "on");
    await fillCliSelect();
    return true;
  } catch (e) {
    state.connected = false;
    setStatus("sin conexión", "off");
    if (!quiet) {
      const msg = String(e?.message || e);
      setLog(
        `No pude hablar con ${state.server}.\n\n` +
          `• ¿Está corriendo? cd web && npm run dev\n` +
          `• ¿Está esta extensión autorizada? CAREER_OPS_ALLOWED_ORIGINS=chrome-extension://${chrome.runtime.id} en web/.env.local\n\n` +
          `Detalle: ${msg}`,
      );
      $("settings").hidden = false;
    }
    return false;
  }
}

function fillCliSelect() {
  const sel = $("cliSelect");
  sel.replaceChildren();
  if (!state.clis.length) {
    const opt = document.createElement("option");
    opt.textContent = "ninguno instalado";
    opt.value = "";
    sel.append(opt);
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const cli of state.clis) {
    const opt = document.createElement("option");
    opt.value = cli.id;
    opt.textContent = cli.name;
    sel.append(opt);
  }
  // With nothing saved, prefer opencode: it is the engine Config offers first,
  // and the model is no longer left to the CLI. `cli-model.mjs` refuses an
  // opencode run unless it can name the model (the saved pick in Config, or a
  // free id from the live list), so the unpinned default that once billed a
  // paid OpenRouter model here is unreachable. A saved choice still wins.
  const preferred = state.clis.find((c) => c.id === "opencode")?.id;
  const keep = state.clis.some((c) => c.id === state.cliId)
    ? state.cliId
    : preferred || state.clis[0].id;
  state.cliId = keep;
  sel.value = keep;
  showModelHint(keep);
  return loadPanelModel(keep);
}

/**
 * The panel's own model: the list it can choose from, and what is saved for
 * THIS surface (`scope=extension`), not the app's pick.
 *
 * A native <datalist> instead of a <select>: opencode reports 380+ ids and the
 * panel is a narrow column — typing filters them without a custom combobox to
 * maintain. The saved value is filled in, so "Automatic" is an empty box.
 */
async function loadPanelModel(cliId) {
  const input = $("panelModel");
  const toggle = $("panelModelDefault");
  const options = $("panelModelOptions");
  const note = $("panelModelNote");
  if (!input || !toggle || !options || !note) return;
  input.value = "";
  options.replaceChildren();
  note.hidden = true;
  note.textContent = "";
  // No own choice = "Por defecto: el mismo que la web" (see run-model.ts, which
  // reads the app's entry when this surface has none). The checkbox makes that
  // state explicit: an empty box labelled "Automático" could mean anything.
  toggle.checked = true;
  input.disabled = true;
  if (!cliId) return;
  try {
    const res = await fetch(
      `${state.server}/api/models?cli=${encodeURIComponent(cliId)}&scope=extension`,
      { cache: "no-store" },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `la app respondió ${res.status}`);
    for (const id of body.models || []) {
      const opt = document.createElement("option");
      opt.value = id;
      options.append(opt);
    }
    // An own entry saved → custom: switch the checkbox off and fill the box.
    toggle.checked = !body.saved;
    input.disabled = toggle.checked;
    input.value = body.saved || "";
    if (body.envValue) {
      note.hidden = false;
      note.textContent = `⚠️ ${body.envKey} en el entorno gana sobre esto (${body.envValue}).`;
    } else if (body.listError) {
      note.hidden = false;
      note.textContent = `No pude leer la lista de modelos: ${body.listError}`;
    }
  } catch (e) {
    note.hidden = false;
    note.textContent = `No pude leer los modelos: ${String(e?.message || e)}`;
  }
}

/** Save the panel's model. Checked = clear the entry, i.e. use the web's. */
async function savePanelModel() {
  const cliId = state.cliId;
  const input = $("panelModel");
  const toggle = $("panelModelDefault");
  const note = $("panelModelNote");
  if (!cliId || !input || !toggle || !note) return;
  const useDefault = toggle.checked;
  const value = useDefault ? "" : input.value.trim();
  if (!useDefault && !value) {
    note.hidden = false;
    note.textContent = "Escribí un modelo, o marcá «por defecto» para usar el de la web.";
    return;
  }
  try {
    const res = await fetch(`${state.server}/api/models`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cli: cliId, model: useDefault ? null : value, scope: "extension" }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `la app respondió ${res.status}`);
    // Re-resolve so the hint above shows what a run would ACTUALLY use — the
    // saved id is only a choice, and the environment can still override it.
    await connect({ quiet: true });
    const savedNote = useDefault ? "Guardado: por defecto (el mismo que la web)" : `Guardado: ${value}`;
    // Keep anything the reload surfaced (an env pin): a toast that replaces it
    // would hide the reason the save is inert.
    if (note.hidden || note.textContent.startsWith("Guardado")) {
      note.hidden = false;
      note.textContent = savedNote;
    } else {
      note.textContent = `${savedNote} · ${note.textContent}`;
    }
  } catch (e) {
    note.hidden = false;
    note.textContent = `No pude guardar: ${String(e?.message || e)}`;
  }
}

/**
 * The model behind the selected CLI, in the settings block — for THIS panel's
 * scope (`?scope=extension`), which is what its drafting and chat routes use.
 * The app's own evaluations can be on a different model; this hint never shows
 * that one, or it would describe a run the panel does not start.
 *
 * The CLI name alone cannot answer "what will this cost": `Pi` and `OpenCode`
 * look the same in a picker, and OpenCode with no model pinned once billed a
 * paid OpenRouter default here (~$0.90 for five forms). /api/clis resolves the
 * model with the same policy the drafting route applies, so this is a preview
 * of the real run — and it updates the moment the selection changes.
 *
 * @param {string} cliId
 */
function showModelHint(cliId) {
  const el = $("modelHint");
  if (!el) return;
  const cli = state.clis.find((c) => c.id === cliId);
  if (!cli) {
    el.textContent = "";
    return;
  }
  if (cli.modelError) {
    el.textContent = `⚠️ ${cli.name}: sin modelo — ${cli.modelError}`;
    return;
  }
  // `label` is rendered by the app from cli-model.mjs ("Pi · <model>"), so the
  // paid marker is decided in ONE place: it is suppressed for the user's own pi
  // pin, which bills but is expected. Re-deriving it here would flag every
  // normal chat turn and train the user to ignore the warning — so read the
  // marker OFF that label instead of recomputing it.
  const marked = typeof cli.label === "string" && cli.label.includes("(paid)");
  el.textContent = `En uso: ${cli.model || "por defecto del CLI"}${marked ? " · ⚠️ de pago" : ""}`;
  el.title = cli.label || "";
}

// -------------------------------------------------------------------- log

function showAccess(detail) {
  $("access").hidden = false;
  $("accessTitle").textContent = "Chrome no me deja leer esta pestaña";
  if (detail) $("accessHint").textContent = detail;
  setStatus("falta permiso", "off");
}

function hideAccess() {
  $("access").hidden = true;
}

/** Ask for site access. Must stay the FIRST call in its click handler: Chrome
 *  only shows the dialog while the user gesture is still live, so an `await`
 *  before it silently loses the prompt. */
function requestSiteAccess() {
  return chrome.permissions.request({ origins: SITE_ORIGINS });
}

function setLog(text, { append = false } = {}) {
  $("log").hidden = false;
  $("logBody").textContent = append ? `${$("logBody").textContent}\n${text}` : text;
  $("logBody").scrollTop = $("logBody").scrollHeight;
}

function logLine(m) {
  setLog(m, { append: true });
}

// --------------------------------------------------------------- extracting

async function analyze() {
  if (state.busy) return;
  setBusy(true);
  state.answers = {};
  state.approved.clear();
  $("result").hidden = true;
  $("copy").hidden = true;
  $("log").hidden = true;
  setStatus("leyendo la página…");

  try {
    const res = await chrome.runtime.sendMessage({ type: "CO_EXTRACT_TAB" });
    if (!res?.ok) {
      if (res?.code === "NO_ACCESS") return showAccess(res.error);
      throw new Error(res?.error || "no pude leer la página");
    }
    hideAccess();

    const { title, url, fields, frames } = res.data;
    state.title = title;
    state.url = url;
    state.frames = frames;
    state.fields = fields;
    setStatus("página leída", "on");
    renderFields();
    $("meta").hidden = false;
    $("fieldCount").textContent = `${fields.length} campo${fields.length === 1 ? "" : "s"}`;
    $("frameNote").textContent = frames > 1 ? `en ${frames} marcos` : "";
    $("draft").disabled = fields.length === 0;
  } catch (e) {
    setStatus("sin conexión", "off");
    setLog(`No pude leer esta página.\n\n${String(e?.message || e)}`);
  } finally {
    setBusy(false);
  }
}

// ----------------------------------------------------------------- drafting

async function draft() {
  if (state.busy || !state.fields.length) return;
  if (!state.connected) {
    const ok = await connect({ quiet: true });
    if (!ok) return;
  }
  setBusy(true);
  setStatus("redactando…");
  $("log").hidden = false;
  $("logBody").textContent = "";
  $("logTitle").textContent = "Redactando respuestas…";

  try {
    const res = await fetch(`${state.server}/api/apply/extension/answers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: state.url,
        title: state.title,
        company: $("company").value.trim(),
        role: $("role").value.trim(),
        cliId: state.cliId,
        fields: state.fields.map(({ id, type, label, required, options, combobox, maxLength }) => ({
          id,
          type,
          label,
          required,
          ...(options ? { options } : {}),
          ...(combobox ? { combobox: true } : {}),
          ...(maxLength ? { maxLength } : {}),
        })),
      }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `la app respondió ${res.status}`);
    }

    // Who is drafting, and with which model — in the status line AND the log,
    // before any answer arrives. Two runs can look identical here and cost 20x
    // apart; this is the only place that difference is visible before the user
    // approves anything.
    const showBadge = (evt) => {
      const who = evt.cliName || evt.cliId || "CLI";
      const model = evt.model || "modelo por defecto del CLI";
      setStatus(`${who} · ${model}${evt.paid ? " · ⚠️ pago" : ""}`, evt.paid ? "warn" : "on");
      logLine(`🤖 ${who} · ${model}${evt.paid ? " · ⚠️ pago" : ""}`);
    };

    await readNdjson(res, (evt) => {
      if (evt.t === "run") return showBadge(evt);
      if (evt.t === "log") logLine(evt.m);
      if (evt.t === "error") throw new Error(evt.m);
      if (evt.t === "done") applyAnswers(evt.answers, evt.truncated);
    });
    setStatus("respuestas listas", "on");
  } catch (e) {
    setStatus("error", "off");
    setLog(`No pude redactar.\n\n${String(e?.message || e)}`);
  } finally {
    setBusy(false);
  }
}

/** Read the server's NDJSON stream line by line. */
async function readNdjson(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      onEvent(evt);
    }
  }
}

function applyAnswers(answers, truncated) {
  state.answers = answers || {};
  state.approved.clear();

  for (const field of state.fields) {
    const answer = state.answers[field.id];
    if (!answer) continue;
    const value = String(answer.value ?? "");
    if (!value.trim()) continue;
    const needsReview = answer.needs_confirmation === true || SENSITIVE.test(field.label || "");
    if (!needsReview) state.approved.add(field.id);
  }

  renderFields();
  $("copy").hidden = false;
  if (truncated) logLine("⚠️ la respuesta del modelo se cortó: algunos campos pueden faltar");
}

// ------------------------------------------------------------------- render

function renderFields() {
  const list = $("fields");
  list.replaceChildren();

  for (const field of state.fields) {
    const answer = state.answers[field.id];
    const value = String(answer?.value ?? field.value ?? "");
    const needsReview = answer?.needs_confirmation === true || SENSITIVE.test(field.label || "");
    const approved = state.approved.has(field.id);

    const li = document.createElement("li");
    li.className = `field${approved ? "" : " off"}`;
    li.dataset.id = field.id;

    const head = document.createElement("div");
    head.className = "field-head";

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = approved;
    box.setAttribute("aria-label", `incluir ${field.label || "campo"}`);
    box.addEventListener("change", () => {
      if (box.checked) state.approved.add(field.id);
      else state.approved.delete(field.id);
      li.classList.toggle("off", !box.checked);
      updateApprovedCount();
    });

    const label = document.createElement("span");
    label.className = "field-label";
    label.textContent = field.label || "(sin etiqueta)";

    const tag = document.createElement("span");
    tag.className = `tag${needsReview ? " warn" : ""}`;
    tag.textContent = needsReview ? "revísalo tú" : field.type;

    head.append(box, label, tag);

    const input = document.createElement("textarea");
    input.value = value;
    input.placeholder = field.type === "checkbox" ? "sí / no" : "respuesta";
    if (field.maxLength) input.maxLength = field.maxLength;
    input.addEventListener("input", () => {
      state.answers[field.id] = { ...(state.answers[field.id] || {}), value: input.value, needs_confirmation: needsReview };
    });

    li.append(head, input);

    if (needsReview) {
      const note = document.createElement("div");
      note.className = "field-note";
      note.textContent = "Pregunta legal, salarial o demográfica: decídelo tú, no la relleno por defecto.";
      li.append(note);
    }

    list.append(li);
  }

  updateApprovedCount();
}

function updateApprovedCount() {
  const n = state.approved.size;
  $("fillbar").hidden = state.fields.length === 0;
  $("approvedCount").textContent = `${n} aprobado${n === 1 ? "" : "s"}`;
  $("fill").disabled = n === 0;
}

// -------------------------------------------------------------------- fill

async function fill() {
  if (state.busy) return;
  const valuesByFrame = {};

  for (const field of state.fields) {
    if (!state.approved.has(field.id)) continue;
    const raw = state.answers[field.id]?.value ?? "";
    const value = String(raw).trim();
    if (!value) continue;
    const m = /^f(\d+)-(.*)$/.exec(field.id);
    if (!m) continue;
    const [, frameId, localId] = m;
    (valuesByFrame[frameId] ||= {})[localId] = value;
  }

  setBusy(true);
  setStatus("adjuntando el CV…");

  // The CV goes FIRST. An ATS parses the uploaded document and fills fields of
  // its own; typing on top of a half-parsed form is how two resumes end up
  // spliced together. `null` means "not configured", which is not a failure and
  // shows nothing.
  let cv = null;
  try {
    cv = await attachCv();
  } catch (e) {
    cv = { attached: false, reason: String(e?.message || e) };
  }

  if (!Object.keys(valuesByFrame).length) {
    setStatus(cv?.attached ? "CV adjuntado" : "nada que rellenar", cv?.attached ? "on" : "off");
    showResult([], [], cv);
    setBusy(false);
    return;
  }

  setStatus("rellenando…");
  try {
    const res = await chrome.runtime.sendMessage({ type: "CO_FILL_TAB", valuesByFrame });
    if (!res?.ok) throw new Error(res?.error || "no pude escribir en la página");

    const { filled, unfilled } = res.data;
    setStatus(`${filled.length} rellenado${filled.length === 1 ? "" : "s"}`, "on");
    showResult(filled, unfilled, cv);
    markFilled(filled);
  } catch (e) {
    setStatus("error", "off");
    setLog(`No pude rellenar.\n\n${String(e?.message || e)}`);
  } finally {
    setBusy(false);
  }
}

/**
 * Ask the local app for the user's own CV and hand it to the page.
 *
 * Returns null when no CV is configured (a 404 from the route) — that is a
 * normal state, not a failure, and the panel stays quiet about it. Any other
 * outcome is reported, because a CV that silently failed to attach is an
 * application submitted without a resume.
 */
async function attachCv() {
  let res;
  try {
    res = await fetch(`${state.server}/api/apply/cv`, { cache: "no-store" });
  } catch (e) {
    return { attached: false, reason: `no pude hablar con la app local (${String(e?.message || e)})` };
  }
  if (res.status === 404) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    return { attached: false, reason: data?.error || `la app local respondió ${res.status}` };
  }
  const sent = await chrome.runtime.sendMessage({ type: "CO_ATTACH_CV_TAB", file: data });
  if (!sent?.ok) return { attached: false, reason: sent?.error || "no pude adjuntar el CV" };
  return sent.data;
}

function markFilled(ids) {
  const done = new Set(ids);
  for (const li of $("fields").children) {
    if (!done.has(li.dataset.id)) continue;
    const tag = li.querySelector(".tag");
    if (tag) {
      tag.className = "tag done";
      tag.textContent = "escrito";
    }
  }
}

function showResult(filled, unfilled, cv = null) {
  const box = $("result");
  box.replaceChildren();
  box.hidden = false;

  const head = document.createElement("strong");
  head.textContent = `${filled.length} campo${filled.length === 1 ? "" : "s"} escrito${filled.length === 1 ? "" : "s"} en la página.`;
  box.append(head);

  // The CV is a file, not a field, so it gets its own line rather than being
  // counted among the written fields.
  if (cv?.attached) {
    const line = document.createElement("p");
    line.style.margin = "6px 0 0";
    line.textContent = `CV adjuntado: ${cv.name || "archivo"}`;
    box.append(line);
  } else if (cv && !cv.attached) {
    const line = document.createElement("p");
    line.style.margin = "6px 0 0";
    line.style.color = "var(--warn)";
    line.textContent = `CV sin adjuntar: ${cv.reason || "sin motivo reportado"}`;
    box.append(line);
  }

  const tail = document.createElement("p");
  tail.style.margin = "6px 0 0";
  tail.style.color = "var(--muted)";
  tail.textContent = "Revisa el formulario antes de enviarlo. La extensión no lo envía.";
  box.append(tail);

  if (unfilled.length) {
    const sub = document.createElement("p");
    sub.style.margin = "8px 0 0";
    sub.textContent = "Necesitan tu mano:";
    box.append(sub);

    const ul = document.createElement("ul");
    for (const item of unfilled) {
      const field = state.fields.find((f) => f.id === item.id);
      const li = document.createElement("li");
      li.textContent = `${field?.label || item.id} — ${item.reason}`;
      ul.append(li);
    }
    box.append(ul);
  }
}

// -------------------------------------------------------------------- copy

async function copyAll() {
  const lines = [];
  for (const field of state.fields) {
    const value = String(state.answers[field.id]?.value ?? "").trim();
    if (!value) continue;
    lines.push(`${field.label || "(sin etiqueta)"}\n${value}`);
  }
  if (!lines.length) return;
  try {
    await navigator.clipboard.writeText(lines.join("\n\n"));
    setStatus("copiado", "on");
  } catch {
    setStatus("no se pudo copiar", "off");
  }
}

// -------------------------------------------------------------------- chat
//
// A plain chat: paste a question, get the answer, nothing else. It talks to
// /api/apply/extension/chat, which reads cv.md / config/profile.yml / the
// matching report through the user's own CLI and returns ONLY the text to
// paste. This file never renders it into a field and never sends anything —
// the copy button and the form's own textarea are the whole hand-off.

const chatEmpty = $("chatEmpty");
/** Turns sent back as context. The server caps this too; the panel trims so a
 *  long-lived conversation cannot grow the request forever. */
const CHAT_HISTORY_TURNS = 20;

function countWords(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Offer context: what the open tab says it is, plus whatever the user typed.
 *
 * Auto-filled fields stay overwritable. `dataset.auto` marks "this value came
 * from the page": the moment the user edits it that flips to "0", and a later
 * refresh will not clobber their correction. Without that flag, a refresh after
 * navigation would silently replace a company the user typed on purpose.
 */
function setContextField(el, value) {
  if (!value) return;
  if (el.value.trim() && el.dataset.auto !== "1") return;
  if (el.value === value) {
    el.dataset.auto = "1";
    return;
  }
  el.value = value;
  el.dataset.auto = "1";
}

function updateContextSummary() {
  const company = $("chatCompany").value.trim();
  const role = $("chatRole").value.trim();
  const label = [company, role].filter(Boolean).join(" · ");
  $("chatContextSummary").textContent = label ? `Contexto: ${label}` : "Contexto de la oferta (opcional)";
  const ctx = state.pageContext;
  $("chatContextSummary").title = ctx?.title ? `${ctx.title}${ctx.url ? `\n${ctx.url}` : ""}` : "";
}

/**
 * Read company/role off the page the user has open.
 *
 * Best-effort by design: a tab this extension cannot read (no grant, or a
 * chrome:// page) leaves the fields empty and says so. The chat must keep
 * working without page access — that is the whole reason the context is
 * optional rather than a gate in front of the Send button.
 */
async function refreshPageContext() {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: "CO_PAGE_CONTEXT_TAB" });
  } catch {
    return;
  }
  if (!res?.ok || !res.data) return;

  const ctx = res.data;
  state.pageContext = ctx;
  if (ctx.title) state.title = ctx.title;
  if (ctx.url) state.url = ctx.url;
  setContextField($("chatCompany"), ctx.company || "");
  setContextField($("chatRole"), ctx.role || "");

  const hint = $("chatContextHint");
  if (!ctx.readable) {
    hint.textContent =
      "No pude leer esta pestaña. Escríbelos a mano, o pulsa el icono de career-ops con la oferta delante.";
  } else if (ctx.company || ctx.role) {
    hint.textContent = "Rellenado desde la pestaña abierta. Corrígelo aquí si hace falta.";
  } else {
    hint.textContent = "Leí la pestaña pero no encontré empresa ni puesto. Escríbelos si los sabes.";
  }
  updateContextSummary();
}

function scrollChat() {
  const log = $("chatLog");
  log.scrollTop = log.scrollHeight;
}

function chatBubble(role, text, { pending = false, label = "" } = {}) {
  const el = document.createElement("div");
  el.className = `chat-msg ${role}${pending ? " pending" : ""}`;

  const body = document.createElement("div");
  body.className = "chat-body";
  body.textContent = text;

  if (role === "assistant") {
    const head = document.createElement("div");
    head.className = "chat-msg-head";

    const who = document.createElement("span");
    who.className = "chat-model";
    who.textContent = label;

    const words = document.createElement("span");
    words.className = "chat-words";

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "link copy-link";
    copy.textContent = "copiar";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(body.textContent || "");
        copy.textContent = "copiado";
      } catch {
        copy.textContent = "no se pudo";
      }
      setTimeout(() => {
        copy.textContent = "copiar";
      }, 1200);
    });

    head.append(who, words, copy);
    el.append(head);
  }

  el.append(body);
  $("chatLog").append(el);
  scrollChat();
  return {
    el,
    body,
    label: role === "assistant" ? el.querySelector(".chat-model") : null,
    words: role === "assistant" ? el.querySelector(".chat-words") : null,
  };
}

async function sendChat() {
  if (state.busy) return;
  const input = $("chatInput");
  const message = input.value.trim();
  if (!message) {
    input.focus();
    return;
  }
  if (!state.connected) {
    const ok = await connect({ quiet: true });
    if (!ok) return;
  }

  // The transcript the server sees is what was said BEFORE this question.
  const history = state.chat.slice(-CHAT_HISTORY_TURNS);
  state.chat.push({ role: "user", content: message });
  chatEmpty?.remove();
  chatBubble("user", message);
  input.value = "";

  const { el, body, label, words } = chatBubble("assistant", "", { pending: true, label: "pensando…" });

  setBusy(true);
  setStatus("pensando…");
  let text = "";
  let failed = "";

  try {
    // Refresh the offer context right before sending: the user may have
    // navigated to another posting without reopening the panel. A tab this
    // extension cannot read returns immediately, and the last known context (or
    // none) is used — the question still gets answered.
    await refreshPageContext();
    const ctx = state.pageContext || {};

    const res = await fetch(`${state.server}/api/apply/extension/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message,
        history,
        cliId: state.cliId,
        // The form tab's inputs are the fallback so the user does not type the
        // same company twice when they already analyzed the page.
        company: $("chatCompany").value.trim() || $("company").value.trim() || ctx.company || "",
        role: $("chatRole").value.trim() || $("role").value.trim() || ctx.role || "",
        title: state.title || ctx.title || "",
        url: state.url || ctx.url || "",
      }),
    });

    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new Error(payload.error || `la app respondió ${res.status}`);
    }

    await readNdjson(res, (evt) => {
      if (evt.t === "run") {
        const model = evt.model || "modelo por defecto del CLI";
        const who = `${evt.cliName || evt.cliId || "CLI"} · ${model}`;
        if (label) label.textContent = `${who}${evt.paid ? " · ⚠️ pago" : ""}`;
        setStatus(`${who}${evt.paid ? " · ⚠️ pago" : ""}`, evt.paid ? "warn" : "on");
        return;
      }
      if (evt.t === "delta") {
        text += evt.m;
        el.classList.remove("pending");
        el.classList.add("streaming");
        body.textContent = text;
        scrollChat();
        return;
      }
      if (evt.t === "error") {
        failed = evt.detail ? `${evt.m}\n\n${evt.detail}` : evt.m;
        return;
      }
      if (evt.t === "log") {
        // Runtime noise stays out of the transcript, EXCEPT the one line that
        // says the CLI could not be permission-restricted: that is a fact about
        // the run, not chatter, and hiding it would make an unfenced runtime
        // look identical to a fenced one (#2507).
        if (typeof evt.m === "string" && evt.m.startsWith("⚠️")) {
          $("chatHint").textContent = evt.m;
          $("chatHint").title = evt.m;
        }
      }
    });
  } catch (e) {
    failed = String(e?.message || e);
  }

  el.classList.remove("streaming", "pending");

  if (!text.trim()) {
    el.classList.remove("assistant");
    el.classList.add("error");
    if (label) label.textContent = "no hubo respuesta";
    if (words) words.textContent = "";
    body.textContent = failed || "La app local no devolvió texto.";
    setStatus("error", "off");
  } else {
    // Models sometimes open the answer with blank lines; the clipboard should
    // not carry them into the form.
    const answer = text.replace(/^\s+/, "").replace(/\s+$/, "");
    if (answer !== text) body.textContent = answer;
    text = answer;
    const n = countWords(text);
    if (words) words.textContent = `${n} palabra${n === 1 ? "" : "s"}`;
    // A cut-off answer is still worth keeping — but it must not look complete.
    if (failed) {
      const note = document.createElement("div");
      note.className = "chat-note";
      note.textContent = `⚠️ Respuesta incompleta: ${failed}`;
      el.append(note);
      setStatus("respuesta incompleta", "warn");
    } else {
      setStatus("respuesta lista", "on");
    }
    // Only a real answer joins the transcript: a failed turn must not be fed
    // back to the model as if it had said it.
    state.chat.push({ role: "assistant", content: text });
  }

  setBusy(false);
  scrollChat();
}

function resetChat() {
  state.chat = [];
  const log = $("chatLog");
  log.replaceChildren();
  if (chatEmpty) log.append(chatEmpty);
  $("chatHint").textContent = "Solo la respuesta. Nada se envía ni se rellena solo.";
  $("chatHint").title = "";
  scrollChat();
  $("chatInput").focus();
}

// ------------------------------------------------------------------- views

function showView(view) {
  const form = view !== "chat";
  $("viewForm").hidden = !form;
  $("viewChat").hidden = form;
  $("tabForm").classList.toggle("active", form);
  $("tabChat").classList.toggle("active", !form);
  $("tabForm").setAttribute("aria-selected", String(form));
  $("tabChat").setAttribute("aria-selected", String(!form));
  if (!form) {
    scrollChat();
    updateContextSummary();
    // Fire and forget: the offer context is a nice-to-have, and the chat must
    // not wait on a page read (or fail when the tab cannot be read at all).
    refreshPageContext();
    $("chatInput").focus();
  }
}

// ------------------------------------------------------------------- wiring

function setBusy(busy) {
  state.busy = busy;
  for (const id of ["analyze", "draft", "fill", "retry", "copy", "chatSend"]) {
    const el = $(id);
    if (!el) continue;
    if (busy) el.dataset.wasDisabled = el.disabled ? "1" : "";
    // Restore what it was: "1" means it was already disabled before the run.
    // (Comparing with !== here left every button disabled after the first run,
    // so the panel could only ever do one thing.)
    el.disabled = busy ? true : el.dataset.wasDisabled === "1";
  }
  if (!busy) {
    $("fill").disabled = state.approved.size === 0;
    $("draft").disabled = state.fields.length === 0;
  }
}

$("analyze").addEventListener("click", analyze);
$("draft").addEventListener("click", draft);
$("fill").addEventListener("click", fill);
$("copy").addEventListener("click", copyAll);
$("retry").addEventListener("click", () => connect());

// Header reconnect: the app may be started AFTER this panel was opened (the
// extension outlives the terminal), and before this the only way to pick it up
// was closing the whole side panel. Cheap to click, cheap to repeat: the click
// spins the icon and re-runs the same probe `connect` uses.
$("reconnect").addEventListener("click", async () => {
  const btn = $("reconnect");
  if (btn.dataset.busy === "1") return;
  btn.dataset.busy = "1";
  btn.classList.add("spinning");
  // Quiet: a refresh that lands a second too early must not dump the long
  // "no pude hablar con…" log and pop the settings open. The dot and the status
  // line already say what happened; the first load and the ⚙ "Reconectar" still
  // give the explanation when the user wants it.
  setStatus("conectando…");
  try {
    // The app is typically started AFTER this click and Next needs a few
    // seconds before it answers, so retry briefly instead of making the user
    // click again at the right moment. ~15s, then the icon just stops spinning.
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await connect({ quiet: true })) return;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  } finally {
    btn.classList.remove("spinning");
    delete btn.dataset.busy;
  }
});

$("tabForm").addEventListener("click", () => showView("form"));
$("tabChat").addEventListener("click", () => showView("chat"));
$("chatSend").addEventListener("click", sendChat);
$("chatReset").addEventListener("click", resetChat);
for (const id of ["chatCompany", "chatRole"]) {
  $(id).addEventListener("input", (e) => {
    // A correction is the user's now; the next page refresh must not undo it.
    e.target.dataset.auto = "0";
    updateContextSummary();
  });
}
$("chatInput").addEventListener("keydown", (e) => {
  // Cmd/Ctrl+Enter sends; plain Enter is a newline, because pasted form
  // questions are multi-line and eating Enter would mangle them.
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    sendChat();
  }
});

$("grant").addEventListener("click", () => {
  // Called synchronously, then awaited: the gesture is what opens the dialog.
  const request = requestSiteAccess();
  request
    .then((granted) => {
      if (!granted) {
        showAccess("Has denegado el permiso. Puedes reintentarlo, o pulsar el icono de career-ops en la barra.");
        return;
      }
      hideAccess();
      setStatus("acceso concedido", "on");
      return analyze();
    })
    .catch(() => showAccess("Chrome no ha abierto el diálogo de permisos. Pulsa el icono de career-ops en la barra."));
});

$("accessRetry").addEventListener("click", () => analyze());

$("settingsToggle").addEventListener("click", () => {
  $("settings").hidden = !$("settings").hidden;
});

// The app's model is a separate choice from the panel's (see model-prefs.mjs):
// only the app can write data/web-settings.json, and only the Config page
// carries the full grouped catalog. This opens it instead of duplicating it.
$("openConfig").addEventListener("click", () => {
  chrome.tabs.create({ url: `${state.server}/config` });
});

$("serverUrl").addEventListener("change", async (e) => {
  state.server = (e.target.value || DEFAULT_SERVER).replace(/\/+$/, "");
  await saveSettings();
  await connect();
});

$("cliSelect").addEventListener("change", async (e) => {
  state.cliId = e.target.value;
  showModelHint(state.cliId);
  await saveSettings();
  await loadPanelModel(state.cliId);
});

$("savePanelModel").addEventListener("click", savePanelModel);
$("panelModelDefault").addEventListener("change", (e) => {
  // Checked = no own choice, so the id box must not look editable.
  $("panelModel").disabled = e.target.checked;
});
$("panelModel").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    savePanelModel();
  }
});

$("logToggle").addEventListener("click", () => {
  const body = $("logBody");
  const hidden = body.hidden;
  body.hidden = !hidden;
  $("logToggle").textContent = hidden ? "ocultar" : "mostrar";
});

(async function init() {
  await loadSettings();

  // The offer context is read from the tab, not the local app, so it is filled
  // even when the app is down (and it must never delay the connection check).
  refreshPageContext();

  const ok = await connect({ quiet: true });
  if (!ok) {
    setStatus("sin conexión", "off");
    return;
  }

  // Ask the browser — not permissions.contains — whether this tab is readable:
  // activeTab makes scripting work while contains() still answers false.
  try {
    const pre = await chrome.runtime.sendMessage({ type: "CO_PREFLIGHT" });
    if (pre?.ok && pre.data && pre.data.granted === false && pre.data.code === "NO_ACCESS") {
      showAccess(
        "Pasa cuando el panel ya estaba abierto antes de llegar a esta página. Un clic y queda resuelto para las próximas.",
      );
    }
  } catch {
    /* preflight is advice, not a gate */
  }
})();
