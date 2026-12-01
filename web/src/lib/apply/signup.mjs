/**
 * signup.mjs — is this a newsletter/alert capture form rather than a job
 * application?
 *
 * Why this exists: aggregators (cryptocurrencyjobs.co, and every board with a
 * Substack/Kit capture box) put a single email input on the posting page. The
 * extractor read it, `looksLikeApplicationForm` saw `type=email` and called it
 * an application — so `/auto` "prepared" a subscription to the newsletter and
 * marked the queue entry ready to send. Nothing was ever submitted, but the
 * entry claimed a payload it did not have.
 *
 * The decision needs one DOM fact (the enclosing form's action/attributes) and
 * one field fact (its label). Keeping the decision here — plain .mjs, no
 * Playwright — is what lets `node --test` assert it. `session.ts` gathers the
 * facts in-page and asks this module what they mean.
 *
 * Deliberately conservative: a real application form whose only question is an
 * email address must survive. Only a capture box we can NAME as such is
 * dropped (a known newsletter provider in the form's action, a signup-ish form
 * identity, or a lone control labelled as a subscription).
 */

/** Newsletter/ESP endpoints: a form posting to one of these is not an
 *  application, whatever its inputs look like. Matched against the form's
 *  action HOSTNAME (suffix match, so `x.substack.com` counts). */
export const NEWSLETTER_ACTION_HOSTS = [
  "substack.com",
  "mailchimp.com",
  "list-manage.com",
  "convertkit.com",
  "kit.com",
  "beehiiv.com",
  "mailerlite.com",
  "brevo.com",
  "sendinblue.com",
  "hsforms.com",
  "hsforms.net",
  "hubspot.com",
  "buttondown.email",
  "mailgun.org",
  "createsend.com",
  "campaign-archive.com",
  "klaviyo.com",
  "customer.io",
  "aweber.com",
  "activehosted.com",
];

/** The form's own identity (id, class list, action path). Locale-safe: includes
 *  the Spanish forms used by LATAM/Spain boards. */
export const SIGNUP_FORM_RX = /newsletter|subscribe|subscription|mailing[-_ ]?list|sign[-_ ]?up|opt[-_ ]?in|suscri[bp]|bolet[ií]n|job[-_ ]?alerts?/i;

/** A control labelled like a capture box. "email address" is NOT here on
 *  purpose: that is what Breezy/Greenhouse/Lever call the real applicant email,
 *  and dropping it would empty a legitimate form. */
export const SIGNUP_FIELD_RX = /^(enter your e-?mail|your e-?mail|subscribe( now)?|newsletter|sign ?up|get (job )?alerts?|suscr[ií]b\w*|recib[ií] alertas?)$/i;

/** Max characters of a form's identity we bother joining. */
const ATTRS_LIMIT = 400;

const hostOf = (action) => {
  const raw = String(action ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(raw, "https://placeholder.invalid").hostname.toLowerCase();
  } catch {
    return "";
  }
};

const hostMatches = (host, base) => host === base || host.endsWith(`.${base}`);

/**
 * One control, as much as the decision needs. `host`/`attrs`/`formControlCount`
 * describe the ENCLOSING form; when the control has no <form> (some SPAs), the
 * caller passes an empty host and `formControlCount: 1`.
 *
 * @param {{ type?: string, label?: string, host?: string, attrs?: string, formControlCount?: number }} control
 * @returns {boolean} true when this control belongs to a capture form, not an application
 */
export function isSignupControl(control) {
  const type = String(control?.type ?? "").toLowerCase();
  const label = String(control?.label ?? "").replace(/\s+/g, " ").trim();
  const host = hostOf(control?.host);
  const attrs = String(control?.attrs ?? "").slice(0, ATTRS_LIMIT);
  const count = Number(control?.formControlCount ?? 1);

  // 1. The form posts to a newsletter provider. Precise: no application form
  //    does this.
  if (host && NEWSLETTER_ACTION_HOSTS.some((base) => hostMatches(host, base))) return true;

  // 2. The form names itself as a capture box.
  if (attrs && SIGNUP_FORM_RX.test(attrs)) return true;

  // 3. A lone, email-ish control labelled as a subscription. `formControlCount`
  //    keeps a labelled email inside a real form (Breezy's "Email Address" among
  //    name/phone/CV) untouched even if someone labels it "Newsletter".
  if (count <= 1 && (type === "email" || type === "text") && SIGNUP_FIELD_RX.test(label)) return true;

  return false;
}

/**
 * Filter a list of extracted controls down to the ones that are part of an
 * application. Same contract as `isSignupControl`, applied in bulk.
 *
 * @param {Array<{ type?: string, label?: string, host?: string, attrs?: string, formControlCount?: number }>} controls
 * @returns {Array<{ type?: string, label?: string, host?: string, attrs?: string, formControlCount?: number }>}
 */
export function applicationControls(controls) {
  return (Array.isArray(controls) ? controls : []).filter((c) => !isSignupControl(c));
}
