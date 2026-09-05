/**
 * The device model a handset reports about itself, and the rules for trusting it.
 *
 * ## The decision this implements, and the objection it had to answer
 *
 * `describeSessionDevice` in security.ts derives a session's label from the
 * `X-Pulse-Client` header, taking ONLY the platform — never a free-text model name — and
 * its docblock says why: "This string is displayed back to the customer, and a
 * client-supplied label would let a stolen session name itself 'iPhone 15 Pro' to blend
 * into the list."
 *
 * That objection is correct and this module does not dismiss it. But the cost of the
 * refusal turned out to be worse than the risk: every handset a customer owns renders as
 * the identical string "PulsePay app on Android", on the one screen whose entire purpose
 * is "sign out anything you do not recognise". A customer with two Android phones cannot
 * tell which row is which, so the feature cannot be used for the thing it exists for —
 * and a security control nobody can act on is not a control.
 *
 * So the model is accepted, under four constraints that between them keep the original
 * objection answered:
 *
 *   1. **Sanitised, here, on the server.** The client sanitises too, but that is a
 *      courtesy — this is the copy that decides what gets stored. In particular the
 *      separator the UI uses to join model and platform is stripped, so a model cannot
 *      render itself as two facts one of which the server never said.
 *   2. **Never replaces the platform label.** `device_info` is still derived by the
 *      server and is still shown. The model is an ADDITIONAL column, so a spoofed model
 *      cannot misrepresent what kind of session it is.
 *   3. **Pinned once, at session creation.** Written by the three login paths that insert
 *      into `active_sessions` and by nothing else. This is the same reasoning
 *      `inactivityCheck` applies to `clientKind` — a value read from a header on every
 *      request is a value the holder can change later, so it is stamped by the real
 *      client's first act and is thereafter a property of the session.
 *   4. **Length-capped**, so a label cannot push the row layout around or hide its own
 *      tail behind an ellipsis.
 *
 * The residual risk is honest and worth stating: a stolen session on an attacker's phone
 * will report that phone's real model, and a determined attacker can send whatever model
 * string they like. What they cannot do is make their session indistinguishable from the
 * customer's own — the customer's current session is marked "This device" from the
 * session id, not from any of this, and the platform half is still server-derived.
 *
 * ## Keeping the two implementations in step
 *
 * `sanitiseDeviceModel` in the mobile app's lib/securityLogic.ts applies the same rule so
 * the app can render a model it has not round-tripped yet. Two copies of a validation
 * rule drift, so `device-model.test.ts` reads both files and fails if the character class
 * or the length cap stop matching.
 */

/** The longest model string we will store. Mirrors MAX_DEVICE_MODEL_LENGTH in the app. */
export const MAX_DEVICE_MODEL_LENGTH = 32;

/**
 * Everything a real model string needs and nothing that could imitate the UI.
 *
 * Letters, digits, spaces, hyphens, plus and full stops — enough for "Pixel 8 Pro",
 * "iPhone 15 Pro Max", "SM-A546E", "Redmi Note 12". Deliberately NOT the middle dot the
 * session row uses to join model and platform, and not angle brackets, quotes or
 * newlines.
 */
const ALLOWED_MODEL_CHARACTERS = /[^A-Za-z0-9 \-+.]/g;

/**
 * Reduce a claimed device model to something safe to store and display, or null.
 *
 * Null means "store no model", not "store an empty string". A row whose model is `''`
 * would render a session with no label at all, which is worse than the generic platform
 * label it was meant to improve on.
 */
export function sanitiseDeviceModel(claimed: unknown): string | null {
  if (typeof claimed !== "string") return null;
  const cleaned = claimed
    .replace(ALLOWED_MODEL_CHARACTERS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DEVICE_MODEL_LENGTH)
    // Trimmed again: slicing mid-gap otherwise leaves a dangling space.
    .trim();
  return cleaned || null;
}

/**
 * The model this request claims, sanitised, or null.
 *
 * Read from `X-Device-Model`, which the app sends alongside the `X-Device-Id` and
 * `X-Pulse-Client` headers it already sends on every request. A browser sends none, so
 * web sessions are unaffected and keep the user-agent-derived label they already had —
 * which is already specific ("Chrome on Windows"), because a browser's user-agent
 * actually says what it is.
 */
export function deviceModelFromHeaders(headers: Record<string, unknown>): string | null {
  const raw = headers["x-device-model"];
  return sanitiseDeviceModel(Array.isArray(raw) ? raw[0] : raw);
}
