/**
 * Where a marketing banner can send a customer.
 *
 * ## Why a catalogue and not a text field
 *
 * A banner's tap target used to be `cta_url`, a free-text box in the admin form whose placeholder
 * was `https://...`, and the app did exactly one thing with it: `Linking.openURL(banner.ctaUrl)`.
 * So there was no way to send anybody to an app screen. An operator who typed `/airtime` — the
 * obvious thing to try — produced a banner that silently did nothing, because `openURL` cannot
 * navigate an expo-router route.
 *
 * This is the catalogue of destinations instead. Each entry is a STABLE ID that goes in the
 * database, plus the label an operator reads. The id is deliberately not a route: routes are an
 * implementation detail of the mobile app and change when screens move, and a banner created in
 * March must still work in November. `artifacts/pulsepay-mobile/lib/bannerDestinations.ts` maps
 * each id to the route that satisfies it today, and `banner-destinations.test.ts` asserts the two
 * sides carry exactly the same ids — so a destination cannot exist here without somewhere to go,
 * and a screen cannot be renamed without the mapping being updated.
 *
 * ## Where these came from
 *
 * Read off the real `app/` tree (expo-router file routes), not from a wishlist. Every id below
 * corresponds to a screen that exists. Screens deliberately absent:
 *
 *   • `(auth)/*` — sign-in, OTP, password reset. A banner is only ever seen by a signed-in
 *     customer, so sending them to a login screen is a dead end.
 *   • `card-detail`, `subscription-detail`, `transaction-detail`, `vault-detail` — these need an id
 *     of a specific record. A banner has no way to supply one and a detail screen without it is an
 *     error state.
 *   • `onboarding/*`, `business/*`, `diagnostics`, `name-change`, `+not-found` — flows reached from
 *     a specific context, or internal tools. Marketing has no reason to link them and some would
 *     strand the customer mid-flow.
 *
 * ## Guards are NOT re-implemented here
 *
 * `requiresKyc` and `entersCardSection` are ADVISORY — they exist so the admin screen can warn an
 * operator that a destination will ask something of the customer before it opens. They are not
 * enforcement, and nothing in the banner path checks them to decide whether to navigate.
 *
 * That is deliberate. The app already guards these screens where they live: the Cards tab renders
 * `SectionPinGate`, KYC-gated screens check tier themselves, and `AppLockGate` sits above the whole
 * navigator. A banner navigates with the same `router.push` any button in the app uses, so every one
 * of those guards applies exactly as it always does. Teaching the banner system to evaluate them
 * again would be a second, weaker copy of the security model that could disagree with the real one.
 */

export interface BannerDestination {
  /** Stable identifier stored in `app_banners.cta_destination`. Never a route. */
  id: string;
  /** What the operator picks from. */
  label: string;
  /** Groups the dropdown, so 20-odd entries are navigable. */
  group: "Main" | "Send & receive" | "Bills & airtime" | "Cards" | "Savings" | "Account" | "Help";
  /** Advisory: this screen expects a verified customer. Surfaced as a hint, never enforced here. */
  requiresKyc?: boolean;
  /** Advisory: opening this enters the Cards section, which asks for the card PIN/biometric. */
  entersCardSection?: boolean;
}

/**
 * Every destination a banner may point at.
 *
 * Ids are snake-ish, lowercase and descriptive of the DESTINATION rather than the current route,
 * so `bills_electricity` stays correct if the electricity screen moves.
 */
export const BANNER_DESTINATIONS: readonly BannerDestination[] = [
  // ── Main tabs ──────────────────────────────────────────────────────────────
  { id: "home",                 label: "Home",                      group: "Main" },
  { id: "money",                label: "Money",                     group: "Main" },
  { id: "fin",                  label: "Fin (AI assistant)",        group: "Main" },
  { id: "more",                 label: "More / Services",           group: "Main" },

  // ── Send & receive ─────────────────────────────────────────────────────────
  { id: "transfer",             label: "Transfer (hub)",            group: "Send & receive" },
  { id: "send_bank",            label: "Send to a bank account",    group: "Send & receive", requiresKyc: true },
  { id: "send_pulsepay",        label: "Send to a PulsePay user",   group: "Send & receive", requiresKyc: true },
  { id: "add_money",            label: "Add money / Fund wallet",   group: "Send & receive" },
  { id: "qr",                   label: "QR — hub",                  group: "Send & receive" },
  { id: "qr_scan",              label: "QR — scan to pay",          group: "Send & receive" },
  { id: "qr_request",           label: "QR — request money",        group: "Send & receive" },
  { id: "transactions",         label: "Transaction history",       group: "Send & receive" },

  // ── Bills & airtime ────────────────────────────────────────────────────────
  { id: "bills",                label: "Bills & payments (hub)",    group: "Bills & airtime" },
  { id: "airtime",              label: "Airtime",                   group: "Bills & airtime" },
  { id: "data",                 label: "Data",                      group: "Bills & airtime" },
  { id: "bills_electricity",    label: "Electricity",               group: "Bills & airtime" },
  { id: "bills_cable",          label: "Cable TV",                  group: "Bills & airtime" },
  { id: "bills_broadband",      label: "Broadband / Internet",      group: "Bills & airtime" },
  { id: "subscriptions",        label: "Subscriptions",             group: "Bills & airtime" },

  // ── Cards ──────────────────────────────────────────────────────────────────
  { id: "cards",                label: "Cards",                     group: "Cards", entersCardSection: true },
  { id: "card_create",          label: "Create a new card",         group: "Cards", entersCardSection: true, requiresKyc: true },

  // ── Savings ────────────────────────────────────────────────────────────────
  { id: "vault",                label: "Vault (savings)",           group: "Savings" },
  { id: "vault_create",         label: "Vault — start a new save",  group: "Savings" },

  // ── Account ────────────────────────────────────────────────────────────────
  { id: "profile",              label: "Profile",                   group: "Account" },
  { id: "account",              label: "Account details",           group: "Account" },
  { id: "settings",             label: "Settings",                  group: "Account" },
  { id: "security",             label: "Security",                  group: "Account" },
  { id: "kyc",                  label: "Identity verification (KYC)", group: "Account" },
  { id: "limit_upgrade",        label: "Raise transaction limits",  group: "Account" },
  { id: "referrals",            label: "Refer & earn",              group: "Account" },
  { id: "notifications",        label: "Notifications",             group: "Account" },

  // ── Help ───────────────────────────────────────────────────────────────────
  { id: "support",              label: "Support centre",            group: "Help" },
  { id: "support_new",          label: "Support — report an issue", group: "Help" },
  { id: "support_tickets",      label: "Support — my reports",      group: "Help" },
  { id: "support_chat",         label: "Support — live chat",       group: "Help" },
];

/** How a banner's tap is resolved. */
export const BANNER_CTA_TYPES = ["none", "screen", "url"] as const;
export type BannerCtaType = (typeof BANNER_CTA_TYPES)[number];

const BY_ID = new Map(BANNER_DESTINATIONS.map((d) => [d.id, d]));

export function isBannerDestinationId(value: unknown): value is string {
  return typeof value === "string" && BY_ID.has(value);
}

export function findBannerDestination(id: string): BannerDestination | undefined {
  return BY_ID.get(id);
}

/**
 * Validate a banner's tap configuration.
 *
 * Returns an operator-readable reason, or `null` when it is valid. Centralised so the create and
 * update routes cannot drift apart — a banner that could be created but not edited (or the reverse)
 * is its own bug.
 *
 * `none` is a real, supported choice: an announcement banner that is not a link. It is the only case
 * where neither a destination nor a URL is required, which is why "destination is required" is
 * enforced against the TYPE rather than against the presence of a value.
 */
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
      /*
       * Names the offending value AND the fact that the list is closed. An operator seeing
       * "invalid destination" with no list has no way to correct it, and this is also the error a
       * stale admin bundle would produce after a destination is retired — so it has to be legible
       * enough to diagnose that.
       */
      return `"${String(input.ctaDestination)}" is not a PulsePay destination. Pick one from the list.`;
    }
    return null;
  }

  // type === "url"
  const url = typeof input.ctaUrl === "string" ? input.ctaUrl.trim() : "";
  if (!url) return "Enter the external web address the banner opens.";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "That is not a valid web address. Include https://";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    /*
     * Refuses `javascript:`, `file:`, and app schemes. An internal destination must go through the
     * catalogue above, so a hand-written `pulsepay://` deep link is not an accepted way in — that
     * is the "do not allow arbitrary internal routes to be entered manually" rule, enforced rather
     * than merely documented.
     */
    return "External links must start with https://";
  }
  return null;
}
