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
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "./db";
import { transactions, platformRevenue, virtualAccounts, users, wallets } from "@workspace/db";
import { DatabaseStorage } from "./storage";
import { recordStatementIssue } from "./statement-verification";
import {
  BRAND,
  BRAND_ACCENT,
  BRAND_TINT,
  INK,
  ISSUER,
  MUTED,
  ON_BRAND,
  RULE,
  WARN,
  accountTypeLabel,
  cellMoney,
  channelOf,
  dateTime,
  legalDisclaimer,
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

function fullName(u: { firstName: string | null; lastName: string | null; email: string | null }): string {
  const n = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  return n || u.email || "PulsePay Customer";
}

function describe(row: { note: string | null; type: string }): string {
  if (row.note && row.note.trim()) {
    // Internal idempotency markers are bookkeeping, not descriptions. They would
    // otherwise appear on a customer's statement as e.g. "card_ref:PP-CARD-12".
    if (/^(card_ref:|[a-z]+_ref:)/.test(row.note)) return prettyType(row.type);
    return row.note.trim();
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
    // Without an entry here this rendered as "Vault break penalty" via the
    // fallback, which reads like a system code on a customer statement.
    vault_break_penalty: "Early withdrawal fee",
    card_maintenance_fee: "Card maintenance fee",
    card_issuance_fee: "Card issuance fee",
    card_issuance_refund: "Card issuance fee refund",
  };
  return map[type] ?? type.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Present a raw ledger status as something a customer can act on. */
function presentStatus(status: string): string {
  const s = (status ?? "").toLowerCase();
  if (s === "completed") return "Successful";
  if (s === "processing") return "Pending";
  if (s === "refunded") return "Refunded";
  if (s === "failed") return "Failed";
  if (s === "pending") return "Pending";
  return status || "Unknown";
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

  const [va] = await db
    .select({
      accountNumber: virtualAccounts.accountNumber,
      bankName: virtualAccounts.bankName,
      accountName: virtualAccounts.accountName,
    })
    .from(virtualAccounts)
    .where(eq(virtualAccounts.userId, userId));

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
  const feeRows = await db
    .select({ referenceId: platformRevenue.referenceId, amount: platformRevenue.amount })
    .from(platformRevenue)
    .where(and(
      gte(platformRevenue.createdAt, from),
      lte(platformRevenue.createdAt, to),
      eq(platformRevenue.type, "transfer_margin"),
    ));
  const feeByTransferId = new Map<string, number>();
  for (const f of feeRows) {
    if (f.referenceId) feeByTransferId.set(String(f.referenceId), Number(f.amount ?? 0));
  }

  const statementRows: StatementRow[] = [];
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
    if (fee != null) fees += fee;

    if (isCredit) credits += amount;
    else debits += amount;

    statementRows.push({
      date: r.createdAt,
      description: describe(r),
      reference: r.walletTransactionReference ?? null,
      providerReference: r.gatewayTransactionReference ?? null,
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
      bankName: va?.bankName ?? null,
      accountName: va?.accountName ?? null,
      currency: "NGN",
      accountType: accountTypeLabel(user.accountType),
    },
    period: { from, to, generatedAt: new Date() },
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
const FOOTER_RESERVE = 44;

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
export const COLS = [
  { key: "date", label: "Date & time", w: 76, align: "left" as const },
  { key: "desc", label: "Description", w: 88, align: "left" as const },
  { key: "channel", label: "Channel", w: 58, align: "left" as const },
  { key: "ref", label: "Reference", w: 58, align: "left" as const },
  // The money columns get the width they need for ₦9,999,999.99 — the widest amount
  // a wallet can hold — rather than whatever was left over. A clipped figure is not
  // a cosmetic problem on a statement.
  { key: "debit", label: "Debit", w: 66, align: "right" as const },
  { key: "credit", label: "Credit", w: 66, align: "right" as const },
  { key: "fee", label: "Fees", w: 44, align: "right" as const },
  { key: "balance", label: "Balance", w: 68, align: "right" as const },
];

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
      Author: ISSUER.legalName,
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
  const cell = (n: number | null | undefined) => cellMoney(n, { naira });

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const contentBottom = () => doc.page.height - doc.page.margins.bottom - FOOTER_RESERVE;

  // ── Masthead: who issued this document ────────────────────────────────────
  const bandH = 104;
  doc.rect(0, 0, doc.page.width, bandH).fill(BRAND);

  // The mark. Drawn rather than loaded: a raster logo at this size prints muddy,
  // and shipping an image asset for two shapes is not worth the deploy coupling.
  const markX = left;
  const markY = 26;
  doc.roundedRect(markX, markY, 30, 30, 8).fill(ON_BRAND);
  doc.save();
  doc.fillColor(BRAND);
  doc.moveTo(markX + 12, markY + 6)
    .lineTo(markX + 22, markY + 6)
    .lineTo(markX + 15, markY + 15)
    .lineTo(markX + 21, markY + 15)
    .lineTo(markX + 10, markY + 25)
    .lineTo(markX + 14, markY + 16)
    .lineTo(markX + 9, markY + 16)
    .closePath()
    .fill();
  doc.restore();

  doc.fillColor(ON_BRAND).font(fonts.bold).fontSize(20).text(ISSUER.name, markX + 40, markY + 1);
  doc.font(fonts.body).fontSize(8.5).fillColor(ON_BRAND)
    .text("STATEMENT OF ACCOUNT", markX + 40, markY + 22, { characterSpacing: 1.1 });

  // Corporate details, right-aligned against the mark.
  const corpW = 230;
  doc.font(fonts.body).fontSize(7.5).fillColor(ON_BRAND).text(
    [
      ISSUER.legalName,
      ISSUER.rcNumber,
      ISSUER.headOffice,
      `${ISSUER.supportEmail}  ·  ${ISSUER.website.replace(/^https?:\/\//, "")}`,
    ].join("\n"),
    right - corpW,
    markY - 4,
    { width: corpW, align: "right", lineGap: 1.5 },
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
    ["Bank", data.account.bankName ?? "PulsePay"],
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

  // ── Summary ───────────────────────────────────────────────────────────────
  const boxH = 62;
  doc.roundedRect(left, y, width, boxH, 6).fill(BRAND_TINT);
  const cells: Array<[string, string]> = [
    ["OPENING BALANCE", amount(data.openingBalance)],
    ["TOTAL MONEY IN", amount(data.totals.credits)],
    ["TOTAL MONEY OUT", amount(data.totals.debits)],
    ["CLOSING BALANCE", amount(data.closingBalance)],
  ];
  const cellW = width / cells.length;
  cells.forEach(([label, value], i) => {
    const x = left + i * cellW + 12;
    doc.fillColor(MUTED).font(fonts.bold).fontSize(7).text(label, x, y + 13, { width: cellW - 20, characterSpacing: 0.6 });
    doc.fillColor(INK).font(fonts.bold).fontSize(12).text(value, x, y + 28, { width: cellW - 20 });
    if (i > 0) {
      doc.moveTo(left + i * cellW, y + 10).lineTo(left + i * cellW, y + boxH - 10)
        .lineWidth(0.5).strokeColor("#F0C9C1").stroke();
    }
  });
  y += boxH + 10;

  doc.font(fonts.body).fontSize(8).fillColor(MUTED).text(
    `${data.totals.count} transaction(s) in this period. ` +
      `Fees charged in period: ${amount(data.totals.fees)}. All amounts in ${data.account.currency}.`,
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
    doc.fillColor(MUTED).font(fonts.bold).fontSize(7);
    for (const c of COLS) {
      // lineBreak:false — "REFERENCE" with letter-spacing is a hair wider than its
      // column and was wrapping to "REFERENC" / "E" in the header row.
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
    const rowH = 21;
    if (y + rowH > contentBottom()) {
      doc.addPage();
      y = doc.page.margins.top;
      y = header(y);
      zebra = false;
    }

    // Banding, because eight columns of figures are hard to track across by eye.
    if (zebra) doc.rect(left, y, width, rowH).fill("#FAFAFA");
    zebra = !zebra;

    let x = left;
    const cy = y + 4;
    const put = (text: string, col: typeof COLS[number], opts: Record<string, unknown> = {}) => {
      doc.text(text, x + 5, cy, { width: col.w - 10, align: col.align, lineBreak: false, ...opts });
      x += col.w;
    };

    doc.font(fonts.body).fontSize(7).fillColor(INK);
    put(dateTime(r.date), COLS[0]!);

    doc.fontSize(7.5);
    put(r.description, COLS[1]!, { ellipsis: true });

    doc.fontSize(6.5).fillColor(MUTED);
    put(r.channel, COLS[2]!, { ellipsis: true });
    doc.font(fonts.body).fontSize(6.5).fillColor(MUTED);
    put(shortReference(r.reference), COLS[3]!);

    // Numerics right-aligned, and in the bold face so the eye separates figures
    // from prose without needing a rule between every column.
    doc.font(fonts.bold).fontSize(7.5).fillColor(INK);
    put(cell(r.debit), COLS[4]!);
    put(cell(r.credit), COLS[5]!);
    doc.font(fonts.body).fontSize(7).fillColor(MUTED);
    put(cell(r.fee), COLS[6]!);
    doc.font(fonts.bold).fontSize(7.5).fillColor(INK);
    put(r.balance != null ? cell(r.balance) : "—", COLS[7]!);

    /*
     * Status only when it is not the ordinary case, so the eye goes to exceptions.
     *
     * Drawn under the CHANNEL column, not under the description. A description often
     * wraps to a second line inside the row, and the badge was landing on top of it —
     * "Transfer from Musa Bello" with FAILED struck through it. The channel is a
     * single short word and always leaves the second line free.
     */
    if (r.status !== "Successful") {
      doc.font(fonts.bold).fillColor("#B45309").fontSize(5.5)
        .text(r.status.toUpperCase(), left + COLS[0]!.w + COLS[1]!.w + 5, y + 12, {
          width: COLS[2]!.w - 10,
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
    doc.font(fonts.bold).fontSize(30).fillColor(BRAND_ACCENT).fillOpacity(0.05)
      .text("OFFICIAL STATEMENT OF ACCOUNT", 40, doc.page.height / 2 - 20, {
        width: doc.page.width - 80,
        align: "center",
        lineBreak: false,
      });
    doc.fillOpacity(1);
    doc.restore();

    const fy = doc.page.height - margins.bottom + 8;
    doc.moveTo(left, fy - 10).lineTo(right, fy - 10).lineWidth(0.5).strokeColor(RULE).stroke();

    doc.font(fonts.body).fontSize(6.5).fillColor(MUTED).text(
      legalDisclaimer(data.period.generatedAt),
      left, fy, { width: width - 80, lineGap: 1 },
    );
    doc.font(fonts.body).fontSize(6).fillColor(MUTED).text(
      `${ISSUER.legalName} · ${ISSUER.rcNumber} · ${ISSUER.headOffice} · ${ISSUER.supportEmail} · ${ISSUER.website.replace(/^https?:\/\//, "")}`,
      left, fy + 19, { width: width - 80, lineBreak: false },
    );
    doc.font(fonts.bold).fontSize(7).fillColor(INK)
      .text(`Page ${i - range.start + 1} of ${total}`, right - 76, fy, {
        width: 76,
        align: "right",
        lineBreak: false,
      });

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
