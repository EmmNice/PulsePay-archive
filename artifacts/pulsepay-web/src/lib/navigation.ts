import type { ComponentType } from "react";
import {
  ArrowLeftRight,
  Banknote,
  Bell,
  CreditCard,
  FileText,
  HeadphonesIcon,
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

/**
 * PulsePay information architecture — single source of truth.
 *
 * Phase 1 found 12 flat destinations: four bottom tabs plus an eight-item
 * "More" sheet that dumped Airtime, Data, Electricity, Cable, Vault,
 * Subscriptions, Fund Wallet and Support next to each other with no grouping.
 * Every service was its own top-level destination, so nothing communicated
 * hierarchy and the customer had to remember where things lived.
 *
 * The structure below has five destinations. Related services are grouped
 * behind them:
 *
 *   Home      balance, primary actions, recent activity, alerts
 *   Money     where the money went — cash flow, spending, full history
 *   Pay       every way to move or spend money, in one hub
 *   Cards     virtual card management
 *   More      identity, security, settings, support, legal
 *
 * Keeping this in one module means the tab bar, the hub pages, the page titles
 * and the redirects cannot drift out of sync.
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
  { href: "/payments", label: "Pay", icon: LayoutGrid },
  { href: "/cards", label: "Cards", icon: CreditCard },
  { href: "/more", label: "More", icon: UserCircle },
];

/* -------------------------------------------------------------------------- */
/* Pay hub                                                                    */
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
  {
    id: "bills",
    title: "Bills and top-ups",
    items: [
      { href: "/airtime", label: "Airtime", description: "All networks", icon: Smartphone },
      { href: "/data", label: "Data", description: "Buy a data bundle", icon: Wifi },
      { href: "/electricity", label: "Electricity", description: "Prepaid and postpaid", icon: Zap },
      { href: "/cable", label: "Cable TV", description: "Renew your subscription", icon: Tv },
    ],
  },
  {
    id: "scheduled",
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
        label: "Subscriptions",
        description: "Recurring payments you have set up",
        icon: Repeat,
      },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* More hub                                                                   */
/* -------------------------------------------------------------------------- */

export const MORE_GROUPS: NavGroup[] = [
  {
    id: "account",
    title: "Account",
    items: [
      {
        href: "/profile",
        label: "Personal details",
        description: "Name, phone, email and address",
        icon: UserCircle,
      },
      {
        href: "/kyc",
        label: "Identity verification",
        description: "Your tier and limits",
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
        description: "PIN, devices, sessions and login activity",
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
        label: "Settings",
        description: "App, privacy and payment preferences",
        icon: Settings,
      },
    ],
  },
  {
    id: "help",
    title: "Help and legal",
    items: [
      {
        href: "/support",
        label: "Help and support",
        description: "Chat with us or browse answers",
        icon: HeadphonesIcon,
      },
      { href: "/terms", label: "Terms of service", icon: FileText },
      { href: "/privacy", label: "Privacy policy", icon: FileText },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Money hub                                                                  */
/* -------------------------------------------------------------------------- */

export const MONEY_ITEMS: NavItem[] = [
  {
    href: "/transactions",
    label: "All transactions",
    description: "Search and filter your full history",
    icon: Receipt,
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
  "/more": "More",
  "/transactions": "Transactions",
  "/transfer": "Send money",
  "/cards": "Cards",
  "/airtime": "Airtime",
  "/data": "Data",
  "/electricity": "Electricity",
  "/cable": "Cable TV",
  "/vault": "Pulse Vault",
  "/subscriptions": "Subscriptions",
  "/add-funds": "Add money",
  "/support": "Help and support",
  "/profile": "Personal details",
  "/settings": "Settings",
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
 */
const TAB_OWNERSHIP: { tab: string; matches: (path: string) => boolean }[] = [
  { tab: "/dashboard", matches: (p) => p === "/dashboard" || p === "/" },
  {
    tab: "/money",
    matches: (p) => p === "/money" || p === "/transactions" || p.startsWith("/transactions/"),
  },
  {
    tab: "/payments",
    matches: (p) =>
      [
        "/payments",
        "/transfer",
        "/add-funds",
        "/airtime",
        "/data",
        "/electricity",
        "/cable",
        "/vault",
        "/subscriptions",
      ].includes(p),
  },
  { tab: "/cards", matches: (p) => p === "/cards" },
  {
    tab: "/more",
    matches: (p) =>
      [
        "/more",
        "/profile",
        "/settings",
        "/security-center",
        "/notifications",
        "/kyc",
        "/support",
        "/terms",
        "/privacy",
      ].includes(p),
  },
];

export function activeTabFor(path: string): string | null {
  return TAB_OWNERSHIP.find((t) => t.matches(path))?.tab ?? null;
}

/**
 * No existing route was moved or renamed by this rework — the five hubs are
 * additions layered over the existing paths, so every bookmark, push
 * notification deep link and email link keeps working unchanged.
 *
 * Note that `/security` is the PUBLIC marketing page about how PulsePay
 * protects customers. The authenticated security area is `/security-center`.
 * They are deliberately different routes; do not alias one onto the other.
 */
export const SECURITY_MARKETING_PATH = "/security";
export const SECURITY_CENTRE_PATH = "/security-center";
