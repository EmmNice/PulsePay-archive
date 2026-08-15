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
  PiggyBank,
  Receipt,
  Repeat,
  Settings,
  ShieldCheck,
  Smartphone,
  Tv,
  UserCircle,
  Wallet,
  Wifi,
  Zap,
} from "lucide-react";
import { PulseAssistMark } from "@/components/brand/AssistMark";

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
 *   Pay       moving money: send and add
 *   Cards     virtual card management
 *   Services  bills and top-ups, saving, scheduled, support, legal
 *
 * The previous "More" tab was both a services drawer and a second account
 * menu, and the header avatar pointed at it — so the avatar and the tab were
 * the same destination, and account settings existed twice. "More" is gone.
 * Every destination below appears exactly once. If you are about to add a row
 * to two groups, the answer is that it belongs to one of them.
 */

export type NavItem = {
  href: string;
  label: string;
  /** Short supporting line shown on hub pages. Omitted in the tab bar. */
  description?: string;
  icon: LucideIcon | ComponentType<{ className?: string }>;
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
  { href: "/payments", label: "Pay", icon: ArrowLeftRight },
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
  {
    id: "bills",
    title: "Payments and bills",
    items: [
      { href: "/airtime", label: "Airtime", description: "All networks", icon: Smartphone },
      { href: "/data", label: "Data", description: "Buy a data bundle", icon: Wifi },
      { href: "/electricity", label: "Electricity", description: "Prepaid and postpaid", icon: Zap },
      { href: "/cable", label: "Cable TV", description: "Renew your subscription", icon: Tv },
    ],
  },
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
    id: "rewards",
    title: "Rewards",
    items: [
      {
        href: "/rewards",
        label: "Refer and earn",
        description: "Share your code and earn free transfers",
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
  "/subscriptions": "Scheduled payments",
  "/rewards": "Rewards",
  "/fin": "Fin",
  "/add-funds": "Add money",
  "/support": "Help and support",
  "/faq": "FAQs",
  "/contact": "Contact us",
  "/profile": "Personal details",
  "/settings": "App preferences",
  "/security-center": "Security centre",
  "/notifications": "Notifications",
  "/kyc": "Identity verification",
};

export function pageTitleFor(path: string): string {
  if (PAGE_TITLES[path]) return PAGE_TITLES[path];
  if (/^\/transactions\/[^/]+$/.test(path)) return "Transaction details";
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
  { tab: "/dashboard", matches: (p) => p === "/dashboard" || p === "/" },
  {
    // Fin belongs to Money: that is the only screen that links to it, and with no
    // owner the bottom bar showed no active tab at all while Fin was open.
    tab: "/money",
    matches: (p) =>
      p === "/money" ||
      p === "/fin" ||
      p === "/transactions" ||
      p.startsWith("/transactions/"),
  },
  {
    tab: "/payments",
    matches: (p) => ["/payments", "/transfer", "/add-funds"].includes(p),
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
      ].includes(p),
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
