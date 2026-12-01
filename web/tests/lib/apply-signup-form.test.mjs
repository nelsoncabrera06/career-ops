// The queue prepared a newsletter subscription and called it an application.
//
// cryptocurrencyjobs.co's posting page carries a Substack capture box
// (`form action="https://cryptocurrencyjobs.substack.com/api/v1/import/form/"`,
// one `type=email` input labelled "Enter your email"). The extractor read it,
// `looksLikeApplicationForm` returned true on `hasEmail` alone, and `/auto`
// stored `{"Subscribe":"user@…"}` as the prepared payload of queue entry
// q-86d400c1. Nothing was sent — but the entry claimed a payload it did not
// have, and the real application (bitdeer.breezy.hr/p/…/apply) was never seen.
//
// The decision now lives in src/lib/apply/signup.mjs so it can be asserted here
// without a browser. The risk this file guards is NOT the false negative (an
// unfilled field is visible) but the false POSITIVE: dropping the email input
// of a real application empties the payload silently.
//
// Run: node --test web/tests/lib/apply-signup-form.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import { isSignupControl, applicationControls, NEWSLETTER_ACTION_HOSTS } from "../../src/lib/apply/signup.mjs";

test("the exact Bitdeer/cryptocurrencyjobs control is a signup", () => {
  assert.equal(
    isSignupControl({
      type: "email",
      label: "Enter your email",
      host: "https://cryptocurrencyjobs.substack.com/api/v1/import/form/",
      attrs: 'id="signup-form" action="https://cryptocurrencyjobs.substack.com/api/v1/import/form/"',
      formControlCount: 1,
    }),
    true,
  );
});

test("a known ESP host is enough on its own", () => {
  for (const base of NEWSLETTER_ACTION_HOSTS) {
    // The control itself looks like a normal applicant email; the ACTION host
    // is what disqualifies it.
    assert.equal(
      isSignupControl({ type: "email", label: "Email", host: `https://forms.${base}/x`, formControlCount: 4 }),
      true,
      `expected ${base} to be recognised as a newsletter host`,
    );
  }
});

test("a real application email survives", () => {
  // Breezy's apply form (bitdeer.breezy.hr/p/…/apply), read from the live page:
  // Full Name | Email Address | Phone Number | cLocation | cSummary | …
  assert.equal(
    isSignupControl({
      type: "email",
      label: "Email Address",
      host: "https://bitdeer.breezy.hr/p/c1274faaf4fd/apply",
      attrs: 'id="apply-form" class="application-form"',
      formControlCount: 8,
    }),
    false,
  );
});

test('"Email Address" is never treated as a subscribe label', () => {
  // Even alone: this is the label ATSs use for the applicant's own email.
  assert.equal(isSignupControl({ type: "email", label: "Email Address", formControlCount: 1 }), false);
});

test("a lone subscription-labelled control with no form is a signup", () => {
  assert.equal(isSignupControl({ type: "email", label: "Subscribe", formControlCount: 1 }), true);
  assert.equal(isSignupControl({ type: "text", label: "Get job alerts", formControlCount: 1 }), true);
  assert.equal(isSignupControl({ type: "email", label: "Suscribite al boletín", formControlCount: 1 }), false, "not in SIGNUP_FIELD_RX — attrs/form identity must say so");
});

test("a signup-labelled field inside a real form is NOT dropped", () => {
  // The count guard: an application may ask "Newsletter? [email]" as one of many
  // questions. Dropping it would leave a required field empty.
  assert.equal(isSignupControl({ type: "email", label: "Newsletter", formControlCount: 6 }), false);
});

test("form identity is locale-safe", () => {
  assert.equal(isSignupControl({ type: "email", label: "Tu correo", attrs: 'class="newsletter-form"', formControlCount: 2 }), true);
  assert.equal(isSignupControl({ type: "email", label: "Tu correo", attrs: 'id="form-suscripcion"', formControlCount: 2 }), true);
  assert.equal(isSignupControl({ type: "email", label: "Tu correo", attrs: 'class="job-alerts"' , formControlCount: 2 }), true);
});

test("applicationControls keeps order and only drops signups", () => {
  const controls = [
    { type: "text", label: "Full Name", formControlCount: 3 },
    { type: "email", label: "Enter your email", host: "https://x.substack.com/", formControlCount: 1 },
    { type: "email", label: "Email Address", formControlCount: 3 },
  ];
  assert.deepEqual(
    applicationControls(controls).map((c) => c.label),
    ["Full Name", "Email Address"],
  );
});

test("garbage in does not throw", () => {
  assert.equal(isSignupControl(undefined), false);
  assert.equal(isSignupControl({}), false);
  assert.deepEqual(applicationControls(null), []);
  assert.deepEqual(applicationControls("nope"), []);
});
