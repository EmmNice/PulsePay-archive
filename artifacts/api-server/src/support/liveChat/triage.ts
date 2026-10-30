import { findCategory, findIssue, SUPPORT_CATEGORIES } from "../taxonomy.js";
import type { EscalationPriority } from "./store.js";

export const TRIAGE_SCHEMA_VERSION = 1;

export type ReferenceDisposition = "unknown" | "provided" | "unavailable" | "not_applicable";
export type TriageMissingField = "category" | "reference" | "description" | "troubleshooting" | "expected_resolution";

export interface VerifiedKnowledge {
  id: number;
  question: string;
  answer: string;
  category: string | null;
}

export interface TriageState {
  version: 1;
  humanRequested: boolean;
  category: string | null;
  issueType: string | null;
  referenceDisposition: ReferenceDisposition;
  referenceDetails: { reference: string } | null;
  description: string | null;
  expectedResolution: string | null;
  troubleshooting: string[];
  verifiedKnowledge: VerifiedKnowledge[];
  noVerifiedKnowledge: boolean;
  missingFields: TriageMissingField[];
  urgent: boolean;
  priority: EscalationPriority;
  handoverReason: string | null;
}

const CATEGORY_PATTERNS: Array<{ category: string; issueType: string; pattern: RegExp }> = [
  { category: "security", issueType: "unauthorised_transaction", pattern: /\b(?:unauthori[sz]ed|not mine|did(?:\s+not|n't) (?:make|do)|unknown)\b.{0,35}\b(?:transaction|transfer|payment|debit|charge)\b|\b(?:transaction|transfer|payment|debit|charge)\b.{0,35}\b(?:unauthori[sz]ed|not mine|unknown)\b/i },
  { category: "security", issueType: "fraud", pattern: /\b(?:fraud|scam(?:med)?|hack(?:ed)?|compromis(?:e|ed)|account takeover|stolen account)\b/i },
  { category: "card", issueType: "unauthorised_charge", pattern: /\b(?:card charge|charged (?:on|to) (?:my )?card)\b.{0,35}\b(?:not mine|did(?:\s+not|n't) authori[sz]e|unknown)\b/i },
  { category: "security", issueType: "pin_locked", pattern: /\bpin\b.{0,20}\b(?:locked|blocked)\b/i },
  { category: "security", issueType: "password_reset", pattern: /\bpassword\b.{0,20}\b(?:reset|forgot|login)\b/i },
  { category: "transfer", issueType: "money_not_received", pattern: /\b(?:transfer|sent money|recipient)\b.{0,45}\b(?:not received|hasn(?:'|’)t received|didn(?:'|’)t receive)\b/i },
  { category: "transfer", issueType: "transaction_failed", pattern: /\btransfer\b.{0,35}\b(?:failed|declined|debited)\b/i },
  { category: "transfer", issueType: "transaction_reversed", pattern: /\btransfer\b.{0,35}\b(?:reversed|reversal)\b/i },
  { category: "transfer", issueType: "delayed", pattern: /\btransfer\b.{0,35}\b(?:pending|delayed|taking too long)\b/i },
  { category: "payment", issueType: "pending", pattern: /\b(?:airtime|data|electricity|cable|dstv|gotv|recharge|top[- ]?up|purchase|bill)\b.{0,45}\b(?:pending|processing|stuck|delayed|taking too long)\b|\b(?:pending|stuck)\b.{0,30}\b(?:airtime|data|electricity|cable|purchase|recharge)\b/i },
  { category: "payment", issueType: "not_delivered", pattern: /\b(?:airtime|data|electricity|payment)\b.{0,45}\b(?:not delivered|not received|missing)\b/i },
  { category: "payment", issueType: "transaction_failed", pattern: /\bpayment\b.{0,35}\b(?:failed|debited)\b/i },
  { category: "payment", issueType: "token_missing", pattern: /\b(?:electricity|meter)\b.{0,25}\btoken\b.{0,25}\b(?:missing|not received)\b/i },
  { category: "card", issueType: "card_declined", pattern: /\bcard\b.{0,25}\b(?:declined|not working|failed)\b/i },
  { category: "card", issueType: "card_frozen", pattern: /\bcard\b.{0,25}\b(?:frozen|blocked)\b/i },
  { category: "wallet", issueType: "funding_not_credited", pattern: /\b(?:funded|funding|deposit)\b.{0,45}\b(?:not credited|missing|not showing)\b/i },
  { category: "wallet", issueType: "balance_wrong", pattern: /\b(?:wallet|balance)\b.{0,25}\b(?:wrong|incorrect|missing)\b/i },
  { category: "bills", issueType: "duplicate_charge", pattern: /\b(?:bill|subscription)\b.{0,35}\b(?:twice|duplicate|double)\b/i },
  { category: "account", issueType: "account_locked", pattern: /\baccount\b.{0,25}\b(?:locked|suspended|blocked)\b/i },
  { category: "account", issueType: "close_account", pattern: /\b(?:close|delete)\b.{0,20}\baccount\b/i },
  { category: "kyc", issueType: "bvn_failed", pattern: /\bbvn\b.{0,30}\b(?:fail|failed|failing|reject|error)\b/i },
  { category: "kyc", issueType: "nin_failed", pattern: /\bnin\b.{0,30}\b(?:fail|failed|failing|reject|error)\b/i },
  { category: "kyc", issueType: "documents_rejected", pattern: /\b(?:document|kyc|verification)\b.{0,35}\b(?:rejected|failed|failing)\b/i },
];

const CATEGORY_FALLBACKS: Array<{ category: string; pattern: RegExp }> = [
  { category: "security", pattern: /\b(?:security|fraud|hack|compromis|unauthori[sz]ed)\b/i },
  { category: "transfer", pattern: /\b(?:transfer|recipient|beneficiary)\b/i },
  { category: "payment", pattern: /\b(?:airtime|data(?: bundle| purchase| plan)?|electricity|cable|recharge|top[- ]?up|payment)\b/i },
  { category: "card", pattern: /\bcard\b/i },
  { category: "wallet", pattern: /\b(?:wallet|balance|funding|account number)\b/i },
  { category: "bills", pattern: /\b(?:bill|subscription)\b/i },
  { category: "account", pattern: /\b(?:account|profile|login)\b/i },
  { category: "kyc", pattern: /\b(?:kyc|bvn|nin|verification|tier upgrade)\b/i },
  { category: "other", pattern: /\b(?:something else|other issue|general question|feedback|suggestion)\b/i },
];

const HUMAN_REQUEST = /\b(?:speak|talk|chat|connect|transfer|hand(?:\s+)?over|escalate)\s+(?:me\s+)?(?:to|with)?\s*(?:a\s+|an\s+)?(?:human|person|agent|representative|support specialist|customer service)|\b(?:human|live agent|real person|support agent|customer service representative)\b/i;
const URGENT = /\b(?:fraud|scam(?:med)?|hack(?:ed)?|compromis(?:e|ed)|account takeover|unauthori[sz]ed|not mine|stolen account)\b|\bi did(?:\s+not|n't)\s+(?:make|authori[sz]e)\s+(?:(?:this|that|the)\s+)?(?:transaction|transfer|payment|charge|debit)\b/i;
const UNAVAILABLE_REFERENCE = /\b(?:i\s+)?(?:do not|don't|don’t|dont)\s+(?:have|know)\s+(?:it|one|that)\b|\b(?:do not|don't|dont|cannot|can't|cant)\s+(?:have|find|see|access)\s+(?:the\s+)?(?:transaction\s+)?(?:reference|ref)|\b(?:reference|ref)\s+(?:is\s+)?(?:unavailable|missing|unknown|not available)|\bno\s+(?:transaction\s+)?(?:reference|ref)\b/i;
const NOT_APPLICABLE_REFERENCE = /\b(?:reference|ref)\s+(?:is\s+)?(?:not applicable|n\/?a)|\b(?:not applicable|n\/?a)\s+(?:for\s+)?(?:the\s+)?(?:reference|ref)\b/i;
const TROUBLESHOOTING = /\b(?:i\s+)?(?:already\s+)?(?:tried|checked|restarted|updated|waited|retried|contacted|followed|confirmed|cleared|reinstalled)|\b(?:not tried anything|tried nothing|no troubleshooting)\b/i;
const ISSUE_LANGUAGE = /\b(?:failed|failing|pending|missing|wrong|declined|blocked|locked|charged|debited|refund|reversal|problem|issue|error|cannot|can't|cant|didn't|did not|not received|not working|stolen|fraud|hack|compromis|unauthori[sz]ed)\b/i;
const EXPECTATION = /\b(?:i (?:want|would like)\s+(?!(?:a\s+)?(?:human|agent|person|help|support)\b)|i need (?:the|my|this)\s+(?!help\b)|please (?!help\b)|(?:can|could) you (?!help\b))[^.!?\n]{2,160}/i;

/** A Luhn-valid 13–19 digit run: a payment card number. */
function looksLikeCardNumber(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/*
 * What a support chat keeps of what the customer typed.
 *
 * Everything the customer supplies to get help stays readable to the agent: account numbers, phone
 * numbers, amounts, transaction references, names. Only secrets go: PINs, OTPs, passwords, tokens,
 * CVVs, and full card numbers (which we may not store, and never need to see; the last four stay).
 */
export function redactSupportText(value: string, max = 5000): string {
  let text = String(value ?? "")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[redacted]")
    .replace(/\d(?:[\d\s-]{11,})\d/g, (match) => {
      const digits = match.replace(/\D/g, "");
      return looksLikeCardNumber(digits) ? `[card ending ${digits.slice(-4)}]` : match;
    });
  text = text.replace(
    /\b(pin|otp|one[- ]time (?:password|code)|password|passcode|access token|auth token|token|cvv|cvc)\b\s*(?:(is|was|of|:|=)\s*)?([A-Za-z0-9._~+/=-]{3,})/gi,
    (match, label: string, separator: string | undefined, candidate: string) => {
      // Preserve ordinary support language such as "PIN is locked" and "electricity token is
      // missing". Those words describe the issue; they are not credential values.
      if (/^(?:locked|blocked|missing|unknown|unavailable|reset|forgot|failed|failing|received|expired|not)$/i.test(candidate)) {
        return match;
      }
      // Without an explicit ":" or "=", only redact something that looks like a secret (it has a
      // digit or symbol). "tap Reset password and follow the code" and "your PIN for transfers"
      // are instructions, not credentials.
      const explicit = separator === ":" || separator === "=";
      if (!explicit && /^[A-Za-z]+$/.test(candidate)) {
        return match;
      }
      return `${label}${separator ? ` ${separator}` : ""} [redacted]`;
    },
  );
  // Keep paragraph breaks so a question asked after an explanation reads as its own line.
  text = text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.slice(0, max);
}

function clean(value: string, max = 500): string {
  return redactSupportText(value, max);
}

export function emptyTriage(): TriageState {
  return withMissingFields({
    version: TRIAGE_SCHEMA_VERSION,
    humanRequested: false,
    category: null,
    issueType: null,
    referenceDisposition: "unknown",
    referenceDetails: null,
    description: null,
    expectedResolution: null,
    troubleshooting: [],
    verifiedKnowledge: [],
    noVerifiedKnowledge: false,
    missingFields: [],
    urgent: false,
    priority: "NORMAL",
    handoverReason: null,
  });
}

export function normaliseTriage(value: unknown): TriageState {
  const base = emptyTriage();
  if (!value || typeof value !== "object") return base;
  const raw = value as Partial<TriageState>;
  const category = raw.category && findCategory(raw.category) ? raw.category : null;
  const issueType = category && raw.issueType && findIssue(category, raw.issueType) ? raw.issueType : null;
  const disposition: ReferenceDisposition = ["provided", "unavailable", "not_applicable"].includes(String(raw.referenceDisposition))
    ? raw.referenceDisposition as ReferenceDisposition
    : "unknown";
  const reference = disposition === "provided" && typeof raw.referenceDetails?.reference === "string"
    ? normaliseReference(raw.referenceDetails.reference)
    : null;
  const state: TriageState = {
    ...base,
    humanRequested: raw.humanRequested === true,
    category,
    issueType,
    referenceDisposition: reference ? "provided" : disposition === "provided" ? "unknown" : disposition,
    referenceDetails: reference ? { reference } : null,
    description: typeof raw.description === "string" ? clean(raw.description) || null : null,
    expectedResolution: typeof raw.expectedResolution === "string" ? clean(raw.expectedResolution, 300) || null : null,
    troubleshooting: Array.isArray(raw.troubleshooting)
      ? raw.troubleshooting.filter((item): item is string => typeof item === "string").map((item) => clean(item, 300)).filter(Boolean).slice(-6)
      : [],
    verifiedKnowledge: Array.isArray(raw.verifiedKnowledge)
      ? raw.verifiedKnowledge.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const candidate = item as VerifiedKnowledge;
          if (!Number.isInteger(candidate.id) || typeof candidate.question !== "string" || typeof candidate.answer !== "string") return [];
          return [{ id: candidate.id, question: clean(candidate.question, 240), answer: clean(candidate.answer, 700), category: candidate.category && findCategory(candidate.category) ? candidate.category : null }];
        }).slice(-3)
      : [],
    noVerifiedKnowledge: raw.noVerifiedKnowledge === true,
    urgent: raw.urgent === true,
    priority: raw.urgent === true ? "URGENT" : raw.priority === "HIGH" ? "HIGH" : "NORMAL",
    handoverReason: typeof raw.handoverReason === "string" ? clean(raw.handoverReason, 240) || null : null,
    missingFields: [],
  };
  return withMissingFields(state);
}

export function humanRequested(text: string): boolean {
  return HUMAN_REQUEST.test(text);
}

export function isBareHumanRequest(text: string): boolean {
  if (!humanRequested(text)) return false;
  const withoutRequest = text.replace(HUMAN_REQUEST, " ").replace(/\b(?:please|now|thanks|thank you|i want|i need|can i|could i)\b/gi, " ").replace(/[^a-z0-9]+/gi, " ").trim();
  return withoutRequest.split(/\s+/).filter(Boolean).length < 3 && !ISSUE_LANGUAGE.test(text) && !CATEGORY_FALLBACKS.some((item) => item.pattern.test(withoutRequest));
}

function classify(text: string): { category: string; issueType: string | null } | null {
  for (const candidate of CATEGORY_PATTERNS) {
    if (candidate.pattern.test(text)) return candidate;
  }
  for (const candidate of CATEGORY_FALLBACKS) {
    if (candidate.pattern.test(text)) return { category: candidate.category, issueType: null };
  }
  return null;
}

function normaliseReference(value: string): string | null {
  const reference = clean(value, 40).toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z][A-Z0-9-]{4,39}$/.test(reference)) return null;
  if (/^(?:PIN|OTP|CVV|CVC|PASSWORD|TOKEN)/.test(reference)) return null;
  return reference;
}

function referenceFrom(text: string): string | null {
  const labelled = text.match(/\b(?:transaction\s+)?(?:reference|ref)(?:erence)?\s*(?:is|:|=|#)?\s*([A-Z][A-Z0-9 -]{4,39})\b/i)?.[1];
  if (labelled) return normaliseReference(labelled);
  const pulsePay = text.match(/\b(?:REF-PP|PP)(?:-[A-Z0-9]+){1,5}\b/i)?.[0];
  return pulsePay ? normaliseReference(pulsePay) : null;
}

function appendUnique(values: string[], value: string, limit = 6): string[] {
  if (!value || values.some((item) => item.toLowerCase() === value.toLowerCase())) return values;
  return [...values, value].slice(-limit);
}

function withMissingFields(state: TriageState): TriageState {
  const missing: TriageMissingField[] = [];
  if (!state.category) missing.push("category");
  if (state.referenceDisposition === "unknown") missing.push("reference");
  if (!state.description) missing.push("description");
  if (state.troubleshooting.length === 0 && state.verifiedKnowledge.length === 0 && !state.noVerifiedKnowledge) missing.push("troubleshooting");
  if (!state.expectedResolution) missing.push("expected_resolution");
  return { ...state, missingFields: missing };
}

export function collectFromCustomer(previous: TriageState, rawText: string): TriageState {
  const state = normaliseTriage(previous);
  const text = clean(rawText);
  const classified = classify(text);
  if (classified) {
    state.category = classified.category;
    if (classified.issueType && findIssue(classified.category, classified.issueType)) state.issueType = classified.issueType;
  }

  if (humanRequested(text)) state.humanRequested = true;
  if (URGENT.test(text)) {
    state.urgent = true;
    state.priority = "URGENT";
    state.handoverReason = "Urgent security, fraud, unauthorised activity, or account compromise reported";
    if (!state.category) state.category = "security";
    if (state.category === "security" && !state.issueType) {
      state.issueType = /unauthori[sz]ed|not mine|\bi did(?:\s+not|n't)\s+(?:make|authori[sz]e)/i.test(text)
        ? "unauthorised_transaction"
        : "fraud";
    }
  } else if (state.category === "security") {
    state.priority = "HIGH";
  }

  if (UNAVAILABLE_REFERENCE.test(text)) {
    state.referenceDisposition = "unavailable";
    state.referenceDetails = null;
  } else if (NOT_APPLICABLE_REFERENCE.test(text)) {
    state.referenceDisposition = "not_applicable";
    state.referenceDetails = null;
  } else {
    const reference = referenceFrom(text);
    if (reference) {
      state.referenceDisposition = "provided";
      state.referenceDetails = { reference };
    }
  }

  if (TROUBLESHOOTING.test(text)) state.troubleshooting = appendUnique(state.troubleshooting, text, 6);

  const words = text.split(/\s+/).filter(Boolean);
  const substantive = !isBareHumanRequest(text)
    && (ISSUE_LANGUAGE.test(text) || (classified && (words.length >= 4 || classified.category === "other")));
  if (substantive) {
    state.description = state.description ? appendUnique([state.description], text, 2).join("; ").slice(0, 500) : text;
  }

  const expectation = text.match(EXPECTATION)?.[0];
  if (expectation && !isBareHumanRequest(expectation)) state.expectedResolution = clean(expectation, 300) || state.expectedResolution;

  return withMissingFields(state);
}

export function applyKnowledge(
  previous: TriageState,
  matches: readonly VerifiedKnowledge[],
): TriageState {
  const state = normaliseTriage(previous);
  if (matches.length === 0) {
    state.noVerifiedKnowledge = true;
    return withMissingFields(state);
  }
  state.noVerifiedKnowledge = false;
  for (const match of matches) {
    const safe: VerifiedKnowledge = {
      id: match.id,
      question: clean(match.question, 240),
      answer: clean(match.answer, 700),
      category: match.category && findCategory(match.category) ? match.category : null,
    };
    if (!state.verifiedKnowledge.some((item) => item.id === safe.id)) state.verifiedKnowledge.push(safe);
    if (!state.category && safe.category) state.category = safe.category;
  }
  state.verifiedKnowledge = state.verifiedKnowledge.slice(-3);
  return withMissingFields(state);
}

export function withHandoverReason(previous: TriageState, reason: string): TriageState {
  return withMissingFields({ ...normaliseTriage(previous), handoverReason: clean(reason, 240) || null });
}

export function requiredMissing(state: TriageState): TriageMissingField[] {
  return normaliseTriage(state).missingFields;
}

export function readyForStandardEscalation(state: TriageState): boolean {
  return requiredMissing(state).length === 0;
}

export function nextCollectionPrompt(state: TriageState): string {
  const next = requiredMissing(state)[0] ?? null;
  switch (next) {
    case "category":
      return "What do you need help with? For example a transfer, airtime or data, your card, your wallet, or your account.";
    case "reference":
      return "Do you have the transaction reference? It's on the receipt. If you don't have it, that's fine, just let me know.";
    case "description":
      return "Can you tell me briefly what happened, and what you expected to happen?";
    case "troubleshooting":
      return "Have you tried anything so far to fix it?";
    case "expected_resolution":
      return "What would you like us to do to put this right?";
    default:
      return "Thanks, I have everything I need.";
  }
}

export function verifiedGuidance(state: TriageState): string | null {
  const latest = normaliseTriage(state).verifiedKnowledge.at(-1);
  return latest?.answer ?? null;
}

export function customerTriage(state: TriageState) {
  const safe = normaliseTriage(state);
  return {
    humanRequested: safe.humanRequested,
    category: safe.category,
    issueType: safe.issueType,
    referenceDisposition: safe.referenceDisposition,
    description: safe.description,
    expectedResolution: safe.expectedResolution,
    missingFields: safe.missingFields,
    urgent: safe.urgent,
    priority: safe.priority,
    handoverReason: safe.handoverReason,
  };
}

export function escalationSnapshot(state: TriageState) {
  const safe = normaliseTriage(state);
  const category = safe.category && findCategory(safe.category) ? safe.category : null;
  if (!safe.urgent && !readyForStandardEscalation(safe)) {
    throw new TriageValidationError(requiredMissing(safe));
  }
  if (!category) throw new TriageValidationError(["category"]);

  const categoryLabel = SUPPORT_CATEGORIES.find((item) => item.id === category)?.label ?? category;
  const issueLabel = safe.issueType ? findIssue(category, safe.issueType)?.label ?? safe.issueType : null;
  const reference = safe.referenceDisposition === "provided" ? safe.referenceDetails?.reference ?? null : null;
  const troubleshooting = [
    ...safe.troubleshooting.map((item) => `Customer reported trying: ${item}`),
    ...safe.verifiedKnowledge.map((item) => `Verified KB guidance used: ${item.question} — ${item.answer}`),
    ...(safe.noVerifiedKnowledge ? ["No verified active knowledge-base answer matched this issue."] : []),
  ];
  const missing = safe.missingFields.length ? safe.missingFields.join(", ") : null;
  const description = safe.description ?? "Not collected before urgent escalation";
  const referenceText = reference
    ? `Reference: ${reference}.`
    : `Reference: ${safe.referenceDisposition === "unknown" ? "not yet collected" : safe.referenceDisposition.replace("_", " ")}.`;
  const summary = clean([
    `${categoryLabel}${issueLabel ? ` — ${issueLabel}` : ""}.`,
    `Customer report: ${description}.`,
    safe.expectedResolution ? `Expected resolution: ${safe.expectedResolution}.` : "Expected resolution: not yet collected.",
    referenceText,
    troubleshooting[0] ? `Context: ${troubleshooting[0]}` : "Context: not yet collected.",
  ].join(" "), 1400);

  return {
    category,
    referenceDisposition: safe.referenceDisposition,
    referenceDetails: reference ? { reference } : null,
    referenceAvailable: Boolean(reference),
    issueDescription: clean(description, 500),
    troubleshootingContext: troubleshooting.length ? clean(troubleshooting.join("\n"), 1800) : "Not collected before urgent escalation",
    summary,
    missingInformation: missing,
    reason: safe.handoverReason ?? (safe.humanRequested ? "Customer requested professional review after triage collection" : "Assistant recommended professional review after triage collection"),
    priority: safe.urgent ? "URGENT" as const : safe.priority,
  };
}

export class TriageValidationError extends Error {
  constructor(readonly missingFields: TriageMissingField[]) {
    super(`Escalation dossier is incomplete: ${missingFields.join(", ")}`);
    this.name = "TriageValidationError";
  }
}
