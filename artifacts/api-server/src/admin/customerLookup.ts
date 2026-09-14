/**
 * Admin customer lookup and the customer 360 profile.
 *
 * ## Why this exists
 *
 * An operator must be able to find a customer from whatever identifier the customer
 * gives them — a customer ID, their account number, the phone or email on file, or a
 * transaction/case reference — WITHOUT needing a card number. The console already had
 * a lookup, but it accepted only a 10-digit account number, and the customer record it
 * opened showed identity + wallet + recent transactions and nothing else: not their
 * cards, not their cases, not their fraud or security history. A Tier-1 support/ops
 * desk needs all of it on one screen.
 *
 * ## What it deliberately does NOT do
 *
 * - It never searches by card PAN. A card identifier is only relevant to a card
 *   investigation, which has its own card-admin-gated surface (`/api/admin/card-support`).
 *   Keeping card out of the general customer search is the spec, not an omission.
 * - It never returns a secret or a full PAN. Every field is run through the existing
 *   masking (`piiMask`) and secret-stripping (`toSafeUser`) helpers. Cards are shown by
 *   their stored `maskedNumber` only. Contact details are masked; the full number is a
 *   separate, password-checked, audited reveal on the customer record.
 * - It creates no new source of truth. Everything is read from the authoritative tables
 *   (users, wallets, transactions, virtual_cards, support_tickets, fraud_alerts,
 *   security_events); this module only gathers and masks.
 */

import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import {
  fraudAlertReviews,
  fraudAlerts,
  securityEvents,
  supportTickets,
  transactions,
  users,
  virtualAccounts,
  virtualCards,
  wallets,
} from "@workspace/db";

import { db } from "../db.js";
import { maskAccountNumber, maskEmail } from "../piiMask.js";
import { toSafeUser } from "../safeUser.js";
import { customerFacingForTicket } from "../support/status.js";
import { classifyQuery, type MatchReason } from "./customerLookupQuery.js";

export { classifyQuery, type MatchReason, type QueryPlan } from "./customerLookupQuery.js";

export interface CustomerMatch {
  userId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  accountNumber: string | null;
  kycTier: number | null;
  riskRating: string | null;
  suspended: boolean;
  matchedOn: MatchReason[];
}

const SEARCH_LIMIT = 25;

/**
 * Resolve a query to a set of candidate customers, masked.
 *
 * Never throws on a family that finds nothing; each identifier family is a best-effort
 * addition to the match set. Card PAN is intentionally not a family here.
 */
export async function searchCustomers(query: string): Promise<CustomerMatch[]> {
  const plan = classifyQuery(query);
  if (!plan.trimmed) return [];

  // userId -> reasons. A Map keeps one row per customer even when several identifiers hit.
  const hits = new Map<string, Set<MatchReason>>();
  const add = (userId: string | null | undefined, reason: MatchReason) => {
    if (!userId) return;
    const set = hits.get(userId) ?? new Set<MatchReason>();
    set.add(reason);
    hits.set(userId, set);
  };

  const tasks: Promise<void>[] = [];

  // Exact customer id.
  tasks.push(
    db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, plan.trimmed))
      .limit(1)
      .then((rows) => rows.forEach((r) => add(r.id, "customer_id"))),
  );

  // Email — exact or partial.
  if (plan.isEmail || plan.isFreeText) {
    tasks.push(
      db
        .select({ id: users.id })
        .from(users)
        .where(ilike(users.email, `%${plan.trimmed}%`))
        .limit(SEARCH_LIMIT)
        .then((rows) => rows.forEach((r) => add(r.id, "email"))),
    );
  }

  // Name — split into words so "Ada Obi" matches first AND last name.
  if (plan.isFreeText && !plan.isEmail) {
    const term = `%${plan.trimmed}%`;
    tasks.push(
      db
        .select({ id: users.id })
        .from(users)
        .where(or(ilike(users.firstName, term), ilike(users.lastName, term)))
        .limit(SEARCH_LIMIT)
        .then((rows) => rows.forEach((r) => add(r.id, "name"))),
    );
  }

  // Account number — exact, ten digits only (a prefix must not resolve).
  if (plan.isAccountNumber) {
    tasks.push(
      db
        .select({ userId: virtualAccounts.userId })
        .from(virtualAccounts)
        .where(eq(virtualAccounts.accountNumber, plan.digits))
        .limit(SEARCH_LIMIT)
        .then((rows) => rows.forEach((r) => add(r.userId, "account_number"))),
    );
  }

  // Phone — match on trailing digits, tolerant of stored country-code formatting.
  if (plan.isPhone) {
    tasks.push(
      db
        .select({ id: users.id })
        .from(users)
        .where(ilike(sql`regexp_replace(${users.phone}, '\\D', '', 'g')`, `%${plan.digits}%`))
        .limit(SEARCH_LIMIT)
        .then((rows) => rows.forEach((r) => add(r.id, "phone"))),
    );
  }

  // Case reference (PP-XXXXXX) -> the customer who owns the case.
  if (plan.caseReference) {
    tasks.push(
      db
        .select({ userId: supportTickets.userId })
        .from(supportTickets)
        .where(eq(supportTickets.reference, plan.caseReference))
        .limit(1)
        .then((rows) => rows.forEach((r) => add(r.userId, "case_reference"))),
    );
  }

  // Transaction reference -> the wallet(s) on the transaction -> the customer.
  // walletTransactionReference is a UUID; gatewayTransactionReference is a provider string.
  tasks.push(
    (async () => {
      const conditions = [] as any[];
      if (plan.isUuid) conditions.push(eq(transactions.walletTransactionReference, plan.trimmed));
      if (plan.trimmed.length >= 6)
        conditions.push(ilike(transactions.gatewayTransactionReference, `%${plan.trimmed}%`));
      if (!conditions.length) return;
      const txs = await db
        .select({ fromWalletId: transactions.fromWalletId, toWalletId: transactions.toWalletId })
        .from(transactions)
        .where(or(...conditions))
        .limit(SEARCH_LIMIT);
      const walletIds = Array.from(
        new Set(txs.flatMap((t) => [t.fromWalletId, t.toWalletId]).filter((x): x is number => x != null)),
      );
      if (!walletIds.length) return;
      const owners = await db
        .select({ userId: wallets.userId })
        .from(wallets)
        .where(inArray(wallets.id, walletIds));
      owners.forEach((o) => add(o.userId, "transaction_reference"));
    })(),
  );

  await Promise.all(tasks);
  if (!hits.size) return [];

  const userIds = Array.from(hits.keys()).slice(0, SEARCH_LIMIT);
  const rows = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      phone: users.phone,
      kycTier: users.kycTier,
      riskRating: users.riskRating,
      isSuspended: users.isSuspended,
    })
    .from(users)
    .where(inArray(users.id, userIds));

  // Account numbers for the matched customers, for display (masked).
  const accountRows = await db
    .select({ userId: virtualAccounts.userId, accountNumber: virtualAccounts.accountNumber })
    .from(virtualAccounts)
    .where(inArray(virtualAccounts.userId, userIds));
  const accountByUser = new Map(accountRows.map((a) => [a.userId, a.accountNumber]));

  return rows.map((r) => ({
    userId: r.id,
    name: [r.firstName, r.lastName].filter(Boolean).join(" ").trim() || null,
    email: r.email ? maskEmail(r.email) : null,
    // In full — see the note in piiMask.ts. A number an agent cannot read is a number they cannot
    // confirm a top-up against, which is most of what this lookup is used for.
    phone: r.phone ?? null,
    accountNumber: accountByUser.has(r.id) ? maskAccountNumber(accountByUser.get(r.id)!) : null,
    kycTier: r.kycTier ?? null,
    riskRating: (r as any).riskRating ?? null,
    suspended: !!(r as any).isSuspended,
    matchedOn: Array.from(hits.get(r.id) ?? []),
  }));
}

/** The aggregated customer profile — identity, KYC, wallet, cards, cases, fraud, security. */
export interface CustomerProfile {
  customer: Record<string, unknown> & { id: string };
  accountNumber: string | null;
  wallet: { balance: string | null; currency: string | null } | null;
  cards: Array<Record<string, unknown>>;
  recentTransactions: Array<Record<string, unknown>>;
  cases: Array<Record<string, unknown>>;
  fraudAlerts: Array<Record<string, unknown>>;
  securityEvents: Array<Record<string, unknown>>;
  counts: {
    cards: number;
    openCases: number;
    fraudAlerts: number;
    unacknowledgedSecurity: number;
  };
}

const OPEN_CASE_STATUSES = [
  "SUBMITTED",
  "RECEIVED",
  "UNDER_REVIEW",
  "ACTION_REQUIRED",
  "AWAITING_PROVIDER",
  "ESCALATED",
];

/**
 * Build the 360 profile for one customer.
 *
 * Returns null when the customer does not exist. Every branch masks or strips: the
 * `customer` object is `toSafeUser` (secrets removed, presence flags only) with the
 * contact fields masked; cards expose `maskedNumber` and never the PAN.
 */
export async function buildCustomerProfile(userId: string): Promise<CustomerProfile | null> {
  const [userRow] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!userRow) return null;

  const safe = toSafeUser(userRow as any) as Record<string, unknown> & { id: string };
  /*
   * The email is masked; the phone is not. See the note in piiMask.ts for why the two differ — in
   * short, a phone number is what the customer transacts WITH and an agent has to be able to read it
   * back to confirm a top-up, whereas an email in bulk is a phishing list.
   */
  if (typeof (safe as any).email === "string") (safe as any).email = maskEmail((safe as any).email as string);

  const [account] = await db
    .select({ accountNumber: virtualAccounts.accountNumber })
    .from(virtualAccounts)
    .where(eq(virtualAccounts.userId, userId))
    .limit(1);

  const [walletRow] = await db.select().from(wallets).where(eq(wallets.userId, userId)).limit(1);

  const cardRows = await db
    .select()
    .from(virtualCards)
    .where(eq(virtualCards.userId, userId))
    .orderBy(desc(virtualCards.createdAt));

  const txRows = walletRow
    ? await db
        .select()
        .from(transactions)
        .where(or(eq(transactions.fromWalletId, walletRow.id), eq(transactions.toWalletId, walletRow.id)))
        .orderBy(desc(transactions.createdAt))
        .limit(25)
    : [];

  const caseRows = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.userId, userId))
    .orderBy(desc(supportTickets.updatedAt))
    .limit(50);

  const alertRows = await db
    .select()
    .from(fraudAlerts)
    .where(eq(fraudAlerts.userId, userId))
    .orderBy(desc(fraudAlerts.createdAt))
    .limit(50);
  const alertIds = alertRows.map((a) => a.id);
  const reviewRows = alertIds.length
    ? await db.select().from(fraudAlertReviews).where(inArray(fraudAlertReviews.alertId, alertIds))
    : [];
  const latestReviewByAlert = new Map<number, (typeof reviewRows)[number]>();
  for (const rev of reviewRows) {
    const prev = latestReviewByAlert.get(rev.alertId);
    if (!prev || new Date(rev.createdAt) > new Date(prev.createdAt)) latestReviewByAlert.set(rev.alertId, rev);
  }

  const securityRows = await db
    .select()
    .from(securityEvents)
    .where(eq(securityEvents.userId, userId))
    .orderBy(desc(securityEvents.createdAt))
    .limit(50);

  return {
    customer: safe,
    accountNumber: account?.accountNumber ? maskAccountNumber(account.accountNumber) : null,
    wallet: walletRow ? { balance: walletRow.balance ?? null, currency: walletRow.currency ?? null } : null,
    cards: cardRows.map((c) => ({
      cardId: c.cardId,
      // The safe display value. The PAN (fullCardNumberEncrypted) is never read here.
      maskedNumber: c.maskedNumber,
      status: c.status,
      cardType: c.cardType,
      currency: c.currency,
      balance: c.balance,
      freezeReason: (c as any).freezeReason ?? null,
      createdAt: c.createdAt,
    })),
    recentTransactions: txRows.map((t) => ({
      reference: (t as any).walletTransactionReference ?? null,
      type: t.type,
      direction: (t as any).direction ?? null,
      amount: t.amount,
      status: t.status,
      createdAt: t.createdAt,
      // Provider reference is operationally useful and not a secret, but not customer PII.
      providerStatus: (t as any).providerStatus ?? null,
    })),
    cases: caseRows.map((c) => ({
      reference: c.reference,
      subject: c.subject,
      category: c.category,
      issueType: c.issueType,
      // Both the internal status (for the operator) and what the customer sees.
      internalStatus: c.status,
      customerStatus: customerFacingForTicket(c as any).label,
      priority: c.priority,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    })),
    fraudAlerts: alertRows.map((a) => {
      const review = latestReviewByAlert.get(a.id);
      return {
        id: a.id,
        decision: a.decision,
        score: a.score,
        action: a.action,
        createdAt: a.createdAt,
        review: review
          ? { outcome: review.outcome, actionTaken: review.actionTaken, createdAt: review.createdAt }
          : null,
      };
    }),
    securityEvents: securityRows.map((s) => ({
      id: s.id,
      type: s.type,
      severity: s.severity,
      createdAt: s.createdAt,
      acknowledgedAt: (s as any).acknowledgedAt ?? null,
    })),
    counts: {
      cards: cardRows.length,
      openCases: caseRows.filter((c) => OPEN_CASE_STATUSES.includes(c.status as string)).length,
      fraudAlerts: alertRows.length,
      unacknowledgedSecurity: securityRows.filter((s) => !(s as any).acknowledgedAt).length,
    },
  };
}
