export type RecurringReason = "provider_category" | "mcc" | "known_merchant";

export interface RecurringVerdict {
  isRecurring: boolean;
  reason: RecurringReason | null;
}

const NOT_RECURRING: RecurringVerdict = { isRecurring: false, reason: null };

const RECURRING_CATEGORY_TERMS = ["subscription", "recurring", "standing", "instalment", "installment"];

const RECURRING_MCCS = new Set([
  "4899",
  "5968",
  "6300",
  "7273",
  "8661",
]);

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

export function classifyRecurring(input: {
  providerCategory?: string | null;
  mcc?: string | null;
  merchantKey?: string | null;
}): RecurringVerdict {
  const category = normalise(input.providerCategory);
  if (category && RECURRING_CATEGORY_TERMS.some((term) => category.includes(term))) {
    return { isRecurring: true, reason: "provider_category" };
  }

  const mcc = String(input.mcc ?? "").trim();
  if (mcc && RECURRING_MCCS.has(mcc)) {
    return { isRecurring: true, reason: "mcc" };
  }

  const key = normalise(input.merchantKey);
  if (key && RECURRING_MERCHANT_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { isRecurring: true, reason: "known_merchant" };
  }

  return NOT_RECURRING;
}
