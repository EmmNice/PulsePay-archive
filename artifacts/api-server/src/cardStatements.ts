import { and, asc, eq, gte, lte, or } from "drizzle-orm";
import { cardTransactions, users, virtualCards } from "@workspace/db";

import { db } from "./db";
import { certifyStatement, type StatementData, type StatementRow } from "./statements";

/** Same ceiling as the account statement: a statement is a document, not an export. */
const MAX_ROWS = 2_000;

export class CardNotFoundError extends Error {
  constructor() {
    super("Card not found");
    this.name = "CardNotFoundError";
  }
}

/** Customer words for the issuer's statuses. */
export function presentCardStatus(status: string | null | undefined): string {
  const s = String(status ?? "").trim().toUpperCase();
  if (s === "SUCCESS" || s === "SUCCESSFUL" || s === "COMPLETED") return "Successful";
  if (s === "PENDING" || s === "PROCESSING") return "Pending";
  if (s === "REVERSED") return "Reversed";
  if (/FAIL|DECLIN/.test(s)) return "Failed";
  return s ? s.charAt(0) + s.slice(1).toLowerCase() : "Unknown";
}

/**
 * Money into the card, the same rule the card screen uses: only a CREDIT adds to the card.
 * Spends, withdrawals back to the wallet, fees and reversals all take money off it.
 */
export function isCardCredit(type: string | null | undefined): boolean {
  return String(type ?? "").toUpperCase() === "CREDIT";
}

function channelFor(type: string, merchant: string | null): string {
  const t = type.toUpperCase();
  if (t === "FEE") return "Card fee";
  if (t === "REVERSAL") return "Reversal";
  if (t === "CREDIT") return merchant ? "Refund" : "Card funding";
  return merchant ? "Card payment" : "Card withdrawal";
}

function describeCardRow(r: { type: string; description: string | null; merchantName: string | null; merchantCity: string | null; merchantCountry: string | null }): string {
  const merchant = r.merchantName?.trim();
  if (merchant) {
    const place = [r.merchantCity?.trim(), r.merchantCountry?.trim()].filter(Boolean).join(", ");
    return place ? `${merchant} — ${place}` : merchant;
  }
  const d = (r.description ?? "").trim();
  if (d) return d;
  const t = r.type.toUpperCase();
  return t === "CREDIT" ? "Card funding" : t === "FEE" ? "Card fee" : t === "REVERSAL" ? "Reversal" : "Card transaction";
}

/**
 * One virtual card's statement for a period, from the card's own ledger (`card_transactions`).
 *
 * Kept apart from the account statement on purpose: card activity belongs to the card section.
 * Figures are in the card's currency. As on the account statement, totals leave out failed and
 * reversed rows (they moved no money), which are still listed for reference.
 */
export async function assembleCardStatement(params: {
  userId: string;
  cardId: string;
  from: Date;
  to: Date;
}): Promise<StatementData> {
  const idNum = Number(params.cardId);
  const [card] = await db
    .select()
    .from(virtualCards)
    .where(
      and(
        eq(virtualCards.userId, params.userId),
        Number.isInteger(idNum) && idNum > 0
          ? or(eq(virtualCards.cardId, params.cardId), eq(virtualCards.id, idNum))
          : eq(virtualCards.cardId, params.cardId),
      ),
    );
  if (!card) throw new CardNotFoundError();

  const [user] = await db.select().from(users).where(eq(users.id, params.userId));
  const generatedAt = new Date();
  const to = params.to.getTime() > generatedAt.getTime() ? generatedAt : params.to;

  const page = await db
    .select()
    .from(cardTransactions)
    .where(
      and(
        eq(cardTransactions.cardId, card.cardId),
        eq(cardTransactions.userId, params.userId),
        gte(cardTransactions.createdAt, params.from),
        lte(cardTransactions.createdAt, to),
      ),
    )
    .orderBy(asc(cardTransactions.createdAt), asc(cardTransactions.id))
    .limit(MAX_ROWS + 1);
  const truncated = page.length > MAX_ROWS;
  const rows = truncated ? page.slice(0, MAX_ROWS) : page;

  let credits = 0;
  let debits = 0;
  let fees = 0;
  let creditCount = 0;
  let debitCount = 0;
  const statementRows: StatementRow[] = rows.map((r) => {
    const amount = Math.abs(Number(r.amount) || 0);
    const status = presentCardStatus(r.status);
    const credit = isCardCredit(r.type);
    const isFee = String(r.type).toUpperCase() === "FEE";
    // Pending holds already reserve the money; failed and reversed rows moved none.
    if (status !== "Failed" && status !== "Reversed") {
      if (credit) {
        credits += amount;
        creditCount += 1;
      } else {
        debits += amount;
        debitCount += 1;
      }
      if (isFee) fees += amount;
    }
    return {
      date: r.createdAt,
      description: describeCardRow(r),
      // The same order the app's card transaction screen uses for its "Reference" row (card-detail.tsx).
      reference: r.providerReference?.trim() || r.providerTransactionId?.trim() || r.providerRef?.trim() || null,
      providerReference: null,
      debit: credit ? null : amount,
      credit: credit ? amount : null,
      fee: isFee ? amount : null,
      balance: null,
      status,
      channel: channelFor(String(r.type), r.merchantName),
    };
  });

  const round = (n: number) => Math.round(n * 100) / 100;
  const last4 = String(card.maskedNumber ?? "").replace(/\D/g, "").slice(-4);
  const nameParts = [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();

  return {
    customer: {
      name: nameParts
        ? nameParts.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())
        : card.nameOnCard ?? "PulsePay customer",
      email: user?.email ?? null,
      phone: user?.phone ?? null,
      address: user?.address ?? null,
    },
    account: {
      accountNumber: last4 ? `•••• ${last4}` : null,
      bankName: null,
      accountName: card.nameOnCard ?? null,
      currency: card.currency ?? "USD",
      accountType: "Virtual card",
    },
    card: {
      maskedNumber: last4 ? `•••• •••• •••• ${last4}` : "Not available",
      network: card.cardType ?? null,
      nameOnCard: card.nameOnCard ?? null,
      currency: card.currency ?? "USD",
      balanceNow: card.balance != null ? Number(card.balance) : null,
    },
    period: { from: params.from, to, generatedAt },
    openingBalance: null,
    closingBalance: card.balance != null ? Number(card.balance) : null,
    balancesUnavailable: false,
    totals: { debits: round(debits), credits: round(credits), fees: round(fees), count: statementRows.length, creditCount, debitCount },
    rows: statementRows,
    truncated,
  };
}

export async function issueCardStatement(params: { userId: string; cardId: string; from: Date; to: Date }): Promise<StatementData> {
  return certifyStatement(params.userId, await assembleCardStatement(params));
}
