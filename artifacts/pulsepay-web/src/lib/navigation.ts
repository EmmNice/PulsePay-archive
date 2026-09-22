import type { ComponentType } from "react";
import {
  ArrowLeftRight,
  Banknote,
  Bell,
  CreditCard,
  FileText,
  Gift,
  Home,
  LayoutGrid,
  type LucideIcon,
  MapPin,
  Pencil,
  PiggyBank,
  Receipt,
  Ticket,
  Repeat,
  Settings,
  ShieldCheck,
  UserCircle,
  Wallet,
} from "lucide-react";
import { FinTabMark, FinTabMarkActive, PulseAssistMark } from "@/components/brand/AssistMark";

/**
 * PulsePay information architecture — single source of truth.
 *
 * The organising rule is ownership, and there are only two owners:
 *
 *   My account (header avatar)  — ME. Identity, verification, security,
 *                                 preferences. Never a bottom tab, because it
 *                                 is not a place you "go", it is who you are.
 *   Services (bottom tab)       — PULSEPAY. The services and tools the product
 *                                 offers that are not themselves a tab.
 *
 * Bottom tabs:
 *
 *   Home      balance, primary actions, recent activity, alerts
 *   Money     where the money went — cash flow, spending, full history
 *   Fin       the financial assistant: ask, plan, decide
 *   Cards     virtual card management
 *   Services  bills and top-ups, saving, scheduled, support, legal
 *
 * The previous "More" tab was both a services drawer and a second account
 * menu, and the header avatar pointed at it — so the avatar and the tab were
 * the same destination, and account settings existed twice. "More" is gone.
 * Every destination below appears exactly once. If you are about to add a row
 * to two groups, the answer is that it belongs to one of them.
 *
 * ## Why Fin took Pay's slot
 *
 * Pay was a hub with exactly two rows, "Send money" and "Add money", and both are
 * already buttons on the balance card on Home. So a fifth of the tab bar was being
 * spent on a menu to reach two things that were never more than one tap away.
 *
 * Fin is the reverse: the only part of the product that can answer "where is my money
 * going", and it was reachable only from a link on the Money page. The Pay hub is still
 * at /payments, linked from Money, and its two destinations remain on Home.
 */

export type NavItem = {
  href: string;
  label: string;
  /** Short supporting line shown on hub pages. Omitted in the tab bar. */
  description?: string;
  icon: LucideIcon | ComponentType<{ className?: string }>;
  /**
   * Drawn instead of `icon` while this tab is the active one.
   *
   * Only Fin uses it. The other four are lucide strokes, which convey selection through
   * colour alone; Fin is a brand mark, and a logo's selected state is the solid version of
   * itself — the outline/solid pair the platform tab bars have always used. Passing a
   * `variant` prop through `tab.icon` was the alternative and was rejected: lucide forwards
   * unknown props onto the `<svg>`, so every other tab would emit an invalid DOM attribute.
   */
  activeIcon?: ComponentType<{ className?: string }>;
};

export type NavGroup = {
  id: string;
  title: string;
  items: NavItem[];
};

/* -------------------------------------------------------------------------- */
/* Primary destinations (bottom tab bar)                                      */
/* -------------------------------------------------------------------------- */

export const PRIMARY_TABS: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/money", label: "Money", icon: Banknote },
  { href: "/fin", label: "Fin", icon: FinTabMark, activeIcon: FinTabMarkActive },
  { href: "/cards", label: "Cards", icon: CreditCard },
  { href: "/services", label: "Services", icon: LayoutGrid },
];

/** Header avatar target. Not a tab — see the module comment. */
export const ACCOUNT_PATH = "/account";

/* -------------------------------------------------------------------------- */
/* Pay hub — moving money only                                                */
/* -------------------------------------------------------------------------- */

export const PAYMENT_GROUPS: NavGroup[] = [
  {
    id: "move-money",
    title: "Move money",
    items: [
      {
        href: "/transfer",
        label: "Send money",
        description: "To any Nigerian bank account",
        icon: ArrowLeftRight,
      },
      {
        href: "/add-funds",
        label: "Add money",
        description: "Fund your wallet",
        icon: Wallet,
      },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Services hub — what PulsePay offers                                        */
/* -------------------------------------------------------------------------- */

export const SERVICE_GROUPS: NavGroup[] = [
  /*
   * NO "Payments and bills" group here, matching the mobile app's Services tab.
   *
   * Airtime, Data, Electricity and Cable TV are quick actions on the Dashboard
   * (see Dashboard.tsx's `quickActions`), so listing them again here made Services
   * read as a second copy of the home screen — the exact redundancy the mobile
   * Services tab removed (see pulsepay-mobile/lib/homeActions.ts's SERVICE_ROWS
   * note). Services is what PulsePay offers that is not already a tab or a home
   * tile; the bill flows are one tap away on Home.
   */
  {
    id: "saving-scheduled",
    title: "Saving and scheduled",
    items: [
      {
        href: "/vault",
        label: "Pulse Vault",
        description: "Lock money away and earn",
        icon: PiggyBank,
      },
      {
        href: "/subscriptions",
        label: "Scheduled payments",
        description: "Recurring payments you have set up",
        icon: Repeat,
      },
    ],
  },
  {
    /*
     * Things a customer ASKS PulsePay to do, and then waits for an answer on.
     *
     * A correction to the name or date of birth on the account used to be a collapsed card two thirds
     * of the way down Personal details, behind a heading - "Something wrong here?" - that only makes
     * sense once you have already scrolled past the thing that is wrong. Personal details is a page
     * customers open to check their own phone number, so a request that a person reviews over three
     * days was parked behind one nobody scrolls.
     *
     * It is a REQUEST, not a setting: it has a review, an outcome and a waiting period. That is the
     * same shape as everything else on Services and nothing like the toggles on /account, which is why
     * this belongs here despite the note at the top of Services.tsx about identity and preferences
     * living elsewhere. Personal details SHOWS the name and deliberately does not link here —
     * this is the only entry point, so a read-only page stays read-only.
     */
    id: "requests",
    title: "Requests",
    items: [
      {
        href: "/name-change",
        label: "Name and date of birth",
        description: "Request a correction to your name or date of birth",
        icon: Pencil,
      },
      /*
       * Address and postcode is deliberately NOT listed here — it was, briefly, and came back off.
       *
       * Everything on Services is something a customer does repeatedly or on demand. Supplying a
       * postcode is a one-time correction, and a permanent row for it makes a finished step look
       * like an outstanding chore forever. The card screen already prompts for it, names what is
       * missing, and stops prompting once it is there. The page stays reachable; it is not
       * advertised.
       */
    ],
  },
  {
    /*
     * Gift cards.
     *
     * Its own group rather than an item under "Saving and scheduled", because it is neither: a gift card
     * is money SPENT now on something specific, where a vault is money put away and a subscription is
     * money committed on a timer. Grouping it with them would put a purchase in a list about deferral.
     *
     * `Ticket` rather than `Gift` — `Gift` is already "Refer and earn" below, and two rows with the same
     * glyph in one hub is a scanning problem.
     */
    id: "gift-cards",
    title: "Gift cards",
    items: [
      {
        href: "/gift-cards",
        label: "PulseGifts",
        description: "Buy gift cards from your wallet",
        icon: Ticket,
      },
    ],
  },
  {
    id: "rewards",
    title: "Rewards",
    items: [
      {
        href: "/rewards",
        label: "Refer and earn",
        /*
         * "earn free transfers" described the scheme this replaced, which minted
         * `freeTransferTokens`. Referrals have paid cash to both sides since the cash-reward
         * rewrite, so the old wording promised the wrong reward — and a customer who followed
         * this link expecting free transfers found a naira amount instead. The amount itself
         * is operator-configurable, so it is deliberately not quoted here; the screen reads
         * the live figure from the server.
         */
        description: "Invite friends and you both earn cash",
        icon: Gift,
      },
    ],
  },
  {
    id: "support",
    title: "Support",
    items: [
      {
        href: "/support",
        label: "PulsePay Support",
        description: "Report an issue, track your cases or browse answers",
        icon: PulseAssistMark,
      },
      // /faq and /contact deliberately excluded: they are public marketing
      // pages rendered in marketing chrome, so linking them from inside the
      // app would drop a signed-in customer out of the app shell. Support
      // already covers answers, contact routes and problem reports.
    ],
  },
  {
    id: "information",
    title: "Information",
    items: [
      { href: "/terms", label: "Terms of service", icon: FileText },
      { href: "/privacy", label: "Privacy policy", icon: FileText },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* My account — reached from the header avatar, never from Services           */
/* -------------------------------------------------------------------------- */

export const ACCOUNT_GROUPS: NavGroup[] = [
  {
    id: "personal",
    title: "Personal information",
    items: [
      {
        href: "/profile",
        label: "Personal details",
        description: "Name, photo, phone, email and date of birth",
        icon: UserCircle,
      },
    ],
  },
  {
    id: "verification",
    title: "Verification",
    items: [
      {
        href: "/kyc",
        label: "Identity verification",
        description: "Your tier, BVN and NIN status",
        icon: ShieldCheck,
      },
    ],
  },
  {
    id: "security",
    title: "Security",
    items: [
      {
        href: "/security-center",
        label: "Security centre",
        description: "Transaction PIN, password, devices and sessions",
        icon: ShieldCheck,
      },
    ],
  },
  {
    id: "preferences",
    title: "Preferences",
    items: [
      {
        href: "/notifications",
        label: "Notifications",
        description: "What we tell you about, and how",
        icon: Bell,
      },
      {
        href: "/settings",
        label: "App preferences",
        description: "Appearance, language and privacy",
        icon: Settings,
      },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Titles and active-tab resolution                                           */
/* -------------------------------------------------------------------------- */

/**
 * Page titles for the sub-page header. Keys are exact paths; dynamic routes are
 * handled by `pageTitleFor`.
 */
const PAGE_TITLES: Record<string, string> = {
  "/money": "Money",
  "/payments": "Pay",
  "/services": "Services",
  "/account": "My account",
  "/transactions": "Transactions",
  "/transfer": "Send money",
  "/cards": "Cards",
  "/airtime": "Airtime",
  "/data": "Data",
  "/electricity": "Electricity",
  "/cable": "Cable TV",
  "/vault": "Pulse Vault",
  "/gift-cards": "PulseGifts",
  "/subscriptions": "Scheduled payments",
  "/rewards": "Rewards",
  "/fin": "Fin",
  "/add-funds": "Add money",
  "/support": "Help and support",
  "/faq": "FAQs",
  "/contact": "Contact us",
  "/profile": "Personal details",
  "/name-change": "Name and date of birth",
  "/onboarding": "Address and postcode",
  "/settings": "App preferences",
  "/security-center": "Security centre",
  "/notifications": "Notifications",
  "/kyc": "Identity verification",
};

export function pageTitleFor(path: string): string {
  if (PAGE_TITLES[path]) return PAGE_TITLES[path];
  if (/^\/transactions\/[^/]+$/.test(path)) return "Transaction details";
  /*
   * The gift-card sub-paths. Both fall back to "PulsePay" without this, which is the generic title used
   * when nothing is known — on the two screens where a customer is choosing an amount and revealing a
   * spendable code, a header that says nothing about where they are is the wrong place to be vague.
   *
   * The pages set their own `Layout title` (the product name, the card name), so these are the titles for
   * anything that reads the route rather than the rendered page — the document title and the header
   * fallback.
   */
  if (/^\/gift-cards\/buy\/[^/]+$/.test(path)) return "Buy a gift card";
  if (/^\/gift-cards\/[^/]+$/.test(path)) return "Gift card";
  return "PulsePay";
}

/**
 * Which primary tab owns a given path.
 *
 * Every destination reachable from a hub maps back to that hub's tab, so the
 * tab bar always shows where the customer is, even four levels deep.
 *
 * Account pages deliberately match no tab: they hang off the header avatar, so
 * highlighting a tab there would imply a second, competing home for them.
 */
const TAB_OWNERSHIP: { tab: string; matches: (path: string) => boolean }[] = [
  {
    /*
     * Home also owns the Pay hub and the two screens under it.
     *
     * Pay stopped being a tab when Fin took the slot, and an owner that is not itself a
     * tab lights nothing — which is the bug this table exists to prevent. Home is the
     * right owner rather than an arbitrary one: "Send money" and "Add money" are buttons
     * on Home's balance card, so Home is where a customer starts both journeys.
     */
    tab: "/dashboard",
    matches: (p) =>
      p === "/dashboard" ||
      p === "/" ||
      p === "/payments" ||
      p === "/transfer" ||
      p === "/add-funds",
  },
  {
    tab: "/money",
    matches: (p) => p === "/money" || p === "/transactions" || p.startsWith("/transactions/"),
  },
  {
    // Fin owns itself now that it is a tab. It used to be owned by Money, which was the
    // only screen linking to it.
    tab: "/fin",
    matches: (p) => p === "/fin" || p === "/money-ai",
  },
  { tab: "/cards", matches: (p) => p === "/cards" },
  {
    tab: "/services",
    matches: (p) =>
      [
        "/services",
        "/airtime",
        "/data",
        "/electricity",
        "/cable",
        "/vault",
        "/subscriptions",
        "/rewards",
        "/support",
        "/faq",
        "/contact",
        "/terms",
        "/privacy",
      ].includes(p) ||
      /*
       * The gift-card sub-paths, matched by prefix rather than listed.
       *
       * `/gift-cards/buy/:code` and `/gift-cards/:id` are both real destinations, and an exact-match list
       * would leave the Services tab unlit on the two screens a customer spends the most time on —
       * `activeTabFor` returns null when nothing matches, so the whole tab bar would look inactive mid
       * purchase.
       */
      p === "/gift-cards" ||
      p.startsWith("/gift-cards/"),
  },
];

export function activeTabFor(path: string): string | null {
  return TAB_OWNERSHIP.find((t) => t.matches(path))?.tab ?? null;
}

/**
 * No existing route was moved or renamed by this rework — the hubs are
 * additions layered over the existing paths, so every bookmark, push
 * notification deep link and email link keeps working unchanged. `/more`
 * redirects to `/services` for links issued before the rename.
 *
 * Note that `/security` is the PUBLIC marketing page about how PulsePay
 * protects customers, while the authenticated security area is
 * `/security-center`. They are deliberately different routes; do not alias one
 * onto the other. (Both were previously also exported as constants that nothing
 * imported — the paths are written literally where they are used.)
 */
