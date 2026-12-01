/**
 * answer-sensitivity.mjs — who decides that an answer needs a human tick?
 *
 * The MODEL does not. On the Bitdeer form (Breezy, 2026-12-01) the location
 * select's only options were "San Jose, CA" and "Austin, TX", the candidate
 * lives in Buenos Aires, and the planner returned "San Jose, CA" with
 * `needs_confirmation: false` — a fact the user never stated, wearing the same
 * badge as his own name and email. The queue would have shown it as approved.
 *
 * The bank already classifies questions (work authorization, compensation, EEO)
 * and keeps sensitive answers pre-filled but always reviewable. This module
 * extends that policy to the answers the PLANNER drafted: a location choice, a
 * relocation willingness, or anything the bank calls sensitive arrives as
 * `needs_confirmation: true`, regardless of what the model claimed.
 *
 * It applies only to planner-drafted answers. A banked answer (`from_bank`) or
 * a profile/slot projection (`from_slot`) is the user's own fact — his city is
 * not a decision, and flagging it would train the reader to ignore the badge.
 */

import { classifyQuestion } from "./answers-bank.mjs";

/** Choices a model must never make for the candidate: where he would live or
 *  work. Kept here rather than inside the bank's classifier because the bank's
 *  "location" category also covers safe facts (city, timezone) that the profile
 *  and slots supply. */
export const LOCATION_DECISION_RX =
  /relocat|willing to (move|travel)|which (location|office)|preferred (location|office)|office (location|based)|where (are you|would you)|work (from|location)|onsite|on-site/i;

/**
 * @param {string} label
 * @returns {boolean} true when a planner-drafted answer to this question must be reviewed
 */
export function reviewRequired(label) {
  const text = String(label ?? "");
  const cls = classifyQuestion(text);
  return Boolean(cls.sensitive) || cls.category === "location" || LOCATION_DECISION_RX.test(text);
}

/**
 * Mark planner-drafted answers to decision questions for review, in place.
 *
 * @param {Array<{ id: string, label?: string }>} fields the planner drafted
 * @param {Record<string, { needs_confirmation?: boolean, from_bank?: boolean, from_slot?: string }>} answers
 * @returns {number} how many answers were newly marked
 */
export function markUnconfirmedDecisions(fields, answers) {
  let marked = 0;
  for (const f of Array.isArray(fields) ? fields : []) {
    const a = answers?.[f?.id];
    if (!a) continue;
    if (a.from_bank || a.from_slot) continue; // the user's own fact, not a model guess
    if (a.needs_confirmation === true) continue;
    if (!reviewRequired(f.label || "")) continue;
    a.needs_confirmation = true;
    marked += 1;
  }
  return marked;
}
