/**
 * answer-prompt.mjs - build the planner's pre-fill instruction from a form.
 *
 * Plain .mjs with no imports, for the same reason extract-json-object.mjs is:
 * the prompt is the part of apply/prefill that decides what the model is
 * allowed to answer, and it was unreachable by a test while it lived inline in
 * the route. The sensitive-field carve-out on the fourth bullet is the line that
 * matters - it is what keeps legal, visa, work-authorization, salary and
 * demographic questions from being auto-filled - and nothing pinned it.
 *
 * Moved verbatim from api/apply/prefill/route.ts. The wording, the
 * tab-separated field list and the arrows are the prompt the planner has been
 * receiving all along; this is a relocation, not a rewrite.
 */

/**
 * One form control, as much of it as the prompt needs. Structurally satisfied by
 * ApplyField, without importing it: extract.ts pulls in playwright-core, and a
 * module that does cannot be loaded by `node --test`.
 *
 * @typedef {Object} PromptField
 * @property {string} id
 * @property {string} type
 * @property {string} label
 * @property {boolean} [required]
 * @property {string[]} [options]
 */

/**
 * @param {{title: string, fields: PromptField[], memory?: string}} opts
 * @returns {string}
 */
export function buildAnswerPrompt({ title, fields, memory = "" }) {
  const fieldsList = fields
    .map((f) => `${f.id}\t${f.type}${f.required ? "*" : ""}\t${f.label}${f.options ? `\t[options: ${f.options.join(" | ")}]` : ""}`)
    .join("\n");
  return `You are pre-filling a job application for the user (company/role: ${title}). Read cv.md and config/profile.yml; if a matching report for this company exists in reports/, read it too; if voice-dna.md exists, apply its writing rules — especially any application-answer section (recruiters skim, short is respectful). Ground EVERY answer in the REAL candidate — never invent facts.${memory ? `\n\nDurable notes about the user:\n${memory}` : ""}

FIELDS (id ⇥ type ⇥ label ⇥ options):
${fieldsList}

For each field give the best answer:
- identity/contact (name, email, phone, github, linkedin, location) → from profile/cv.
- free-text (Why us?, cover-letter, "most impactful thing you've built", etc.) → a concise, honest, concrete answer in the candidate's own voice (no buzzwords, active voice, real metrics only). This is a DRAFTING task: always write it, and never leave it empty out of caution — the candidate edits and approves every answer before it reaches the form. Keep each under ~120 words.
- select/radio → choose the best-matching option using the EXACT option text from the list.
- language → answer in the language the question is written in (an English question gets an English answer). The profile's language.output setting governs the agent's own reports and notes, NOT the text typed into an application form.

needs_confirmation — the carve-out, and its limit:
- NEVER fill legal / visa / work-authorization / salary / demographic / sensitive fields → set needs_confirmation:true and value:"" . The candidate answers those, always.
- A field with NO usable label, or a label duplicated from another field (the extractor saw no question for it): value:"" and needs_confirmation:true — NEVER guess which question a box is. A blank the candidate completes by hand beats a confident answer to the wrong question.
- If the same label appears on multiple fields, answer only the FIRST; the rest get value:"" and needs_confirmation:true (the same fact asked twice is the candidate's call to repeat, and a widget split into parts needs the parts, not the whole).
- Every OTHER field must get a draft. An empty value there is not caution, it is a blank field the candidate has to write from scratch — which is the whole job you were asked to do.

Output ONLY a compact JSON object mapping each field id → {"value": "...", "needs_confirmation": boolean}. No prose, no markdown, no code fence.`;
}
