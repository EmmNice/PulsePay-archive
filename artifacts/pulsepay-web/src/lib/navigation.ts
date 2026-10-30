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
  PieChart,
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

export type NavItem = {
  href: string;
  label: string;
  description?: string;
  icon: LucideIcon | ComponentType<{ className?: string }>;
  activeIcon?: ComponentType<{ className?: string }>;
};

export type NavGroup = {
  id: string;
  title: string;
  items: NavItem[];
};

export const PRIMARY_TABS: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/money", label: "Money", icon: Banknote },
  { href: "/fin", label: "Fin", icon: FinTabMark, activeIcon: FinTabMarkActive },
  { href: "/cards", label: "Cards", icon: CreditCard },
  { href: "/services", label: "Services", icon: LayoutGrid },
];

export const ACCOUNT_PATH = "/account";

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

export const SERVICE_GROUPS: NavGroup[] = [
  {
    id: "saving-scheduled",
    title: "Saving and scheduled",
    items: [
      {
        href: "/money-manager",
        label: "Money Manager",
        description: "Safe to spend, salary plan, budgets, bills and insights",
        icon: PieChart,
      },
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
    id: "requests",
    title: "Requests",
    items: [
      {
        href: "/name-change",
        label: "Name and date of birth",
        description: "Request a correction to your name or date of birth",
        icon: Pencil,
      },
    ],
  },
  {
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

const PAGE_TITLES: Record<string, string> = {
  "/money": "Money",
  "/money-manager": "Money Manager",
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
  if (/^\/gift-cards\/buy\/[^/]+$/.test(path)) return "Buy a gift card";
  if (/^\/gift-cards\/[^/]+$/.test(path)) return "Gift card";
  return "PulsePay";
}

const TAB_OWNERSHIP: { tab: string; matches: (path: string) => boolean }[] = [
  {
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
