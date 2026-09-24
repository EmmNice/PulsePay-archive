export interface BannerDestination {
  id: string;
  label: string;
  group: "Main" | "Send & receive" | "Bills & airtime" | "Cards" | "Savings" | "Account" | "Help";
  requiresKyc?: boolean;
  entersCardSection?: boolean;
}

export const BANNER_DESTINATIONS: readonly BannerDestination[] = [
  { id: "home",                 label: "Home",                      group: "Main" },
  { id: "money",                label: "Money",                     group: "Main" },
  { id: "fin",                  label: "Fin (AI assistant)",        group: "Main" },
  { id: "more",                 label: "More / Services",           group: "Main" },

  { id: "transfer",             label: "Transfer (hub)",            group: "Send & receive" },
  { id: "send_bank",            label: "Send to a bank account",    group: "Send & receive", requiresKyc: true },
  { id: "send_pulsepay",        label: "Send to a PulsePay user",   group: "Send & receive", requiresKyc: true },
  { id: "add_money",            label: "Add money / Fund wallet",   group: "Send & receive" },
  { id: "qr",                   label: "QR — hub",                  group: "Send & receive" },
  { id: "qr_scan",              label: "QR — scan to pay",          group: "Send & receive" },
  { id: "qr_request",           label: "QR — request money",        group: "Send & receive" },
  { id: "transactions",         label: "Transaction history",       group: "Send & receive" },

  { id: "bills",                label: "Bills & payments (hub)",    group: "Bills & airtime" },
  { id: "airtime",              label: "Airtime",                   group: "Bills & airtime" },
  { id: "data",                 label: "Data",                      group: "Bills & airtime" },
  { id: "bills_electricity",    label: "Electricity",               group: "Bills & airtime" },
  { id: "bills_cable",          label: "Cable TV",                  group: "Bills & airtime" },
  { id: "bills_broadband",      label: "Broadband / Internet",      group: "Bills & airtime" },
  { id: "subscriptions",        label: "Subscriptions",             group: "Bills & airtime" },

  { id: "cards",                label: "Cards",                     group: "Cards", entersCardSection: true },
  { id: "card_create",          label: "Create a new card",         group: "Cards", entersCardSection: true, requiresKyc: true },

  { id: "vault",                label: "Vault (savings)",           group: "Savings" },
  { id: "vault_create",         label: "Vault — start a new save",  group: "Savings" },

  { id: "profile",              label: "Profile",                   group: "Account" },
  { id: "account",              label: "Account details",           group: "Account" },
  { id: "settings",             label: "Settings",                  group: "Account" },
  { id: "security",             label: "Security",                  group: "Account" },
  { id: "kyc",                  label: "Identity verification (KYC)", group: "Account" },
  { id: "limit_upgrade",        label: "Raise transaction limits",  group: "Account" },
  { id: "referrals",            label: "Refer & earn",              group: "Account" },
  { id: "notifications",        label: "Notifications",             group: "Account" },

  { id: "support",              label: "Support centre",            group: "Help" },
  { id: "support_new",          label: "Support — report an issue", group: "Help" },
  { id: "support_tickets",      label: "Support — my reports",      group: "Help" },
  { id: "support_chat",         label: "Support — live chat",       group: "Help" },
];

export const BANNER_CTA_TYPES = ["none", "screen", "url"] as const;
export type BannerCtaType = (typeof BANNER_CTA_TYPES)[number];

const BY_ID = new Map(BANNER_DESTINATIONS.map((d) => [d.id, d]));

export function isBannerDestinationId(value: unknown): value is string {
  return typeof value === "string" && BY_ID.has(value);
}

export function findBannerDestination(id: string): BannerDestination | undefined {
  return BY_ID.get(id);
}

export function validateBannerCta(input: {
  ctaType?: unknown;
  ctaDestination?: unknown;
  ctaUrl?: unknown;
  ctaText?: unknown;
}): string | null {
  const type = input.ctaType ?? "none";
  if (typeof type !== "string" || !(BANNER_CTA_TYPES as readonly string[]).includes(type)) {
    return `ctaType must be one of: ${BANNER_CTA_TYPES.join(", ")}.`;
  }

  if (type === "none") return null;

  if (type === "screen") {
    if (!input.ctaDestination) {
      return "Choose which PulsePay screen the banner opens.";
    }
    if (!isBannerDestinationId(input.ctaDestination)) {
      return `"${String(input.ctaDestination)}" is not a PulsePay destination. Pick one from the list.`;
    }
    return null;
  }

  const url = typeof input.ctaUrl === "string" ? input.ctaUrl.trim() : "";
  if (!url) return "Enter the external web address the banner opens.";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "That is not a valid web address. Include https://";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "External links must start with https://";
  }
  return null;
}
