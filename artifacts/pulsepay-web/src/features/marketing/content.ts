/**
 * Everything the public site says, in one place.
 *
 * Layout components contain no copy of their own. Visual values (colour, spacing, type, radius) are
 * tokens in index.css under "Marketing site".
 * Only claim what the product does today: `marketing-claims-match-the-code.test.ts` and
 * `no-vendor-names-in-ui.test.ts` fail the build on common overstatements and vendor names.
 * Fees are not written here. They are read live from `/api/pricing/public`, which uses the same
 * controls as the charging code.
 */
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  ArrowLeftRight,
  BadgeCheck,
  Bell,
  CalendarClock,
  CreditCard,
  Fingerprint,
  KeyRound,
  Landmark,
  Lock,
  MessageCircle,
  Mic,
  PieChart,
  ReceiptText,
  ScanLine,
  ShieldCheck,
  Smartphone,
  Target,
  Tv,
  Wallet,
  Zap,
} from "lucide-react";

export const COMPANY = {
  product: "PulsePay",
  /** Legal operator, as it appears on transactional email. */
  operator: "ENICE Technology Limited",
  supportEmail: "support@pulsepay.com.ng",
  country: "Nigeria",
} as const;

export const NAV = {
  links: [
    { label: "Features", href: "/features" },
    { label: "How it works", href: "/how-it-works" },
    { label: "Security", href: "/security" },
    { label: "Fees", href: "/how-it-works" },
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
  secondaryCta: { label: "See the fees", href: "/how-it-works" },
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

/* Mock data for the phone visuals, mirroring the real app's screens (Home, Pay, Activity, Cards)
   and their labels. Names and figures are illustrative. */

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
  /* A short, illustrative Fin exchange for the phone mockup. Figures line up with the balance
     and spending above. Fin only reads and explains money; it never moves it. */
  fin: {
    spent: 213_400,
    trend: "\u2191 12%",
    messages: [
      { role: "user", text: "Where is my money going?" },
      {
        role: "assistant",
        text: "You\u2019ve spent \u20A6213,400 this month. Most of it was transfers (\u20A696,000) and bills (\u20A661,400). Food is \u20A656,000, a little above last month.",
      },
      { role: "user", text: "Can I afford \u20A6100,000 right now?" },
      {
        role: "assistant",
        text: "Yes, comfortably. You have \u20A6486,250.40, and \u20A6100,000 leaves \u20A6386,250.40 \u2014 still above the \u20A650,000 you keep aside for rent.",
      },
    ] as Array<{ role: "user" | "assistant"; text: string }>,
  },
} as const;

export const SCREEN_LABELS = {
  home: {
    search: "Search",
    account: "PulsePay",
    lastUpdated: "Last updated just now",
    quickAccess: "Quick Access",
    seeAll: "See all",
    actions: ["Transfer", "Airtime", "Data", "Electricity"],
    transactions: "Transactions",
    viewAll: "View All",
  },
  pay: { title: "Review transfer", to: "To", bank: "Bank", account: "Account", amount: "Amount", fee: "Fee", total: "Total", note: "Note", confirm: "Confirm with PIN" },
  activity: { title: "Transactions", filters: ["All", "Money in", "Money out", "Bills"] },
  cards: { title: "Cards", available: "Available balance", actions: ["Add Money", "Details", "Settings", "More"], recent: "Recent transactions", seeAll: "See all" },
  tabs: ["Home", "Money", "Fin", "Cards", "Services"],
} as const;

export type ScreenId = "home" | "pay" | "activity" | "cards" | "fin";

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
    title: "Transfers with the name confirmed first.",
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
  footnote: "All fees are shown before you confirm a payment.",
  loading: "Loading today's fees…",
  unavailable: "We could not load the fee table just now. Every fee is shown in the app before you confirm.",
} as const;

export const SUPPORT = {
  eyebrow: "Support",
  title: "Real help, when you need it.",
  lede: "Locked out, stuck on a payment or just have a question? Reach us the way that suits you.",
  channels: [
    { icon: MessageCircle, title: "Chat in the app", body: "Open Help & support and start a chat. Ask for a person at any point and our team picks it up.", action: null },
    { icon: Landmark, title: "Can't sign in?", body: "Contact us and our support team will help you get back in.", action: { label: "Contact us", href: "/contact" } },
  ] as Array<{ icon: LucideIcon; title: string; body: string; action: { label: string; href: string } | null }>,
} as const;

export const FAQS: Array<{ q: string; a: string }> = [
  {
    q: "Is PulsePay safe?",
    a: "Yes. Your identity details and card numbers are encrypted before they are stored, every payment needs your transaction PIN, and each transaction is screened for fraud as it happens.",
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
    a: "The Vault lets you lock money away until a date you choose, so it is out of reach for impulse spending. The Vault does not pay interest.",
  },
  {
    q: "Which networks can I buy airtime and data for?",
    a: "MTN, Airtel, Glo and T2 (formerly 9mobile).",
  },
];

export const CONTACT = {
  eyebrow: "Contact",
  title: "Can't log in? We're here.",
  lede: "Locked out, have a question or want to give feedback? Our support team replies by email.",
  submit: "Send us a message",
  sending: "Sending…",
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
    `© ${year} ${COMPANY.product}, operated by ${COMPANY.operator}.`,
} as const;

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

/* Landing page. Every figure is either live (fees) or a statement about how the product works;
   there are no customer counts, ratings or testimonials. */

/**
 * Rendered 3D artwork for the landing page (public/brand/3d). Width and height are the files'
 * real pixel sizes, so the browser reserves the right space before the image loads.
 */
export const ART = {
  /** Not an image: "card" draws the real PulsePay card face (CardStack.tsx). */
  card: { src: "", alt: "A PulsePay card", width: 0, height: 0 },
  vault: { src: "/brand/3d/vault.webp", alt: "A coral PulsePay vault with naira coins", width: 1100, height: 989 },
  phone: { src: "/brand/3d/phone.webp", alt: "The PulsePay app on a phone", width: 794, height: 1100 },
  shield: { src: "/brand/3d/shield.webp", alt: "A shield with a tick", width: 1100, height: 1051 },
  coins: { src: "/brand/3d/coins.webp", alt: "Stacks of naira coins", width: 1100, height: 582 },
} as const;

export type ArtKey = keyof typeof ART;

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
    footnote: "The Vault does not pay interest.",
  },

  trust: {
    title: "Built to be trusted with your money",
    items: [
      { icon: KeyRound, text: "Every payment needs your PIN" },
      { icon: ShieldCheck, text: "Every transaction screened for fraud" },
      { icon: MessageCircle, text: "Help in the app and by email" },
    ] as Array<{ icon: LucideIcon; text: string }>,
  },
  useCases: {
    title: ["The account that", "keeps up with you"],
    lede: "Your own account number, bills, cards and a vault, in one place.",
    items: [
      { id: "everyday", title: "For everyday spending", body: "Pay friends, settle bills and top up airtime from one balance.", tone: "hero", icon: Wallet, art: "phone" },
      { id: "bills", title: "For bills that never wait", body: "Electricity tokens, cable and data in a few taps, with a receipt every time.", tone: "ink", icon: Zap, art: "coins" },
      { id: "online", title: "For shopping online", body: "A virtual card for subscriptions and checkouts, frozen whenever you want.", tone: "soft", icon: CreditCard, art: "card" },
      { id: "saving", title: "For money you want to keep", body: "Lock it in the Vault until a date you set, out of reach of impulse.", tone: "panel", icon: Lock, art: "vault" },
    ] as Array<{ id: string; title: string; body: string; tone: "hero" | "ink" | "soft" | "panel"; icon: LucideIcon; art: ArtKey }>,
    cta: { label: "Explore the app", href: "/features" },
  },
  safety: {
    title: ["Safe at", "every step"],
    items: [
      { id: "control", title: "You stay in control", body: "Freeze a card in a tap, and see every payment the moment it happens.", tone: "ink", icon: Lock, art: "phone" },
      { id: "secure", title: "Built-in security", body: "PIN for every payment, biometric sign-in and encryption for your identity and card details.", tone: "soft", icon: ShieldCheck, art: "vault" },
      { id: "fraud", title: "Fraud screening", body: "Every transaction is checked as it happens, and unusual activity is held for review.", tone: "hero", icon: BadgeCheck, art: "shield" },
    ] as Array<{ id: string; title: string; body: string; tone: "hero" | "ink" | "soft"; icon: LucideIcon; art: ArtKey }>,
    link: { label: "How we keep you safe", href: "/security" },
  },
  app: {
    title: ["One app.", "Every payment."],
    lede: "Send money, pay bills, spend with a card and save, all from one app.",
    screens: [
      { id: "home", caption: "Your balance, account and quick actions" },
      { id: "pay", caption: "Every fee shown before you confirm" },
      { id: "fin", caption: "Ask Fin about your money, by voice or text" },
      { id: "cards", caption: "Naira and dollar virtual cards" },
    ] as Array<{ id: ScreenId; caption: string }>,
  },
  mission: {
    title: ["Your money,", "on your terms"],
    lede: "PulsePay makes moving money in Nigeria simple, with clear prices and quick help.",
    cta: { label: "Read about our security", href: "/security" },
  },
  everywhere: {
    title: ["Take PulsePay", "everywhere you go"],
    lede: "Open an account on your phone in minutes. All you need is your phone number and BVN.",
    primary: { label: "Open an account", href: "/signup" },
    secondary: { label: "Log in", href: "/login" },
  },
} as const;

/* ---------------------------------------------------------------------------
 * Fin — PulsePay's in-app financial assistant.
 *
 * Every claim here is grounded in the real feature (api-server ai/prompts/finVoice.ts and the
 * Fin screen in pulsepay-web/src/pages/MoneyAI.tsx):
 *   - Fin READS and explains the customer's own transactions. It never moves money, pays bills
 *     or changes settings, so nothing below promises an action Fin cannot take.
 *   - Voice is real and two-way: you can speak to Fin and it answers aloud (web + mobile).
 *   - Fin understands and replies in Nigerian English and Nigerian Pidgin, matching the message.
 * The interactive demo runs entirely in the browser on the sample figures below; it never calls
 * the API, so visitors can try it without an account.
 * ------------------------------------------------------------------------- */
export const LANDING_FIN = {
  eyebrow: "Meet Fin",
  headline: ["Meet Fin \u2014", "your money has a voice now"],
  lede:
    "Fin is PulsePay's financial assistant. Ask about your money in plain words \u2014 by voice or text, " +
    "in English or Pidgin \u2014 and get a straight answer, read from your own transactions.",
  capabilities: [
    { icon: ReceiptText, title: "Explains your transactions", body: "Ask what a payment was, or why a figure looks off. Fin reads your real history and tells you plainly." },
    { icon: Wallet, title: "Checks balance and spending", body: "Your balance, what you spent this month and how it compares to last \u2014 answered in one question." },
    { icon: PieChart, title: "Shows where money goes", body: "A breakdown by category and by who you paid, including the spending that has jumped since last month." },
    { icon: CalendarClock, title: "Plans around your salary", body: "Works out what is safe to spend before payday, once your bills and the money you set aside are accounted for." },
    { icon: Target, title: "Helps you plan savings", body: "Set a goal and Fin works out what to put aside, and can open a Vault to keep it for you." },
    { icon: Activity, title: "Gives a health check", body: "A read on how your money is doing this month. Not a credit score \u2014 just your money, explained." },
  ] as Array<{ icon: LucideIcon; title: string; body: string }>,
  voice: {
    eyebrow: "Voice and text",
    title: "Talk to Fin. Fin talks back.",
    body:
      "Tap the mic and ask out loud. Fin listens, reads your transactions and answers aloud, a sentence at a " +
      "time as it writes. Prefer to type? That works just the same.",
    points: [
      { icon: Mic, text: "Voice or text, your choice" },
      { icon: MessageCircle, text: "Understands Nigerian English and Pidgin" },
      { icon: Activity, text: "Answers stream in as they are written" },
    ] as Array<{ icon: LucideIcon; text: string }>,
  },
  demo: {
    eyebrow: "Try it",
    title: "See how Fin answers",
    body: "Pick a question. Fin answers from the sample figures below, so you can try it before you open an account.",
    disclaimer: "A demonstration on sample figures. In the app, Fin reads your own transactions.",
    thinking: "Reading your transactions\u2026",
    sample: {
      customer: "Tolu",
      balance: 486_250.4,
      spent: 213_400,
      lastMonthOut: 190_500,
      paydayLabel: "30 November",
      setAside: 50_000,
      safeToSpend: 199_600,
      perDay: 6_438.7,
      affordCheck: 100_000,
      categories: [
        { label: "Transfers", amount: 96_000 },
        { label: "Bills & utilities", amount: 61_400 },
        { label: "Food & groceries", amount: 56_000 },
      ],
      bills: [
        { label: "Electricity", amount: 15_000, due: "in 3 days" },
        { label: "Cable TV", amount: 12_500, due: "on 28 Nov" },
      ],
    },
    /* Questions are the real opener prompts from the Fin screen (plus one in Pidgin). The answers
       are computed from `sample` in FinShowcase.tsx, not written out here, so they always match the
       figures shown. */
    prompts: [
      { id: "spending", question: "Where is my money going?" },
      { id: "afford", question: "Can I afford \u20A6100,000 right now?" },
      { id: "bills", question: "What bills do I have coming up?" },
      { id: "health", question: "How am I doing this month?" },
      { id: "cutback", question: "What should I cut back on?" },
      { id: "pidgin", question: "Abeg, how much I fit spend till my salary?", lang: "pidgin" },
    ] as Array<{ id: string; question: string; lang?: "pidgin" }>,
  },
  cta: {
    title: "Open an account and meet Fin.",
    body: "Fin comes built in. Sign up with your phone number and BVN, and ask your first question in minutes.",
    primary: { label: "Open a free account", href: "/signup" },
    secondary: { label: "See how it works", href: "/how-it-works" },
  },
} as const;

export type FinSample = typeof LANDING_FIN.demo.sample;
