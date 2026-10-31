import PDFDocument from "pdfkit";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { transactions, platformRevenue, virtualAccounts, users, wallets, bankTransfers, transactionOrigins, VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
import { DatabaseStorage } from "./storage";
import { recordStatementIssue } from "./statement-verification";
import { customerReference } from "./transactions/customerReference";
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
  printedDate,
  statementDate,
  statementReference,
  verificationUrl, CREDIT_INK, PENDING_INK, FAILED_INK, VOID_INK } from "./statement-format";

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
    accountType: string;
  };
  verificationReference?: string | null;
  qrPng?: Buffer | null;
  period: { from: Date; to: Date; generatedAt: Date };
  openingBalance: number | null;
  closingBalance: number | null;
  balancesUnavailable: boolean;
  totals: {
    debits: number;
    credits: number;
    fees: number;
    count: number;
    /** Rows counted in `credits` / `debits`: the same "money moved" rule, so count and total agree. */
    creditCount?: number;
    debitCount?: number;
  };
  /**
   * The account as it stands when the statement is printed, which is what a bank prints as
   * "Current Balance". `available` is what can actually be spent: the same figure, or 0 while the
   * account is under Post No Debit. PulsePay holds no other liens on a wallet.
   */
  balances?: { current: number | null; available: number | null; restricted: boolean };
  rows: StatementRow[];
  truncated: boolean;
  /**
   * Set for a card statement: the rows are one virtual card's own activity, stated in the card's
   * currency. Card balances are held by the issuer and are not snapshotted per transaction, so a
   * card statement shows each row's status where a wallet statement shows the running balance.
   */
  card?: {
    maskedNumber: string;
    network: string | null;
    nameOnCard: string | null;
    currency: string;
    balanceNow: number | null;
  };
}

const MAX_ROWS = 2_000;

function titleCaseName(raw: string): string {
  return raw.replace(/(^|[\s\-'’])(\p{Ll})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

function fullName(u: { firstName: string | null; lastName: string | null; email: string | null }): string {
  const n = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  if (n) return titleCaseName(n);
  return u.email || "PulsePay Customer";
}

const PLACEHOLDER_NOTES = new Set(["transfer to user", "transfer", "wallet transfer", "p2p"]);

function counterpartyFor(
  row: { gatewayTransactionReference: string | null; fromWalletId: number | null; toWalletId: number | null },
  ownWalletId: number,
  externalByRef: Map<string, string>,
  internalByWallet: Map<number, string>,
): string | null {
  const external = externalByRef.get(row.gatewayTransactionReference ?? "");
  if (external) return external;
  const other = row.fromWalletId === ownWalletId ? row.toWalletId : row.fromWalletId;
  return typeof other === "number" ? internalByWallet.get(other) ?? null : null;
}

function describe(row: {
  note: string | null;
  type: string;
  counterparty?: string | null;
}): string {
  const counterparty = (row.counterparty ?? "").trim();

  const note = row.note?.trim() ?? "";
  const noteIsUseful =
    note.length > 0 &&
    !PLACEHOLDER_NOTES.has(note.toLowerCase()) &&
    !/^(card_ref:|[a-z]+_ref:)/.test(note);

  if (noteIsUseful) {
    return counterparty ? `${note} — ${counterparty}` : note;
  }

  if (counterparty) {
    const inbound = row.type === "transfer_in" || row.type === "funding";
    return `${inbound ? "Transfer from" : "Transfer to"} ${counterparty}`;
  }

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

const FEE_TRANSACTION_TYPES = new Set([
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  "card_fee_recovery",
  "card_reversal_recovery",
  "vault_break_penalty",
  "kyc_lookup_fee",
  "utility_convenience_fee",
  "p2p_transfer_fee",
]);

export function presentableBankName(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/\s*[([-]\s*(dev|development|test|testing|staging|sandbox|uat|demo)\s*[)\]]?\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || raw.trim();
}

const SUCCESS_STATUSES = new Set(["completed", "complete", "success", "successful", "settled"]);
const PENDING_STATUSES = new Set(["processing", "pending", "in_progress", "queued"]);

function presentStatus(status: string): string {
  const s = (status ?? "").trim().toLowerCase();
  if (SUCCESS_STATUSES.has(s)) return "Successful";
  if (PENDING_STATUSES.has(s)) return "Pending";
  if (s === "refunded") return "Refunded";
  if (s === "failed") return "Failed";
  if (s === "reversed") return "Reversed";
  return status?.trim() || "Unknown";
}

export async function assembleStatement(params: {
  userId: string;
  from: Date;
  to: Date;
}): Promise<StatementData> {
  const { userId, from, to } = params;

  const [user] = await db
    .select({
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      phone: users.phone,
      address: users.address,
      accountType: users.accountType,
      pndRestrictedAt: users.pndRestrictedAt,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error("Customer not found");

  const [wallet] = await db
    .select({ id: wallets.id, balance: wallets.balance })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  if (!wallet) throw new Error("No wallet for this customer");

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

  const transferIdsOnStatement = [
    ...new Set(
      page
        .map((r) => r.gatewayTransactionReference?.match(/^PP-XFER-(\d+)$/)?.[1])
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const feeByTransferId = new Map<string, number>();
  if (transferIdsOnStatement.length > 0) {
    const CHUNK = 500;
    for (let i = 0; i < transferIdsOnStatement.length; i += CHUNK) {
      const slice = transferIdsOnStatement.slice(i, i + CHUNK);
      const feeRows = await db
        .select({ referenceId: platformRevenue.referenceId, amount: platformRevenue.amount })
        .from(platformRevenue)
        .where(and(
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

  /*
   * Who each inbound credit came from, as recorded when it arrived (transactions/inboundOrigin.ts).
   * A bank-rail credit the server proved was from another PulsePay customer reads "Ada Obi ·
   * PulsePay" — the same name history shows. Scoped to this customer's own rows. Labels only:
   * nothing here changes an amount, a balance or a total.
   */
  const originLabelByTx = new Map<number, string>();
  if (page.length > 0) {
    const originRows = await db
      .select({
        transactionId: transactionOrigins.transactionId,
        peerKind: transactionOrigins.peerKind,
        peerName: transactionOrigins.peerName,
        peerBank: transactionOrigins.peerBank,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(transactionOrigins)
      .leftJoin(users, eq(users.id, transactionOrigins.peerUserId))
      .where(and(
        eq(transactionOrigins.userId, userId),
        inArray(transactionOrigins.transactionId, page.map((r) => r.id)),
      ))
      .catch(() => [] as never[]);
    for (const o of originRows as Array<{ transactionId: number; peerKind: string; peerName: string | null; peerBank: string | null; firstName: string | null; lastName: string | null }>) {
      const label = o.peerKind === "pulsepay"
        ? [[o.firstName, o.lastName].filter(Boolean).join(" ") || "PulsePay user", "PulsePay"].join(" · ")
        : [o.peerName, o.peerBank].filter(Boolean).join(" · ");
      if (label) originLabelByTx.set(o.transactionId, label);
    }
  }

  /*
   * The reference printed on each row is the one on the customer's receipt for that transaction,
   * produced by the same function the transaction list and receipt use (withCounterparties →
   * customerReference): the bank transfer's public reference, the provider's own reference for a
   * bill or card funding, or the PP reference derived from the row's wallet UUID. Never shortened.
   */
  const receiptReferenceById = new Map<number, string>();
  try {
    const { withCounterparties } = await import("./transactions/counterparty");
    for (const e of await withCounterparties(page, wallet.id)) {
      if (e.customerReference) receiptReferenceById.set(e.id, e.customerReference);
    }
  } catch (err: any) {
    console.warn(`[statements] receipt references unavailable, falling back: ${err?.message ?? err}`);
  }

  const statementRows: StatementRow[] = [];
  const generatedAt = new Date();
  let debits = 0;
  let credits = 0;
  let fees = 0;
  let creditCount = 0;
  let debitCount = 0;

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
    if (fee == null && FEE_TRANSACTION_TYPES.has(r.type)) fee = amount;
    /*
     * Totals count only money that actually moved. A failed or reversed purchase that never
     * left the wallet would otherwise inflate "Total money out" while the balances say nothing
     * happened. Balance snapshots are the evidence when present; otherwise the status is.
     */
    const before = r.availableBalanceBefore != null ? Number(r.availableBalanceBefore) : null;
    const after = r.availableBalanceAfter != null ? Number(r.availableBalanceAfter) : null;
    const presented = presentStatus(r.status);
    const moved =
      before != null && after != null
        ? Math.abs(after - before) > 0.000001
        : presented !== "Failed" && presented !== "Reversed";
    if (moved) {
      if (fee != null) fees += fee;
      if (isCredit) {
        credits += amount;
        creditCount += 1;
      } else {
        debits += amount;
        debitCount += 1;
      }
    }

    const bankTransferPublicReference =
      r.type === "bank_transfer"
        ? externalPublicReferenceByRef.get(r.gatewayTransactionReference ?? "") ?? null
        : null;

    statementRows.push({
      date: r.createdAt,
      description: describe({
        ...r,
        counterparty:
          originLabelByTx.get(r.id) ?? counterpartyFor(r, wallet.id, externalNameByRef, internalNameByWallet),
      }),
      reference:
        receiptReferenceById.get(r.id) ??
        customerReference({
          reference: bankTransferPublicReference,
          transactionId: r.id,
          walletReference: r.walletTransactionReference ?? null,
        }),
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
    period: { from, to: to.getTime() > generatedAt.getTime() ? generatedAt : to, generatedAt },
    openingBalance,
    closingBalance,
    balancesUnavailable: openingBalance === null || closingBalance === null,
    totals: { debits, credits, fees, count: statementRows.length, creditCount, debitCount },
    balances: (() => {
      const current = wallet.balance != null && Number.isFinite(Number(wallet.balance)) ? Number(wallet.balance) : null;
      const restricted = Boolean(user.pndRestrictedAt);
      return { current, available: restricted ? 0 : current, restricted };
    })(),
    rows: statementRows,
    truncated,
  };
}

/*
 * ── LAYOUT ─────────────────────────────────────────────────────────────────────
 *
 * Modelled on a Nigerian bank statement the owner asked us to match (ALAT by Wema, Sep 2026):
 * a white page with the logo top-left, "Account Statement", the account name in the brand colour,
 * three columns of account facts beside a rounded panel (ours holds the verification QR), a tinted
 * Summary box, and a table of Date | Reference Number | Transaction Details | Credit | Debit |
 * Balance with no rules or stripes. It closes with a brand-coloured "Need help?" bar and the
 * website, and a stamp at the foot of every page. PulsePay's own name, colours and details are
 * used throughout; nothing of the model bank's identity is reproduced.
 *
 * No signature is drawn. A statement printed by a machine carries no one's signature, and an
 * invented one would be a forgery of a person who does not exist.
 */

export const PAGE_MARGIN = { top: 26, bottom: 26, left: 24, right: 24 };

export const CONTENT_WIDTH = 595.28 - PAGE_MARGIN.left - PAGE_MARGIN.right;

/** Space kept clear at the foot of every page for the stamp and the page line. */
const FOOTER_RESERVE = 92;

export const COLS = [
  { key: "date", label: "Date", w: 60, align: "left" as const },
  { key: "ref", label: "Reference Number", w: 96, align: "left" as const },
  { key: "desc", label: "Transaction Details", w: 185, align: "left" as const },
  { key: "credit", label: "Credit", w: 68, align: "right" as const },
  { key: "debit", label: "Debit", w: 68, align: "right" as const },
  { key: "balance", label: "Balance", w: 70, align: "right" as const },
];

const BODY_PT = 8;
const LINE_H = 11;
const LABEL_PT = 8.5;
const HEAD_PT = 13;
/** The tint behind the table header and the Summary box. */
const PANEL_TINT = "#FCEEEB";
const DESC_MAX_LINES = 3;

const BRAND_MARK_PATHS = [
  "M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z",
  "M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z",
  "M12 47.2 L32 27.2 V43.8 L12 63.8 Z",
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function renderStatementPdf(data: StatementData, sink: NodeJS.WritableStream): void {
  const doc = new PDFDocument({
    size: "A4",
    bufferPages: true,
    margins: { ...PAGE_MARGIN },
    info: {
      Title: `PulsePay Account Statement — ${shortDate(data.period.from)} to ${shortDate(data.period.to)}`,
      Author: ISSUER.fullName,
      Subject: data.card ? "Card Statement" : "Account Statement",
      Creator: ISSUER.name,
      ...(data.verificationReference
        ? { Keywords: `verification:${data.verificationReference}` }
        : {}),
    },
  });
  doc.pipe(sink);

  const fonts = registerStatementFonts(doc as any);
  const naira = fonts.naira;
  const sym = data.card?.currency === "USD" ? "$" : naira ? "\u20A6" : "NGN";
  const amount = (n: number | null | undefined) => money(n, { naira, currency: data.card?.currency });
  const cell = (n: number | null | undefined) => (n == null ? "" : columnAmount(n));
  const plainAmount = (n: number | null | undefined) => (n == null ? "—" : columnAmount(n));

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const contentBottom = () => doc.page.height - FOOTER_RESERVE;

  const mark = (x: number, y: number, size: number, fill: string, opacity = 1) => {
    doc.save();
    doc.translate(x, y);
    doc.scale(size / 64);
    doc.fillOpacity(opacity);
    for (const d of BRAND_MARK_PATHS) doc.path(d).fill(fill);
    doc.restore();
    doc.fillOpacity(1);
  };

  // ── Logo, both corners ─────────────────────────────────────────────────────
  mark(left, 18, 34, BRAND);
  doc.font(fonts.bold).fontSize(15).fillColor(BRAND).text(ISSUER.name, left + 40, 22, { lineBreak: false });
  doc.font(fonts.body).fontSize(6).fillColor(MUTED).text("by ENICE Group", left + 41, 40, { lineBreak: false });
  mark(right - 30, 18, 32, BRAND_ACCENT);

  // ── Title and account name ─────────────────────────────────────────────────
  let y = 74;
  doc.font(fonts.bold).fontSize(17).fillColor(INK)
    .text(data.card ? "Card Statement" : "Account Statement", left, y, { lineBreak: false });
  y += 34;
  doc.font(fonts.bold).fontSize(HEAD_PT).fillColor(BRAND).text("Account Name", left, y, { lineBreak: false });
  y += 19;
  doc.font(fonts.body).fontSize(11).fillColor(INK)
    .text(data.account.accountName && !data.card ? titleCaseAccountName(data.account.accountName, data.customer.name) : data.customer.name, left, y, { width: width - 130 });
  y = doc.y + 14;

  // ── Account facts: three columns beside the verification panel ─────────────
  const settled = data.rows.filter((r) => r.status !== "Failed" && r.status !== "Reversed");
  const creditCount = data.totals.creditCount ?? settled.filter((r) => r.credit != null).length;
  const debitCount = data.totals.debitCount ?? settled.filter((r) => r.debit != null).length;
  const current = data.balances?.current ?? (data.card ? data.card.balanceNow : data.closingBalance);
  const available = data.balances ? data.balances.available : current;

  const panel = 108;
  const panelX = right - panel;
  const colX = [left, left + 192, left + 318];
  const colW = [176, 118, panelX - (left + 318) - 10];
  const columns: Array<Array<[string, string]>> = [
    [
      ["Address", data.customer.address?.trim() ? data.customer.address.trim().toUpperCase() : "Not on file"],
      [data.card ? "Card Number" : "Account Number", data.card ? data.card.maskedNumber : data.account.accountNumber ?? "Not provisioned"],
      ["Account Type", data.card ? `Virtual card (${data.card.currency})` : data.account.accountType],
    ],
    [
      ["Current Balance", plainAmount(current)],
      ["Total Credit", plainAmount(data.totals.credits)],
      ["Credit Count", String(creditCount)],
    ],
    [
      ["Effective Available Balance", plainAmount(available) + (data.balances?.restricted ? "  (on hold)" : "")],
      ["Total Debit", plainAmount(data.totals.debits)],
      ["Debit Count", String(debitCount)],
    ],
  ];
  const factsTop = y;
  let factsBottom = y;
  columns.forEach((rows, i) => {
    let cy = factsTop;
    for (const [label, value] of rows) {
      doc.font(fonts.bold).fontSize(LABEL_PT).fillColor(BRAND).text(label, colX[i]!, cy, { width: colW[i]! });
      cy = doc.y + 3;
      doc.font(fonts.body).fontSize(BODY_PT).fillColor(INK).text(value, colX[i]!, cy, { width: colW[i]!, lineGap: 3 });
      cy = doc.y + 11;
    }
    factsBottom = Math.max(factsBottom, cy);
  });

  doc.roundedRect(panelX, factsTop, panel, panel, 12).lineWidth(1).strokeColor(BRAND).stroke();
  const qr = 70;
  if (data.verificationReference && data.qrPng) {
    doc.image(data.qrPng, panelX + (panel - qr) / 2, factsTop + 10, { width: qr, height: qr });
    doc.font(fonts.bold).fontSize(7).fillColor(BRAND)
      .text("Scan to verify", panelX, factsTop + 86, { width: panel, align: "center", lineBreak: false });
  } else {
    mark(panelX + (panel - 46) / 2, factsTop + 18, 46, BRAND_ACCENT, 0.5);
    doc.font(fonts.body).fontSize(6.5).fillColor(MUTED)
      .text("Verification unavailable", panelX, factsTop + 82, { width: panel, align: "center", lineBreak: false });
  }
  y = Math.max(factsBottom, factsTop + panel) + 14;

  // ── Summary box ────────────────────────────────────────────────────────────
  doc.font(fonts.bold).fontSize(HEAD_PT).fillColor(BRAND).text("Summary", left, y, { lineBreak: false });
  y += 24;
  const summary: Array<[string, string]> = [
    data.card ? ["Card Balance", amount(data.card.balanceNow)] : ["Opening Balance", amount(data.openingBalance)],
    data.card ? ["Card Fees", amount(data.totals.fees)] : ["Closing Balance", amount(data.closingBalance)],
    ["Date Printed", printedDate(data.period.generatedAt)],
    ["Start Date", statementDate(data.period.from)],
    ["End Date", statementDate(data.period.to)],
  ];
  const boxH = 50;
  doc.roundedRect(left, y, width, boxH, 10).lineWidth(0.9).fillAndStroke(PANEL_TINT, BRAND);
  const cellXs = [0.045, 0.27, 0.49, 0.69, 0.865].map((f) => left + width * f);
  summary.forEach(([label, value], i) => {
    const w = (i < 4 ? cellXs[i + 1]! - cellXs[i]! : right - cellXs[i]!) - 8;
    doc.font(fonts.bold).fontSize(LABEL_PT).fillColor(BRAND).text(label, cellXs[i]!, y + 13, { width: w, lineBreak: false });
    let size = BODY_PT + 0.5;
    while (size > 7 && doc.font(fonts.body).fontSize(size).widthOfString(value) > w) size -= 0.5;
    doc.font(fonts.body).fontSize(size).fillColor(INK).text(value, cellXs[i]!, y + 28, { width: w, lineBreak: false });
  });
  y += boxH + 14;

  const notes: string[] = [];
  if (data.balancesUnavailable) {
    notes.push(
      "Opening and/or closing balance is not available for this period because balance snapshots " +
        "were not recorded for some transactions in it. The transactions listed are complete.",
    );
  }
  if (data.truncated) {
    notes.push(`This statement shows the first ${MAX_ROWS} transactions in the period. Narrow the date range for a complete statement.`);
  }
  const voidCount = data.rows.length - settled.length;
  if (voidCount) {
    notes.push(`${plural(voidCount, "failed or reversed transaction")} ${voidCount === 1 ? "is" : "are"} listed for reference and not counted in the totals.`);
  }
  for (const n of notes) {
    doc.font(fonts.body).fontSize(7.5).fillColor(WARN).text(n, left, y, { width });
    y = doc.y + 4;
  }
  if (notes.length) y += 4;

  // ── Transactions ───────────────────────────────────────────────────────────
  const headerLabel = (c: typeof COLS[number]) => {
    if (data.card && c.key === "balance") return "Status";
    if (c.key === "credit" || c.key === "debit" || c.key === "balance") return `${c.label}(${sym})`;
    return c.label;
  };
  function header(atY: number): number {
    const h = 30;
    doc.rect(left, atY, width, h).fill(PANEL_TINT);
    let x = left;
    for (const c of COLS) {
      const label = headerLabel(c);
      doc.font(fonts.bold).fontSize(7.5).fillColor(INK);
      const lines = Math.ceil(doc.widthOfString(label) / (c.w - 16));
      doc.text(label, x + 8, atY + (lines > 1 ? 6 : 11), { width: c.w - 16, align: c.align, lineGap: 1 });
      x += c.w;
    }
    return atY + h + 4;
  }

  y = header(y);

  const descW = COLS[2]!.w - 16;
  const refW = COLS[1]!.w - 12;
  /** One line, never wrapped and never spilling into the next column: shrinks to fit instead. */
  const fit = (text: string, x: number, atY: number, w: number, align: "left" | "right") => {
    let size = BODY_PT;
    while (size > 5.5 && doc.fontSize(size).widthOfString(text) > w) size -= 0.25;
    doc.fontSize(size).text(text, x, atY + (BODY_PT - size) / 2, { width: w, align, lineBreak: false });
    doc.fontSize(BODY_PT);
  };
  for (const r of data.rows) {
    const isVoid = r.status === "Failed" || r.status === "Reversed";
    const details =
      r.description +
      (r.fee != null && r.debit != null && Math.abs(r.fee - r.debit) > 0.004 ? ` (incl. ${amount(r.fee)} fee)` : "") +
      (r.status !== "Successful" && !data.card ? ` — ${r.status.toUpperCase()}` : "");
    doc.font(fonts.body).fontSize(BODY_PT);
    // Measured the way they will be drawn, so a wrapped description or a long reference never runs
    // into the next row. The reference is printed in full, exactly as on the receipt; a long one
    // wraps inside its column rather than being cut.
    const descH = Math.min(DESC_MAX_LINES * (LINE_H + 1), doc.heightOfString(details, { width: descW, lineGap: 2 }));
    const refText = breakableReference(statementReference(r.reference));
    const refH = doc.heightOfString(refText, { width: refW, lineGap: 2 });
    const rowH = Math.max(2 * LINE_H + 2, descH, refH) + 11;
    if (y + rowH > contentBottom()) {
      doc.addPage();
      y = header(doc.page.margins.top);
    }

    const cy = y + 5;
    let x = left;
    const ink = isVoid ? VOID_INK : INK;

    // "01-Sep-" over "2026": the date breaks where the model statement breaks it.
    const d = statementDate(r.date);
    const cut = d.lastIndexOf("-");
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(ink);
    doc.text(cut > 0 ? d.slice(0, cut + 1) : d, x + 8, cy, { width: COLS[0]!.w - 16, lineBreak: false });
    if (cut > 0) doc.text(d.slice(cut + 1), x + 8, cy + LINE_H + 2, { width: COLS[0]!.w - 16, lineBreak: false });
    x += COLS[0]!.w;

    doc.text(refText, x + 8, cy, { width: refW, lineGap: 2 });
    x += COLS[1]!.w;

    doc.text(details, x + 8, cy, { width: descW, height: DESC_MAX_LINES * (LINE_H + 1), ellipsis: true, lineGap: 2 });
    x += COLS[2]!.w;

    const put = (text: string, col: typeof COLS[number]) => {
      fit(text, x + 4, cy, col.w - 12, col.align);
      x += col.w;
    };
    doc.fillColor(ink);
    put(cell(r.credit), COLS[3]!);
    put(cell(r.debit), COLS[4]!);
    if (data.card) {
      const statusInk = r.status === "Successful" ? CREDIT_INK : r.status === "Pending" ? PENDING_INK : isVoid ? FAILED_INK : WARN;
      doc.fillColor(statusInk);
      put(r.status, COLS[5]!);
    } else {
      put(r.balance != null ? columnAmount(r.balance) : "—", COLS[5]!);
    }
    y += rowH;
  }

  if (data.rows.length === 0) {
    doc.font(fonts.body).fontSize(9).fillColor(MUTED)
      .text("No transactions in this period.", left, y + 10, { width, align: "center" });
    y += 34;
  }

  // ── Close: the column header once more, then help and the website ──────────
  if (y + 120 > contentBottom()) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  y = header(y + 4) + 10;
  doc.rect(left, y, width, 26).fill(BRAND);
  doc.font(fonts.bold).fontSize(8).fillColor(ON_BRAND).text("Need help? ", left + 12, y + 9, { continued: true, lineBreak: false })
    .font(fonts.body).text("Please ", { continued: true })
    .font(fonts.bold).text("e-mail: ", { continued: true })
    .font(fonts.body).text(`${ISSUER.supportEmail} or `, { continued: true })
    .font(fonts.bold).text("chat: ", { continued: true })
    .font(fonts.body).text("Support in the PulsePay app");
  y += 34;
  doc.font(fonts.bold).fontSize(9.5).fillColor(INK)
    .text(`${ISSUER.website.replace(/^https?:\/\//, "")} | ${ISSUER.fullName}`, left, y, { lineBreak: false });
  y += 18;
  doc.font(fonts.body).fontSize(7).fillColor(MUTED).text(
    (data.truncated
      ? `End of page: this statement is truncated at ${data.rows.length} transactions. `
      : `End of statement: ${plural(data.totals.count, "transaction")} shown. `) +
      (data.verificationReference
        ? `Statement reference ${data.verificationReference}. Verify it at ${verificationUrl(data.verificationReference).replace(/^https?:\/\//, "")} ` +
          "to confirm these figures against PulsePay's own records."
        : "A verification code could not be issued for this copy; contact support if you need it verified."),
    left, y, { width: width - 200, lineGap: 1 },
  );

  // ── Every page: the stamp and the page line ────────────────────────────────
  const range = doc.bufferedPageRange();
  const total = range.count;
  for (let i = range.start; i < range.start + total; i++) {
    doc.switchToPage(i);
    const margins = { ...doc.page.margins };
    doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };

    const sw = 196;
    const sh = 62;
    const sx = right - sw;
    const sy = doc.page.height - sh - 16;
    doc.save();
    doc.strokeOpacity(0.5).fillOpacity(0.5);
    doc.rect(sx, sy, sw, sh).lineWidth(1.6).strokeColor(BRAND_ACCENT).stroke();
    doc.restore();
    mark(sx + 16, sy + 7, 34, BRAND_ACCENT, 0.45);
    doc.save();
    doc.fillOpacity(0.55);
    doc.font(fonts.bold).fontSize(19).fillColor(MUTED)
      .text(ISSUER.name.toUpperCase(), sx + 58, sy + 11, { width: sw - 66, characterSpacing: 3.2, lineBreak: false });
    doc.restore();
    doc.save();
    doc.strokeOpacity(0.5);
    doc.moveTo(sx + 10, sy + 44).lineTo(sx + sw - 10, sy + 44).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
    doc.restore();
    doc.save();
    doc.fillOpacity(0.6);
    doc.font(fonts.body).fontSize(6.5).fillColor(BRAND_ACCENT)
      .text(ISSUER.headOffice.toUpperCase(), sx, sy + 49, { width: sw, align: "center", characterSpacing: 1.4, lineBreak: false });
    doc.restore();
    doc.fillOpacity(1).strokeOpacity(1);

    const footW = sx - left - 16;
    doc.font(fonts.bold).fontSize(7).fillColor(INK).text(
      `Page ${i - range.start + 1} of ${total} · Official Computer-Generated Document`,
      left, doc.page.height - 50, { width: footW, lineBreak: false },
    );
    doc.font(fonts.body).fontSize(6.5).fillColor(MUTED).text(
      `${legalDisclaimer(data.period.generatedAt)} ${ISSUER.fullName} · ${ISSUER.rcNumber} · ${ISSUER.headOffice}` +
        (data.verificationReference ? ` · Verify: ${data.verificationReference}` : ""),
      left, doc.page.height - 39, { width: footW, lineGap: 0.5 },
    );
    doc.page.margins = margins;
  }

  doc.end();
}

/**
 * Lets pdfkit wrap a long reference with no spaces in it (e.g. "PP-1761234567890-12345678-bf9ddea9")
 * by adding zero-width break opportunities after its separators. Nothing visible changes and a
 * copy of the text still yields the exact reference.
 */
function breakableReference(ref: string): string {
  return ref.replace(/([-_/.:])/g, "$1\u200B");
}

/** The account name as the bank holds it ("PULSEPAY/FAN BASE"), shown as the customer's name. */
function titleCaseAccountName(accountName: string, fallback: string): string {
  const name = accountName.replace(/^[^/]*\//, "").trim();
  if (!name) return fallback;
  return name.toLowerCase().replace(/(^|[\s\-'’])(\p{Ll})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

export async function issueStatement(params: {
  userId: string;
  from: Date;
  to: Date;
}): Promise<StatementData> {
  return certifyStatement(params.userId, await assembleStatement(params));
}

/**
 * Record a statement's figures for verification and attach the QR code that points at them.
 * Shared by the account statement and the card statement, so both verify the same way.
 */
export async function certifyStatement(userId: string, data: StatementData): Promise<StatementData> {
  const reference = await recordStatementIssue({
    userId,
    periodFrom: data.period.from,
    periodTo: data.period.to,
    openingBalance: data.openingBalance,
    closingBalance: data.closingBalance,
    totalCredits: data.totals.credits,
    totalDebits: data.totals.debits,
    transactionCount: data.totals.count,
    accountName: data.customer.name,
    accountNumber: data.card?.maskedNumber ?? data.account.accountNumber,
    currency: data.card?.currency ?? data.account.currency,
  });

  let qrPng: Buffer | null = null;
  if (reference) {
    try {
      const QRCode = (await import("qrcode")).default;
      qrPng = await QRCode.toBuffer(verificationUrl(reference), {
        type: "png",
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
