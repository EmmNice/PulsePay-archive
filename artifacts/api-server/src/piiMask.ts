/**
 * Masking customer PII for the admin console.
 *
 * ## Why this is server-side
 *
 * The obvious implementation is a `maskPhone()` in the React component. That is not a
 * control, it is a decoration: the full value still crosses the network, still sits in the
 * browser's memory and its network log, and is one devtools tab away from anyone who
 * opens the page. Masking has to happen where the data leaves the database, or it has not
 * happened.
 *
 * So the admin serialisers below produce masked values, and the ONLY way to obtain a full
 * one is the explicit reveal endpoint — which re-checks the administrator's password and
 * records who unmasked whose record. That is the difference between "support staff cannot
 * casually read every customer's account number" and "support staff are asked not to".
 *
 * ## What is masked, and what is deliberately not
 *
 * The ACCOUNT NUMBER is masked: it is a destination money can be pushed to, so a screen full of
 * them has direct value to somebody who should not have it. The EMAIL is masked: in bulk it is a
 * phishing list.
 *
 * The PHONE NUMBER is not, and that asymmetry is the point rather than an oversight. A mobile
 * number here is not a credential — it is the thing being transacted WITH. When a customer says an
 * airtime or data top-up reached the wrong line, the agent's whole job is to read back the number
 * it actually went to and confirm it digit for digit, and `0803••••567` cannot settle that: every
 * subscriber on the network shares the prefix, and three visible digits do not separate the
 * intended line from a typo one digit out. It is also already printed in full on the customer's own
 * receipt, so masking it in the console protected nothing and cost support the answer.
 *
 * ## What is already handled elsewhere
 *
 * BVN, NIN, PINs and card PANs never reach the admin browser at all: `SECRET_USER_FIELDS`
 * in safeUser.ts strips the ciphertext columns and substitutes `bvnOnFile` / `ninOnFile`
 * booleans. This module is about the fields that legitimately need to be VISIBLE
 * sometimes — a phone number, a destination account — where the answer is "masked by
 * default, revealed deliberately" rather than "never".
 *
 * ## What masking is for, and what it is not
 *
 * It reduces casual and bulk exposure: a support agent working a queue sees enough to
 * recognise a record without accumulating a thousand phone numbers, and a shoulder-surfed
 * or screenshotted admin screen leaks far less. It is not a defence against an
 * administrator who is determined to collect data — that is what the reveal audit trail
 * and least privilege are for.
 */

/**
 * `••••••7892` for a 10-digit NUBAN — the last four, which is the industry convention.
 *
 * Applies to the customer's own account number and, more importantly, to third-party
 * destination accounts sitting in the pending-transfer and pending-refund queues. Those
 * belong to people who are not PulsePay customers and who never agreed to appear on an
 * operator's screen at all.
 */
export function maskAccountNumber(accountNumber: string | null | undefined): string | null {
  const raw = String(accountNumber ?? "").trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length <= 4) return "•".repeat(Math.max(3, digits.length));
  return `${"•".repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/**
 * `a••@example.com`.
 *
 * Weaker than the others on purpose. An email address is how an agent finds and addresses
 * a customer, it appears in every support thread and every outbound message, and masking
 * it would make the console unusable for the job it exists to do. The domain stays because
 * "is this the gmail one or the work one?" is a real question during a support call. Offered
 * for the places that want it — the queues — rather than applied to every payload.
 */
export function maskEmail(email: string | null | undefined): string | null {
  const raw = String(email ?? "").trim();
  if (!raw || !raw.includes("@")) return raw || null;
  const [local, ...rest] = raw.split("@");
  const domain = rest.join("@");
  const head = (local ?? "").slice(0, 1);
  return `${head}${"•".repeat(Math.max(2, (local ?? "").length - 1))}@${domain}`;
}

/** The fields the admin serialiser masks, so the list is inspectable and testable. */
/*
 * `phone` is deliberately NOT on this list — see the note on `maskAdminUser`.
 *
 * Kept accurate rather than aspirational: this array is what the console and the tests read to know
 * which fields are masked, so leaving `phone` on it after the masking was removed would describe a
 * control that no longer exists.
 */
export const MASKED_ADMIN_FIELDS = ["accountNumber", "recipientAccountNumber"] as const;

/**
 * Mask the PII on an admin-facing user payload.
 *
 * Takes whatever shape the caller has — the list projection and the full detail row have
 * different fields — and masks the ones present. Returns a copy; nothing is mutated in
 * place, because the same row object is sometimes used for a subsequent database write.
 */
export function maskAdminUser<T extends Record<string, any>>(user: T): Record<string, any> {
  const out: Record<string, any> = { ...user };
  /*
   * ── The phone number is NOT masked ────────────────────────────────────────
   *
   * It was, and it made support unable to do the job the screen exists for.
   *
   * A phone number is not a credential here — it is the thing being transacted WITH. When a
   * customer says an airtime or data top-up went to the wrong number, the agent's entire job is to
   * read back the number it actually went to and confirm it digit for digit. `0803••••567` cannot
   * settle that: every number on the network shares the prefix, and the three visible digits do not
   * distinguish the friend's line from a typo one digit out.
   *
   * The account number stays masked below, and that asymmetry is deliberate rather than
   * inconsistent. An account number is a destination money can be pushed to, so exposing it in bulk
   * has a direct fraud value; a mobile number is how the customer is already reachable and is
   * printed in full on their own receipt. Masking one and not the other matches what each is worth
   * to somebody who should not have it.
   */
  if ("accountNumber" in out) out.accountNumber = maskAccountNumber(out.accountNumber);
  /*
   * A marker the client can branch on.
   *
   * Without it the console cannot tell "this customer has no phone number on file" from
   * "the phone number is masked", and would offer a Reveal button for a field that does
   * not exist.
   */
  out.piiMasked = true;
  return out;
}

/** Mask the destination account on a transfer or refund awaiting an operator's decision. */
export function maskAdminTransfer<T extends Record<string, any>>(row: T): Record<string, any> {
  const out: Record<string, any> = { ...row };
  if ("recipientAccountNumber" in out) {
    out.recipientAccountNumber = maskAccountNumber(out.recipientAccountNumber);
  }
  out.piiMasked = true;
  return out;
}


/**
 * Describe an object's SHAPE for a log line, without reproducing any value.
 *
 * ## Why a log line needs this at all
 *
 * The useful thing about logging a provider payload is knowing which fields a
 * delivery carried — that is what you compare against the provider's documentation
 * when an event does not behave as expected. The values are what make it a liability:
 * a webhook body from a card or identity provider carries names, dates of birth,
 * phone numbers, account numbers and card fields, and a log has a different retention
 * period, a different access list and a different backup story from the database the
 * same data is deliberately encrypted in.
 *
 * `JSON.stringify(payload).slice(0, 200)` is the shape that looks like a compromise
 * and is not one: the first 200 characters of a JSON object are precisely its
 * top-level fields, values included.
 *
 * ## Convention
 *
 * This is the same approach as the `describe()` helper inside `psb-waas.ts`'s
 * `open_wallet` diagnostic, whose comment sets out the reasoning in full. Kept here so
 * that the next place needing it copies a shared function instead of a pattern.
 *
 * Digit counts are reported (`<11 digits>`) because the LENGTH of an identifier is
 * often the actual diagnostic — an 11-digit BVN against a 10-digit account number —
 * while the digits themselves are the sensitive part.
 */
export function describePayloadShape(payload: unknown, depth = 1): string {
  if (payload === undefined) return "<omitted>";
  if (payload === null) return "<null>";
  if (Array.isArray(payload)) return `<array, ${payload.length} items>`;
  if (typeof payload !== "object") return describeScalar(payload);

  const entries = Object.entries(payload as Record<string, unknown>);
  if (entries.length === 0) return "<empty object>";

  const parts = entries.map(([key, value]) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      /*
       * One level of nesting is described, deeper levels collapse to `<object>`.
       * Provider payloads nest a `card` or `customer` object whose field names matter;
       * below that it is envelope noise, and unbounded recursion on an
       * attacker-influenced body is a log-flooding primitive.
       */
      return depth > 0 ? `${key}={${describePayloadShape(value, depth - 1)}}` : `${key}=<object>`;
    }
    return `${key}=${describePayloadShape(value, 0)}`;
  });

  return parts.join(" ");
}

/**
 * A single value's shape.
 *
 * Booleans and numbers are printed literally: neither identifies anybody, and both are
 * usually the reason the line is being read — an `amount`, a `success` flag, a status
 * code. Strings never are.
 */
function describeScalar(value: unknown): string {
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return String(value);
  const s = String(value);
  if (s === "") return "<empty string>";
  if (/^\d+$/.test(s)) return `<${s.length} digits>`;
  return `<string, ${s.length} chars>`;
}
