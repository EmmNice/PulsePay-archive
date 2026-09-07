/**
 * Presentation for the Statement of Account: corporate identity, fonts, and the
 * formatting rules a bank statement is expected to follow.
 *
 * Kept separate from `statements.ts` because that file's job is the ledger
 * arithmetic — which balance came from where, and what may not be recomputed. This
 * one is only about how the result is printed, and it has no database access at all.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { shortDate } from "@workspace/statement-period";

/*
 * The period rules live in a shared workspace package, not here.
 *
 * Both clients need them too — to offer the same shortcuts, to refuse the same ranges
 * before asking, and to explain a refusal in the same words the server would use. Two
 * copies of "how long may a statement be?" is how the email route ended up with no
 * limit at all while the download route capped at 800 days.
 *
 * Re-exported so the rest of the server keeps importing its statement vocabulary from
 * one module.
 */
export {
  MAX_STATEMENT_DAYS,
  lagosDayEnd,
  lagosDayStart,
  lagosMonthRange,
  lagosToday,
  lagosYmd,
  periodDays,
  resolveStatementPeriod,
  shortDate,
  statementFilename,
  statementPeriodLabel,
} from "@workspace/statement-period";
export type {
  StatementPeriodCode,
  StatementPeriodInput,
  StatementPeriodResolution,
} from "@workspace/statement-period";

/**
 * Who the statement says issued it.
 *
 * A statement is a document a customer hands to a landlord, an employer or a visa
 * officer, and the first question any of them ask is who produced it. These belong
 * on the page — a company name and a colour are not an issuer.
 *
 * `fullName` is the issuer line printed in the document footer, the PDF metadata and
 * the covering email: the short trading name, not the long RC-registered form. The
 * registration number directly beside it is what actually identifies the company to
 * anyone who wants to look it up, so the long form only added length to a line that
 * already has to fit an address, an email and a website on one row.
 */
export const ISSUER = {
  name: "PulsePay",
  fullName: "PulsePay NG",
  /** Corporate Affairs Commission registration number. */
  rcNumber: "RC: 9753253",
  headOffice: "ENICEHQ, Abuja, Nigeria",
  supportEmail: "info@pulsepay.com.ng",
  website: "https://pulsepay.com.ng",
} as const;

/** Where the QR code sends someone who wants to check the document is genuine. */
export const VERIFY_PATH = "/verify-statement";

export function verificationUrl(reference: string, baseUrl: string = ISSUER.website): string {
  return `${baseUrl.replace(/\/+$/, "")}${VERIFY_PATH}/${encodeURIComponent(reference)}`;
}

// ── Palette ──────────────────────────────────────────────────────────────────
// Hardcoded because pdfkit has no notion of CSS variables. Keep in step with
// `--primary` in artifacts/pulsepay-web/src/index.css.

/** Deep Pulse Coral. White on this is 5.51:1 — above the AA floor for 8pt type. */
export const BRAND = "#B44430";
/** Pulse Coral. Rules and accents only; never text on top of it. */
export const BRAND_ACCENT = "#D86552";
/** --primary-surface. The summary panel. */
export const BRAND_TINT = "#FBE8E5";
export const ON_BRAND = "#FFFFFF";
/**
 * Body text. Every readable sentence and every figure on the document.
 *
 * ## No light grey body text
 *
 * The rule that comes with this constant: `MUTED` is for LABELS — column headings, the small caps
 * over a metric, a field name. It is not for anything a reader has to read. The statement used to
 * set the transaction notes, the channel, the fee column, the fee explanation, the truncation
 * warning and the whole footer in `MUTED` at 6.5–8pt, which is grey-500 at postage-stamp size on a
 * document people photograph and email to landlords and embassies.
 *
 * `#1F2937` on white is 12.6:1 — comfortably past AAA — and it is a shade warmer than pure
 * near-black, which reads as printed rather than screen-rendered.
 */
export const INK = "#1F2937";
/** Labels only — column headings and the small caps above a figure. Never body copy. See INK. */
export const MUTED = "#6B7280";
export const RULE = "#E5E7EB";
/** Zebra fill for every second table row. */
export const ZEBRA = "#F9FAFB";
/** Metric-card border. Distinct enough to read as a card, quiet enough not to become a grid. */
export const CARD_LINE = "#E7CAC5";
export const WARN = "#92400E";

// ── Fonts ────────────────────────────────────────────────────────────────────

export const FONT_BODY = "StatementBody";
export const FONT_BOLD = "StatementBold";

export interface StatementFonts {
  /** Font name to pass to `doc.font()` for body text. */
  body: string;
  /** Font name for headings, labels and totals. */
  bold: string;
  /**
   * True when a font carrying U+20A6 was registered, so amounts may be printed
   * with `₦`. False means Helvetica, whose WinAnsiEncoding has no naira sign.
   */
  naira: boolean;
}

/**
 * Resolve the vendored font directory from THIS MODULE, not the process cwd.
 *
 * `import.meta.url` is `src/statement-format.ts` under tsx and vitest, and
 * `dist/index.mjs` once esbuild has bundled it. Both are exactly one level below
 * `artifacts/api-server/`, so `../assets/fonts` is correct in both — which matters
 * because the server is started from the repository root, so cwd-relative paths
 * would resolve somewhere else entirely.
 */
export function fontDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "fonts");
}

let cached: StatementFonts | null = null;

/**
 * Register the statement fonts on a pdfkit document.
 *
 * ## Why this is fail-soft
 *
 * pdfkit's built-in fonts use WinAnsiEncoding, which has no code point for the
 * naira sign (U+20A6) — emitting `₦` with Helvetica produces a wrong glyph or
 * throws. So the statement needs an embedded TrueType font, and Inter carries the
 * glyph.
 *
 * But a statement that cannot be produced is worse than one that says `NGN` where
 * it would rather say `₦`. If the vendored files are missing or unreadable — a
 * partial checkout, a deploy that dropped the assets — this falls back to Helvetica
 * and reports `naira: false`, and `money()` prints `NGN 1,600.00`. The document is
 * still correct, complete and auditable; it is only less pretty.
 *
 * The failure is logged once, loudly, because it means the deployment is missing a
 * file it is supposed to have.
 */
export function registerStatementFonts(doc: {
  registerFont: (name: string, src: string | Buffer) => unknown;
}): StatementFonts {
  if (cached) {
    if (cached.naira) {
      try {
        doc.registerFont(FONT_BODY, path.join(fontDir(), "Inter-Regular.ttf"));
        doc.registerFont(FONT_BOLD, path.join(fontDir(), "Inter-SemiBold.ttf"));
        return cached;
      } catch {
        cached = { body: "Helvetica", bold: "Helvetica-Bold", naira: false };
        return cached;
      }
    }
    return cached;
  }

  const regular = path.join(fontDir(), "Inter-Regular.ttf");
  const semibold = path.join(fontDir(), "Inter-SemiBold.ttf");
  try {
    if (!fs.existsSync(regular) || !fs.existsSync(semibold)) {
      throw new Error(`missing font files in ${fontDir()}`);
    }
    doc.registerFont(FONT_BODY, regular);
    doc.registerFont(FONT_BOLD, semibold);
    cached = { body: FONT_BODY, bold: FONT_BOLD, naira: true };
  } catch (e: any) {
    console.error(
      "[statements] Could not load the vendored Inter fonts — falling back to Helvetica, " +
        `and amounts will read \"NGN\" rather than \"₦\". Reason: ${e?.message}. ` +
        "Expected files: assets/fonts/Inter-Regular.ttf and Inter-SemiBold.ttf.",
    );
    cached = { body: "Helvetica", bold: "Helvetica-Bold", naira: false };
  }
  return cached;
}

/** Test seam: forget the cached decision so a test can exercise both branches. */
export function resetFontCacheForTests(): void {
  cached = null;
}

// ── Money ────────────────────────────────────────────────────────────────────

export const NAIRA = "\u20A6";

/**
 * A monetary amount, always with two decimal places and thousands separators.
 *
 * `null` prints an em dash rather than `0.00`. On a statement those mean entirely
 * different things: one is "no balance was recorded for this row", the other is
 * "the balance was nothing". Printing zero for an unrecorded value is how a
 * statement stops being reliable.
 */
export function money(n: number | null | undefined, opts: { naira?: boolean } = {}): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const digits = Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = n < 0 ? "-" : "";
  const prefix = opts.naira === false ? "NGN " : NAIRA;
  return `${sign}${prefix}${digits}`;
}

/** Amount for a table cell: same rules, but blank rather than a dash when absent. */
export function cellMoney(n: number | null | undefined, opts: { naira?: boolean } = {}): string {
  if (n === null || n === undefined) return "";
  return money(n, opts);
}

/**
 * A table-cell amount with NO currency symbol.
 * ─────────────────────────────────────────────────────────────────────────────
 * Every bank statement omits the symbol inside the amount columns and states the currency once, in
 * the header. This does the same, and it is what buys the body type its size: at 10pt the naira
 * sign costs 7.6pt in each of four money columns, which is 30pt — the difference between the
 * description column holding 31 characters a line and holding 24.
 *
 * The currency is stated twice elsewhere, so nothing is lost: the account-details block prints
 * `NGN (₦)`, and the sentence under the summary ends "All amounts in NGN". The summary metric cards
 * keep the symbol, because those four figures are read on their own.
 */
export function columnAmount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  const digits = Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "-" : ""}${digits}`;
}

/**
 * The row timestamp, as the two pieces the table draws on two separate lines.
 *
 * ## Why this is a pair and not a string
 *
 * It was `"15 Aug 26, 17:57"`, handed to pdfkit with a 50pt wrap width on the stated
 * intention that the time would fall to a second line beneath the date. It did not.
 * pdfkit measures a candidate word together with the space preceding it when it picks a
 * break point, so the widest line it would commit to was `"15 Aug"`:
 *
 *     "15 Aug 26, 17:57"   76.09pt   the whole string
 *     "15 Aug 26,"         49.41pt   fits the box — but not with the following space
 *     "15 Aug 26, "        51.95pt   which is what was actually measured
 *     "01 Sept 26,"        52.49pt   over the box outright, every September row
 *
 * The result was the year orphaned onto the second line with the time, on every row of
 * every statement:
 *
 *     15 Aug          01 Sept
 *     26, 17:57       26, 13:22
 *
 * Returning the parts means the renderer places both lines itself and the layout no
 * longer depends on where a wrapper decides to break. The century is still the only
 * thing dropped: the period is in the header and the generation stamp is in the footer,
 * so no reader is in doubt about which century a row is in.
 *
 * The time stays. A date alone cannot identify a transaction when somebody made three
 * transfers in an afternoon, which is exactly when a statement gets read line by line.
 *
 * The century is the only thing dropped. A statement carries its period in the header and in the
 * footer's generation stamp, so no reader is in doubt about which century a row is in, and the
 * saved width goes to the description — the column that actually ran out of room.
 *
 * The time stays. A date alone cannot identify a transaction when somebody made three transfers in
 * an afternoon, which is exactly the situation in which a statement gets read line by line.
 */
export function rowDateParts(d: Date | null | undefined): { date: string; time: string } {
  if (!d) return { date: "—", time: "" };
  const dt = new Date(d);
  return {
    date: dt.toLocaleDateString("en-NG", {
      timeZone: LAGOS,
      day: "2-digit",
      month: "short",
      year: "2-digit",
    }),
    time: dt.toLocaleTimeString("en-GB", {
      timeZone: LAGOS,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }),
  };
}

/**
 * The same timestamp as one string, for anywhere that has a full line to put it on.
 *
 * Composed from `rowDateParts` rather than formatted again, so the table cell and any
 * single-line rendering cannot drift apart.
 *
 * NOTE for the table: do not hand this to pdfkit with a wrap width and expect it to
 * break at the comma. It does not — see `rowDateParts` above.
 */
export function rowDateTime(d: Date | null | undefined): string {
  const { date, time } = rowDateParts(d);
  return time ? `${date}, ${time}` : date;
}

// ── Dates ────────────────────────────────────────────────────────────────────

const LAGOS = "Africa/Lagos";

/*
 * `shortDate` is re-exported from @workspace/statement-period above.
 *
 * It used to be `toLocaleDateString("en-NG", { timeZone: LAGOS, … })` here. Moved so
 * that the clients — one of which runs on Hermes, where `Intl` timezone support varies
 * by platform and OS version — format a statement date exactly as the document does.
 * The replacement builds the string from Lagos calendar parts and a month table, and
 * is pinned against the old output for all twelve months in statement-format.test.ts.
 *
 * `dateTime` and `longDateTime` below still use Intl: they are only ever called while
 * rendering the PDF, which happens on the server.
 */

/**
 * "13 Aug 2026, 14:32" — the exact time a transaction was recorded.
 *
 * A date alone is not enough to identify a transaction when a customer made three
 * transfers in an afternoon, which is exactly the situation in which someone reads
 * a statement line by line. 24-hour clock, and Lagos time regardless of where the
 * server runs, so the timestamp matches what the customer saw in the app.
 */
export function dateTime(d: Date | null | undefined): string {
  if (!d) return "—";
  const dt = new Date(d);
  const date = dt.toLocaleDateString("en-NG", {
    timeZone: LAGOS,
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  const time = dt.toLocaleTimeString("en-GB", {
    timeZone: LAGOS,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `${date}, ${time}`;
}

/** Full timestamp for the generation stamp and the legal disclaimer. */
export function longDateTime(d: Date): string {
  return new Date(d).toLocaleString("en-NG", {
    timeZone: LAGOS,
    dateStyle: "long",
    timeStyle: "medium",
  });
}

// ── References ───────────────────────────────────────────────────────────────

/**
 * A reference a human can read back over the phone.
 *
 * The stored value is a UUID (`wallet_transaction_reference`), and a full UUID in a
 * 88pt-wide column is unreadable, gets truncated mid-group, and is useless for
 * quoting to support. Support resolves on a prefix, so the printed form is the
 * first two groups uppercased — 13 characters, still unique in practice within one
 * account's history, and short enough to read aloud.
 *
 * Non-UUID references (provider references like `PP-XFER-1234`) are already short
 * and meaningful, so they are printed as they are.
 */
export function shortReference(reference: string | null | undefined): string {
  if (!reference) return "—";
  const s = String(reference).trim();
  if (!s) return "—";
  /*
   * The first group only — eight hex characters.
   *
   * Two groups (13 characters) was tried and rejected: at 6.5pt it is 48pt wide,
   * the column has 44pt of usable space, and pdfkit wrapped it onto a second line so
   * every reference on the page read "3F2B9C1A-7D" / "4E". Eight characters is what
   * a prefix search resolves on anyway, it is short enough to read over the phone,
   * and 4.3 billion values is unique many times over within one account's history.
   */
  const uuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (uuid) return uuid[1]!.toUpperCase();
  return s.length > 22 ? `${s.slice(0, 21)}…` : s;
}

// ── Channel ──────────────────────────────────────────────────────────────────

/**
 * How the money moved, in the language the rest of the industry uses.
 *
 * A description says what the transaction was for; the channel says how it was
 * carried, which is what a customer or an auditor reconciles against a bank's own
 * records. "NIP Transfer" is the NIBSS Instant Payment rail every Nigerian bank
 * statement names; "Card Payment" and "Utility" are the equivalents for the other
 * two rails PulsePay uses.
 */
export function channelOf(type: string): string {
  const t = (type ?? "").toLowerCase();
  const map: Record<string, string> = {
    bank_transfer: "NIP Transfer",
    // "P2P Transfer", not "PulsePay Transfer": it is the industry term, and it fits
    // the column without being ellipsised, which the longer label did not.
    transfer_out: "P2P Transfer",
    transfer_in: "P2P Transfer",
    funding: "Bank Deposit",
    card_funding: "Card Payment",
    card_withdrawal: "Card Payment",
    card_maintenance_fee: "Card Fee",
    card_issuance_fee: "Card Fee",
    card_issuance_refund: "Card Fee",
    card_failed_txn_fee: "Card Fee",
    card_reversal_recovery: "Reversal",
    card_fee_recovery: "Card Fee",
    airtime: "Airtime",
    data: "Data",
    electricity: "Utility",
    cable: "Utility",
    bill_refund: "Reversal",
    subscription: "Standing Order",
    vault_deposit: "Vault",
    vault_withdrawal: "Vault",
    vault_break_penalty: "Vault Fee",
    kyc_lookup_fee: "Service Fee",
  };
  if (map[t]) return map[t]!;
  if (t.includes("card")) return "Card Payment";
  if (t.includes("transfer")) return "Transfer";
  if (t.includes("fee")) return "Service Fee";
  return "Wallet";
}

/** "Individual" / "Business" — what the account metadata block prints. */
export function accountTypeLabel(accountType: string | null | undefined): string {
  const t = (accountType ?? "").toUpperCase();
  if (t === "BUSINESS" || t === "CORPORATE") return "Corporate / Business";
  if (t === "INDIVIDUAL") return "Individual — Savings";
  return "Individual — Savings";
}

/**
 * The legal footing the document stands on.
 *
 * Every printed bank statement carries a sentence of this shape, because without
 * one the absence of a signature is ambiguous — a reader cannot tell whether they
 * are holding a final document or a draft that was never signed off.
 */
/**
 * REMOVED FROM HERE — see the re-export at the top of this file.
 *
 * `lagosMonthRange`, the day helpers, `resolveStatementPeriod`, the 12-month cap and
 * the period/filename labels now live in @workspace/statement-period so the server and
 * both clients share one definition. What follows is only the PDF's own presentation.
 *
 * The original bug they were written for, kept because it is the reason they are not
 * plain `new Date(y, m - 1, 1)`: that expression is midnight in whatever timezone the
 * container runs in, and Railway runs UTC, so a request for August produced a period
 * running 01 Aug 01:00 → 01 Sept 00:59 Lagos. It was mislabelled "01 Aug 2026 —
 * 01 Sept 2026", and it genuinely omitted the first hour of 1 August while including
 * the first hour of 1 September, so two consecutive monthly statements did not
 * reconcile against each other.
 */

export function legalDisclaimer(generatedAt: Date): string {
  return (
    "This is a computer-generated statement and requires no physical signature. " +
    `Generated on ${longDateTime(generatedAt)}. Valid for official purposes.`
  );
}
