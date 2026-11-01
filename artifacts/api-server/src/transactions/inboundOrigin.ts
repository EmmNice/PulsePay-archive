/*
 * Records where a bank-rail credit came from, after the credit commits. It never changes the payment.
 *
 * A credit is from a PulsePay customer when (decideInboundOrigin):
 *   1. it pairs with one of our own `bank_transfers` rows: same destination account and amount,
 *      within 72 hours, not already paired, and from the same sender when that is known; or
 *   2. the sender account belongs to exactly one active wallet and the sending bank is 9PSB.
 *      Account numbers are only unique within a bank, so the account match alone is not enough.
 * Anything weaker is an ordinary bank sender, stored with only the last four account digits.
 * Failures are treated as "no label" by the caller and must not fail the credit.
 */
import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { bankTransfers, transactionOrigins, transactions, virtualAccounts } from "@workspace/db";
import { db } from "../db.js";

export const PAIRING_WINDOW_MS = 72 * 60 * 60 * 1000;

/** Transfer statuses that mean the money did (or is about to) leave the sender. */
const PAIRABLE_TRANSFER_STATUSES = ["pending", "processing", "completed", "success", "successful"];

export type PeerKind = "pulsepay" | "bank";
export type MatchMethod = "sender_account" | "bank_transfer_link" | "sender_account+bank_transfer_link" | "none";

/**
 * Whether a bank name is the partner bank that holds PulsePay wallets.
 * Spelled many ways by the sending side: "9PSB", "9 Payment Service Bank", "9 PAYMENT SERVICE BANK LTD".
 */
export function isPartnerBankName(name: string | null | undefined): boolean {
  const compact = String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!compact) return false;
  return compact.includes("9psb") || compact.includes("9paymentservice") || compact.includes("ninepaymentservice");
}

export function last4(accountNumber: string | null | undefined): string | null {
  const digits = String(accountNumber ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}

export interface OriginEvidence {
  recipientUserId: string;
  /** Owner of the sender's account number among active PulsePay wallets: one user, or none/ambiguous. */
  senderAccountOwner: { userId: string } | "none" | "ambiguous";
  senderBankIsPartner: boolean;
  /** A paired outgoing transfer, if exactly one could be found. */
  bankLink: { bankTransferId: number; userId: string; transactionId: number | null } | null;
}

export interface OriginDecision {
  peerKind: PeerKind;
  peerUserId: string | null;
  matchMethod: MatchMethod;
  linkedBankTransferId: number | null;
  linkedTransactionId: number | null;
}

/** The decision, without any I/O. See the header for the rules. */
export function decideInboundOrigin(e: OriginEvidence): OriginDecision {
  const owner = typeof e.senderAccountOwner === "object" ? e.senderAccountOwner.userId : null;
  const bank: OriginDecision = {
    peerKind: "bank",
    peerUserId: null,
    matchMethod: "none",
    linkedBankTransferId: null,
    linkedTransactionId: null,
  };

  if (e.bankLink && e.bankLink.userId !== e.recipientUserId) {
    // A known sender account must agree with the transfer's owner; disagreement means "not sure".
    if (owner && owner !== e.bankLink.userId) return bank;
    return {
      peerKind: "pulsepay",
      peerUserId: e.bankLink.userId,
      matchMethod: owner ? "sender_account+bank_transfer_link" : "bank_transfer_link",
      linkedBankTransferId: e.bankLink.bankTransferId,
      linkedTransactionId: e.bankLink.transactionId,
    };
  }

  if (owner && owner !== e.recipientUserId && e.senderBankIsPartner) {
    return { ...bank, peerKind: "pulsepay", peerUserId: owner, matchMethod: "sender_account" };
  }

  return bank;
}

async function ownerOfSenderAccount(accountNumber: string | null | undefined): Promise<OriginEvidence["senderAccountOwner"]> {
  const number = String(accountNumber ?? "").replace(/\D/g, "");
  if (number.length !== 10) return "none";
  const rows = await db
    .selectDistinct({ userId: virtualAccounts.userId })
    .from(virtualAccounts)
    .where(and(eq(virtualAccounts.accountNumber, number), eq(virtualAccounts.isActive, true)))
    .limit(2);
  if (rows.length === 0) return "none";
  if (rows.length > 1) return "ambiguous";
  return { userId: rows[0]!.userId };
}

async function findPairedTransfer(input: {
  destinationAccount: string;
  amount: number;
  senderUserId: string | null;
  recipientUserId: string;
  now: Date;
}): Promise<OriginEvidence["bankLink"]> {
  const destination = String(input.destinationAccount ?? "").replace(/\D/g, "");
  if (destination.length !== 10 || !(input.amount > 0)) return null;

  const candidates = await db
    .select({ id: bankTransfers.id, userId: bankTransfers.userId })
    .from(bankTransfers)
    .leftJoin(
      transactionOrigins,
      and(eq(transactionOrigins.linkedBankTransferId, bankTransfers.id), eq(transactionOrigins.direction, "in")),
    )
    .where(
      and(
        eq(bankTransfers.recipientAccountNumber, destination),
        sql`${bankTransfers.amount} = ${input.amount.toFixed(2)}::numeric`,
        inArray(sql`lower(${bankTransfers.status})`, PAIRABLE_TRANSFER_STATUSES),
        gte(bankTransfers.createdAt, new Date(input.now.getTime() - PAIRING_WINDOW_MS)),
        isNull(transactionOrigins.id),
        sql`${bankTransfers.userId} <> ${input.recipientUserId}`,
        ...(input.senderUserId ? [eq(bankTransfers.userId, input.senderUserId)] : []),
      ),
    )
    .orderBy(asc(bankTransfers.createdAt), asc(bankTransfers.id))
    .limit(2);

  if (candidates.length === 0) return null;
  /*
   * Without a known sender, two candidates are ambiguous, so do not pair. With a known sender they
   * are the same person's identical payments, so pairing the oldest first is safe.
   */
  if (candidates.length > 1 && !input.senderUserId) return null;
  const chosen = candidates[0]!;

  const [debit] = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(eq(transactions.gatewayTransactionReference, `PP-XFER-${chosen.id}`))
    .limit(1);

  return { bankTransferId: chosen.id, userId: chosen.userId, transactionId: debit?.id ?? null };
}

export interface RecordInboundOriginInput {
  creditTransactionId: number;
  recipientUserId: string;
  /** The provider-confirmed gross amount that arrived (before any inbound fee). */
  grossAmount: number;
  destinationAccount: string | null | undefined;
  senderName?: string | null;
  senderAccountNumber?: string | null;
  senderBank?: string | null;
  providerRef?: string | null;
  now?: Date;
}

export type AssessOriginInput = Omit<RecordInboundOriginInput, "creditTransactionId">;

/**
 * Read-only origin check, run before the credit so a PulsePay-to-PulsePay credit skips the inbound fee.
 */
export async function assessInboundOrigin(input: AssessOriginInput): Promise<OriginDecision> {
  const now = input.now ?? new Date();
  const senderAccountOwner = await ownerOfSenderAccount(input.senderAccountNumber);
  const knownSender = typeof senderAccountOwner === "object" ? senderAccountOwner.userId : null;

  const bankLink = await findPairedTransfer({
    destinationAccount: String(input.destinationAccount ?? ""),
    amount: input.grossAmount,
    senderUserId: knownSender && knownSender !== input.recipientUserId ? knownSender : null,
    recipientUserId: input.recipientUserId,
    now,
  });

  return decideInboundOrigin({
    recipientUserId: input.recipientUserId,
    senderAccountOwner,
    senderBankIsPartner: isPartnerBankName(input.senderBank),
    bankLink,
  });
}

/**
 * Store where a committed inbound credit came from. Idempotent: a row that already has an origin
 * keeps it. Pass the decision made before the credit, so the label always matches how it was priced.
 */
export async function recordInboundOrigin(
  input: RecordInboundOriginInput,
  assessed?: OriginDecision | null,
): Promise<OriginDecision> {
  const decision = assessed ?? (await assessInboundOrigin(input));

  const isPeer = decision.peerKind === "pulsepay";
  await db
    .insert(transactionOrigins)
    .values({
      transactionId: input.creditTransactionId,
      userId: input.recipientUserId,
      direction: "in",
      peerKind: decision.peerKind,
      peerUserId: decision.peerUserId,
      // A PulsePay peer's name is read from their profile when shown; a bank sender's is all we have.
      peerName: isPeer ? null : (String(input.senderName ?? "").trim().slice(0, 120) || null),
      peerBank: isPeer ? "PulsePay" : (String(input.senderBank ?? "").trim().slice(0, 120) || null),
      peerAccountLast4: last4(input.senderAccountNumber),
      matchMethod: decision.matchMethod,
      linkedBankTransferId: decision.linkedBankTransferId,
      linkedTransactionId: decision.linkedTransactionId,
      providerRef: input.providerRef ?? null,
    })
    .onConflictDoNothing();

  // The sender's own debit learns who received it.
  if (isPeer && decision.linkedTransactionId && decision.peerUserId) {
    await db
      .insert(transactionOrigins)
      .values({
        transactionId: decision.linkedTransactionId,
        userId: decision.peerUserId,
        direction: "out",
        peerKind: "pulsepay",
        peerUserId: input.recipientUserId,
        peerBank: "PulsePay",
        peerAccountLast4: last4(input.destinationAccount),
        matchMethod: decision.matchMethod,
        linkedBankTransferId: decision.linkedBankTransferId,
        linkedTransactionId: input.creditTransactionId,
        providerRef: input.providerRef ?? null,
      })
      .onConflictDoNothing();
  }

  return decision;
}
