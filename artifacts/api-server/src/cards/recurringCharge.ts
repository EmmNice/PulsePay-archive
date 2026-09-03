/**
 * Deciding whether a card charge is a recurring subscription.
 *
 * ## Why this is inferred at all
 *
 * Swerv does not send a `recurring` boolean. What it sends is `data.category` — a string
 * that carries values like `"subscription"` — and that value was being **flattened into
 * free text**: `descriptionParts` glued it onto the merchant name to produce
 * `"NETFLIX.COM (subscription)"` and stored nothing else. So the one signal the provider
 * gives about recurrence existed only inside a display string, where no query could reach
 * it. Answering "what am I paying monthly?" meant a `LIKE '%(subscription)%'` over
 * descriptions.
 *
 * ## Why three signals and not one
 *
 * Each covers a case the others miss, and they are checked strongest-first:
 *
 *   1. **The provider's own category.** Authoritative when present, absent often.
 *   2. **The MCC.** An ISO merchant category code. 5968 is literally "continuity /
 *      subscription merchant" and 4899 is cable and pay-TV — these are recurring by
 *      definition, regardless of what the descriptor says.
 *   3. **The merchant.** Netflix and Spotify are subscriptions whatever category or MCC
 *      arrives, and for some acquirers neither of the first two is populated.
 *
 * ## Why a reason is returned with the verdict
 *
 * A boolean alone is unauditable. When a customer asks why a charge is listed as a
 * subscription — or is not — support needs to know which signal fired, and a `reason` on the
 * row answers that without re-deriving it against rules that may since have changed.
 *
 * ## The direction this errs in
 *
 * Toward NOT recurring. A one-off purchase mislabelled as a subscription invites a customer
 * to look for a way to cancel something that was never recurring, which is a worse
 * experience than a genuine subscription simply not being listed yet — that one corrects
 * itself on the next charge, once a second sighting exists.
 */

/** Why a charge was judged recurring. Stored so the verdict is auditable. */
export type RecurringReason = "provider_category" | "mcc" | "known_merchant";

export interface RecurringVerdict {
  isRecurring: boolean;
  reason: RecurringReason | null;
}

const NOT_RECURRING: RecurringVerdict = { isRecurring: false, reason: null };

/**
 * Provider category values that mean "this repeats".
 *
 * Matched as substrings of a normalised value, because acquirers send
 * `"subscription"`, `"SUBSCRIPTION"`, `"recurring_payment"` and `"Recurring Bill"` for the
 * same thing.
 */
const RECURRING_CATEGORY_TERMS = ["subscription", "recurring", "standing", "instalment", "installment"];

/**
 * MCCs that are recurring by definition.
 *
 * Deliberately narrow. The digital-goods codes (5815–5818) are NOT here: they cover
 * one-off film rentals, in-app purchases and single game sales as well as subscriptions, so
 * including them would mark every ad-hoc app purchase as a monthly commitment — exactly the
 * false positive this module is meant to avoid.
 */
const RECURRING_MCCS = new Set([
  "4899", // Cable, satellite and other pay television/radio
  "5968", // Direct marketing — continuity / subscription merchant
  "6300", // Insurance sales and premiums
  "7273", // Dating services (near-universally subscription)
  "8661", // Religious organisations (recurring giving)
]);

/**
 * Merchants known to bill on a cycle, keyed on the normalised merchant key.
 *
 * Matched as a prefix so `netflix` catches `netflixcom` and `netflixnigeria`, which is how
 * the same merchant arrives through different acquirers. Kept short on purpose: this list
 * is a convenience for the biggest names, not an attempt to enumerate the internet — the
 * first two signals are what generalise.
 */
const RECURRING_MERCHANT_PREFIXES = [
  "netflix",
  "spotify",
  "applemusic",
  "apple",
  "itunes",
  "googleplay",
  "google",
  "youtube",
  "amazonprime",
  "primevideo",
  "disney",
  "showmax",
  "dstv",
  "gotv",
  "microsoft",
  "office365",
  "adobe",
  "canva",
  "notion",
  "openai",
  "chatgpt",
  "anthropic",
  "claude",
  "linkedin",
  "dropbox",
  "icloud",
  "audiomack",
  "boomplay",
];

const normalise = (s: string | null | undefined) =>
  String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Whether a card charge looks like a subscription.
 *
 * Total: every argument is optional and a call with nothing populated returns
 * `{ isRecurring: false, reason: null }` rather than throwing. The webhook path must never
 * fail to record a customer's money moving because a classification could not be made.
 */
export function classifyRecurring(input: {
  /** Swerv's `data.category`, verbatim. */
  providerCategory?: string | null;
  /** The acquirer's merchant category code. */
  mcc?: string | null;
  /** The normalised merchant key from `parseMerchantDescriptor`. */
  merchantKey?: string | null;
}): RecurringVerdict {
  // 1. The provider said so. Strongest signal — it is the only one that is a statement
  //    about THIS charge rather than about the merchant in general.
  const category = normalise(input.providerCategory);
  if (category && RECURRING_CATEGORY_TERMS.some((term) => category.includes(term))) {
    return { isRecurring: true, reason: "provider_category" };
  }

  // 2. The merchant category code. A property of the merchant, and unambiguous for the
  //    codes listed.
  const mcc = String(input.mcc ?? "").trim();
  if (mcc && RECURRING_MCCS.has(mcc)) {
    return { isRecurring: true, reason: "mcc" };
  }

  // 3. The merchant itself, for acquirers that populate neither of the above.
  const key = normalise(input.merchantKey);
  if (key && RECURRING_MERCHANT_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { isRecurring: true, reason: "known_merchant" };
  }

  return NOT_RECURRING;
}
