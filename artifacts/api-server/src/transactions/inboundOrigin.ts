/*
 * Recognising a bank-rail credit that came from another PulsePay customer.
 *
 * Every PulsePay wallet is a real account at the partner bank, so money can reach a PulsePay
 * customer over the ordinary bank rail from another PulsePay customer's account. It used to be
 * recorded exactly like money from anyone else: "Money added", sender unknown. The payment itself
 * is unchanged by this module — same ledger row, same amount, same fee, same idempotency marker.
 * What it adds is the ORIGIN, recorded once, after the credit has committed, and only when the
 * server can actually establish it.
 *
 * What counts as established (decideInboundOrigin):
 *   1. The credit pairs with one of the platform's own outgoing transfers: a `bank_transfers` row,
 *      to this exact destination account, for this exact amount, in the last 72 hours, not already
 *      paired — and, when the sender's account is also known, sent by that same customer. The
 *      platform wrote both ends, so this is the strongest evidence there is. Both rows get an
 *      origin, so the sender's history says who received it too.
 *   2. Otherwise: the sender account number belongs to exactly one active PulsePay wallet AND the
 *      sending bank is the partner bank. Account numbers are only unique within a bank, so the
 *      account match alone is NOT enough — a GTBank customer can hold the same ten digits.
 *
 * Anything weaker is recorded as an ordinary bank sender, with the name and bank the sending bank
 * supplied and only the last four digits of their account.
 *
 * Never throws into the credit path: the caller treats a failure as "no label", because a missing
 * label is cosmetic and a failed credit is not.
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
   * Without a known sender, two candidates means two different people (or two payments) could
   * explain this credit; picking one would be a guess. With a known sender they are the same
   * person's identical payments, and pairing the oldest first is correct in either order.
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
  /** The provider-confirmed GROSS amount that arrived (before any inbound fee). */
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
 * Where an inbound credit came from — read-only, so it can be decided BEFORE the credit (the
 * pipeline uses it to keep a PulsePay-to-PulsePay credit off the from-other-banks inbound fee).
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
