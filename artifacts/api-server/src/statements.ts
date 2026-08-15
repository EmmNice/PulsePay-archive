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
  };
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

/*
 * Statement palette.
 *
 * `BRAND` was `#6C2BD9` — a purple that appeared nowhere else in PulsePay. A
 * statement of account is one of the few PulsePay artefacts a customer keeps,
 * forwards to a landlord or hands to a visa officer, and it was arriving in a
 * third brand colour: coral app, blue logo, purple statement.
 *
 * Hardcoded because pdfkit has no notion of CSS variables. Keep in step with
 * `--primary` in artifacts/pulsepay-web/src/index.css.
 */
/**
 * The masthead band is the DEEP coral, not the brand colour itself.
 *
 * The masthead carries 8–9pt type, and white on the brand coral #D86552 is
 * 3.56:1 — below the 4.5:1 WCAG AA floor for text that size. White on #B44430 is
 * 5.51:1. A statement is a document people print, photocopy and read on a phone
 * in bad light, so the band takes the deeper end of the coral ramp and the type
 * stays plain white.
 *
 * This is the same reasoning as `--primary-fill` in the web app: the brand hue is
 * the identity, and a slightly deeper step of it is what goes behind text.
 */
const BRAND = "#B44430";        /* deep Pulse Coral — masthead band */
const BRAND_ACCENT = "#D86552"; /* Pulse Coral — rules and accents, no text on top */
const BRAND_TINT = "#FBE8E5";   /* --primary-surface — summary panel */
/**
 * Masthead subtext.
 *
 * Plain white, at 5.51:1 on the band. A tint was tried and rejected: `#FFD9D1`
 * measures 4.22:1, which is below the floor for 8pt type, and the old `#EDE4FF`
 * lilac-on-purple was the same mistake in the previous palette. There is no
 * reason to tint it — white is both more legible and more sober on a document.
 */
const ON_BRAND_MUTED = "#FFFFFF";
const INK = "#111827";
const MUTED = "#6B7280";
const RULE = "#E5E7EB";

function money(n: number | null): string {
  if (n === null) return "—";
  return n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function shortDate(d: Date | null): string {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-NG", { day: "2-digit", month: "short", year: "numeric" });
}

function longDateTime(d: Date): string {
  return new Date(d).toLocaleString("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" });
}

/**
 * Render the statement to a PDF stream.
 *
 * Streams into the response rather than buffering: a 2,000-row statement is a few
 * hundred kilobytes and holding every concurrent request's document in memory is
 * an avoidable way to fall over.
 */
export function renderStatementPdf(data: StatementData, sink: NodeJS.WritableStream): void {
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 48, bottom: 56, left: 44, right: 44 },
    info: {
      Title: `PulsePay Statement of Account — ${shortDate(data.period.from)} to ${shortDate(data.period.to)}`,
      Author: "PulsePay",
      Subject: "Statement of Account",
      Creator: "PulsePay",
    },
  });
  doc.pipe(sink);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;

  // ── Masthead ──────────────────────────────────────────────────────────────
  doc.rect(0, 0, doc.page.width, 96).fill(BRAND);
  doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(22).text("PulsePay", left, 30);
  doc.font("Helvetica").fontSize(9).fillColor(ON_BRAND_MUTED)
    .text("Statement of Account", left, 58);
  doc.font("Helvetica").fontSize(8).fillColor(ON_BRAND_MUTED)
    .text(`Generated ${longDateTime(data.period.generatedAt)}`, left, 72);

  doc.fillColor(INK);
  let y = 124;

  // ── Account holder / account ──────────────────────────────────────────────
  const colW = width / 2 - 10;
  doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text("ACCOUNT HOLDER", left, y);
  doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text("ACCOUNT", left + colW + 20, y);
  y += 13;

  const holderLines = [
    data.customer.name,
    data.customer.address ?? "Address not on file",
    data.customer.email ?? "",
    data.customer.phone ?? "",
  ].filter(Boolean);
  const accountLines = [
    data.account.accountNumber ? `Account number: ${data.account.accountNumber}` : "Account number: not provisioned",
    data.account.bankName ? `Bank: ${data.account.bankName}` : "",
    data.account.accountName ? `Account name: ${data.account.accountName}` : "",
    `Currency: ${data.account.currency}`,
    `Period: ${shortDate(data.period.from)} — ${shortDate(data.period.to)}`,
  ].filter(Boolean);

  doc.font("Helvetica").fontSize(9).fillColor(INK);
  const startY = y;
  doc.text(holderLines.join("\n"), left, y, { width: colW, lineGap: 2 });
  const holderBottom = doc.y;
  doc.text(accountLines.join("\n"), left + colW + 20, startY, { width: colW, lineGap: 2 });
  y = Math.max(holderBottom, doc.y) + 14;

  // ── Summary ───────────────────────────────────────────────────────────────
  const boxH = 58;
  doc.roundedRect(left, y, width, boxH, 6).fill(BRAND_TINT);
  doc.fillColor(MUTED).font("Helvetica-Bold").fontSize(7.5);
  const cells: [string, string][] = [
    ["OPENING BALANCE", money(data.openingBalance)],
    ["MONEY IN", money(data.totals.credits)],
    ["MONEY OUT", money(data.totals.debits)],
    ["CLOSING BALANCE", money(data.closingBalance)],
  ];
  const cellW = width / cells.length;
  cells.forEach(([label, value], i) => {
    const x = left + i * cellW + 12;
    doc.fillColor(MUTED).font("Helvetica-Bold").fontSize(7.5).text(label, x, y + 12, { width: cellW - 20 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(13).text(value, x, y + 26, { width: cellW - 20 });
  });
  y += boxH + 8;

  doc.font("Helvetica").fontSize(8).fillColor(MUTED)
    .text(
      `${data.totals.count} transaction(s) in this period. ` +
        `Fees charged in period: ${money(data.totals.fees)} ${data.account.currency}. ` +
        `All amounts in ${data.account.currency}.`,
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
    doc.font("Helvetica-Oblique").fontSize(8).fillColor("#92400E")
      .text(
        "Opening and/or closing balance is not available for this period because " +
          "balance snapshots were not recorded for some transactions in it. The " +
          "transactions listed are complete; the running balance is shown only where " +
          "it was recorded.",
        left, y, { width },
      );
    y = doc.y + 6;
  }
  if (data.truncated) {
    doc.font("Helvetica-Oblique").fontSize(8).fillColor("#92400E")
      .text(
        `This statement shows the first ${MAX_ROWS} transactions in the period. ` +
          `Narrow the date range for a complete statement.`,
        left, y, { width },
      );
    y = doc.y + 6;
  }

  // ── Table ─────────────────────────────────────────────────────────────────
  const COLS = [
    { key: "date",    label: "Date",        w: 58,  align: "left"  as const },
    { key: "desc",    label: "Description", w: 150, align: "left"  as const },
    { key: "ref",     label: "Reference",   w: 88,  align: "left"  as const },
    { key: "debit",   label: "Debit",       w: 62,  align: "right" as const },
    { key: "credit",  label: "Credit",      w: 62,  align: "right" as const },
    { key: "fee",     label: "Fees",        w: 44,  align: "right" as const },
    { key: "balance", label: "Balance",     w: 68,  align: "right" as const },
  ];

  function header(atY: number): number {
    doc.rect(left, atY, width, 18).fill("#F3F4F6");
    let x = left;
    doc.fillColor(MUTED).font("Helvetica-Bold").fontSize(7.5);
    for (const c of COLS) {
      doc.text(c.label, x + 5, atY + 6, { width: c.w - 10, align: c.align });
      x += c.w;
    }
    return atY + 18;
  }

  y = header(y);
  doc.font("Helvetica").fontSize(7.5);

  for (const r of data.rows) {
    // Two lines of description at 8pt plus padding.
    const rowH = 22;
    if (y + rowH > doc.page.height - doc.page.margins.bottom - 24) {
      doc.addPage();
      y = doc.page.margins.top;
      y = header(y);
      doc.font("Helvetica").fontSize(7.5);
    }

    let x = left;
    const cellY = y + 4;
    doc.fillColor(INK);
    doc.text(shortDate(r.date), x + 5, cellY, { width: COLS[0]!.w - 10 });
    x += COLS[0]!.w;

    doc.text(r.description, x + 5, cellY, { width: COLS[1]!.w - 10, height: 16, ellipsis: true });
    x += COLS[1]!.w;

    // The customer-facing reference is what "Report a problem" resolves, so it is
    // the one printed. Truncated for width; the full value is in the JSON export.
    doc.fillColor(MUTED).fontSize(6.5)
      .text(r.reference ? String(r.reference).slice(0, 18) : "—", x + 5, cellY, { width: COLS[2]!.w - 10 });
    doc.fontSize(7.5).fillColor(INK);
    x += COLS[2]!.w;

    doc.text(r.debit != null ? money(r.debit) : "", x + 5, cellY, { width: COLS[3]!.w - 10, align: "right" });
    x += COLS[3]!.w;
    doc.text(r.credit != null ? money(r.credit) : "", x + 5, cellY, { width: COLS[4]!.w - 10, align: "right" });
    x += COLS[4]!.w;
    doc.text(r.fee != null ? money(r.fee) : "", x + 5, cellY, { width: COLS[5]!.w - 10, align: "right" });
    x += COLS[5]!.w;
    doc.text(r.balance != null ? money(r.balance) : "—", x + 5, cellY, { width: COLS[6]!.w - 10, align: "right" });

    // Status only when it is not the ordinary case, so the eye goes to exceptions.
    if (r.status !== "Successful") {
      doc.fillColor("#B45309").fontSize(6)
        .text(r.status, left + COLS[0]!.w + 5, y + 13, { width: COLS[1]!.w - 10 });
      doc.fillColor(INK).fontSize(7.5);
    }

    y += rowH;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor(RULE).stroke();
  }

  if (data.rows.length === 0) {
    doc.font("Helvetica-Oblique").fontSize(9).fillColor(MUTED)
      .text("No transactions in this period.", left, y + 10, { width, align: "center" });
    y += 30;
  }

  // ── Footers on every page ─────────────────────────────────────────────────
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const fy = doc.page.height - doc.page.margins.bottom + 16;
    doc.moveTo(left, fy - 8).lineTo(right, fy - 8).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font("Helvetica").fontSize(7).fillColor(MUTED);
    doc.text(
      "This statement was generated electronically by PulsePay and does not require a signature. " +
        "Please report any discrepancy through Support in the PulsePay app.",
      left, fy, { width: width - 70 },
    );
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, right - 70, fy, { width: 70, align: "right" });
  }

  doc.end();
}
