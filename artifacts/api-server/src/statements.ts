/**
 * Statement of Account — data assembly and PDF rendering.
 *
 * WHAT MAKES A STATEMENT DIFFERENT FROM A TRANSACTION LIST
 *
 * A list of transactions is not a statement. A statement asserts that a starting
 * balance, plus the movements shown, equals a closing balance — and a customer (or
 * their accountant, or a court) is entitled to rely on that arithmetic. So the
 * balances here are never recomputed from the amounts on the page: they are read
 * from `available_balance_before` / `available_balance_after`, which are captured
 * inside the same database transaction as the wallet mutation itself.
 *
 * Recomputing would be worse than useless. Any row missing from the period, any
 * rounding difference, any movement recorded by a path that did not write a ledger
 * row, and the recomputed total would silently disagree with the customer's real
 * balance while looking authoritative.
 *
 * WHERE THE DATA COMES FROM, AND WHAT IS NOT INVENTED
 *
 * Nothing on the page is generated. If a value is unknown it is shown as unknown.
 * In particular:
 *
 *   • Older ledger rows predate the balance-snapshot columns and carry NULL. The
 *     statement says so ("not available for this period") rather than substituting
 *     a plausible figure. A statement that quietly guesses one balance is a
 *     statement nobody can rely on for any balance.
 *
 *   • There is no per-transaction fee column. Transfer fees are recorded in
 *     `platform_revenue`, and the debit written to the ledger is amount + fee as a
 *     single figure. Fees are therefore summarised from platform_revenue for the
 *     period and annotated per row only where the row can genuinely be matched to
 *     one. An empty Fees cell means "no fee recorded against this row", not zero.
 *
 * WHY NO NAIRA SIGN
 *
 * pdfkit's built-in fonts use WinAnsiEncoding, which has no code point for the
 * naira sign (U+20A6). Emitting it produces a wrong glyph or throws, depending on
 * the font. The currency is declared once in the account header and amounts are
 * printed as plain numbers, which is what printed bank statements do anyway.
 */

import PDFDocument from "pdfkit";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { transactions, platformRevenue, virtualAccounts, users, wallets, bankTransfers, VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
import { DatabaseStorage } from "./storage";
import { recordStatementIssue } from "./statement-verification";
import {
  BRAND,
  BRAND_ACCENT,
  BRAND_TINT,
  CARD_LINE,
  INK,
  ISSUER,
  MUTED,
  ON_BRAND,
  RULE,
  WARN,
  ZEBRA,
  accountTypeLabel,
  cellMoney,
  channelOf,
  columnAmount,
  dateTime,
  legalDisclaimer,
  rowDateParts,
  longDateTime,
  money,
  registerStatementFonts,
  shortDate,
  shortReference,
  verificationUrl,
} from "./statement-format";

export interface StatementRow {
  date: Date | null;
  description: string;
  reference: string | null;
  providerReference: string | null;
  debit: number | null;
  credit: number | null;
  fee: number | null;
  balance: number | null;
  status: string;
  /**
   * How the money moved — "NIP Transfer", "Card Payment", "Utility".
   *
   * A description says what a transaction was FOR; the channel says how it was
   * carried, which is what a customer or an auditor reconciles against a bank's own
   * records. Every Nigerian bank statement names the rail, and this one did not.
   */
  channel: string;
}

export interface StatementData {
  customer: {
    name: string;
    email: string | null;
    phone: string | null;
    address: string | null;
  };
  account: {
    accountNumber: string | null;
    bankName: string | null;
    accountName: string | null;
    currency: string;
    /** "Individual — Savings" / "Corporate / Business". */
    accountType: string;
  };
  /**
   * The verification reference printed as a QR code, when one could be recorded.
   *
   * Null means the verification row could not be written; the statement is still
   * issued, just without the QR. Refusing a customer their statement because an
   * auxiliary table was unavailable would be the wrong trade.
   */
  verificationReference?: string | null;
  /** PNG of the QR code for `verificationReference`, rendered by the caller. */
  qrPng?: Buffer | null;
  period: { from: Date; to: Date; generatedAt: Date };
  openingBalance: number | null;
  closingBalance: number | null;
  /** True when balance snapshots were unavailable for this period. */
  balancesUnavailable: boolean;
  totals: { debits: number; credits: number; fees: number; count: number };
  rows: StatementRow[];
  /** Rows exist beyond the render cap. */
  truncated: boolean;
}

/**
 * Hard cap on rows in one PDF.
 *
 * A statement is a document, not an export: a customer asking for five years gets
 * something unusable and the server spends unbounded memory building it. Callers
 * wanting bulk data have the paginated JSON endpoint. The cap is reported on the
 * document so a truncated statement can never be mistaken for a complete one.
 */
const MAX_ROWS = 2_000;

/**
 * The account holder's name, cased for a formal document.
 *
 * Customers type their own names at signup and frequently do not capitalise them, so
 * the statement was headed "Godson chukwuemeka" — a document meant to be handed to a
 * landlord or an embassy, with the holder's surname in lower case. Nothing else on
 * the page looks unfinished; this did.
 *
 * Only the DISPLAY is adjusted. The stored value is untouched: it is what the
 * customer entered and what KYC matched against, and rewriting it would put the
 * ledger and the identity record out of step.
 *
 * Deliberately conservative — it capitalises after spaces, hyphens and apostrophes
 * so "ade-bayo" and "o'neill" come out right, and it does NOT lowercase the rest of
 * a word, so "MacDonald", "OBrien" and an all-caps name a customer typed on purpose
 * survive as written. Guessing harder than that gets names wrong, and a name is not
 * ours to correct.
 */
function titleCaseName(raw: string): string {
  return raw.replace(/(^|[\s\-'’])(\p{Ll})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

function fullName(u: { firstName: string | null; lastName: string | null; email: string | null }): string {
  const n = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  if (n) return titleCaseName(n);
  // An email address is not a name, so it is not title-cased — mangling the local
  // part would make it wrong as well as odd.
  return u.email || "PulsePay Customer";
}

/**
 * Placeholder notes that carry no information about the transaction.
 *
 * `POST /api/transfers/internal` stores `note || "Transfer to user"`, so every internal
 * transfer where the sender left the note blank has that literal string on the ledger
 * row — and the statement printed it verbatim. "Transfer to user" is what a system log
 * says, not what a bank statement says. No bank in Nigeria issues a statement that
 * declines to name the person you paid.
 *
 * Listed rather than pattern-matched so that a genuine customer note reading "transfer
 * to user" — however unlikely — is still their own words and still printed.
 */
const PLACEHOLDER_NOTES = new Set(["transfer to user", "transfer", "wallet transfer", "p2p"]);

/**
 * The counterparty label for one ledger row, external first.
 *
 * External wins because it is more specific: it names the institution as well as the
 * person, which is what a customer reconciling against another bank's records needs.
 */
function counterpartyFor(
  row: { gatewayTransactionReference: string | null; fromWalletId: number | null; toWalletId: number | null },
  ownWalletId: number,
  externalByRef: Map<string, string>,
  internalByWallet: Map<number, string>,
): string | null {
  const external = externalByRef.get(row.gatewayTransactionReference ?? "");
  if (external) return external;
  // Both legs of an internal double entry carry both wallet ids, so the other party is
  // whichever side is not this customer's wallet.
  const other = row.fromWalletId === ownWalletId ? row.toWalletId : row.fromWalletId;
  return typeof other === "number" ? internalByWallet.get(other) ?? null : null;
}

function describe(row: {
  note: string | null;
  type: string;
  /** Resolved name of the other party, when there is one. */
  counterparty?: string | null;
}): string {
  const counterparty = (row.counterparty ?? "").trim();

  /*
   * The counterparty outranks a placeholder note, and defers to a real one.
   *
   * A customer who wrote "rent for August" wants to read that back — it is the whole
   * reason the field exists, and replacing it with a name would lose information. But
   * "Transfer to user" is not information, and neither is an empty note, so in those
   * cases the name is by far the most useful thing the row can say.
   */
  const note = row.note?.trim() ?? "";
  const noteIsUseful =
    note.length > 0 &&
    !PLACEHOLDER_NOTES.has(note.toLowerCase()) &&
    !/^(card_ref:|[a-z]+_ref:)/.test(note);

  if (noteIsUseful) {
    // A real note, plus the name when we have one: "rent for August — ADAEZE OKONKWO".
    return counterparty ? `${note} — ${counterparty}` : note;
  }

  if (counterparty) {
    /*
     * Direction is carried by which money column the amount lands in, but naming it in
     * the description too is what makes a statement scannable — and it is what every
     * bank does. `transfer_in`/`funding` are money arriving.
     */
    const inbound = row.type === "transfer_in" || row.type === "funding";
    return `${inbound ? "Transfer from" : "Transfer to"} ${counterparty}`;
  }

  // Internal idempotency markers are bookkeeping, not descriptions. They would
  // otherwise appear on a customer's statement as e.g. "card_ref:PP-CARD-12".
  return prettyType(row.type);
}

function prettyType(type: string): string {
  const map: Record<string, string> = {
    funding: "Wallet funding",
    card_funding: "Card funding",
    bank_transfer: "Bank transfer",
    transfer_out: "Transfer sent",
    transfer_in: "Transfer received",
    airtime: "Airtime purchase",
    data: "Data purchase",
    electricity: "Electricity bill",
    cable: "Cable TV subscription",
    bill_refund: "Bill refund",
    card_withdrawal: "Card withdrawal",
    vault_deposit: "Vault deposit",
    vault_withdrawal: "Vault withdrawal",
    // Without an entry here this rendered as "Vault break penalty" via the
    // fallback, which reads like a system code on a customer statement.
    vault_break_penalty: "Early withdrawal fee",
    card_maintenance_fee: "Card maintenance fee",
    card_issuance_fee: "Card issuance fee",
    card_issuance_refund: "Card issuance fee refund",
    card_failed_txn_fee: "Declined card transaction fee",
    card_reversal_recovery: "Reversed card withdrawal recovered",
    card_fee_recovery: "Outstanding card fee settlement",
  };
  return map[type] ?? type.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/**
 * Transaction types that are wholly a fee.
 *
 * Distinct from a transfer margin, which is a fee EMBEDDED in a larger movement.
 * These are charges in their own right, so the whole amount is the fee, and the
 * statement's fee total is wrong without them — see the note at the call site.
 */
const FEE_TRANSACTION_TYPES = new Set([
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_fee_recovery",
  "card_reversal_recovery",
  "vault_break_penalty",
  "kyc_lookup_fee",
  "utility_convenience_fee",
]);

/**
 * Strip environment markers from a bank name before it reaches a customer document.
 *
 * The provisioning provider returns names like "Wema Bank (Dev)" on non-production
 * infrastructure, and that string was printed verbatim under ACCOUNT DETAILS. A
 * statement of account is submitted to landlords, embassies and lenders; "(Dev)" on
 * it makes the document look fabricated and gets it rejected, while the footer on the
 * same page asserts it is "valid for official purposes". One of those two had to go,
 * and it is not the footer.
 *
 * This is presentation only. The stored value is untouched, because it is what the
 * provider actually told us and support needs to see it.
 */
export function presentableBankName(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    // "(Dev)", "[STAGING]", "- test" and similar trailing markers.
    .replace(/\s*[([-]\s*(dev|development|test|testing|staging|sandbox|uat|demo)\s*[)\]]?\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || raw.trim();
}

/** Present a raw ledger status as something a customer can act on. */
/**
 * The customer-facing word for a ledger status.
 *
 * "Successful" is the value the renderer treats as ordinary and therefore does NOT
 * badge — the badge exists to draw the eye to exceptions, so labelling every settled
 * transaction with an amber flag defeats it.
 *
 * The owner's statement showed an amber `COMPLETED` on both rows, which means the stored
 * status fell through this ladder to the raw value. `=== "completed"` is a narrow test:
 * it fails on stray whitespace and on any spelling not written here, and every miss
 * becomes a warning badge on a normal transaction. Trimmed, and matched against every
 * spelling this system has used for a settled row, so the badge means something again.
 */
const SUCCESS_STATUSES = new Set(["completed", "complete", "success", "successful", "settled"]);
const PENDING_STATUSES = new Set(["processing", "pending", "in_progress", "queued"]);

function presentStatus(status: string): string {
  const s = (status ?? "").trim().toLowerCase();
  if (SUCCESS_STATUSES.has(s)) return "Successful";
  if (PENDING_STATUSES.has(s)) return "Pending";
  if (s === "refunded") return "Refunded";
  if (s === "failed") return "Failed";
  if (s === "reversed") return "Reversed";
  /*
   * An unrecognised status is shown as-is rather than guessed at. It will be badged,
   * which is the safe direction: a status nobody has taught this function is exactly the
   * one a reader should notice.
   */
  return status?.trim() || "Unknown";
}

export async function assembleStatement(params: {
  userId: string;
  from: Date;
  to: Date;
}): Promise<StatementData> {
  const { userId, from, to } = params;

  /*
   * Explicit column lists, not `select()`.
   *
   * A bare select on `users` pulls every column into memory, which on this table
   * means password_hash, transfer_pin_hash, bvn_encrypted, nin_encrypted and the
   * admin OTP — none of which a statement has any use for. Naming the four fields
   * that appear on the document keeps the secrets out of the process, and makes it
   * obvious to a reviewer exactly what the statement can disclose.
   */
  const [user] = await db
    .select({
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      phone: users.phone,
      address: users.address,
      accountType: users.accountType,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error("Customer not found");

  const [wallet] = await db
    .select({ id: wallets.id })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  if (!wallet) throw new Error("No wallet for this customer");

  /*
   * The ACTIVE account from the CURRENT provider, or none at all.
   *
   * This query was unscoped: any row for the user, whatever its provider and whether or
   * not it was active. A customer with a leftover Monnify/Wema record therefore got an
   * official statement of account headed with that institution and that account number —
   * and `presentableBankName` below stripped the "(Dev)" marker on the way out, so it
   * read as a clean, credible "Wema Bank".
   *
   * A statement is submitted to landlords, embassies and lenders. Naming a bank that
   * does not hold the customer's money, on a document whose own footer asserts it is
   * valid for official purposes, is worse than leaving the field blank — and the
   * renderer already handles a null account by omitting it.
   */
  const [va] = await db
    .select({
      accountNumber: virtualAccounts.accountNumber,
      bankName: virtualAccounts.bankName,
      accountName: virtualAccounts.accountName,
    })
    .from(virtualAccounts)
    .where(
      and(
        eq(virtualAccounts.userId, userId),
        eq(virtualAccounts.isActive, true),
        eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
      ),
    );

  const scope = DatabaseStorage.walletStatementScope(wallet.id);

  const rows = await db
    .select({
      id: transactions.id,
      walletTransactionReference: transactions.walletTransactionReference,
      gatewayTransactionReference: transactions.gatewayTransactionReference,
      fromWalletId: transactions.fromWalletId,
      toWalletId: transactions.toWalletId,
      amount: transactions.amount,
      availableBalanceBefore: transactions.availableBalanceBefore,
      availableBalanceAfter: transactions.availableBalanceAfter,
      type: transactions.type,
      direction: transactions.direction,
      status: transactions.status,
      note: transactions.note,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(and(scope, gte(transactions.createdAt, from), lte(transactions.createdAt, to)))
    .orderBy(asc(transactions.createdAt), asc(transactions.id))
    .limit(MAX_ROWS + 1);

  const truncated = rows.length > MAX_ROWS;
  const page = truncated ? rows.slice(0, MAX_ROWS) : rows;

  /*
   * Opening balance.
   *
   * Preferred source is the first in-period row's own "before" snapshot, because
   * that is the balance the ledger actually recorded at that instant. When the
   * period contains no rows there is nothing to read, so fall back to the "after"
   * snapshot of the most recent row BEFORE the period — still a recorded figure,
   * not a computed one.
   */
  let openingBalance: number | null = null;
  const firstWithSnapshot = page.find((r) => r.availableBalanceBefore != null);
  if (firstWithSnapshot?.availableBalanceBefore != null) {
    openingBalance = Number(firstWithSnapshot.availableBalanceBefore);
  } else {
    const [prior] = await db
      .select({ after: transactions.availableBalanceAfter })
      .from(transactions)
      .where(and(scope, sql`${transactions.createdAt} < ${from.toISOString()}`, sql`${transactions.availableBalanceAfter} IS NOT NULL`))
      .orderBy(desc(transactions.createdAt), desc(transactions.id))
      .limit(1);
    if (prior?.after != null) openingBalance = Number(prior.after);
    else if (page.length === 0) {
      // No movement ever recorded before or during the period. Zero is a fact
      // here, not a guess.
      const [priorAny] = await db.select({ id: transactions.id }).from(transactions)
        .where(and(scope, sql`${transactions.createdAt} < ${from.toISOString()}`)).limit(1);
      if (!priorAny) openingBalance = 0;
    }
  }

  let closingBalance: number | null = null;
  for (let i = page.length - 1; i >= 0; i--) {
    const v = page[i]!.availableBalanceAfter;
    if (v != null) { closingBalance = Number(v); break; }
  }
  if (closingBalance === null && page.length === 0) closingBalance = openingBalance;

  /*
   * Fees for the period, from the only place they are actually recorded.
   *
   * Matched to a row through the deterministic PP-XFER-<id> reference the transfer
   * path writes into gateway_transaction_reference. Transfers created before that
   * link existed cannot be matched and are left blank rather than guessed at.
   */
  /*
   * Scoped to THIS customer's transfers.
   *
   * This query had no user predicate at all: it selected every `transfer_margin` row
   * in the period, for every customer on the platform, then built a map and looked up
   * the handful of ids belonging to the statement being printed. So the work of
   * printing one customer's statement grew with total platform volume rather than with
   * that customer's activity — a month with 200,000 fee rows loaded 200,000 rows to
   * annotate maybe thirty.
   *
   * Not a data leak: `referenceId` is a transfer id, transfer ids are unique, and the
   * lookup key comes from the customer's own transaction row. But "the join key happens
   * to prevent cross-attribution" is a thin thing to rely on, and scoping the query
   * removes the reliance as well as the cost.
   *
   * The ids come from the rows already fetched, so this needs no extra round trip.
   */
  const transferIdsOnStatement = [
    ...new Set(
      page
        .map((r) => r.gatewayTransactionReference?.match(/^PP-XFER-(\d+)$/)?.[1])
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const feeByTransferId = new Map<string, number>();
  /*
   * No transfers means no transfer margin, so the query is skipped entirely rather than
   * asked to match an empty set. `inArray(x, [])` is also a correctness trap in some
   * drivers, generating `IN ()` which is invalid SQL or silently matches nothing.
   */
  if (transferIdsOnStatement.length > 0) {
    /*
     * Chunked, because `page` is capped at MAX_ROWS (2,000) and every id becomes a bound
     * parameter. PostgreSQL's protocol limit is 65,535 parameters, so 2,000 is safe
     * today — the chunking is here so that raising MAX_ROWS cannot turn this into a
     * runtime failure that only appears for the customers with the most history.
     */
    const CHUNK = 500;
    for (let i = 0; i < transferIdsOnStatement.length; i += CHUNK) {
      const slice = transferIdsOnStatement.slice(i, i + CHUNK);
      const feeRows = await db
        .select({ referenceId: platformRevenue.referenceId, amount: platformRevenue.amount })
        .from(platformRevenue)
        .where(and(
          // Kept alongside the id filter: it lets the createdAt index narrow the scan,
          // and it preserves the original guarantee that a fee is only ever attributed
          // to the period it was actually charged in.
          gte(platformRevenue.createdAt, from),
          lte(platformRevenue.createdAt, to),
          eq(platformRevenue.type, "transfer_margin"),
          inArray(platformRevenue.referenceId, slice),
        ));
      for (const f of feeRows) {
        if (f.referenceId) feeByTransferId.set(String(f.referenceId), Number(f.amount ?? 0));
      }
    }
  }

  /*
   * ── Who each transfer was with ────────────────────────────────────────────────
   *
   * The statement printed "Transfer to user" — the literal placeholder note stored by
   * the internal-transfer route when the sender leaves the note blank. That is a system
   * log entry, not a bank statement line. No bank issues a statement that declines to
   * name the person you paid, and this is a document customers hand to landlords,
   * embassies and lenders.
   *
   * Two lookups, one query each, both scoped to this customer:
   *
   *   • EXTERNAL — `bank_transfers.recipientAccountName` and the bank, matched through
   *     the deterministic `PP-XFER-<id>` reference, the same join the fee lookup above
   *     already uses.
   *   • INTERNAL — the other wallet's owner, by name only.
   *
   * Nothing else is read. Not the counterparty's account number, phone, email or
   * balance. A name and an institution are what the customer already sees in their own
   * transaction history, so printing them on their own statement discloses nothing new.
   */
  const externalNameByRef = new Map<string, string>();
  const externalPublicReferenceByRef = new Map<string, string>();
  if (transferIdsOnStatement.length > 0) {
    const CHUNK = 500;
    for (let i = 0; i < transferIdsOnStatement.length; i += CHUNK) {
      const slice = transferIdsOnStatement.slice(i, i + CHUNK).map(Number);
      const rows = await db
        .select({
          id: bankTransfers.id,
          name: bankTransfers.recipientAccountName,
          bank: bankTransfers.recipientBankName,
          publicReference: bankTransfers.publicReference,
        })
        .from(bankTransfers)
        .where(and(eq(bankTransfers.userId, userId), inArray(bankTransfers.id, slice)));
      for (const t of rows) {
        const label = [t.name, t.bank].filter(Boolean).join(" · ");
        const ledgerReference = `PP-XFER-${t.id}`;
        if (label) externalNameByRef.set(ledgerReference, label);
        if (t.publicReference) externalPublicReferenceByRef.set(ledgerReference, t.publicReference);
      }
    }
  }

  const otherWalletIds = [
    ...new Set(
      page
        .flatMap((r) => [r.fromWalletId, r.toWalletId])
        .filter((id): id is number => typeof id === "number" && id !== wallet.id),
    ),
  ];
  const internalNameByWallet = new Map<number, string>();
  if (otherWalletIds.length > 0) {
    const rows = await db
      .select({ walletId: wallets.id, firstName: users.firstName, lastName: users.lastName })
      .from(wallets)
      .innerJoin(users, eq(users.id, wallets.userId))
      .where(inArray(wallets.id, otherWalletIds));
    for (const r of rows) {
      const label = [r.firstName, r.lastName].filter(Boolean).join(" ");
      if (label) internalNameByWallet.set(r.walletId, label);
    }
  }

  const statementRows: StatementRow[] = [];
  // Captured once, so the period cap below and the footer's "Generated on" cannot
  // disagree by the few milliseconds it takes to build the rows.
  const generatedAt = new Date();
  let debits = 0;
  let credits = 0;
  let fees = 0;

  for (const r of page) {
    const isCredit =
      (r.direction ?? "").toUpperCase() === "CREDIT" ||
      ((r.direction == null) && r.toWalletId === wallet.id);
    const amount = Number(r.amount);

    let fee: number | null = null;
    const xfer = r.gatewayTransactionReference?.match(/^PP-XFER-(\d+)$/);
    if (xfer?.[1] && feeByTransferId.has(xfer[1])) {
      fee = feeByTransferId.get(xfer[1])!;
    }
    /*
     * A standalone fee transaction IS a fee, and the total has to say so.
     *
     * `fees` only ever counted `transfer_margin` rows from platform revenue — the
     * margin embedded inside a transfer. A card maintenance fee, an issuance fee or a
     * vault early-withdrawal penalty is its own transaction, so none of them counted,
     * and the statement printed "Fees charged in period: ₦0.00" directly above a
     * ₦1,600.00 card maintenance fee it had just listed.
     *
     * That is a false statement of fact on a document customers submit to landlords,
     * embassies and lenders. The figure is what makes the document worth issuing.
     */
    if (fee == null && FEE_TRANSACTION_TYPES.has(r.type)) fee = amount;
    if (fee != null) fees += fee;

    if (isCredit) credits += amount;
    else debits += amount;

    const bankTransferPublicReference =
      r.type === "bank_transfer"
        ? externalPublicReferenceByRef.get(r.gatewayTransactionReference ?? "") ?? null
        : null;

    statementRows.push({
      date: r.createdAt,
      description: describe({
        ...r,
        counterparty: counterpartyFor(r, wallet.id, externalNameByRef, internalNameByWallet),
      }),
      reference: bankTransferPublicReference ?? r.walletTransactionReference ?? null,
      // For bank transfers this column contains PulsePay's private PP-XFER ledger join, not a
      // provider-minted identifier. Keep it out of the customer statement.
      providerReference: r.type === "bank_transfer" ? null : r.gatewayTransactionReference ?? null,
      debit: isCredit ? null : amount,
      credit: isCredit ? amount : null,
      fee,
      balance: r.availableBalanceAfter != null ? Number(r.availableBalanceAfter) : null,
      status: presentStatus(r.status),
      channel: channelOf(r.type),
    });
  }

  return {
    customer: {
      name: fullName(user),
      email: user.email,
      phone: user.phone ?? null,
      address: user.address ?? null,
    },
    account: {
      accountNumber: va?.accountNumber ?? null,
      bankName: presentableBankName(va?.bankName ?? null),
      accountName: va?.accountName ?? null,
      currency: "NGN",
      accountType: accountTypeLabel(user.accountType),
    },
    /*
     * The period never extends past the moment the statement was generated.
     *
     * A request for "1–31 August" made on the 19th produced a document headed
     * "01 Aug 2026 — 31 Aug 2026" and footed "Generated on 19 August 2026", i.e. a
     * statement covering twelve days that have not happened. Anyone checking the
     * figures against a bank record reads that as a document that cannot be trusted,
     * and it invites the question of what else is in it.
     *
     * `from` is left alone — a period starting before the account existed is honest
     * and simply shows no transactions.
     */
    period: { from, to: to.getTime() > generatedAt.getTime() ? generatedAt : to, generatedAt },
    openingBalance,
    closingBalance,
    balancesUnavailable: openingBalance === null || closingBalance === null,
    totals: { debits, credits, fees, count: statementRows.length },
    rows: statementRows,
    truncated,
  };
}



// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * Where a page's content stops and the footer block begins.
 *
 * The footer carries three lines of legal text plus pagination, and the QR panel on
 * the last page needs room beneath the table. Reserving the space up front is what
 * stops a row being written over the disclaimer.
 */
const FOOTER_RESERVE = 52;

/** Page margins. Narrow, because eight columns of figures need the width. */
export const PAGE_MARGIN = { top: 44, bottom: 58, left: 34, right: 34 };

/** A4 is 595.28pt wide. The table must fit between the margins, exactly. */
export const CONTENT_WIDTH = 595.28 - PAGE_MARGIN.left - PAGE_MARGIN.right;

/**
 * Table geometry. Numeric columns are right-aligned; everything else reads left.
 *
 * These widths MUST sum to no more than CONTENT_WIDTH. They did not: the first
 * version totalled 564pt against 515pt of content, so the Balance column — the one
 * figure a reader checks first — was clipped off the right edge of the page and read
 * "₦250,000.0". pdfkit does not complain about drawing past the margin; it just
 * draws past it. There is a test asserting the sum, because nothing else will catch
 * this until somebody looks at a printed page.
 */
/**
 * Column widths, rebalanced so the description actually fits.
 *
 * ## The bug this fixes
 *
 * Description was 88pt — 78pt of usable width at 7.5pt type, about 24 characters —
 * and rendered with `lineBreak: false`. A real note like
 * "Airtime top-up (MTN) for +2349154800783" is 39 characters, so it ran straight out
 * of its column and printed ON TOP of the Channel and Reference columns of the same
 * row. `ellipsis: true` was set and did nothing: pdfkit can only place an ellipsis
 * when it is allowed to break lines, so with `lineBreak: false` the option is
 * silently ignored and the text simply overflows.
 *
 * The result on a customer's statement was overlapping, unreadable text where the
 * description, the channel badge and the status badge all collided.
 *
 * Width now comes from the other columns, all of which had slack:
 *   • Reference renders an 8-character short code, not 58pt worth.
 *   • Channel holds one short word.
 *   • Fees holds a figure that is usually blank.
 *
 * Where the width came from, and where it could NOT:
 *
 * `statement-format.test.ts` measures real glyph widths and asserts a minimum for
 * date, channel and fee. A first attempt at this took width from all three and the
 * tests rejected it — a full timestamp needs 63.2pt, the widest channel label 46.6pt,
 * and a four-figure fee 33.2pt, all plus 10pt of padding. Those are floors, not
 * preferences: below them the column clips, and a clipped figure on a statement is
 * not a cosmetic problem.
 *
 * So the width comes from Reference alone, which renders an 8-character short code
 * and had far more room than it needs.
 *
 * The total must stay within the A4 content width, and it does:
 * 74+99+58+46+66+66+44+68 = 521 of 523.
 */
export const COLS = [
  /*
   * 66, up from 60, and the six points came out of Description.
   *
   * The cell holds two lines — date above time — and the date line has to fit the widest
   * month without wrapping. Measured in Inter Regular at 10pt through pdfkit's own
   * `widthOfString`, the widest of the twelve is "30 May 26" at 50.53pt, with "30 Sept 26"
   * at 52.05pt because `en-NG` abbreviates September to four letters. The old 60pt column
   * gave the text a 50pt box, so BOTH of those overflowed and the year fell to the second
   * line beside the time. 66 gives a 56pt box, which clears the widest month by 4pt.
   *
   * Description is the only column with slack to give. The four money columns are sized
   * for `9,999,999.99` in the bold face — the widest amount a wallet can hold — and a
   * clipped figure on a statement is not a cosmetic problem.
   */
  { key: "date", label: "Date", w: 66, align: "left" as const },
  /*
   * The description now carries the channel and the reference on a second line.
   *
   * Two columns were retired to pay for the body size. `Channel` held one short word and `Ref.` an
   * eight-character code — 104pt between them, spent on two values that belong to the row rather
   * than needing a column each. Set beneath the description in small muted type they read as what
   * they are: provenance for the line above.
   *
   * This is also the layout the spec asks for: Date and Description left, Debit, Credit, Fees and
   * Balance right. Six columns, not eight.
   */
  { key: "desc", label: "Description", w: 184, align: "left" as const },
  // Widened from 38 → 46 (borrowed from Description): at 38pt the content box was
  // ~28pt, narrower than an 8-character reference like "9C50970A" at 6.5pt (~29pt),
  // so the last character clipped / the token wrapped — which reads as broken on an
  // official document. 46pt gives a ~36pt box that holds a full short reference on
  // one line, while Description stays comfortably more than double its width.
  /*
   * Labelled "Ref." rather than "Reference".
   *
   * The column was already widened once for the VALUE, and `lineBreak: false` was added
   * for the HEADER — and it still rendered as "REFEREN" / "CE" on two lines, which is
   * what the owner photographed. Chasing another two points of width to fit a nine-letter
   * uppercase word with letter-spacing is the wrong move: it takes width from Description,
   * which is the column that has just been given the counterparty name to display.
   *
   * "REF." is what bank statements actually print, it cannot wrap, and it hands the
   * saved width to the column that needs it.
   */
  /*
   * The money columns, sized for `9,999,999.99` at BODY_PT in the bold face — the widest amount a
   * wallet can hold — rather than for whatever was left over. A clipped figure is not a cosmetic
   * problem on a statement.
   *
   * No naira sign in these cells; see `columnAmount`. The symbol costs 7.6pt per column at 10pt,
   * and 30pt across the four of them is the difference between a description that holds 31
   * characters a line and one that holds 24. Every bank statement omits it in the columns and
   * states the currency in the header, which this does twice over.
   */
  { key: "debit", label: "Debit", w: 75, align: "right" as const },
  { key: "credit", label: "Credit", w: 75, align: "right" as const },
  { key: "fee", label: "Fees", w: 52, align: "right" as const },
  { key: "balance", label: "Balance", w: 75, align: "right" as const },
];

/**
 * Body size for the document and the table.
 * ─────────────────────────────────────────────────────────────────────────────
 * 10pt, up from 7.5pt. That is a 33% increase on every figure a customer reads, and it was only
 * affordable by dropping two columns and the per-cell currency symbol — the arithmetic is in `COLS`.
 *
 * Measured, not guessed — and the first set of widths was wrong, which the tests caught. At 10pt in
 * the vendored SemiBold, `9,999,999.99` measures 64.8pt, so a money column needs 75 with padding
 * and 72 clips it. The date wraps to two lines and the wider of them, `13 Aug 26,`, needs 49.3pt, so
 * that column needs 60 and 58 clips it.
 *
 * Final: 60 + 190 + 75 + 75 + 52 + 75 = 527 against an A4 content width of 527.28. There is a test
 * asserting both the sum and each column against its widest value, because pdfkit does not complain
 * about drawing past the margin — it simply draws past it, and Balance is the figure a reader checks
 * first.
 */
const BODY_PT = 10;
/** Provenance under the description: channel and reference. Deliberately smaller, still INK. */
const SUB_PT = 7.5;

/** Two lines of description, which is what the widened column can hold. */
const DESC_MAX_LINES = 2;

/**
 * Render the statement to a PDF stream.
 *
 * ## bufferPages, and the pagination that was silently broken
 *
 * `bufferPages: true` is not decoration. The footer loop at the end calls
 * `switchToPage()` to stamp "Page X of Y" on every page, and that is only possible
 * when pages are buffered — otherwise pdfkit has already flushed each page and
 * `bufferedPageRange()` reports a single page. So a one-page statement looked
 * correct and a two-page statement either threw or stamped the footer once, which is
 * exactly the case nobody tests by hand.
 *
 * The watermark and the footers are both drawn in that final pass, so they land on
 * every page including ones created part-way through the table.
 *
 * Streams into the response rather than buffering the result: a 2,000-row statement
 * is a few hundred kilobytes, and holding every concurrent request's document in
 * memory is an avoidable way to fall over. (`bufferPages` buffers PAGE OBJECTS for
 * the footer pass, not the output stream.)
 */
export function renderStatementPdf(data: StatementData, sink: NodeJS.WritableStream): void {
  const doc = new PDFDocument({
    size: "A4",
    bufferPages: true,
    margins: { ...PAGE_MARGIN },
    info: {
      Title: `PulsePay Statement of Account — ${shortDate(data.period.from)} to ${shortDate(data.period.to)}`,
      Author: ISSUER.fullName,
      Subject: "Statement of Account",
      Creator: ISSUER.name,
      /*
       * Spread, not `Keywords: undefined`.
       *
       * pdfkit calls `.valueOf()` on every value in the info dictionary when it
       * generates the file ID, so an explicit `undefined` throws
       * "Cannot read properties of undefined (reading 'valueOf')" — and it threw on
       * exactly the path this key is optional for: a statement issued without a
       * verification reference. The fail-soft branch was the one that crashed.
       */
      ...(data.verificationReference
        ? { Keywords: `verification:${data.verificationReference}` }
        : {}),
    },
  });
  doc.pipe(sink);

  const fonts = registerStatementFonts(doc as any);
  const naira = fonts.naira;
  const amount = (n: number | null | undefined) => money(n, { naira });
  /*
   * Table cells carry no currency symbol; the four summary cards do.
   *
   * `amount` keeps `₦` because those figures are read on their own. `cell` drops it, which is what
   * buys the table its 10pt body — the symbol costs 7.6pt in each of four money columns. The
   * currency is stated in the account-details block (`NGN (₦)`) and again under the summary ("All
   * amounts in NGN"), which is how every bank statement handles it.
   *
   * `naira` is therefore irrelevant to `cell` and is deliberately not threaded into it: with the
   * symbol gone, the Helvetica fallback and the embedded-Inter path produce identical cells.
   */
  const cell = (n: number | null | undefined) => columnAmount(n);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const contentBottom = () => doc.page.height - doc.page.margins.bottom - FOOTER_RESERVE;

  /*
   * ── Masthead: full-bleed brand bar, white vector logo ─────────────────────
   *
   * Full-bleed by drawing from x=0 to the page width, outside the margins, so the colour runs to
   * the paper edge rather than floating in a white frame.
   *
   * `BRAND` (#B44430) and not the brighter `BRAND_ACCENT` (#D86552), and that is a contrast
   * decision rather than a taste one: white on the deep coral is 5.51:1, past the AA floor for the
   * 9pt corporate block sitting on it, while white on the bright coral is about 3.4:1 and fails.
   * The vibrancy comes instead from a 3pt accent stripe along the base of the bar — the brighter
   * coral where nothing has to be legible on top of it.
   */
  const bandH = 108;
  doc.rect(0, 0, doc.page.width, bandH).fill(BRAND);
  doc.rect(0, bandH - 3, doc.page.width, 3).fill(BRAND_ACCENT);

  /*
   * The mark, in WHITE, straight onto the bar.
   *
   * It used to sit in a white rounded chip with the symbol drawn in two coral tones inside it — a
   * logo in a box on top of a coloured bar, which reads as a sticker. The brand guidelines carry a
   * white version for exactly this placement (`pulsepay-mark-white.svg`), and using it means the
   * bar has one logo on it rather than a logo inside a shape.
   *
   * Still vector: the three paths are the same geometry as
   * `components/brand/PulsePayMark.tsx` (64x64 viewBox), drawn through pdfkit's path support rather
   * than placed as a raster. So it is resolution-independent — it prints at whatever the device can
   * do, not at 300 DPI or any other fixed ceiling — and it cannot drift from the app's logo.
   */
  const markX = left;
  const markY = 24;
  const markSize = 34;
  doc.save();
  doc.translate(markX, markY);
  doc.scale(markSize / 64);
  for (const d of [
    "M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z",
    "M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z",
    "M12 47.2 L32 27.2 V43.8 L12 63.8 Z",
  ]) {
    doc.path(d).fill(ON_BRAND);
  }
  doc.restore();

  const titleX = markX + markSize + 12;
  doc.fillColor(ON_BRAND).font(fonts.bold).fontSize(19).text(ISSUER.name, titleX, markY + 1);
  /*
   * The document's own name, set BOLD and large enough to be the title.
   *
   * It was 8.5pt regular — smaller than the corporate address block beside it — so the single most
   * important line on the page, the one that says what the document IS, was the quietest thing in
   * the masthead.
   */
  doc.font(fonts.bold).fontSize(11).fillColor(ON_BRAND)
    .text("STATEMENT OF ACCOUNT", titleX, markY + 24, { characterSpacing: 1.4 });

  // Corporate details, right-aligned against the mark.
  const corpW = 230;
  doc.font(fonts.body).fontSize(8).fillColor(ON_BRAND).text(
    [
      ISSUER.fullName,
      ISSUER.rcNumber,
      ISSUER.headOffice,
      `${ISSUER.supportEmail}  ·  ${ISSUER.website.replace(/^https?:\/\//, "")}`,
    ].join("\n"),
    right - corpW,
    markY - 2,
    { width: corpW, align: "right", lineGap: 1.8 },
  );

  doc.fillColor(INK);
  let y = bandH + 20;

  // ── Account holder and account metadata ───────────────────────────────────
  const colW = width / 2 - 12;
  doc.font(fonts.bold).fontSize(7.5).fillColor(MUTED).text("ACCOUNT HOLDER", left, y, { characterSpacing: 0.8 });
  doc.font(fonts.bold).fontSize(7.5).fillColor(MUTED).text("ACCOUNT DETAILS", left + colW + 24, y, { characterSpacing: 0.8 });
  y += 12;
  doc.moveTo(left, y).lineTo(left + colW, y).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
  doc.moveTo(left + colW + 24, y).lineTo(right, y).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
  y += 8;

  const holderLines: Array<[string, string]> = [
    ["Name", data.customer.name],
    ["Address", data.customer.address ?? "Not on file"],
    ["Email", data.customer.email ?? "Not on file"],
    ["Phone", data.customer.phone ?? "Not on file"],
  ];
  const accountLines: Array<[string, string]> = [
    ["Account number", data.account.accountNumber ?? "Not provisioned"],
    /*
     * ── The account provider is PulsePay ─────────────────────────────────────────────
     *
     * This row was `["Bank", data.account.bankName]`, and `bankName` is the provisioning
     * provider's own name — "9PSB" on 14 of the 16 virtual accounts in production. So the
     * customer's own statement of account named a third party, on the one document they
     * hand to a landlord, an employer or a visa officer.
     *
     * The label is "Account provider" and NOT "Bank" on purpose. Printing "PulsePay" under
     * a row headed "Bank" would trade a third-party name for a false claim about a banking
     * licence, on a document whose footer asserts it is valid for official purposes. The
     * account number above identifies the account; the issuing entity is named with its RC
     * number in both the masthead and the footer.
     *
     * `bankName` is still assembled and still stored — support needs to see what the
     * provider actually told us — it simply does not reach the page.
     */
    ["Account provider", ISSUER.fullName],
    ["Account type", data.account.accountType],
    ["Currency", `${data.account.currency} (${naira ? "\u20A6" : "NGN"})`],
    ["Statement period", `${shortDate(data.period.from)} — ${shortDate(data.period.to)}`],
  ];

  const labelW = 74;
  function pairs(rows: Array<[string, string]>, x: number, startY: number): number {
    let ly = startY;
    for (const [label, value] of rows) {
      doc.font(fonts.body).fontSize(8).fillColor(MUTED).text(`${label}`, x, ly, { width: labelW });
      doc.font(fonts.body).fontSize(8.5).fillColor(INK)
        .text(value, x + labelW, ly, { width: colW - labelW, lineGap: 1 });
      ly = Math.max(ly + 12, doc.y + 2);
    }
    return ly;
  }
  const holderBottom = pairs(holderLines, left, y);
  const accountBottom = pairs(accountLines, left + colW + 24, y);
  y = Math.max(holderBottom, accountBottom) + 12;

  /*
   * ── Summary: four metric cards ────────────────────────────────────────────
   *
   * Four separate rounded cards with their own borders, rather than one tinted slab divided by
   * hairlines. These are the four figures a reader checks before reading a single row, and on the
   * slab they were four labels floating in a wash of colour — nothing said where one figure ended
   * and the next began except a 0.5pt line that vanishes on a photocopy.
   *
   * A card each gives every figure its own edge, which survives a fax, a photocopier and a phone
   * photograph. The closing balance card is filled with the brand tint and takes a heavier border:
   * of the four it is the one people look for, and on a bank statement it is the number that
   * matters.
   */
  const cardH = 58;
  const cardGap = 9;
  const cards: Array<[string, string, boolean]> = [
    ["OPENING BALANCE", amount(data.openingBalance), false],
    ["TOTAL MONEY IN", amount(data.totals.credits), false],
    ["TOTAL MONEY OUT", amount(data.totals.debits), false],
    ["CLOSING BALANCE", amount(data.closingBalance), true],
  ];
  const cardW = (width - cardGap * (cards.length - 1)) / cards.length;
  cards.forEach(([label, value, emphasis], i) => {
    const x = left + i * (cardW + cardGap);
    doc.roundedRect(x, y, cardW, cardH, 7);
    if (emphasis) doc.fillAndStroke(BRAND_TINT, BRAND_ACCENT);
    else doc.lineWidth(0.9).fillAndStroke(ON_BRAND, CARD_LINE);
    doc.lineWidth(emphasis ? 1.2 : 0.9);

    doc.fillColor(MUTED).font(fonts.bold).fontSize(6.5)
      .text(label, x + 10, y + 11, { width: cardW - 20, characterSpacing: 0.7, lineBreak: false });
    /*
     * The figure is sized to FIT, not to a fixed point size.
     *
     * `₦9,999,999.99` at 12pt is 87pt wide and the card's content box is 108pt, so an ordinary
     * balance fits — but the widest case plus a minus sign does not, and pdfkit would silently
     * wrap it onto a second line inside a fixed-height card, i.e. draw it half outside. Stepping
     * down until it measures is four lines of code and removes the whole failure mode.
     */
    const box = cardW - 20;
    let size = 13;
    doc.font(fonts.bold);
    while (size > 8.5 && doc.fontSize(size).widthOfString(value) > box) size -= 0.5;
    doc.fillColor(INK).font(fonts.bold).fontSize(size)
      .text(value, x + 10, y + cardH - 12 - size, { width: box, lineBreak: false });
  });
  y += cardH + 12;

  /*
   * The fee sentence, and what the Fees column means.
   *
   * Without the second clause a reader has no way to know whether Fees is additional
   * to Debit or contained within it, and would be right to add them — which on a
   * statement showing a ₦1,600 card maintenance fee would overstate the money that
   * left the account by ₦1,600. The clause only appears when there is a fee to
   * explain, so an ordinary statement is not cluttered by it.
   */
  const feeNote =
    data.totals.fees > 0
      ? ` Fees charged in period: ${amount(data.totals.fees)} — shown in the Fees column and already included in that row's Debit, not charged on top of it.`
      : ` No fees were charged in this period.`;

  doc.font(fonts.body).fontSize(8).fillColor(MUTED).text(
    // "1 transaction" / "2 transactions". "transaction(s)" is a form field, not
    // something a bank prints on a document a customer hands to a landlord.
    `${data.totals.count} ${data.totals.count === 1 ? "transaction" : "transactions"} in this period.` +
      `${feeNote} All amounts in ${data.account.currency}.`,
    left, y, { width },
  );
  y = doc.y + 6;

  /*
   * Say it plainly when a balance could not be established.
   *
   * These rows predate the snapshot columns. Printing a computed figure instead
   * would produce a document that looks authoritative and may not reconcile — the
   * single worst outcome for a statement.
   */
  if (data.balancesUnavailable) {
    doc.font(fonts.body).fontSize(8).fillColor(WARN).text(
      "Opening and/or closing balance is not available for this period because balance " +
        "snapshots were not recorded for some transactions in it. The transactions listed " +
        "are complete; the running balance is shown only where it was recorded.",
      left, y, { width },
    );
    y = doc.y + 6;
  }
  if (data.truncated) {
    doc.font(fonts.body).fontSize(8).fillColor(WARN).text(
      `This statement shows the first ${MAX_ROWS} transactions in the period. ` +
        "Narrow the date range for a complete statement.",
      left, y, { width },
    );
    y = doc.y + 6;
  }

  // ── Table ─────────────────────────────────────────────────────────────────
  function header(atY: number): number {
    doc.rect(left, atY, width, 19).fill("#F3F4F6");
    doc.moveTo(left, atY + 19).lineTo(right, atY + 19).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
    let x = left;
    doc.fillColor(MUTED).font(fonts.bold).fontSize(7.5);
    for (const c of COLS) {
      // lineBreak:false — a letter-spaced heading a hair wider than its column used to wrap to a
      // second line, which on a header row reads as a broken document.
      doc.text(c.label.toUpperCase(), x + 5, atY + 6.5, {
        width: c.w - 10,
        align: c.align,
        characterSpacing: 0.5,
        lineBreak: false,
      });
      x += c.w;
    }
    return atY + 19;
  }

  y = header(y);

  let zebra = false;
  for (const r of data.rows) {
    /*
     * Row height follows the description, which may need a second line.
     *
     * Measured with the same font and size the description is drawn in, so the
     * reservation and the render cannot disagree — a row sized for one line with two
     * lines drawn into it is exactly how the previous version produced overlapping
     * text between adjacent rows.
     */
    doc.font(fonts.body).fontSize(BODY_PT);
    const descLines = Math.min(
      DESC_MAX_LINES,
      Math.max(1, Math.ceil(doc.widthOfString(r.description) / (COLS[1]!.w - 10))),
    );
    /*
     * Row height at 10pt, plus the provenance line beneath the description.
     *
     * Every row carries channel and reference under the description now, so every row is at least
     * two lines tall — the one-line case no longer exists. 10pt of body needs ~13pt of leading, the
     * 7.5pt sub-line ~10pt, plus 8pt of vertical padding.
     */
    const rowH = descLines > 1 ? 44 : 32;
    if (y + rowH > contentBottom()) {
      doc.addPage();
      y = doc.page.margins.top;
      y = header(y);
      /*
       * Banding restarts at the top of each page, deliberately.
       *
       * Carrying the parity across a page break would put two shaded rows either side of it, which
       * reads as one row split in half — the opposite of what banding is for.
       */
      zebra = false;
    }

    // Banding, because six columns of figures are hard to track across by eye.
    if (zebra) doc.rect(left, y, width, rowH).fill(ZEBRA);
    zebra = !zebra;

    let x = left;
    const cy = y + 4;
    const put = (text: string, col: typeof COLS[number], opts: Record<string, unknown> = {}) => {
      doc.text(text, x + 5, cy, { width: col.w - 10, align: col.align, lineBreak: false, ...opts });
      x += col.w;
    };

    /*
     * ── The date cell places its own two lines ────────────────────────────────────────
     *
     * Date above time, drawn as two explicit strings with `lineBreak: false` on both.
     *
     * This used to be one string — "15 Aug 26, 17:57" — handed to pdfkit with a wrap width,
     * on the assumption it would break at the comma. It broke a word earlier, because
     * pdfkit measures a candidate word together with the space in front of it, and
     * "15 Aug 26, " is 51.95pt against a box of 50. So every row on every statement printed
     * the year orphaned onto the second line next to the time:
     *
     *     15 Aug          01 Sept
     *     26, 17:57       26, 13:22
     *
     * Found by looking at a rendered document, not by reading the code — the intention was
     * written down in this very comment and the code did something else. Placing both lines
     * here means the cell no longer depends on a wrap point at all, and the column was
     * widened to 66 so the date line fits the widest month outright.
     */
    const dateCell = rowDateParts(r.date);
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(INK);
    doc.text(dateCell.date, x + 5, cy, { width: COLS[0]!.w - 10, lineBreak: false });
    if (dateCell.time) {
      // 12pt below: one 10pt line plus its leading, matching the description's rhythm so
      // the two columns' second lines sit on the same baseline.
      doc.text(dateCell.time, x + 5, cy + 12, { width: COLS[0]!.w - 10, lineBreak: false });
    }
    x += COLS[0]!.w;

    /*
     * The description WRAPS, and is bounded by height.
     *
     * `lineBreak` must be true for `ellipsis` to do anything at all — with it false,
     * pdfkit ignores the ellipsis and overflows the column, which is what printed
     * description text across the Channel and Reference columns. `height` caps it at
     * two lines so a pathological note cannot push into the next row.
     */
    /*
     * Description, then its provenance on the line beneath.
     *
     * Drawn without the shared `put` helper because this cell has two parts at two sizes, and the
     * x-cursor must only advance once — after both.
     */
    const descX = x;
    const descW = COLS[1]!.w - 10;
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(INK);
    doc.text(r.description, descX + 5, cy, {
      width: descW,
      lineBreak: true,
      ellipsis: true,
      height: DESC_MAX_LINES * 13,
      lineGap: 0.5,
    });
    /*
     * The channel and the reference, folded out of their retired columns.
     *
     * Smaller, but INK and not MUTED. This is the line a customer reads back to support when they
     * ring about a row, so it is the last thing on the document that should be grey-500 — which is
     * what it was, at 6.5pt, in its own column.
     */
    const provenance = [r.channel, shortReference(r.reference)].filter(Boolean).join("  ·  ");
    doc.font(fonts.body).fontSize(SUB_PT).fillColor(INK)
      .text(provenance, descX + 5, y + rowH - 13, { width: descW, lineBreak: false });
    x += COLS[1]!.w;

    // Numerics right-aligned, and in the bold face so the eye separates figures
    // from prose without needing a rule between every column.
    doc.font(fonts.bold).fontSize(BODY_PT).fillColor(INK);
    put(cell(r.debit), COLS[2]!);
    put(cell(r.credit), COLS[3]!);
    /*
     * Fees in the body face rather than bold, and INK rather than MUTED.
     *
     * It is a real charge against the customer's money. Setting it in grey-500 said "incidental",
     * which is precisely the wrong thing to say about a fee — and it is the column a reader is most
     * likely to be checking when they open the document at all.
     */
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(INK);
    put(cell(r.fee), COLS[4]!);
    doc.font(fonts.bold).fontSize(BODY_PT).fillColor(INK);
    put(r.balance != null ? cell(r.balance) : "—", COLS[5]!);

    /*
     * Status only when it is not the ordinary case, so the eye goes to exceptions.
     *
     * Drawn under the CHANNEL column, not under the description. A description often
     * wraps to a second line inside the row, and the badge was landing on top of it —
     * "Transfer from Musa Bello" with FAILED struck through it. The channel is a
     * single short word and always leaves the second line free.
     */
    if (r.status !== "Successful") {
      /*
       * Placed relative to THIS row's height, not at a fixed offset.
       *
       * `y + 12` was hardcoded, so on a two-line row the badge landed on the second
       * line of the channel text, and on a one-line row it sat below the rule. It now
       * hangs off the bottom of whatever height the row actually took.
       */
      /*
       * Right-aligned into the Debit column, on the row's bottom line.
       *
       * It used to sit under the Channel column, which no longer exists. The debit column's lower
       * line is free — the figure is drawn on the first line — and putting the badge there keeps it
       * beside the money it qualifies rather than trailing the description.
       */
      doc.font(fonts.bold).fillColor(WARN).fontSize(6.5)
        .text(r.status.toUpperCase(), left + COLS[0]!.w + COLS[1]!.w + 5, y + rowH - 12, {
          width: COLS[2]!.w - 10,
          align: "right",
          lineBreak: false,
        });
    }

    y += rowH;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.4).strokeColor(RULE).stroke();
  }

  if (data.rows.length === 0) {
    doc.font(fonts.body).fontSize(9).fillColor(MUTED)
      .text("No transactions in this period.", left, y + 12, { width, align: "center" });
    y += 34;
  }

  // ── Verification panel ────────────────────────────────────────────────────
  if (y + 96 > contentBottom()) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  y += 10;

  const panelH = 84;
  doc.roundedRect(left, y, width, panelH, 6).lineWidth(0.8).strokeColor(RULE).stroke();

  const qrSize = 64;
  const qrX = left + 12;
  const qrY = y + 10;
  if (data.verificationReference && data.qrPng) {
    doc.image(data.qrPng, qrX, qrY, { width: qrSize, height: qrSize });
  } else {
    doc.rect(qrX, qrY, qrSize, qrSize).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font(fonts.body).fontSize(6).fillColor(MUTED)
      .text("Verification\nunavailable", qrX + 6, qrY + 24, { width: qrSize - 12, align: "center" });
  }

  const vx = qrX + qrSize + 14;
  const vw = width - (qrSize + 40);
  doc.font(fonts.bold).fontSize(8).fillColor(INK)
    .text("VERIFY THIS STATEMENT", vx, y + 12, { characterSpacing: 0.6 });
  doc.font(fonts.body).fontSize(7.5).fillColor(MUTED).text(
    data.verificationReference
      ? `Scan the code, or visit ${verificationUrl(data.verificationReference).replace(/^https?:\/\//, "")} ` +
        "to confirm the figures on this statement against PulsePay's own records."
      : "A verification code could not be issued for this copy. The statement is valid; " +
        "contact support if you need it verified.",
    vx, y + 25, { width: vw, lineGap: 1 },
  );
  if (data.verificationReference) {
    doc.font(fonts.bold).fontSize(9).fillColor(INK)
      .text(`Reference: ${data.verificationReference}`, vx, y + 58, { width: vw });
  }
  y += panelH;

  /*
   * ── A visible end to the statement ────────────────────────────────────────
   *
   * A short statement left the lower half of the page completely blank, which reads as
   * a document that failed to finish printing — and on something a customer submits to
   * a landlord or an embassy, "looks truncated" is a real problem rather than an
   * aesthetic one. The reader cannot tell whether rows are missing.
   *
   * A closing rule and an explicit statement of completeness answers that: the figures
   * are all here, and the count is repeated so it can be checked against the table
   * without scrolling back up.
   */
  y += 10;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
  doc.font(fonts.bold).fontSize(7).fillColor(MUTED).text(
    data.truncated
      ? `END OF PAGE — THIS STATEMENT IS TRUNCATED AT ${data.rows.length} TRANSACTIONS`
      : `END OF STATEMENT — ${data.totals.count} ${data.totals.count === 1 ? "TRANSACTION" : "TRANSACTIONS"} SHOWN`,
    left,
    y + 7,
    { width, align: "center", characterSpacing: 0.8 },
  );

  /*
   * ── Watermark, footers and pagination, on every page ──────────────────────
   *
   * All three happen here, after the content, because only now is the page count
   * known. This is what `bufferPages: true` is for.
   */
  const range = doc.bufferedPageRange();
  const total = range.count;

  for (let i = range.start; i < range.start + total; i++) {
    doc.switchToPage(i);

    /*
     * Stop pdfkit adding pages while we decorate the ones we have.
     *
     * Everything in this pass is drawn deliberately outside the content box — the
     * watermark across the middle, the footer BELOW the bottom margin. pdfkit does
     * not know that: when `text()` lands past the bottom margin, or wraps to a line
     * that would, it helpfully starts a new page. Decorating five pages therefore
     * produced five more, and `total` was already fixed, so the footers then read
     * "Page 1 of 1" on a ten-page document.
     *
     * Zeroing the margins for the duration is the documented way to write a footer
     * on a buffered page. They are restored immediately after.
     */
    const margins = { ...doc.page.margins };
    doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };

    // Diagonal seal. Low opacity, drawn last so it reads as a mark over the document
    // rather than obscuring any figure on it. `lineBreak: false` keeps it on one
    // line — wrapping is the other way this used to spill onto a new page.
    doc.save();
    doc.rotate(-38, { origin: [doc.page.width / 2, doc.page.height / 2] });
    /*
     * 22pt at 3.5% rather than 30pt at 5%.
     *
     * At the previous size the mark ran the full width of the page and crossed the
     * transaction table, and because it is drawn last it sat ON TOP of the figures. On a
     * statement with only a few rows the words landed squarely across the amounts — the
     * one part of the document nobody may have to squint at. A seal should be visible
     * when looked for and invisible when reading.
     */
    doc.font(fonts.bold).fontSize(22).fillColor(BRAND_ACCENT).fillOpacity(0.035)
      .text("OFFICIAL STATEMENT OF ACCOUNT", 40, doc.page.height / 2 - 20, {
        width: doc.page.width - 80,
        align: "center",
        lineBreak: false,
      });
    doc.fillOpacity(1);
    doc.restore();

    const fy = doc.page.height - margins.bottom + 4;
    doc.moveTo(left, fy - 8).lineTo(right, fy - 8).lineWidth(0.5).strokeColor(RULE).stroke();

    /*
     * ── A verification QR on EVERY page ─────────────────────────────────────
     *
     * There was one, in a panel at the end of the document. That is the wrong place for it, because
     * pages get separated: a landlord photocopies page 2, an embassy files page 1, a customer emails
     * a single screenshot. Any page that leaves the set carries no way to check it is genuine, and a
     * statement whose authenticity depends on being stapled is not really verifiable.
     *
     * Small — 30pt, about 10.6mm — which is above the ~10mm floor a phone camera needs for a URL of
     * this length at low error correction, and small enough to sit in the footer band without
     * pushing the legal text off the page. The reference is printed beside it in any case, so a
     * failed scan is an inconvenience rather than a dead end.
     */
    const qrFooter = 30;
    const hasQr = Boolean(data.verificationReference && data.qrPng);
    if (hasQr) {
      doc.image(data.qrPng!, right - qrFooter, fy - 2, { width: qrFooter, height: qrFooter });
    }
    /** Text stops short of the QR, so a long line cannot run under it. */
    const footerTextW = width - (hasQr ? qrFooter + 10 : 0);

    /*
     * The legal footer, in the exact words required.
     *
     * One line, three parts, separated by middots: who generated it, where you are in the document,
     * and what kind of document it is. `lineBreak: false` because it must stay on one line — wrapped,
     * the second half would fall below the page edge and pdfkit would silently add a page for it,
     * which is the bug the zeroed margins above already exist to prevent.
     */
    doc.font(fonts.bold).fontSize(7.5).fillColor(INK).text(
      `Generated by PulsePay (ENICE Group) · Page ${i - range.start + 1} of ${total} · ` +
        "Official Computer-Generated Document",
      left,
      fy,
      { width: footerTextW, lineBreak: false },
    );

    // Body text, not grey-500: this is the sentence that says the document needs no signature.
    doc.font(fonts.body).fontSize(7).fillColor(INK).text(
      legalDisclaimer(data.period.generatedAt),
      left, fy + 12, { width: footerTextW, lineGap: 0.5 },
    );
    doc.font(fonts.body).fontSize(6.5).fillColor(MUTED).text(
      `${ISSUER.fullName} · ${ISSUER.rcNumber} · ${ISSUER.headOffice} · ${ISSUER.supportEmail} · ${ISSUER.website.replace(/^https?:\/\//, "")}` +
        (data.verificationReference ? ` · Verify: ${data.verificationReference}` : ""),
      left, fy + 30, { width: footerTextW, lineBreak: false },
    );

    doc.page.margins = margins;
  }

  doc.end();
}


/**
 * Assemble a statement AND issue it: record the verification row, render its QR.
 *
 * Every route that produces a statement — the PDF download, the emailed copy — goes
 * through this, so a downloaded statement and an emailed one are verifiable in
 * exactly the same way. When the two paths each did their own assembly, only one of
 * them would have got a QR code, and the difference would not have been visible
 * until a customer tried to verify the wrong copy.
 *
 * Neither the verification row nor the QR is allowed to fail the statement. Both are
 * additions to a document that is already correct without them.
 */
export async function issueStatement(params: {
  userId: string;
  from: Date;
  to: Date;
}): Promise<StatementData> {
  const data = await assembleStatement(params);

  const reference = await recordStatementIssue({
    userId: params.userId,
    periodFrom: data.period.from,
    periodTo: data.period.to,
    openingBalance: data.openingBalance,
    closingBalance: data.closingBalance,
    totalCredits: data.totals.credits,
    totalDebits: data.totals.debits,
    transactionCount: data.totals.count,
    accountName: data.customer.name,
    accountNumber: data.account.accountNumber,
    currency: data.account.currency,
  });

  let qrPng: Buffer | null = null;
  if (reference) {
    try {
      const QRCode = (await import("qrcode")).default;
      qrPng = await QRCode.toBuffer(verificationUrl(reference), {
        type: "png",
        // Error correction M: readable after a photocopy or a fold, which is what
        // happens to a statement, without the density that makes a small print
        // unscannable.
        errorCorrectionLevel: "M",
        margin: 1,
        width: 256,
        color: { dark: "#111827FF", light: "#FFFFFFFF" },
      });
    } catch (e: any) {
      console.error(`[statements] QR generation failed (${e?.message}) — issuing without a code.`);
    }
  }

  return { ...data, verificationReference: reference, qrPng };
}
