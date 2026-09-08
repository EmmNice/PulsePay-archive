/**
 * Email categories, and which of them a customer may switch off.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS A MODULE AND NOT A TABLE
 *
 * The set of categories is a product decision that ships with the code, so it lives in the code.
 * A `categories` table would let the two drift: a row could exist for a category no sender ever
 * references, or a sender could name one that has no row and silently resolve an empty audience.
 *
 * More importantly, it makes the DEFAULT expressible. There is no preference row for a customer
 * who has never made a choice — see `preferences.ts` — so "subscribed" cannot be read from data.
 * It has to be a fact about the category itself, and that fact is here.
 *
 * ── THE DISTINCTION THIS FILE EXISTS TO ENFORCE ──────────────────────────────
 *
 * OPTIONAL categories are consented. A customer may switch them off and we must honour it.
 *
 * REQUIRED categories are contractual. There is no supported way to switch them off, because
 * they are how PulsePay meets an obligation to the account holder: a password reset, a debit
 * alert, a notice that terms changed, a reply from a human they wrote to. A customer who could
 * unsubscribe from `account_security` would stop receiving password-reset mail and would have no
 * way back in — the unsubscribe would look like a preference and behave like a lockout.
 *
 * That is why the constraint is in the DATABASE and not only here. `email_preferences` carries a
 * CHECK admitting the optional list and nothing else, so `('account_security', false)` cannot be
 * stored at all. Application-level enforcement would be one forgotten code path away from a
 * customer silently losing security mail, and the row would look deliberate when it happened.
 *
 * ── SUPPRESSION IS NOT CONSENT ───────────────────────────────────────────────
 *
 * Nothing here says anything about whether an ADDRESS is deliverable. A hard bounce or a spam
 * complaint suppresses an address regardless of category, including the required ones, and that
 * lives in `email_suppressions`. Required means "the customer cannot switch this off", never
 * "we will keep mailing an address that rejects us".
 */

/** Categories a customer may switch off. The CHECK constraint admits exactly these. */
export const OPTIONAL_EMAIL_CATEGORIES = [
  "promotions",
  "product_updates",
  "newsletter",
  "tips",
] as const;

/**
 * Categories a customer may not switch off.
 *
 * `human_attention` is here because it is a reply from a person to a message the customer sent.
 * Treating it as marketing would mean someone who unsubscribed in March never sees the answer to
 * the complaint they filed in April, and from their side PulsePay simply ignored them.
 */
export const REQUIRED_EMAIL_CATEGORIES = [
  "account_security",
  "billing",
  "service_announcements",
  "onboarding",
  "legal",
  "human_attention",
] as const;

export type OptionalEmailCategory = (typeof OPTIONAL_EMAIL_CATEGORIES)[number];
export type RequiredEmailCategory = (typeof REQUIRED_EMAIL_CATEGORIES)[number];
export type EmailCategory = OptionalEmailCategory | RequiredEmailCategory;

export const ALL_EMAIL_CATEGORIES: readonly EmailCategory[] = [
  ...OPTIONAL_EMAIL_CATEGORIES,
  ...REQUIRED_EMAIL_CATEGORIES,
];

const OPTIONAL_SET: ReadonlySet<string> = new Set(OPTIONAL_EMAIL_CATEGORIES);
const REQUIRED_SET: ReadonlySet<string> = new Set(REQUIRED_EMAIL_CATEGORIES);

export function isEmailCategory(value: string): value is EmailCategory {
  return OPTIONAL_SET.has(value) || REQUIRED_SET.has(value);
}

/** True when a customer is allowed to switch this category off. */
export function isOptionalCategory(value: string): value is OptionalEmailCategory {
  return OPTIONAL_SET.has(value);
}

/** True when this category is contractual and cannot be unsubscribed from. */
export function isRequiredCategory(value: string): value is RequiredEmailCategory {
  return REQUIRED_SET.has(value);
}

/**
 * The SQL literal list used by the CHECK constraint on `email_preferences.category`.
 *
 * Exported so the migration and a test can both read it from here rather than retyping it. A
 * hand-copied list in the DDL is exactly how a new optional category ends up rejected by the
 * database while the UI offers it — the insert fails, and the symptom is a customer whose
 * unsubscribe silently did nothing.
 */
export function optionalCategoriesSqlList(): string {
  return OPTIONAL_EMAIL_CATEGORIES.map((c) => `'${c}'`).join(", ");
}

/**
 * Why a category cannot be unsubscribed from, or null when it can.
 *
 * Returns a distinguishable reason rather than a boolean so the API can answer with the right
 * status: an unknown category is a client mistake (400), and a required category is a refusal
 * that has to be explained to a customer rather than reported as a validation error.
 */
export type UnsubscribeRefusal =
  | { kind: "unknown_category" }
  | { kind: "required_category"; category: RequiredEmailCategory };

export function refusalForUnsubscribe(category: string): UnsubscribeRefusal | null {
  if (isRequiredCategory(category)) return { kind: "required_category", category };
  if (!isOptionalCategory(category)) return { kind: "unknown_category" };
  return null;
}

/** Customer-facing copy for each category, used by the preference UI and the composer. */
export const EMAIL_CATEGORY_LABELS: Record<EmailCategory, string> = {
  promotions: "Promotions & Offers",
  product_updates: "Product Updates",
  newsletter: "Newsletter",
  tips: "Tips & Educational Content",
  account_security: "Account & Security",
  billing: "Payment & Account Notifications",
  service_announcements: "Important Service Announcements",
  onboarding: "Welcome & Getting Started",
  legal: "Legal & Policy Notices",
  human_attention: "Replies From Our Team",
};

/**
 * One line saying what actually goes out under each category.
 *
 * ## Why a description and not just a label
 *
 * "Product Updates" does not tell an operator whether a price change belongs there or under
 * "Important Service Announcements" — and picking wrong is not a cosmetic mistake: one of those
 * honours unsubscribes and the other does not. So the Audiences screen shows this next to every
 * category, and the composer shows it on selection. It is the difference between naming a bucket and
 * saying what belongs in it.
 */
export const EMAIL_CATEGORY_DESCRIPTIONS: Record<EmailCategory, string> = {
  promotions: "Discounts, cashback offers and limited-time pricing.",
  product_updates: "New features and improvements to PulsePay.",
  newsletter: "The regular round-up customers signed up for.",
  tips: "How-to guides, and help getting more out of the app.",
  account_security:
    "Password resets, sign-in alerts, verification codes and account-closure notices.",
  billing: "Debit and credit alerts, receipts, card charges and failed payments.",
  service_announcements: "Downtime, changes to how a service works, and incident notices.",
  onboarding: "The first few emails after signing up, and getting an account running.",
  legal: "Changes to terms, privacy policy and regulatory notices.",
  human_attention: "A reply from a person to something the customer sent us.",
};

/**
 * What an administrator is told when they pick a category in the composer.
 *
 * Written as a consequence rather than a label, because the composer is the last point at which
 * somebody can notice they are about to mail people who opted out of something else. "This
 * ignores opt-outs" is the sentence that stops a mistake; "required" is not.
 */
export const EMAIL_CATEGORY_CONSENT_NOTE: Record<EmailCategory, string> = {
  promotions: "Customers who opted out of promotions will not receive this.",
  product_updates: "Customers who opted out of product updates will not receive this.",
  newsletter: "Customers who opted out of the newsletter will not receive this.",
  tips: "Customers who opted out of tips will not receive this.",
  account_security:
    "Contractual. Every customer with a deliverable address receives this, including those who unsubscribed from announcements.",
  billing:
    "Contractual. Every customer with a deliverable address receives this, including those who unsubscribed from announcements.",
  service_announcements:
    "Contractual. Every customer with a deliverable address receives this, including those who unsubscribed from announcements.",
  onboarding:
    "Contractual. Every customer with a deliverable address receives this, including those who unsubscribed from announcements.",
  legal:
    "Contractual. Every customer with a deliverable address receives this, including those who unsubscribed from announcements.",
  human_attention:
    "Contractual. This is a reply to something the customer sent us, so an opt-out does not apply.",
};
