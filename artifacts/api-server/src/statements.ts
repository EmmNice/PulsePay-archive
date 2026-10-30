import PDFDocument from "pdfkit";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { transactions, platformRevenue, virtualAccounts, users, wallets, bankTransfers, transactionOrigins, VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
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
  totals: { debits: number; credits: number; fees: number; count: number };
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
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error("Customer not found");

  const [wallet] = await db
    .select({ id: wallets.id })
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

  const statementRows: StatementRow[] = [];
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
      if (isCredit) credits += amount;
      else debits += amount;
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
      reference: bankTransferPublicReference ?? r.walletTransactionReference ?? null,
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
    totals: { debits, credits, fees, count: statementRows.length },
    rows: statementRows,
    truncated,
  };
}

const FOOTER_RESERVE = 52;

export const PAGE_MARGIN = { top: 44, bottom: 58, left: 34, right: 34 };

export const CONTENT_WIDTH = 595.28 - PAGE_MARGIN.left - PAGE_MARGIN.right;

export const COLS = [
  { key: "date", label: "Date", w: 78, align: "left" as const },
  { key: "desc", label: "Description", w: 172, align: "left" as const },
  { key: "debit", label: "Debit", w: 75, align: "right" as const },
  { key: "credit", label: "Credit", w: 75, align: "right" as const },
  { key: "fee", label: "Fees", w: 52, align: "right" as const },
  { key: "balance", label: "Balance", w: 75, align: "right" as const },
];

const BODY_PT = 10;
const SUB_PT = 7.5;

const DESC_MAX_LINES = 2;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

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
      ...(data.verificationReference
        ? { Keywords: `verification:${data.verificationReference}` }
        : {}),
    },
  });
  doc.pipe(sink);

  const fonts = registerStatementFonts(doc as any);
  const naira = fonts.naira;
  const amount = (n: number | null | undefined) => money(n, { naira, currency: data.card?.currency });
  const cell = (n: number | null | undefined) => columnAmount(n);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const contentBottom = () => doc.page.height - doc.page.margins.bottom - FOOTER_RESERVE;

  const bandH = 108;
  doc.rect(0, 0, doc.page.width, bandH).fill(BRAND);
  doc.rect(0, bandH - 3, doc.page.width, 3).fill(BRAND_ACCENT);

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
  if (data.card) {
    doc.font(fonts.bold).fontSize(11).fillColor(ON_BRAND)
      .text("CARD STATEMENT", titleX, markY + 24, { characterSpacing: 1.4 });
  } else {
    doc.font(fonts.bold).fontSize(11).fillColor(ON_BRAND)
      .text("STATEMENT OF ACCOUNT", titleX, markY + 24, { characterSpacing: 1.4 });
  }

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

  const colW = width / 2 - 12;
  doc.font(fonts.bold).fontSize(7.5).fillColor(MUTED).text("ACCOUNT HOLDER", left, y, { characterSpacing: 0.8 });
  doc.font(fonts.bold).fontSize(7.5).fillColor(MUTED).text(data.card ? "CARD DETAILS" : "ACCOUNT DETAILS", left + colW + 24, y, { characterSpacing: 0.8 });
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
  const accountLines: Array<[string, string]> = data.card ? [
    ["Card number", data.card.maskedNumber],
    ["Name on card", data.card.nameOnCard ?? data.customer.name],
    ["Card network", data.card.network ?? "—"],
    ["Card currency", data.card.currency === "USD" ? "USD ($)" : `NGN (${naira ? "\u20A6" : "NGN"})`],
    ["Issued by", ISSUER.fullName],
    ["Statement period", `${shortDate(data.period.from)} — ${shortDate(data.period.to)}`],
  ] : [
    ["Account name", data.account.accountName ?? data.customer.name],
    ["Account number", data.account.accountNumber ?? "Not provisioned"],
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

  const cardH = 58;
  const cardGap = 9;
  const cardFigures: Array<[string, string, boolean]> | null = data.card ? [
    ["TOTAL MONEY IN", amount(data.totals.credits), false],
    ["TOTAL MONEY OUT", amount(data.totals.debits), false],
    ["CARD FEES", amount(data.totals.fees), false],
    ["CARD BALANCE NOW", amount(data.card.balanceNow), true],
  ] : null;
  const cards: Array<[string, string, boolean]> = cardFigures ?? [
    ["OPENING BALANCE", amount(data.openingBalance), false],
    ["TOTAL MONEY IN", amount(data.totals.credits), false],
    ["TOTAL MONEY OUT", amount(data.totals.debits), false],
    ["CLOSING BALANCE", amount(data.closingBalance), true],
  ];
  const settled = data.rows.filter((r) => r.status !== "Failed" && r.status !== "Reversed");
  const cardCaption = data.card ? [
    plural(settled.filter((r) => r.credit != null).length, "credit"),
    plural(settled.filter((r) => r.debit != null).length, "debit"),
    "in this period",
    `as at ${shortDate(data.period.generatedAt)}`,
  ] : [
    `as at ${shortDate(data.period.from)}`,
    plural(settled.filter((r) => r.credit != null).length, "credit"),
    plural(settled.filter((r) => r.debit != null).length, "debit"),
    `as at ${shortDate(data.period.to)}`,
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
    const box = cardW - 20;
    let size = 13;
    doc.font(fonts.bold);
    while (size > 8.5 && doc.fontSize(size).widthOfString(value) > box) size -= 0.5;
    doc.fillColor(i === (data.card ? 0 : 1) ? CREDIT_INK : INK).font(fonts.bold).fontSize(size)
      .text(value, x + 10, y + 24, { width: box, lineBreak: false });
    doc.fillColor(MUTED).font(fonts.body).fontSize(6.5)
      .text(cardCaption[i]!, x + 10, y + cardH - 13, { width: box, lineBreak: false });
  });
  y += cardH + 12;

  const feeNote =
    data.totals.fees > 0
      ? ` Fees charged in period: ${amount(data.totals.fees)} — shown in the Fees column and already included in that row's Debit, not charged on top of it.`
      : ` No fees were charged in this period.`;
  const voidCount = data.rows.length - settled.length;
  const voidNote = voidCount
    ? ` ${voidCount} failed or reversed ${voidCount === 1 ? "transaction is" : "transactions are"} listed for reference and not counted in the totals.`
    : "";

  doc.font(fonts.body).fontSize(8).fillColor(MUTED).text(
    `${data.totals.count} ${data.totals.count === 1 ? "transaction" : "transactions"} in this period.` +
      `${feeNote}${voidNote} All amounts in ${data.account.currency}.`,
    left, y, { width },
  );
  y = doc.y + 6;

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

  function header(atY: number): number {
    doc.rect(left, atY, width, 19).fill("#F3F4F6");
    doc.moveTo(left, atY + 19).lineTo(right, atY + 19).lineWidth(0.8).strokeColor(BRAND_ACCENT).stroke();
    let x = left;
    doc.fillColor(MUTED).font(fonts.bold).fontSize(7.5);
    for (const c of COLS) {
      const label = data.card && c.key === "balance" ? "Status" : c.label;
      doc.text(label.toUpperCase(), x + 5, atY + 6.5, {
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
    doc.font(fonts.body).fontSize(BODY_PT);
    const descLines = Math.min(
      DESC_MAX_LINES,
      Math.max(1, Math.ceil(doc.widthOfString(r.description) / (COLS[1]!.w - 10))),
    );
    const rowH = descLines > 1 ? 44 : 32;
    if (y + rowH > contentBottom()) {
      doc.addPage();
      y = doc.page.margins.top;
      y = header(y);
      zebra = false;
    }

    if (zebra) doc.rect(left, y, width, rowH).fill(ZEBRA);
    zebra = !zebra;

    let x = left;
    const cy = y + 4;
    const put = (text: string, col: typeof COLS[number], opts: Record<string, unknown> = {}) => {
      doc.text(text, x + 5, cy, { width: col.w - 10, align: col.align, lineBreak: false, ...opts });
      x += col.w;
    };

    const dateCell = rowDateParts(r.date);
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(INK);
    doc.text(dateCell.date, x + 5, cy, { width: COLS[0]!.w - 10, lineBreak: false });
    if (dateCell.time) {
      doc.text(dateCell.time, x + 5, cy + 12, { width: COLS[0]!.w - 10, lineBreak: false });
    }
    x += COLS[0]!.w;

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
    const provenance = [r.channel, shortReference(r.reference)].filter(Boolean).join("  ·  ");
    doc.font(fonts.body).fontSize(SUB_PT).fillColor(INK)
      .text(provenance, descX + 5, y + rowH - 13, { width: descW, lineBreak: false });
    x += COLS[1]!.w;

    const isVoid = r.status === "Failed" || r.status === "Reversed";
    doc.font(fonts.bold).fontSize(BODY_PT).fillColor(isVoid ? VOID_INK : INK);
    put(cell(r.debit), COLS[2]!);
    doc.fillColor(isVoid ? VOID_INK : CREDIT_INK);
    put(cell(r.credit), COLS[3]!);
    doc.font(fonts.body).fontSize(BODY_PT).fillColor(isVoid ? VOID_INK : INK);
    put(cell(r.fee), COLS[4]!);
    if (data.card) {
      // A card has no per-row balance; its last column states the outcome instead.
      const statusInk = r.status === "Successful" ? CREDIT_INK : r.status === "Pending" ? PENDING_INK : isVoid ? FAILED_INK : WARN;
      doc.font(fonts.bold).fontSize(8.5).fillColor(statusInk);
      put(r.status, COLS[5]!);
    } else {
      doc.font(fonts.bold).fontSize(BODY_PT).fillColor(INK);
      put(r.balance != null ? cell(r.balance) : "—", COLS[5]!);
    }

    // The status sits on the description's second line, beside the channel and reference, so it
    // belongs to the row rather than to whichever amount column happens to be next to it.
    if (r.status !== "Successful") {
      if (!data.card) {
        const statusInk = r.status === "Pending" ? PENDING_INK : isVoid ? FAILED_INK : WARN;
        doc.font(fonts.body).fontSize(SUB_PT);
        const provW = Math.min(descW - 50, doc.widthOfString(provenance));
        doc.font(fonts.bold).fillColor(statusInk).fontSize(6.5)
          .text(`  ·  ${r.status.toUpperCase()}`, descX + 5 + provW, y + rowH - 12.5, {
            width: descW - provW,
            lineBreak: false,
          });
      }
    }

    y += rowH;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.4).strokeColor(RULE).stroke();
  }

  if (data.rows.length === 0) {
    doc.font(fonts.body).fontSize(9).fillColor(MUTED)
      .text("No transactions in this period.", left, y + 12, { width, align: "center" });
    y += 34;
  }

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

  const range = doc.bufferedPageRange();
  const total = range.count;

  for (let i = range.start; i < range.start + total; i++) {
    doc.switchToPage(i);

    const margins = { ...doc.page.margins };
    doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };

    doc.save();
    doc.rotate(-38, { origin: [doc.page.width / 2, doc.page.height / 2] });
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

    const qrFooter = 30;
    const hasQr = Boolean(data.verificationReference && data.qrPng);
    if (hasQr) {
      doc.image(data.qrPng!, right - qrFooter, fy - 2, { width: qrFooter, height: qrFooter });
    }
    const footerTextW = width - (hasQr ? qrFooter + 10 : 0);

    doc.font(fonts.bold).fontSize(7.5).fillColor(INK).text(
      `Generated by PulsePay (ENICE Group) · Page ${i - range.start + 1} of ${total} · ` +
        "Official Computer-Generated Document",
      left,
      fy,
      { width: footerTextW, lineBreak: false },
    );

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
