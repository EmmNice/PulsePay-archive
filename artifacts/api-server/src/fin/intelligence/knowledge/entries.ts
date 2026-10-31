/*
 * Fin's curated financial knowledge.
 *
 * Fin answers general money questions from these entries instead of from whatever the model happens
 * to remember. Each entry says what kind of statement it is, where it comes from, when it was last
 * checked, and when it must be checked again. An entry past its review date is still used, but Fin
 * is told it may be out of date and says so.
 *
 * Rules for adding an entry:
 *  - Regulations and official figures need a primary or reputable secondary source, and the figure
 *    must match it exactly. If sources disagree, say so in the entry rather than pick one.
 *  - Anything that changes often (policy rate, inflation, treasury bill yields, exchange rates) is
 *    marked `volatile` and carries NO figure. Fin does not have live market data and must not quote it.
 *  - Guidelines are labelled as guidelines ("a common rule of thumb"), never as rules.
 *
 * Last full review: 31 October 2026.
 */

export type KnowledgeTopic =
  | "budgeting"
  | "salary"
  | "savings"
  | "emergency_fund"
  | "debt"
  | "credit"
  | "investments"
  | "risk"
  | "insurance"
  | "tax"
  | "pension"
  | "planning"
  | "household"
  | "consumer_protection"
  | "banking";

export type KnowledgeKind = "regulation" | "official_figure" | "guideline" | "education";

export interface KnowledgeSource {
  name: string;
  url: string;
}

export interface KnowledgeEntry {
  id: string;
  title: string;
  topics: KnowledgeTopic[];
  /** Words and phrases that make this entry relevant. Matched on word boundaries, case-insensitive. */
  keywords: string[];
  kind: KnowledgeKind;
  jurisdiction: "NG" | "general";
  /** What Fin may say. Short, factual, in the order it matters. */
  facts: string[];
  /** Naira figures stated in `facts`, so the reply check accepts them. */
  figures?: number[];
  sources: KnowledgeSource[];
  verifiedAt: string;
  reviewAfter: string;
  /** Changes too often to quote a figure. Fin must point to the source instead. */
  volatile?: boolean;
}

const VERIFIED = "2026-10-31";
const REVIEW_YEARLY = "2027-10-31";
const REVIEW_HALF_YEAR = "2027-04-30";

const PULSEPAY_GUIDANCE: KnowledgeSource = { name: "PulsePay financial guidance (internal)", url: "https://pulsepay.com.ng/learn" };

export const KNOWLEDGE: readonly KnowledgeEntry[] = [
  // ── Tax ───────────────────────────────────────────────────────────────────
  {
    id: "tax-nta-2025-bands",
    title: "Personal income tax bands (Nigeria Tax Act 2025)",
    topics: ["tax", "salary"],
    keywords: ["tax", "paye", "income tax", "tax band", "tax bands", "tax free", "nta", "nigeria tax act", "take home", "take-home", "net pay", "deduction", "deducted"],
    kind: "regulation",
    jurisdiction: "NG",
    facts: [
      "The Nigeria Tax Act 2025 took effect on 1 January 2026.",
      "The first ₦800,000 of annual chargeable income is taxed at 0%.",
      "The next ₦2,200,000 (up to ₦3,000,000) is taxed at 15%; the next ₦9,000,000 (up to ₦12,000,000) at 18%; the next ₦13,000,000 (up to ₦25,000,000) at 21%; the next ₦25,000,000 (up to ₦50,000,000) at 23%; anything above ₦50,000,000 at 25%.",
      "Tax is worked out on chargeable income: gross income minus allowed deductions such as pension contributions and rent relief.",
      "Any PAYE figure Fin gives is an estimate. The employer's payroll and the tax authority's assessment are what count.",
    ],
    figures: [800_000, 2_200_000, 3_000_000, 9_000_000, 12_000_000, 13_000_000, 25_000_000, 50_000_000],
    sources: [
      { name: "Leadership (citing the Joint Revenue Board), Oct 2026", url: "https://leadership.ng/nano-traders-earning-n12m-or-less-now-tax-exempt-says-jrb/" },
      { name: "Union Bank: New tax laws now in effect", url: "https://unionbankng.com/resources-2/new-tax-laws-are-now-in-effect-what-union-bank-customers-need-to-know/" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "tax-rent-relief",
    title: "Rent relief",
    topics: ["tax", "household"],
    keywords: ["rent relief", "rent", "cra", "consolidated relief", "relief", "landlord", "tenancy", "lease"],
    kind: "regulation",
    jurisdiction: "NG",
    facts: [
      "Under the Nigeria Tax Act 2025 the old Consolidated Relief Allowance is replaced by rent relief.",
      "Rent relief is 20% of the annual rent paid for your home, up to a maximum of ₦500,000, whichever is lower.",
      "It has to be claimed: you declare the rent you actually pay, and employers may ask for a receipt or tenancy agreement.",
    ],
    figures: [500_000],
    sources: [
      { name: "Legit.ng quoting the Act", url: "https://www.legit.ng/business-economy/industry/1667292-tax-act-2025-nigeria-introduces-rent-relief-benefit-income-taxpayers/" },
      { name: "DLA Piper: payroll taxes under Nigeria's new regime", url: "https://knowledge.dlapiper.com/dlapiperknowledge/globalemploymentlatestdevelopments/2026/payroll-taxes-and-employer-liability-closing-the-compliance-gap-under-nigerias-new-tax-regime" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },

  // ── Pension and statutory deductions ──────────────────────────────────────
  {
    id: "pension-contributory-scheme",
    title: "Contributory pension scheme",
    topics: ["pension", "salary", "planning"],
    keywords: ["pension", "rsa", "retirement savings account", "pfa", "pencom", "retire", "retirement", "8%", "employer contribution"],
    kind: "regulation",
    jurisdiction: "NG",
    facts: [
      "Under the Pension Reform Act 2014 the minimum contribution is 18% of monthly emolument: at least 8% from the employee and 10% from the employer.",
      "Contributions go into the employee's Retirement Savings Account with a Pension Fund Administrator, regulated by PenCom.",
      "Employee pension contributions reduce chargeable income for tax.",
      "Workers can make additional voluntary contributions on top of the minimum.",
    ],
    sources: [
      { name: "PwC Tax Summaries: Nigeria, other taxes", url: "https://taxsummaries.pwc.com/nigeria/individual/other-taxes" },
      { name: "PenCom", url: "https://www.pencom.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "nhf-contribution",
    title: "National Housing Fund",
    topics: ["salary", "household"],
    keywords: ["nhf", "national housing fund", "housing fund", "mortgage"],
    kind: "regulation",
    jurisdiction: "NG",
    facts: [
      "The National Housing Fund contribution is 2.5% of basic monthly salary for workers covered by the scheme.",
      "Contributors can later apply for NHF mortgage loans through primary mortgage banks.",
    ],
    sources: [{ name: "Federal Mortgage Bank of Nigeria", url: "https://www.fmbn.gov.ng" }],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "minimum-wage",
    title: "National minimum wage",
    topics: ["salary"],
    keywords: ["minimum wage", "minimum salary", "lowest salary", "nlc"],
    kind: "official_figure",
    jurisdiction: "NG",
    facts: [
      "The national minimum wage is ₦70,000 a month under the National Minimum Wage (Amendment) Act 2024.",
      "Labour and government agreed in October 2026 to start talks on a new minimum wage, so this figure may change.",
    ],
    figures: [70_000],
    sources: [
      { name: "Legal500: FG approves ₦70,000 minimum wage", url: "https://www.legal500.com/intelligence/nigeria/employment-and-hr/labour-and-employment-alert-the-federal-government-of-nigeria-approves-a-new-national-minimum-wage-of-%E2%82%A670000" },
      { name: "Econotimes: FG and NLC agreement, Oct 2026", url: "https://econotimes.com/Nigeria-s-Federal-Government-and-NLC-Agree-on-Six-Month-70-000-Transport-Intervention-1764946" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_HALF_YEAR,
  },

  // ── Banking safety ────────────────────────────────────────────────────────
  {
    id: "ndic-deposit-insurance",
    title: "Deposit insurance (NDIC)",
    topics: ["banking", "risk", "savings"],
    keywords: ["ndic", "deposit insurance", "insured", "bank fails", "bank failure", "is my money safe", "safe", "collapse", "bank collapse", "went under", "went bust", "bank closed", "get my money back", "liquidation", "liquidated", "bankrupt", "goes bankrupt", "go bankrupt", "collapses", "bank folds", "protected", "how much is protected", "refund me"],
    kind: "official_figure",
    jurisdiction: "NG",
    facts: [
      "NDIC insures deposits up to ₦5,000,000 per depositor per deposit money bank, and the same for mobile money subscribers.",
      "For microfinance banks and primary mortgage banks the limit is ₦2,000,000 per depositor.",
      "Published reports differ on whether payment service banks fall under the ₦2,000,000 or ₦5,000,000 limit; check NDIC directly for a specific bank.",
      "Linking your BVN to your accounts helps NDIC pay insured deposits quickly if a bank fails.",
    ],
    figures: [5_000_000, 2_000_000],
    sources: [
      { name: "Tribune: NDIC on 2024 coverage increase", url: "https://tribuneonlineng.com/ndic-urges-nigerians-to-verify-investment-schemes-before-committing-funds/" },
      { name: "NDIC", url: "https://ndic.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "rates-are-live-data",
    title: "Interest rates, inflation and exchange rates",
    topics: ["investments", "savings", "risk"],
    keywords: ["inflation", "interest rate", "mpr", "monetary policy", "cbn rate", "exchange rate", "dollar rate", "naira rate", "t-bill rate", "treasury bill rate", "yield", "fx", "black market"],
    kind: "education",
    jurisdiction: "NG",
    volatile: true,
    facts: [
      "Fin does not have live interest rates, inflation figures, treasury bill yields or exchange rates, and does not quote them.",
      "The Central Bank publishes the monetary policy rate and exchange rates; the National Bureau of Statistics publishes inflation; the Debt Management Office publishes FGN bond and savings bond offers.",
      "When inflation is higher than the interest your savings earn, the money buys less over time even though the balance grows.",
    ],
    sources: [
      { name: "Central Bank of Nigeria", url: "https://www.cbn.gov.ng" },
      { name: "National Bureau of Statistics", url: "https://nigerianstat.gov.ng" },
      { name: "Debt Management Office", url: "https://www.dmo.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_HALF_YEAR,
  },

  // ── Debt and lending ──────────────────────────────────────────────────────
  {
    id: "deon-loan-app-regulation",
    title: "Loan apps and digital lenders (FCCPC DEON Regulations 2025)",
    topics: ["debt", "consumer_protection", "credit"],
    keywords: ["loan app", "loan apps", "digital lender", "quick loan", "online loan", "fccpc", "harass", "harassment", "debt collector", "shaming", "deon", "lender called my contacts", "my contacts", "sent my picture", "my picture", "defaulter", "threatening me", "lending app", "lending apps", "threatening", "threatening messages", "my photo", "posted my photo", "calling my family", "messages to my family"],
    kind: "regulation",
    jurisdiction: "NG",
    facts: [
      "Most loan apps are regulated by the Federal Competition and Consumer Protection Commission (FCCPC), not the CBN.",
      "The Digital, Electronic, Online or Non-Traditional Consumer Lending Regulations 2025 came into effect in July 2025 and require digital lenders to be registered with the FCCPC.",
      "The regulations target harassment, misuse of personal data, abusive debt recovery and unclear charges. Lenders who breach them face sanctions.",
      "Before borrowing, check the lender is on the FCCPC's approved list. If a lender harasses you or contacts your phone contacts, you can complain to the FCCPC.",
    ],
    sources: [
      { name: "Chambers: DEON Regulations 2025", url: "https://chambers.com/articles/digital-lending-regulations-2025-fccpc-oversight-by-aderonke-alex-adedipe" },
      { name: "Techpoint: who regulates loan apps", url: "https://techpoint.africa/guide/cbn-regulations-loan-apps-nigeria/" },
      { name: "FCCPC", url: "https://fccpc.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_HALF_YEAR,
  },
  {
    id: "debt-payoff-methods",
    title: "Paying off several debts",
    topics: ["debt", "planning"],
    keywords: ["debt", "debts", "owe", "loan", "loans", "pay off", "payoff", "clear my debt", "avalanche", "snowball", "which loan first", "repay"],
    kind: "education",
    jurisdiction: "general",
    facts: [
      "Always pay at least the minimum on every debt, so none goes into default.",
      "Avalanche: put any extra money on the debt with the highest interest rate first. It costs the least interest overall.",
      "Snowball: put extra money on the smallest balance first. It clears a debt sooner, which some people find easier to stick to, but usually costs more interest.",
      "Short-term loan app rates are usually far higher than bank loans, so clearing them first usually saves the most.",
      "Avoid taking a new loan to repay an old one unless the new one is clearly cheaper in total cost, not just in monthly payment.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "loan-true-cost",
    title: "Working out what a loan really costs",
    topics: ["debt", "credit"],
    keywords: ["interest", "flat rate", "per month", "loan cost", "apr", "how much will i pay back", "repay back", "service charge", "processing fee"],
    kind: "education",
    jurisdiction: "general",
    facts: [
      "Compare loans by the total you repay (principal, interest and all fees), not by the monthly payment.",
      "A loan quoted as a percentage for 30 days is much more expensive than the same percentage for a year. A rate for a short term, scaled to a year, shows the true cost.",
      "A flat rate charges interest on the original amount for the whole term even as you repay it; a reducing-balance rate charges only on what you still owe.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "credit-bureaus",
    title: "Credit reports and credit history",
    topics: ["credit"],
    keywords: ["credit score", "credit report", "credit history", "credit bureau", "crc", "firstcentral", "blacklist", "blacklisted", "bad credit"],
    kind: "education",
    jurisdiction: "NG",
    facts: [
      "Banks and licensed lenders report your loans and repayments to private credit bureaus licensed by the CBN, such as CRC Credit Bureau and FirstCentral.",
      "Late or missed repayments stay on your credit report and can make future loans harder or more expensive to get.",
      "You can request your own credit report from a bureau to check it is correct and dispute errors.",
    ],
    sources: [{ name: "Central Bank of Nigeria: credit bureaus", url: "https://www.cbn.gov.ng" }],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },

  // ── Saving and emergencies ────────────────────────────────────────────────
  {
    id: "emergency-fund-guideline",
    title: "Emergency fund",
    topics: ["emergency_fund", "savings", "planning"],
    keywords: ["emergency fund", "emergency", "rainy day", "safety net", "job loss", "lose my job", "sack", "unexpected", "buffer"],
    kind: "guideline",
    jurisdiction: "general",
    facts: [
      "A common rule of thumb is to keep three to six months of essential expenses set aside for emergencies.",
      "People with irregular income, a single income supporting a household, or family who rely on them usually need nearer six months.",
      "Keep it somewhere you can reach quickly without a penalty, separate from everyday spending.",
      "Build it before investing in anything you cannot withdraw quickly.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "budget-methods",
    title: "Ways to budget",
    topics: ["budgeting", "salary", "planning"],
    keywords: ["budget", "budgeting", "50/30/20", "50 30 20", "plan my month", "monthly plan", "how should i spend", "allocate", "split my salary", "spend less", "overspend", "overspending"],
    kind: "guideline",
    jurisdiction: "general",
    facts: [
      "50/30/20 is a common starting point: about half for needs, three tenths for wants, one fifth for savings and extra debt payments.",
      "When rent, transport and family support already take more than half, a needs-first budget fits better: cover essentials, then set a savings amount, then spend what remains.",
      "Paying yourself first, moving savings out on payday rather than saving what is left at month end, makes saving more reliable.",
      "Track spending for a month before setting limits, so the budget is based on what things really cost.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "salary-day-plan",
    title: "Planning around payday",
    topics: ["salary", "budgeting"],
    keywords: ["salary", "payday", "pay day", "paid", "my pay", "salary came", "when salary enter", "salary split", "month end", "end of month"],
    kind: "guideline",
    jurisdiction: "general",
    facts: [
      "On payday, set aside bills and savings first, then divide what is left by the days until the next payday for a daily spending limit.",
      "Salaries that arrive late make the last week tight; keep a small buffer equal to about a week of spending.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },

  // ── Household realities ───────────────────────────────────────────────────
  {
    id: "annual-rent-sinking-fund",
    title: "Saving for rent paid yearly",
    topics: ["household", "savings", "planning"],
    keywords: ["rent", "house rent", "yearly rent", "annual rent", "rent is due", "two years rent", "agency fee", "caution fee"],
    kind: "guideline",
    jurisdiction: "NG",
    facts: [
      "Rent in Nigeria is often paid a year or more in advance. Saving the rent in monthly portions avoids a large shortfall or a loan when it falls due.",
      "Divide the expected rent, plus agency and legal fees if you are moving, by the months left until it is due.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "school-fees",
    title: "School fees",
    topics: ["household", "planning"],
    keywords: ["school fees", "school fee", "tuition", "resumption", "term fees", "children", "kids"],
    kind: "guideline",
    jurisdiction: "NG",
    facts: [
      "School fees usually fall due each term. Saving a term's fees in monthly portions across the term before stops resumption from emptying the account.",
      "Remember uniforms, books and levies on top of tuition.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "family-support",
    title: "Supporting family",
    topics: ["household", "budgeting"],
    keywords: ["family", "black tax", "parents", "siblings", "send money home", "support my", "relatives", "dependants", "dependents"],
    kind: "guideline",
    jurisdiction: "NG",
    facts: [
      "Regular support for family is a real commitment. Budgeting a fixed monthly amount for it makes it easier to say what you can give without falling short yourself.",
      "Keeping your own emergency fund protects the people who depend on you as well.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "ajo-esusu-cooperatives",
    title: "Ajo, esusu and cooperatives",
    topics: ["savings", "risk"],
    keywords: ["ajo", "esusu", "adashe", "thrift", "contribution", "cooperative", "cooperative society", "daily contribution"],
    kind: "education",
    jurisdiction: "NG",
    facts: [
      "Rotating savings groups such as ajo and esusu help with discipline, but they pay no interest and depend on trust in the collector and the members.",
      "Contributions are not covered by deposit insurance. Use groups you know well, and keep records of every payment.",
      "Registered cooperative societies are a more formal option; ask to see their registration.",
    ],
    sources: [PULSEPAY_GUIDANCE],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },

  // ── Investing and risk ────────────────────────────────────────────────────
  {
    id: "investment-basics",
    title: "Before investing",
    topics: ["investments", "risk", "planning"],
    keywords: ["invest", "investment", "investing", "stocks", "shares", "mutual fund", "money market", "treasury bill", "treasury bills", "t-bill", "t-bills", "t bills", "fixed deposit", "fixed deposits", "bonds", "fgn bond", "savings bond", "where should i put my money", "grow my money"],
    kind: "education",
    jurisdiction: "NG",
    facts: [
      "Clear expensive debt and build an emergency fund before investing money you might need soon.",
      "Higher possible returns come with higher risk of loss. Money you need within a year is usually better kept somewhere low-risk and easy to reach.",
      "Treasury bills are short-term federal government debt sold through the CBN; FGN savings bonds are sold by the Debt Management Office. Both are among the lower-risk naira options.",
      "Mutual funds and money market funds should be run by a fund manager registered with the Securities and Exchange Commission (SEC).",
      "Fin explains options but is not a licensed investment adviser and does not recommend specific products.",
    ],
    sources: [
      { name: "Securities and Exchange Commission", url: "https://sec.gov.ng" },
      { name: "Debt Management Office", url: "https://www.dmo.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "ponzi-warning",
    title: "Spotting investment scams",
    topics: ["investments", "risk", "consumer_protection"],
    keywords: ["ponzi", "scam", "double my money", "guaranteed return", "guaranteed returns", "mmm", "crypto scheme", "forex trading", "investment scheme", "referral bonus", "too good to be true", "cbex", "double am", "double it", "doubles your money", "scheme", "investment club", "monthly returns", "weekly returns", "daily returns", "turn into", "in a week"],
    kind: "education",
    jurisdiction: "NG",
    facts: [
      "Warning signs: guaranteed high returns, returns paid from new members' money, pressure to recruit others, and no SEC registration.",
      "Check whether the company is registered with the SEC before sending money. NDIC also advises verifying investment schemes before committing funds.",
      "If returns sound much higher than banks or government securities pay, treat it as high risk.",
    ],
    sources: [
      { name: "Securities and Exchange Commission", url: "https://sec.gov.ng" },
      { name: "Tribune: NDIC urges verifying investment schemes", url: "https://tribuneonlineng.com/ndic-urges-nigerians-to-verify-investment-schemes-before-committing-funds/" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
  {
    id: "dollar-savings",
    title: "Saving in dollars",
    topics: ["investments", "risk", "savings"],
    keywords: ["dollar", "dollars", "usd", "domiciliary", "dom account", "hedge", "naira falling", "devaluation"],
    kind: "education",
    jurisdiction: "NG",
    volatile: true,
    facts: [
      "Holding some savings in dollars can protect against the naira losing value, but exchange rates move both ways and conversion has costs.",
      "Fin does not have live exchange rates. Check your bank's rate before converting.",
    ],
    sources: [{ name: "Central Bank of Nigeria", url: "https://www.cbn.gov.ng" }],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_HALF_YEAR,
  },

  // ── Insurance ─────────────────────────────────────────────────────────────
  {
    id: "insurance-basics",
    title: "Insurance",
    topics: ["insurance", "risk", "planning"],
    keywords: ["insurance", "insure", "health insurance", "hmo", "life insurance", "car insurance", "motor insurance", "third party", "nhia", "naicom"],
    kind: "education",
    jurisdiction: "NG",
    facts: [
      "Third-party motor insurance is compulsory for vehicles in Nigeria.",
      "Health cover is available through HMOs and state health insurance schemes under the National Health Insurance Authority (NHIA).",
      "Insurance companies are licensed by the National Insurance Commission (NAICOM). Check a company's licence before buying a policy.",
      "Life insurance matters most when other people depend on your income.",
    ],
    sources: [
      { name: "NAICOM", url: "https://naicom.gov.ng" },
      { name: "NHIA", url: "https://nhia.gov.ng" },
    ],
    verifiedAt: VERIFIED,
    reviewAfter: REVIEW_YEARLY,
  },
];

export function knowledgeById(id: string): KnowledgeEntry | undefined {
  return KNOWLEDGE.find((k) => k.id === id);
}
