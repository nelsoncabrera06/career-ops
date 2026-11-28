// web/src/lib/auto/send-match.mjs — map an APPROVED payload onto a FRESH form.
//
// The queue entry stores the payload exactly as the user approved it, keyed by
// the field ids of the PREPARE-time extraction. The send step re-opens the
// form (sessions are long gone) and gets a FRESH extraction with its own ids.
// Re-drafting is not an option here: what gets sent must be what was approved,
// so the mapping is deterministic and identity-based —
//
//   1. the form's own field identity (native name, then native id) — the
//      stable keys the extraction carries for exactly this purpose;
//   2. readable labels, when both sides have them (a zero-width-space label
//      never matches — all invisible labels are the same label, and matching
//      them would cross-wire answers between fields);
//   3. position, ONLY when both extractions agree on the field count — the
//      weakest signal, last resort, never across different shapes.
//
// A fresh field with no match stays blank, on purpose: the send route's verify
// gate then refuses to submit a form with required blanks rather than guess.
// A form that changed since the prepare is re-prepared, never auto-sent.
//
// Pure module, no imports, `node --test` with no build step.

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

/** A label that can actually identify a field. Zero-width-only and 1-char
 *  labels read as "no label" — the extractor saw that shape on real forms
 *  (FullStack Connect renders every label as U+200B). */
export function readableLabel(label) {
  const text = String(label ?? "").replace(ZERO_WIDTH_RE, "").trim();
  return text.length >= 2 ? text : null;
}

/**
 * Match stored answers onto fresh fields.
 *
 * @param {Array<{id: string, type?: string, label?: string, required?: boolean, nativeId?: string|null, nativeName?: string|null}>} storedFields
 * @param {Record<string, {value: string, needs_confirmation?: boolean, from_bank?: boolean}>} storedAnswers keyed by stored field id
 * @param {Array<{id: string, type?: string, label?: string, required?: boolean, nativeId?: string|null, nativeName?: string|null}>} freshFields
 * @returns {{answers: Record<string, string>, matched: number, unmatchedRequired: Array<{id: string, label: string}>}}
 *          `answers` is keyed by FRESH field id, carrying only non-empty
 *          approved values. `unmatchedRequired` names the fresh required
 *          fields that got nothing — the send gate's refusal list.
 */
export function matchAnswers(storedFields, storedAnswers, freshFields) {
  const value = (storedId) => {
    const a = storedAnswers?.[storedId];
    const v = String(a?.value ?? "");
    return v.trim() ? v : null;
  };

  const byNativeName = new Map();
  const byNativeId = new Map();
  const byLabel = new Map();
  for (const f of storedFields ?? []) {
    if (f?.nativeName) byNativeName.set(String(f.nativeName), f);
    if (f?.nativeId) byNativeId.set(String(f.nativeId), f);
    const label = readableLabel(f?.label);
    if (label && !byLabel.has(label)) byLabel.set(label, f);
  }

  const positional = (storedFields?.length ?? 0) === (freshFields?.length ?? -1);
  const answers = {};
  let matched = 0;
  const unmatchedRequired = [];

  freshFields?.forEach((fresh, index) => {
    const match =
      (fresh?.nativeName && byNativeName.get(String(fresh.nativeName))) ||
      (fresh?.nativeId && byNativeId.get(String(fresh.nativeId))) ||
      (readableLabel(fresh?.label) && byLabel.get(readableLabel(fresh.label))) ||
      (positional ? storedFields?.[index] : null);
    const v = match ? value(match.id) : null;
    if (v) {
      answers[fresh.id] = v;
      matched += 1;
    } else if (fresh?.required) {
      unmatchedRequired.push({ id: fresh.id, label: readableLabel(fresh.label) ?? fresh.id });
    }
  });

  return { answers, matched, unmatchedRequired };
}
