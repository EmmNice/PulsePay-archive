/**
 * Everything the public site says, in one place.
 *
 * Layout components render whatever is here and contain no copy of their own, so a wording
 * change, a new FAQ or a reordered section is an edit to this file. Visual values (colour,
 * spacing, type, radius) are tokens in index.css under "Marketing site".
 *
 * Rules for editing:
 * - Only claim what the product does today. `marketing-claims-match-the-code.test.ts` and
 *   `no-vendor-names-in-ui.test.ts` fail the build on the common overstatements and vendor names.
 * - Fees are NOT written here. They are read live from `/api/pricing/public`, which reads the same
 *   controls the charging code uses, so the site cannot advertise a price the app does not charge.
 */
import type { LucideIcon } from "lucide-react";
import {
  ArrowLeftRight,
  BadgeCheck,
  Bell,
  CreditCard,
  Fingerprint,
  KeyRound,
  Landmark,
  Lock,
  Mail,
  MessageCircle,
  ReceiptText,
  ScanLine,
  ShieldCheck,
  Smartphone,
  Tv,
  Wallet,
  Zap,
} from "lucide-react";

export const COMPANY = {
  product: "PulsePay",
  /** Legal operator, as it appears on transactional email. */
  operator: "ENICE Technology Limited",
  supportEmail: "support@pulsepay.com.ng",
  /** Who holds the money. Deliberately generic — see no-vendor-names-in-ui.test.ts. */
  custody: "Your money is held with a licensed financial institution.",
  country: "Nigeria",
} as const;

export const NAV = {
  links: [
    { label: "Features", href: "/features" },
    { label: "How it works", href: "/how-it-works" },
    { label: "Security", href: "/security" },
    { label: "Fees", href: "#fees" },
    { label: "FAQ", href: "/faq" },
  ],
  signIn: "Log in",
  signUp: "Open an account",
} as const;

export const HERO = {
  headline: ["The easy way to", "move money in Nigeria"],
  lede:
    "Send to any Nigerian bank, pay your bills and spend online with a PulsePay card. " +
    "You see the fee before you confirm, every time.",
  primaryCta: { label: "Open a free account", href: "/signup" },
  secondaryCta: { label: "See the fees", href: "#fees" },
  assurances: ["Account number in minutes", "Every payment needs your PIN", "Fees shown upfront"],
} as const;

export const CALCULATOR = {
  title: "Send to any Nigerian bank",
  youSend: "You send",
  fee: "Transfer fee",
  total: "Total debited",
  recipientGets: "They receive",
  arrives: "Arrives",
  arrivesValue: "Usually within 10 minutes",
  defaultAmount: 50_000,
  quickAmounts: [5_000, 20_000, 50_000, 200_000],
  cta: { label: "Send money now", href: "/signup" },
  loading: "Checking today's fee…",
  unavailable: "The fee is shown in the app before you confirm.",
  belowMinimum: (min: string) => `The smallest bank transfer is ${min}.`,
} as const;

/* ── Product screens ─────────────────────────────────────────────────────────
   Mock data for the phone visuals. These mirror the real app's screens (Home,
   Pay, Activity, Cards) and their labels. Names and figures are illustrative. */

export interface MockTransaction {
  title: string;
  subtitle: string;
  amount: number;
  direction: "in" | "out";
  icon: LucideIcon;
}

export const MOCK = {
  customer: { firstName: "Tolu", initials: "TA" },
  balance: 486_250.4,
  accountNumber: "8123 456 790",
  accountName: "Tolu Adeyemi",
  transactions: [
    { title: "Bank transfer", subtitle: "To Chinedu Okafor · Today, 09:41", amount: 25_000, direction: "out", icon: ArrowLeftRight },
    { title: "Money received", subtitle: "From Halima Bello · Today, 08:12", amount: 120_000, direction: "in", icon: Wallet },
    { title: "Electricity", subtitle: "Prepaid token · Yesterday", amount: 15_000, direction: "out", icon: Zap },
    { title: "Airtime", subtitle: "MTN 0803 *** 4567 · Yesterday", amount: 2_000, direction: "out", icon: Smartphone },
    { title: "Cable TV", subtitle: "Monthly bouquet · Mon", amount: 12_500, direction: "out", icon: Tv },
    { title: "Card top-up", subtitle: "Dollar card · Mon", amount: 30_000, direction: "out", icon: CreditCard },
  ] satisfies MockTransaction[],
  transfer: {
    recipient: "Chinedu Okafor",
    bank: "Guaranty Trust Bank",
    account: "•••• 6789",
    amount: 25_000,
    note: "Rent balance",
  },
  card: { label: "Dollar card", last4: "4821", balance: "$184.20", network: "Virtual card" },
} as const;

export const SCREEN_LABELS = {
  home: { greeting: "Good morning", balance: "Total balance", wallet: "NGN Wallet", add: "Add Money", send: "Send Money", recent: "Recent activity", seeAll: "See all", accountNumber: "Account number" },
  pay: { title: "Review transfer", to: "To", bank: "Bank", account: "Account", amount: "Amount", fee: "Fee", total: "Total", note: "Note", confirm: "Confirm with PIN" },
  activity: { title: "Activity", filters: ["All", "Money in", "Money out", "Bills"] },
  cards: { title: "Cards", freeze: "Freeze", details: "Details", topUp: "Top up" },
  tabs: ["Home", "Pay", "Bills", "Cards", "More"],
} as const;

export type ScreenId = "home" | "pay" | "activity" | "cards";

export const PRODUCT_ROWS: Array<{
  id: string;
  eyebrow: string;
  title: string;
  body: string;
  points: string[];
  screen: ScreenId;
}> = [
  {
    id: "send",
    eyebrow: "Send money",
    title: "Pay anyone, at any Nigerian bank.",
    body:
      "Enter an account number and we confirm the name before you send. The fee and the total are on the review screen, and nothing moves until you enter your PIN.",
    points: ["Name check before you pay", "Fee and total shown before you confirm", "A receipt for every transfer"],
    screen: "pay",
  },
  {
    id: "account",
    eyebrow: "Your account",
    title: "Your own account number, from day one.",
    body:
      "Verify your BVN and you get a dedicated account number. Anyone can pay you from any bank, and the money shows in your balance as it lands.",
    points: ["Receive from any bank", "Instant alerts for money in and out", "Balance and activity on one screen"],
    screen: "home",
  },
  {
    id: "history",
    eyebrow: "Activity",
    title: "Every naira, accounted for.",
    body:
      "See where your money went, filter by money in, money out or bills, and open any transaction for its full receipt and reference.",
    points: ["Filter by money in, out or bills", "Share a receipt in two taps", "Download statements"],
    screen: "activity",
  },
  {
    id: "cards",
    eyebrow: "Cards",
    title: "Spend online with a virtual card.",
    body:
      "Create a naira or dollar virtual card in the app and pay for subscriptions and shopping online. Freeze it in one tap if something looks wrong.",
    points: ["Naira and dollar cards", "Freeze and unfreeze instantly", "Card fees shown before you create one"],
    screen: "cards",
  },
];

export const SERVICES: Array<{ icon: LucideIcon; title: string; body: string }> = [
  { icon: ArrowLeftRight, title: "Transfers", body: "To any Nigerian bank or another PulsePay account." },
  { icon: Smartphone, title: "Airtime & data", body: "MTN, Airtel, Glo and T2, delivered in seconds." },
  { icon: Zap, title: "Electricity", body: "Buy prepaid tokens for the major discos." },
  { icon: Tv, title: "Cable TV", body: "Renew your bouquet without leaving the app." },
  { icon: CreditCard, title: "Virtual cards", body: "Naira and dollar cards for online payments." },
  { icon: Lock, title: "Vault", body: "Lock money away until the date you choose." },
  { icon: ScanLine, title: "QR payments", body: "Scan to pay, or show your code to get paid." },
  { icon: ReceiptText, title: "Statements", body: "Account statements whenever you need them." },
];

export const SECURITY = {
  eyebrow: "Security",
  title: "Built to protect your money first.",
  lede:
    "Security is not a setting you have to find. These protections are on for every account, every time.",
  custody: COMPANY.custody,
  points: [
    { icon: KeyRound, title: "Your PIN, checked on our servers", body: "Every payment needs your transaction PIN, and we verify it server-side. Too many wrong attempts lock the PIN." },
    { icon: Fingerprint, title: "Biometric and PIN sign-in", body: "Unlock the app with your fingerprint or face, and confirm sensitive changes with a one-time code." },
    { icon: ShieldCheck, title: "Encrypted where it matters", body: "Your identity details and card numbers are encrypted before they are stored, and every connection uses TLS." },
    { icon: Bell, title: "Alerts the moment money moves", body: "Get a notification and an email for money in and money out, so nothing happens without you knowing." },
    { icon: Smartphone, title: "One account, one device", body: "Signing in on a new phone needs verification, so a stolen password is not enough on its own." },
    { icon: BadgeCheck, title: "Fraud screening on every payment", body: "Each transaction is checked as it happens, and unusual activity is held for review." },
  ] as Array<{ icon: LucideIcon; title: string; body: string }>,
  cta: { label: "How we keep you safe", href: "/security" },
} as const;

export const FEES = {
  eyebrow: "Fees",
  title: "Clear fees. Shown before you pay.",
  lede: "These are today's prices, read live from the same settings the app charges by.",
  rows: {
    bankTransfer: "Transfer to another bank",
    pulsepayTransfer: "Transfer to a PulsePay account",
    deposit: "Receiving money",
    bills: "Airtime, data and bills",
    usdCard: "Dollar virtual card",
    ngnCard: "Naira virtual card",
  },
  words: {
    free: "Free",
    flat: (fee: string) => `${fee} per transfer`,
    from: (fee: string) => `From ${fee}`,
    allowance: (n: number, fee: string) => `${n} free a day, then ${fee}`,
    depositPercent: (pct: string, cap: string | null) => (cap ? `${pct}, capped at ${cap}` : pct),
    noConvenienceFee: "You pay the price shown",
    convenienceFee: "Any service fee is shown before you pay",
    card: (issue: string, monthly: string) => `${issue} to create, ${monthly} a month`,
    ngnCard: (issue: string) => `${issue} to create, nothing after that`,
    minimum: (min: string) => `Minimum bank transfer ${min}.`,
  },
  footnote: "Every fee appears on the review screen before you enter your PIN. If it is not shown, you are not charged it.",
  loading: "Loading today's fees…",
  unavailable: "We could not load the fee table just now. Every fee is shown in the app before you confirm.",
} as const;

export const SUPPORT = {
  eyebrow: "Support",
  title: "Real help, when you need it.",
  lede: "Locked out, stuck on a payment or just have a question? Reach us the way that suits you.",
  channels: [
    { icon: MessageCircle, title: "Chat in the app", body: "Open Help & support and start a chat. Ask for a person at any point and our team picks it up.", action: null },
    { icon: Mail, title: "Email us", body: `Write to ${COMPANY.supportEmail} and we reply to the address you wrote from.`, action: { label: "Email support", href: `mailto:${COMPANY.supportEmail}` } },
    { icon: Landmark, title: "Can't sign in?", body: "Use the form below. It reaches the same support team without needing your account.", action: { label: "Send a message", href: "#contact" } },
  ] as Array<{ icon: LucideIcon; title: string; body: string; action: { label: string; href: string } | null }>,
} as const;

export const FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Is PulsePay safe?",
    a: "Yes. Your identity details and card numbers are encrypted before they are stored, every payment needs your transaction PIN, and each transaction is screened for fraud as it happens. Your money is held with a licensed financial institution.",
  },
  {
    q: "How do I add money?",
    a: "After you verify your BVN you get a dedicated account number. Transfer to it from any Nigerian bank and the money appears in your balance.",
  },
  {
    q: "What does a transfer cost?",
    a: "The fee table on this page shows today's prices. Whatever the fee, the app shows it on the review screen before you enter your PIN.",
  },
  {
    q: "How does the dollar card work?",
    a: "Create a dollar virtual card in the Cards tab, top it up from your naira balance, and use it on websites that accept cards. Dollar cards need Tier 2 verification.",
  },
  {
    q: "What is the Vault?",
    a: "The Vault lets you lock money away until a date you choose, so it is out of reach for impulse spending. It is a discipline tool and does not pay interest.",
  },
  {
    q: "Which networks can I buy airtime and data for?",
    a: "MTN, Airtel, Glo and T2 (formerly 9mobile).",
  },
];

export const CONTACT = {
  eyebrow: "Contact",
  title: "Can't log in? We're here.",
  lede: "Locked out, got a question, or want to leave feedback? Send us a message and our support team will reply to your email.",
  submit: "Send message",
  sending: "Sending…",
  alt: "Or email us at",
} as const;

export const FINAL_CTA = {
  title: "Your money, moving the way you want.",
  lede: "Open an account in minutes. All you need is your phone number and BVN.",
  cta: { label: "Open a free account", href: "/signup" },
  secondary: { label: "Log in", href: "/login" },
} as const;

export const FOOTER = {
  blurb: "PulsePay is a Nigerian money app for transfers, bills and cards.",
  columns: [
    {
      title: "Product",
      links: [
        { label: "Features", href: "/features" },
        { label: "How it works", href: "/how-it-works" },
        { label: "Security", href: "/security" },
        { label: "FAQ", href: "/faq" },
      ],
    },
    {
      title: "Help",
      links: [
        { label: "Contact us", href: "/contact" },
        { label: "Email support", href: `mailto:${COMPANY.supportEmail}` },
      ],
    },
    {
      title: "Legal",
      links: [
        { label: "Privacy policy", href: "/privacy", testId: "link-footer-privacy" },
        { label: "Terms of service", href: "/terms", testId: "link-footer-terms" },
      ],
    },
  ] as Array<{ title: string; links: Array<{ label: string; href: string; testId?: string }> }>,
  legal: (year: number) =>
    `© ${year} ${COMPANY.product}, operated by ${COMPANY.operator}. ${COMPANY.custody}`,
} as const;

/* ── Inner pages ─────────────────────────────────────────────────────────── */

export const PAGES = {
  features: {
    eyebrow: "Features",
    title: "Everything you need to move money.",
    lede: "Transfers, bills, cards and a vault, in one app built for Nigeria.",
  },
  howItWorks: {
    eyebrow: "How it works",
    title: "Up and running in three steps.",
    lede: "No branch visit and no paperwork. Set up on your phone and start paying in minutes.",
    steps: [
      { title: "Create your account", body: "Sign up with your phone number and email, then set your transaction PIN." },
      { title: "Verify your BVN", body: "Confirm your identity and we request your dedicated account number." },
      { title: "Add money and pay", body: "Transfer into your account from any bank, then send, pay bills or create a card." },
    ],
  },
  security: {
    eyebrow: "Security",
    title: "Your money, protected at every step.",
    lede: "How PulsePay keeps your account and your money safe.",
  },
  faq: {
    eyebrow: "FAQ",
    title: "Questions, answered.",
    lede: "What people ask before they open a PulsePay account.",
  },
  contact: {
    eyebrow: "Contact",
    title: "Talk to us.",
    lede: "Have a question, some feedback or need a hand? Send a message and we will reply by email.",
  },
} as const;

/* ── Landing page, section by section ──────────────────────────────────────
   The order and shape follow a "big type, three hero cards, panels" layout.
   Every figure here is either live (fees) or a statement about how the
   product works; there are no customer counts, ratings or testimonials,
   because PulsePay has none it can stand behind yet. */

export const LANDING = {
  hero: {
    headline: ["The money app", "built for Nigeria"],
    lede: "Send to any bank, pay bills and spend online, with every fee shown before you pay.",
    primary: { label: "Open an account in minutes", href: "/signup" },
    secondary: { label: "Send money now", href: "#send" },
  },
  heroCards: {
    cards: {
      title: "Virtual cards",
      body: "Naira and dollar cards for subscriptions and shopping online. Freeze one in a tap.",
      link: { label: "Find out more", href: "/features" },
    },
    send: {
      title: "Bank transfers",
      body: "Pay anyone at any Nigerian bank. The fee is on the screen before you enter your PIN.",
      link: { label: "Find out more", href: "/features" },
    },
    vault: {
      title: "Lock it in the Vault",
      body: "Put money out of reach until the date you choose, so it is there when you need it.",
      link: { label: "Find out more", href: "/features" },
      chart: [
        { label: "Jan", value: 0.34 },
        { label: "Feb", value: 0.48 },
        { label: "Mar", value: 0.42 },
        { label: "Apr", value: 0.66 },
        { label: "May", value: 0.88 },
      ],
    },
    footnote: "Vault chart is illustrative. The Vault is a discipline tool and does not pay interest.",
  },
  feePanel: {
    title: ["No surprises.", "Just the fee, upfront."],
    lede: "Every price below is read live from the same settings the app charges by. Nothing is added at the end.",
    primary: { label: "Send money now", href: "/signup" },
    secondary: { label: "How transfers work", href: "/how-it-works" },
    note: "Prices update here the moment they change in the app.",
  },
  trust: {
    title: "Built to be trusted with your money",
    items: [
      { icon: KeyRound, text: "Every payment needs your PIN" },
      { icon: Landmark, text: "Money held with a licensed financial institution" },
      { icon: MessageCircle, text: "Help in the app and by email" },
    ] as Array<{ icon: LucideIcon; text: string }>,
  },
  useCases: {
    title: ["The account that", "keeps up with you"],
    lede: "Your own account number, bills, cards and a vault, in one place.",
    items: [
      { id: "everyday", title: "For everyday spending", body: "Pay friends, settle bills and top up airtime from one balance.", tone: "hero", icon: Wallet },
      { id: "bills", title: "For bills that never wait", body: "Electricity tokens, cable and data in a few taps, with a receipt every time.", tone: "ink", icon: Zap },
      { id: "online", title: "For shopping online", body: "A virtual card for subscriptions and checkouts, frozen whenever you want.", tone: "soft", icon: CreditCard },
      { id: "saving", title: "For money you want to keep", body: "Lock it in the Vault until a date you set, out of reach of impulse.", tone: "panel", icon: Lock },
    ] as Array<{ id: string; title: string; body: string; tone: "hero" | "ink" | "soft" | "panel"; icon: LucideIcon }>,
    cta: { label: "Explore the app", href: "/features" },
  },
  safety: {
    title: ["Safe at", "every step"],
    items: [
      { id: "held", title: "Licensed custody", body: "Your money is held with a licensed financial institution, not on our balance sheet.", tone: "ink", icon: Landmark },
      { id: "secure", title: "Built-in security", body: "PIN for every payment, biometric sign-in and encryption for your identity and card details.", tone: "soft", icon: ShieldCheck },
      { id: "fraud", title: "Fraud screening", body: "Every transaction is checked as it happens, and unusual activity is held for review.", tone: "hero", icon: BadgeCheck },
    ] as Array<{ id: string; title: string; body: string; tone: "hero" | "ink" | "soft"; icon: LucideIcon }>,
    link: { label: "How we keep you safe", href: "/security" },
  },
  app: {
    title: ["One app.", "Every payment."],
    lede: "These are the real PulsePay screens. Transfer, track and spend without switching apps.",
    screens: [
      { id: "home", caption: "Your balance and account number" },
      { id: "pay", caption: "Fee and total before you confirm" },
      { id: "activity", caption: "Every transaction, with its receipt" },
      { id: "cards", caption: "Virtual cards you control" },
    ] as Array<{ id: ScreenId; caption: string }>,
  },
  mission: {
    title: ["Your money,", "on your terms"],
    lede: "We are building PulsePay to make moving money in Nigeria simple and honest: clear prices, quick help and no small print waiting for you later.",
    cta: { label: "Read about our security", href: "/security" },
  },
  everywhere: {
    title: ["Take PulsePay", "everywhere you go"],
    lede: "Open an account on your phone in minutes. All you need is your phone number and BVN.",
    primary: { label: "Open an account", href: "/signup" },
    secondary: { label: "Log in", href: "/login" },
  },
  footnotes: [
    "Transfers to other banks usually arrive within 10 minutes. Timing depends on the receiving bank and on checks that protect your account.",
    "Fees shown are today's prices from the PulsePay app. The review screen in the app is always the final word on what you pay.",
    "The Vault is a discipline tool. It does not pay interest or returns.",
    "Dollar virtual cards need Tier 2 verification.",
  ],
} as const;
