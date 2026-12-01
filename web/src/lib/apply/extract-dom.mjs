/**
 * extract-dom.mjs — the ONE page-side implementation of "read the application
 * form" and "write an answer into a field".
 *
 * Two callers share it:
 *
 *   1. `apply/extract.ts` — Playwright passes these functions to
 *      `frame.evaluate()`, so they run inside the page the headless apply
 *      session opened.
 *   2. `extension/content/content.js` — the Chrome extension runs the very same
 *      file as a content script in the user's own browser tab (copied there by
 *      `extension/scripts/build.mjs`, which fails if the two drift).
 *
 * The whole point of living here is that the second caller must not grow a
 * second, subtly-different idea of what a form field is. Playwright serialises
 * a function with `toString()`, so both functions below must stay SELF-CONTAINED:
 * every helper is declared inside, and nothing may reference module scope.
 *
 * They are also plain JS on purpose — `node --test` can import this file with no
 * loader, and the extension can run it with no build.
 */

/**
 * Read every application control on the page and TAG each one with a stable
 * `data-co-field` handle, so a later fill phase can locate it deterministically.
 * Generic DOM/a11y introspection — clean ATS (Ashby/Lever/Greenhouse) work well;
 * Workday best-effort.
 *
 * @returns {{title: string, fields: Array<Record<string, unknown>>}}
 */
export function extractFormDom() {
  // Zero-width and BOM characters: MUI-style forms carry label elements whose
  // textContent is a bare U+200B (FullStack Connect renders every MuiFormLabel
  // that way, with the real question text in a plain grid div three levels up).
  // String.trim() does NOT strip them, so a ZWSP-only string read as a usable
  // label and short-circuited every fallback below. Stripped at the choke
  // points: clean(), ok(), and the ancestor-text fallback added in labelFor.
  const ZW_RE = /[\u200B-\u200D\uFEFF]/g;
  // 400, not 160: the answers bank keys an entry by the sha1 of the WHOLE
  // normalized question, and real MUI questions carry long parenthetical
  // disclaimers ("Please list your college degree and institution. In the event
  // you are selected…"). A 160-char cut hashed a DIFFERENT question than the
  // one the bank holds, so the answer existed and was never used.
  const clean = (s) => (s || "").replace(ZW_RE, "").replace(/\s+/g, " ").trim().slice(0, 400);
  const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.trim());
  // generic placeholders that masquerade as labels (Ashby/react-select)
  const isGenericPh = (s) => /^(start typing|select\b|choose|search\b|type\b|enter\b|--|please select|e\.?g\.?)/i.test(s.trim());
  // a usable label: not empty (ZWSP counts as empty), not a UUID, not a generic placeholder
  const ok = (s) => {
    const t = clean(s);
    return t && !isUuid(t) && !isGenericPh(t) ? t : "";
  };
  // Pure label text: a wrapping <label>Gender<select>…</select></label> would
  // otherwise swallow all option text (Lever). Strip controls/options first.
  const pure = (node) => {
    if (!node) return "";
    const c = node.cloneNode(true);
    c.querySelectorAll?.("input, select, textarea, option, button, [role=option], [class*='menu' i]").forEach((n) => n.remove());
    return clean(c.textContent);
  };

  // The field WRAPPER (Ashby `ashby-application-form-field-entry`, Greenhouse
  // `select__container`/`field`, generic `form-group`/`fieldset`) — deliberately
  // NOT a bare `div` (that matches the immediate parent and misses the real label
  // which lives one wrapper up).
  function fieldGroup(el) {
    return el.closest(
      '[class*="field-entry" i], [class*="fieldEntry" i], [class*="form-group" i], [class*="question" i], [class*="field__" i], [class*="__field" i], fieldset, [class*="field" i]',
    );
  }

  function labelFor(el) {
    const aria = el.getAttribute("aria-label");
    if (ok(aria)) return aria;
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const t = labelledby.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
      if (ok(t)) return t;
    }
    const id = el.id;
    if (id) {
      const l = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (l && ok(pure(l))) return pure(l);
    }
    const parentLabel = el.closest("label");
    if (parentLabel && ok(pure(parentLabel))) return pure(parentLabel);
    // the question title inside the field wrapper (handles Ashby's
    // `ashby-application-form-question-title`, Greenhouse `select__label`, etc.)
    const grp = fieldGroup(el);
    if (grp) {
      const lab = grp.querySelector(
        'label, legend, [class*="question-title" i], [class*="heading" i], [class*="label" i], [class*="title" i]',
      );
      if (lab && ok(pure(lab))) return pure(lab);
    }
    // walk up a few ancestors for a nearby label/heading. The label must be the
    // one that BELONGS to this control: `querySelector` returns the first
    // label-ish node in the whole subtree, and a wrapper holding several
    // questions (Breezy's `.section` carries Full Name, Email and Phone)
    // handed every input the first one's text — "Full Name*" arrived as the
    // label of the email, the phone AND the honeypot, and the queue warned
    // about two empty "Full Name*" fields. Prefer a node that follows the
    // PREVIOUS control in this container (i.e. this field's own heading), then
    // the nearest preceding one, then the first following one (label-right
    // layouts, where nothing precedes).
    const LABELISH = 'label, legend, [class*="label" i], [class*="title" i], h3, h4, h5';
    const precedes = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    let c = el.parentElement;
    for (let i = 0; i < 4 && c; i++, c = c.parentElement) {
      const nodes = Array.from(c.querySelectorAll(LABELISH)).filter((nd) => nd !== el && !nd.contains(el));
      if (!nodes.length) continue;
      const before = nodes.filter((nd) => precedes(nd, el));
      const after = nodes.filter((nd) => !precedes(nd, el));
      const prevControl = Array.from(c.querySelectorAll("input, textarea, select, [role=combobox]"))
        .filter((nd) => nd !== el && !nd.contains(el) && precedes(nd, el))
        .pop();
      const own = prevControl ? before.filter((nd) => precedes(prevControl, nd)) : before;
      const lab = own.length ? own[own.length - 1] : before.length ? before[before.length - 1] : after[0];
      if (lab && ok(pure(lab))) return pure(lab);
    }
    const ph = el.placeholder;
    if (ok(ph)) return ph;
    // MUI-style SPAs (FullStack Connect): the real question text is a plain
    // grid div 2-4 levels up, with a zero-width label element in between and
    // a generic placeholder on the input. Take the NEAREST ancestor whose text
    // reads like a question — the required marker "*" ends the label, helper
    // text follows it — before falling back to the raw input name. Nearest
    // first, so a field finds its own cell before any container that already
    // concatenates its siblings' labels. HINT text is skipped: it sits one
    // level below the label cell and reads like a label otherwise ("Keep in
    // mind that a good LinkedIn profile…" became the LinkedIn field's label
    // on the first run, and the bank correctly refused to match it).
    const isHintish = (t) =>
      /^(keep in mind|note\b|hint\b|tip\b|help\b|only (for|needed)|required only|optional\b|accepted file types|we (do not|don't) (accept|offer)|must be|please (use|do|make))|https?:\/\//i.test(t) ||
      // Real questions carry long parenthetical disclaimers ("… (Count only
      // post-college, full-time paid experiences. Please exclude internships…)"),
      // and a hard cap made the walk skip the true label cell and climb into a
      // CONTAINER instead — which is how the degree box inherited "Phone" and
      // the background-check dropdown lost its question entirely. The cap stays
      // only as a last-resort backstop, well above any real question.
      t.length > 400;
    // A candidate is THIS field's label only when nothing follows its required
    // marker. A container concatenates its children's labels ("Phone*Current
    // company*What country…"), so splitting at the first "*" would hand the
    // field a NEIGHBOUR's question — the bug that put "Phone" on the degree
    // textarea and left the background-check select unlabeled.
    const isOwnLabel = (raw) => {
      const star = raw.indexOf("*");
      return star < 0 || raw.slice(star + 1).trim() === "";
    };
    let anc = el.parentElement;
    for (let i = 0; i < 6 && anc; i++, anc = anc.parentElement) {
      const raw = clean(anc.textContent);
      const t = raw.split("*")[0].trim();
      if (ok(t) && !isHintish(t) && isOwnLabel(raw)) {
        // The required marker rides on the label cell; record it before the
        // split discards it (MUI puts requiredness here, not on the input).
        if (raw.includes("*")) el.setAttribute("data-co-star", "1");
        return t;
      }
    }
    // Sibling cells: MUI grids often put the question in a SIBLING cell of
    // the input's cell (label-left, input-right) — no ancestor ever sees it.
    // The label is the cell NEAREST the input's own cell, PRECEDING first
    // (label-left) then following (label-right). NEVER the row's first
    // readable cell: in a grid row carrying two question pairs, that is the
    // NEIGHBOR question's label — which is how "54" (a phone part) landed in
    // the degree box on the first live review.
    let sib = el.parentElement;
    for (let i = 0; i < 6 && sib; i++, sib = sib.parentElement) {
      const cells = sib.children ? Array.from(sib.children) : [];
      const mineIdx = cells.findIndex((c) => c.contains(el));
      if (mineIdx < 0 || cells.length < 2) continue;
      const ordered = [];
      for (let j = mineIdx - 1; j >= 0; j -= 1) ordered.push(cells[j]);
      for (let j = mineIdx + 1; j < cells.length; j += 1) ordered.push(cells[j]);
      for (const c of ordered) {
        const raw = clean(c.textContent);
        const t = raw.split("*")[0].trim();
        if (ok(t) && !isHintish(t) && isOwnLabel(raw)) {
          if (raw.includes("*")) el.setAttribute("data-co-star", "1");
          return t;
        }
      }
    }
    const name = el.name;
    return ok(name); // never a UUID/placeholder; "" → caller shows "Untitled"
  }

  // The QUESTION of a radio group — NOT the first option's label. Look for a
  // radiogroup/fieldset aria-label/legend, else the first label/heading in the
  // group's container that isn't one of the options.
  function groupLabel(firstRadio, options) {
    const rg = firstRadio.closest("[role=radiogroup], fieldset");
    if (rg) {
      const al = rg.getAttribute("aria-label");
      if (al) return al;
      const lb = rg.getAttribute("aria-labelledby");
      if (lb) {
        const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
        if (t.trim()) return t;
      }
      const legend = rg.querySelector("legend");
      if (legend?.textContent?.trim()) return legend.textContent;
    }
    const optSet = new Set(options.map((o) => o.toLowerCase()));
    const container = fieldGroup(firstRadio) || firstRadio.parentElement?.parentElement || firstRadio.parentElement;
    if (container) {
      const cands = container.querySelectorAll(
        'label, legend, h1, h2, h3, h4, h5, h6, [class*="question-title" i], [class*="heading" i], [class*="label" i], [class*="title" i], [class*="question" i]',
      );
      for (const c of Array.from(cands)) {
        const t = pure(c);
        if (t && t.length > 2 && t.length < 160 && !optSet.has(t.toLowerCase()) && !isUuid(t) && !isGenericPh(t)) return t;
      }
    }
    return "";
  }

  /** A required marker painted by CSS rather than written in the DOM.
   *  getComputedStyle(..., '::after').content is the string `"*"` (quoted) when
   *  the pseudo-element renders one, `none`/`normal` when it does not.
   *
   *  Candidates are restricted to THIS field's own label-ish nodes — the
   *  wrapper's label/legend/title plus the element's own <label for>/wrapping
   *  <label> — and anything still containing a form control is skipped, because
   *  that is a container whose pseudo-element says nothing about this field.
   *  The same ambiguity the text-based label walk fights, one layer down. */
  function starFromPseudo(el) {
    const STAR_RE = /^\s*["']\s*\*\s*["']\s*$/;
    const candidates = [];
    const own = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    if (own) candidates.push(own);
    const wrapping = el.closest("label");
    if (wrapping) candidates.push(wrapping);
    const grp = fieldGroup(el);
    if (grp) {
      candidates.push(...grp.querySelectorAll(
        'label, legend, [class*="question-title" i], [class*="heading" i], [class*="label" i], [class*="title" i]',
      ));
    }
    for (const node of candidates) {
      if (!node || node.querySelector?.("input, select, textarea")) continue;
      for (const pseudo of ["::after", "::before"]) {
        let content = "";
        try { content = getComputedStyle(node, pseudo).content; } catch { continue; }
        if (content && STAR_RE.test(content)) return true;
      }
    }
    return false;
  }

  const fields = [];
  const seenRadio = new Set();
  const els = Array.from(document.querySelectorAll("input, textarea, select"));
  let n = 0;

  for (const el of els) {
    const tag = el.tagName.toLowerCase();
    const itype = (el.type || "").toLowerCase();
    if (tag === "input" && ["hidden", "submit", "button", "image", "reset"].includes(itype)) continue;
    if (el.offsetParent === null && itype !== "radio" && itype !== "checkbox") continue;
    // Decoy controls are not questions. Boards and ATSs plant an off-screen input
    // (Breezy's `hp_7f2b`, inside `aria-hidden="true"` with
    // `left:-9999px; height:0; opacity:0`) so that a bot fills it and a human
    // never can — a filled honeypot is the rejection signal. Nothing else about
    // its DOM says "not a field", so it was extracted as one and drafted as an
    // answer. Skip anything hidden from assistive tech or parked off the canvas.
    if (el.closest('[aria-hidden="true"]')) continue;
    {
      const box = el.getBoundingClientRect();
      if (box.left < -1000 || box.top < -1000) continue;
      const cs = getComputedStyle(el);
      if (cs.opacity === "0" || cs.visibility === "hidden") continue;
    }
    // Auto-sizing textareas render a zero-height SHADOW replica of the real
    // control (MUI TextareaAutosize: same form control, no name). It is not a
    // separate question — it is the same one twice — and keeping it made every
    // textarea collide with itself, which is what turned the answers-bank's
    // phone split into "54 / 11 / 2475-7891" and produced duplicate
    // "Additional Info" rows. Cannot be filled or read, so drop it. File,
    // radio and checkbox are exempt: they are legitimately zero-sized when the
    // real control is a styled wrapper.
    if (el.getBoundingClientRect().height === 0 && !["radio", "checkbox", "file"].includes(itype)) continue;
    // skip ATS "autofill from resume / parse my CV" helper widgets (Ashby) — these
    // are convenience uploaders, not real application fields.
    if (el.closest('[class*="autofill" i]')) continue;

    // react-select widgets render an extra internal/autosize <input> next to the
    // real role=combobox input. Keep ONLY the combobox; drop the dummy (it's the
    // "Untitled field" noise). The combobox carries the question's aria label.
    const inReactSelect = el.closest('[class*="select__"], .select-shell');
    const isCombobox = el.getAttribute("role") === "combobox";
    if (inReactSelect && tag === "input" && !isCombobox) continue;

    // MUI marks requiredness with the "*" on the LABEL, not on the input —
    // labelFor's walks split that marker away, so it records it as an
    // attribute while it is still visible. Compute the label FIRST, then
    // derive required from input attrs + the star marker + a trailing "*"
    // (label[for] paths keep the star in the text).
    const labelText = clean(labelFor(el));
    const required =
      el.required ||
      el.getAttribute("aria-required") === "true" ||
      el.getAttribute("data-co-star") === "1" ||
      /\*\s*$/.test(labelText) ||
      // The asterisk is often NOT in the DOM at all: Ashby (and many design
      // systems) paint the required marker with `label::after { content: "*" }`,
      // so textContent says "Location" and the field used to arrive as
      // optional. Read the generated content instead. A user reads the visible
      // asterisk as "required", so the extractor has to see what they see.
      starFromPseudo(el);
    const nativeId = el.id || undefined;
    const nativeName = el.name || undefined;
    const fid = `co${n++}`;

    if (isCombobox) {
      el.setAttribute("data-co-field", fid);
      fields.push({ id: fid, type: "select", combobox: true, label: labelText, required, options: [], nativeId, nativeName });
      continue;
    }

    if (itype === "radio") {
      const name = el.name;
      if (name && seenRadio.has(name)) {
        n--;
        continue;
      }
      if (name) seenRadio.add(name);
      const group = Array.from(document.querySelectorAll(`input[type=radio][name="${CSS.escape(name)}"]`));
      const options = group.map((r) => clean(labelFor(r) || r.value)).filter(Boolean);
      group.forEach((r, i) => {
        r.setAttribute("data-co-field", fid);
        r.setAttribute("data-co-option", options[i] ?? String(i));
      });
      fields.push({ id: fid, type: "radio", label: clean(groupLabel(el, options)) || name, required, options });
      continue;
    }

    el.setAttribute("data-co-field", fid);

    if (tag === "select") {
      const options = Array.from(el.options).map((o) => clean(o.textContent)).filter((o) => o && !/^(select|choose|--)/i.test(o));
      fields.push({ id: fid, type: "select", label: labelText, required, options, nativeId, nativeName });
      continue;
    }
    const type = tag === "textarea" ? "textarea" : ["email", "tel", "url", "number", "date", "checkbox", "file"].includes(itype) ? itype : "text";
    // Mark the CV upload so attachResumeDom() can find it without re-deriving
    // the label. The same word list session.ts uses for the Playwright path —
    // duplicated here because this function is serialised with toString() and
    // cannot read module scope, which the module header explains.
    if (type === "file" && /resume|résumé|\bcv\b|curriculum|lebenslauf|currículum/i.test(labelText)) {
      el.setAttribute("data-co-resume", "1");
    }
    const ml = el.maxLength;
    fields.push({
      id: fid,
      type,
      label: labelText,
      required,
      maxLength: ml && ml > 0 ? ml : undefined,
      value: el.value || undefined,
      nativeId,
      nativeName,
    });
  }
  return { title: document.title, fields };
}

/**
 * Attach the user's CV to the form's resume input.
 *
 * A page cannot read a path on disk, so the bytes arrive from the app that
 * holds the file (GET /api/apply/cv) and are rebuilt into a File here, then
 * handed to the input through a DataTransfer. That is the same mechanism a
 * drag-and-drop uses, and it is the only one that works without a real user
 * gesture: assigning `input.files` is allowed, typing a path into it is not.
 *
 * NEVER touches a file input that is not the CV field, and never uploads
 * anything else. `data-co-resume` is set by extractFormDom() from the field's
 * own label, so a "Cover letter" upload is left for the human.
 *
 * @param {{base64?: string, name?: string, mime?: string}} file as served by /api/apply/cv
 * @returns {{ok: boolean, name?: string, reason?: string}}
 */
export function attachResumeDom(file) {
  const target =
    document.querySelector('[data-co-resume="1"]') || document.querySelector('input[type="file"]');
  if (!target) return { ok: false, reason: "no encontré un campo de CV en esta página (volvé a analizar)" };
  if (!file || typeof file.base64 !== "string" || !file.base64) {
    return { ok: false, reason: "la app local no devolvió el archivo" };
  }
  try {
    const bin = atob(file.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], file.name || "cv.pdf", { type: file.mime || "application/pdf" }));
    target.files = dt.files;
    // The ATS reads the input on `change`; without it the field looks empty to
    // the page even though the DOM holds the file.
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    const applied = target.files && target.files.length === 1;
    return applied
      ? { ok: true, name: target.files[0]?.name || file.name }
      : { ok: false, reason: "el campo no aceptó el archivo" };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/**
 * Write answers into the fields `extractFormDom()` tagged.
 *
 * Values arrive as `{ [data-co-field]: string }`. Only fields the caller
 * approved are written — this function has no opinion about which answers are
 * good, and it NEVER submits, clicks, or navigates anything. That refusal is
 * structural: the only interactions here are setting values, clicking a
 * combobox's own option, and dispatching the events a framework needs to notice
 * them. No button, no link, no Enter key, no navigation.
 *
 * The React/Vue value-setter dance is required, not decorative: assigning
 * `el.value` on a controlled input updates the DOM but not the framework's
 * state, so the form posts the OLD value. Calling the prototype setter bypasses
 * the instance's own setter and then firing a bubbling `input` makes the
 * framework re-read it — the same thing a real keystroke does.
 *
 * ASYNC because a combobox cannot be written without waiting for its popup to
 * render. Every caller must await this.
 *
 * @param {{ [id: string]: string }} values
 * @returns {Promise<{filled: string[], unfilled: Array<{id: string, reason: string}>}>}
 */
export async function fillFormDom(values) {
  const filled = [];
  const unfilled = [];

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function notify(el) {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
  }

  // ── combobox widgets (react-select, MUI Autocomplete, AntD Select) ────────
  //
  // The real control is a custom widget whose options only exist once it is
  // open, so writing a value into it is not possible: the honest sequence is
  // open, type to filter, CLICK the matching option. Never Enter — in a form,
  // Enter can submit, and a wrong Enter clears the selection. A click cannot.
  //
  // Same strategy as the Playwright apply session (session.ts, the combobox
  // branch), which is why this one no longer says "choose it by hand" for a
  // field the dashboard path fills happily.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const normText = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  // Widest last resort at the end: a bare `[role="option"]`. Widget families
  // disagree on wrappers (react-select `.select__option`, MUI `[role=listbox]`,
  // AntD `.ant-select-item-option`, and plenty ship neither class nor listbox),
  // so enumerating them is a losing game. Visibility plus a text match does the
  // filtering that the selector would otherwise do, and `looksSelected()` checks
  // the result before it is reported as filled.
  const OPTION_SEL =
    '.select__menu .select__option, .select__menu-list [role="option"], [class*="menu" i] [role="option"], [role="listbox"] [role="option"], [role="list-box"] [role="option"], li[role="option"], [role="option"]';

  function liveOptions() {
    return Array.from(document.querySelectorAll(OPTION_SEL))
      .filter((o) => o.getBoundingClientRect().height > 0);
  }

  /** react-select reads mousedown before click; dispatching both is what a real
   *  pointer does and is the difference between "opens" and "nothing". */
  function clickOption(node) {
    node.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
    node.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, composed: true }));
    node.click();
  }

  function typeInto(el, text) {
    setNativeValue(el, text);
    // A native `input` is what a controlled React input listens to; the setter
    // call above is what makes React see it (same trick as the text fields).
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  }

  /** Did the widget actually take the choice? The typed text lives in the inner
   *  input even when nothing was selected, so the check reads the widget's own
   *  rendered text instead. Lenient on purpose: it only has to catch "clicked
   *  and nothing happened". */
  function looksSelected(el, label) {
    const box = el.closest('[class*="container" i], [class*="control" i], [class*="select" i], [class*="autocomplete" i]') || el.parentElement;
    const seen = normText((box?.textContent || "") + " " + (el.value || ""));
    const head = normText(label).split(/[,·|]/)[0].slice(0, 12);
    return head.length >= 3 && seen.includes(head);
  }

  async function fillCombobox(el, value) {
    const want = normText(value);
    if (!want) return false;
    el.scrollIntoView({ block: "center" });
    el.focus?.();
    el.click();
    await sleep(150);

    /** Poll for a visible option list. A location widget is often a REMOTE
     *  geocoder: the options arrive after a round trip, so a fixed sleep either
     *  wastes a second on every field or (usually) gives up before they land.
     *  Measured on Ashby's "Location": nothing at 350ms, five options at ~1s. */
    async function waitOptions(max = 2500) {
      const t0 = Date.now();
      for (;;) {
        const opts = liveOptions();
        if (opts.length) return opts;
        if (Date.now() - t0 > max) return [];
        await sleep(100);
      }
    }

    /** Open the menu with `query` typed in, then return the option that answers
     *  the full value: exact text first, then one that contains it. */
    async function tryQuery(query) {
      typeInto(el, query);
      const opts = await waitOptions();
      const exact = opts.find((o) => normText(o.textContent) === want);
      if (exact) return exact;
      const contained = opts.find((o) => normText(o.textContent).includes(want));
      if (contained) return contained;
      // A short query can also surface an option that CONTAINS the query but
      // sits inside a longer label; only trust it when it carries the whole head
      // of the wanted value, so "Narnia" never matches "Narnia Street, Berlin".
      const q = normText(query);
      const partial = opts.find((o) => normText(o.textContent).includes(q));
      return partial && q.length >= 4 ? partial : null;
    }

    // A geocoder's option is usually LONGER than the answer: the bank says
    // "Buenos Aires, Argentina", the widget offers "Buenos Aires, Autonomous
    // City of Buenos Aires, Argentina" — which does not contain the answer, so
    // filtering by the whole string hides the very option we want. A human types
    // less. Try each comma-separated prefix, longest first ("Buenos Aires,
    // Argentina" → "Buenos Aires").
    const queries = [value];
    const segments = String(value).split(/\s*[,;·|–—]\s*/).filter(Boolean);
    for (let i = segments.length - 1; i >= 1; i--) queries.push(segments.slice(0, i).join(", "));

    let hit = null;
    for (const q of queries) {
      hit = await tryQuery(q);
      if (hit) break;
    }

    // Still nothing: some widgets only render a default list with the box EMPTY.
    // Clear it, wait, and pick the option sharing the most words with the answer.
    if (!hit) {
      typeInto(el, "");
      const options = await waitOptions(1500);
      const wantWords = new Set(want.match(/[a-z0-9]+/g) || []);
      let best = null;
      let bestScore = 1;
      for (const o of options) {
        const words = new Set(normText(o.textContent).match(/[a-z0-9]+/g) || []);
        const shared = [...words].filter((w) => wantWords.has(w) && w.length > 1).length;
        if (shared > bestScore) { bestScore = shared; best = o; }
      }
      if (best) hit = best;
    }

    if (!hit) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return false;
    }

    const label = (hit.textContent || "").replace(/\s+/g, " ").trim();
    clickOption(hit);
    await sleep(200);
    return looksSelected(el, label) ? label : false;
  }

  for (const [id, rawValue] of Object.entries(values || {})) {
    const value = String(rawValue ?? "");
    const el = document.querySelector(`[data-co-field="${CSS.escape(id)}"]`);
    if (!el) {
      unfilled.push({ id, reason: "field no longer on the page (re-analyze)" });
      continue;
    }

    if (el.getAttribute("role") === "combobox") {
      const picked = await fillCombobox(el, value);
      if (picked) filled.push(id);
      else unfilled.push({ id, reason: "combobox — no option accepted the value; choose it by hand" });
      continue;
    }

    const itype = (el.type || "").toLowerCase();

    if (itype === "radio") {
      // Radio groups carry one id shared by every option; match the option text.
      const options = Array.from(document.querySelectorAll(`[data-co-field="${CSS.escape(id)}"][type=radio]`));
      const want = value.trim().toLowerCase();
      const hit = options.find((r) => (r.getAttribute("data-co-option") || "").trim().toLowerCase() === want);
      if (!hit) {
        unfilled.push({ id, reason: `no option matches "${value}"` });
        continue;
      }
      hit.checked = true;
      notify(hit);
      filled.push(id);
      continue;
    }

    if (itype === "checkbox") {
      const want = /^(yes|true|1|sí|si)$/i.test(value.trim());
      if (el.checked !== want) {
        el.click();
      }
      filled.push(id);
      continue;
    }

    if (el.tagName === "SELECT") {
      const want = value.trim().toLowerCase();
      const opt = Array.from(el.options).find((o) => (o.textContent || "").trim().toLowerCase() === want);
      if (!opt) {
        unfilled.push({ id, reason: `no option matches "${value}"` });
        continue;
      }
      el.value = opt.value;
      notify(el);
      filled.push(id);
      continue;
    }

    if (itype === "file") {
      // A file input cannot be populated from script without a real user gesture
      // and a file the page never sees. Leave it to the human — and say so.
      unfilled.push({ id, reason: "file upload — attach the CV by hand" });
      continue;
    }

    // Free text, textarea, email, tel, url, number, date (yyyy-mm-dd for date).
    setNativeValue(el, value);
    notify(el);
    filled.push(id);
  }

  return { filled, unfilled };
}
