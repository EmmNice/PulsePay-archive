/**
 * The support taxonomy: what a customer can report, and how sensitive it is.
 *
 * Held server-side and served to the client so the two can never disagree about
 * which categories exist, and so adding a category does not require a frontend
 * release.
 */

export interface IssueType {
  id: string;
  label: string;
  /**
   * Money, fraud, account access and disputed transactions are routed to a human
   * rather than left with the assistant. Not because the assistant would answer
   * badly, but because these cases carry an obligation the assistant cannot
   * discharge: only a person can move money, reverse a charge or unlock an
   * account, and a confident AI answer on a disputed transaction reads as a
   * decision the bank has made.
   */
  sensitive?: boolean;
}

export interface Category {
  id: string;
  label: string;
  /** Shown when the customer picks the category, to set expectations. */
  hint?: string;
  issues: IssueType[];
}

const COMMON_OTHER: IssueType = { id: "other", label: "Something else" };

export const SUPPORT_CATEGORIES: Category[] = [
  {
    id: "transfer",
    label: "Transfer",
    hint: "Money you sent to a bank account or another PulsePay user.",
    issues: [
      { id: "money_not_received", label: "Recipient did not receive the money", sensitive: true },
      { id: "transaction_failed", label: "Transfer failed but I was debited", sensitive: true },
      { id: "transaction_reversed", label: "Transfer was reversed", sensitive: true },
      { id: "wrong_amount", label: "Wrong amount was sent", sensitive: true },
      { id: "wrong_recipient", label: "Sent to the wrong recipient", sensitive: true },
      { id: "delayed", label: "Transfer is taking too long" },
      COMMON_OTHER,
    ],
  },
  {
    id: "payment",
    label: "Payment",
    hint: "Airtime, data, electricity, cable TV and other bill payments.",
    issues: [
      { id: "not_delivered", label: "Payment succeeded but the value was not delivered", sensitive: true },
      { id: "transaction_failed", label: "Payment failed but I was debited", sensitive: true },
      { id: "wrong_amount", label: "Wrong amount was charged", sensitive: true },
      { id: "token_missing", label: "Electricity token not received" },
      COMMON_OTHER,
    ],
  },
  {
    id: "card",
    label: "Card",
    hint: "Your PulsePay virtual card.",
    issues: [
      { id: "card_declined", label: "Card was declined", sensitive: true },
      { id: "unauthorised_charge", label: "Charge I did not authorise", sensitive: true },
      { id: "card_funding", label: "Problem funding the card", sensitive: true },
      { id: "card_creation", label: "Cannot create a card" },
      { id: "card_frozen", label: "Card is frozen or blocked" },
      COMMON_OTHER,
    ],
  },
  {
    id: "wallet",
    label: "Wallet",
    hint: "Your balance, funding and account number.",
    issues: [
      { id: "funding_not_credited", label: "I funded my wallet but it was not credited", sensitive: true },
      { id: "balance_wrong", label: "My balance looks wrong", sensitive: true },
      { id: "no_account_number", label: "My account number has not been created" },
      COMMON_OTHER,
    ],
  },
  {
    id: "bills",
    label: "Bills",
    hint: "Recurring bills and subscriptions.",
    issues: [
      { id: "subscription_failed", label: "A scheduled bill did not go through" },
      { id: "duplicate_charge", label: "I was charged twice", sensitive: true },
      COMMON_OTHER,
    ],
  },
  {
    id: "account",
    label: "Account",
    hint: "Login, profile and account status.",
    issues: [
      /*
       * No "I cannot log in" here, deliberately. This taxonomy is only ever reached
       * from INSIDE the app, by a customer who is already signed in — so "I cannot
       * log in" is a contradiction at this entry point, and it was reported as
       * confusing for exactly that reason. Someone who genuinely cannot sign in
       * reaches the unauthenticated complaint form on the landing page instead
       * (see support/routes.ts). "My account is locked or suspended" stays: a
       * signed-in customer can be blocked from transacting and legitimately need it.
       */
      { id: "account_locked", label: "My account is locked or suspended", sensitive: true },
      { id: "change_details", label: "I need to change my details" },
      { id: "close_account", label: "I want to close my account" },
      COMMON_OTHER,
    ],
  },
  {
    id: "kyc",
    label: "Verification (KYC)",
    hint: "BVN, NIN, documents and tier upgrades.",
    issues: [
      { id: "bvn_failed", label: "BVN verification is failing", sensitive: true },
      { id: "nin_failed", label: "NIN or tier upgrade is failing", sensitive: true },
      { id: "documents_rejected", label: "My documents were rejected", sensitive: true },
      { id: "otp_not_received", label: "I did not receive the verification code" },
      COMMON_OTHER,
    ],
  },
  {
    id: "security",
    label: "Security",
    hint: "Suspicious activity, PIN and password.",
    issues: [
      { id: "fraud", label: "I think my account has been compromised", sensitive: true },
      { id: "unauthorised_transaction", label: "A transaction I did not make", sensitive: true },
      { id: "pin_locked", label: "My transaction PIN is locked", sensitive: true },
      { id: "password_reset", label: "I cannot reset my password" },
      COMMON_OTHER,
    ],
  },
  {
    id: "other",
    label: "Something else",
    issues: [
      { id: "question", label: "I have a question" },
      { id: "feedback", label: "Feedback or a suggestion" },
      COMMON_OTHER,
    ],
  },
];

export function findCategory(id: string): Category | undefined {
  return SUPPORT_CATEGORIES.find((c) => c.id === id);
}

export function findIssue(categoryId: string, issueId: string): IssueType | undefined {
  return findCategory(categoryId)?.issues.find((i) => i.id === issueId);
}

/** Whether this combination is one only a human should conclude. */
export function isSensitiveIssue(categoryId: string, issueId: string): boolean {
  const issue = findIssue(categoryId, issueId);
  if (issue?.sensitive) return true;
  // A whole category can be sensitive regardless of the specific issue chosen.
  return categoryId === "security";
}

/** Human-readable subject line when the customer does not write their own. */
export function defaultSubject(categoryId: string, issueId: string): string {
  const category = findCategory(categoryId);
  const issue = findIssue(categoryId, issueId);
  if (category && issue) return `${category.label}: ${issue.label}`;
  if (category) return `${category.label} issue`;
  return "Support request";
}

/** Priority a case starts at. Sensitive money and security cases start higher. */
export function initialPriority(categoryId: string, issueId: string): "normal" | "high" {
  if (categoryId === "security") return "high";
  return isSensitiveIssue(categoryId, issueId) ? "high" : "normal";
}
