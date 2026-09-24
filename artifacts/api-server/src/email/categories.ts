export const OPTIONAL_EMAIL_CATEGORIES = [
  "promotions",
  "product_updates",
  "newsletter",
  "tips",
] as const;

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

export function isOptionalCategory(value: string): value is OptionalEmailCategory {
  return OPTIONAL_SET.has(value);
}

export function isRequiredCategory(value: string): value is RequiredEmailCategory {
  return REQUIRED_SET.has(value);
}

export function optionalCategoriesSqlList(): string {
  return OPTIONAL_EMAIL_CATEGORIES.map((c) => `'${c}'`).join(", ");
}

export type UnsubscribeRefusal =
  | { kind: "unknown_category" }
  | { kind: "required_category"; category: RequiredEmailCategory };

export function refusalForUnsubscribe(category: string): UnsubscribeRefusal | null {
  if (isRequiredCategory(category)) return { kind: "required_category", category };
  if (!isOptionalCategory(category)) return { kind: "unknown_category" };
  return null;
}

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
