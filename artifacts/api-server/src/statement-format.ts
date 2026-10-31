import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { shortDate } from "@workspace/statement-period";

import { displayReferenceFromUuid } from "./transactions/displayReference";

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

export const ISSUER = {
  name: "PulsePay",
  fullName: "PulsePay NG",
  rcNumber: "RC: 9753253",
  headOffice: "ENICEHQ, Abuja, Nigeria",
  supportEmail: "info@pulsepay.com.ng",
  website: "https://pulsepay.com.ng",
} as const;

export const VERIFY_PATH = "/verify-statement";

export function verificationUrl(reference: string, baseUrl: string = ISSUER.website): string {
  return `${baseUrl.replace(/\/+$/, "")}${VERIFY_PATH}/${encodeURIComponent(reference)}`;
}

export const BRAND = "#B44430";
export const BRAND_ACCENT = "#D86552";
export const BRAND_TINT = "#FBE8E5";
export const ON_BRAND = "#FFFFFF";
export const INK = "#1F2937";
export const MUTED = "#6B7280";
export const RULE = "#E5E7EB";
export const ZEBRA = "#F9FAFB";
export const CARD_LINE = "#E7CAC5";
export const WARN = "#92400E";
/** Money in, as banks print it: green. */
export const CREDIT_INK = "#15803D";
/** A row that is still being processed. */
export const PENDING_INK = "#B45309";
/** A row that failed or was reversed: its figures moved no money. */
export const FAILED_INK = "#B91C1C";
/** Figures on a row that moved no money, so they read as void. */
export const VOID_INK = "#9CA3AF";

export const FONT_BODY = "StatementBody";
export const FONT_BOLD = "StatementBold";

export interface StatementFonts {
  body: string;
  bold: string;
  naira: boolean;
}

export function fontDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "fonts");
}

let cached: StatementFonts | null = null;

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

export function resetFontCacheForTests(): void {
  cached = null;
}

export const NAIRA = "\u20A6";

export function money(n: number | null | undefined, opts: { naira?: boolean; currency?: string } = {}): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const digits = Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = n < 0 ? "-" : "";
  // A dollar card is stated in dollars; everything else in naira.
  const prefix = opts.currency === "USD" ? "$" : opts.naira === false ? "NGN " : NAIRA;
  return `${sign}${prefix}${digits}`;
}

export function cellMoney(n: number | null | undefined, opts: { naira?: boolean } = {}): string {
  if (n === null || n === undefined) return "";
  return money(n, opts);
}

export function columnAmount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  const digits = Math.abs(n).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "-" : ""}${digits}`;
}

export function rowDateParts(d: Date | null | undefined): { date: string; time: string } {
  if (!d) return { date: "—", time: "" };
  const dt = new Date(d);
  return {
    date: dt.toLocaleDateString("en-NG", {
      timeZone: LAGOS,
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
    time: dt.toLocaleTimeString("en-GB", {
      timeZone: LAGOS,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }),
  };
}

export function rowDateTime(d: Date | null | undefined): string {
  const { date, time } = rowDateParts(d);
  return time ? `${date}, ${time}` : date;
}

const LAGOS = "Africa/Lagos";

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

export function longDateTime(d: Date): string {
  return new Date(d).toLocaleString("en-NG", {
    timeZone: LAGOS,
    dateStyle: "long",
    timeStyle: "medium",
  });
}

export function shortReference(reference: string | null | undefined): string {
  if (!reference) return "—";
  const s = String(reference).trim();
  if (!s) return "—";
  const uuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (uuid) return uuid[1]!.toUpperCase();
  return s.length > 22 ? `${s.slice(0, 21)}…` : s;
}

export function channelOf(type: string): string {
  const t = (type ?? "").toLowerCase();
  const map: Record<string, string> = {
    bank_transfer: "NIP Transfer",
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

export function accountTypeLabel(accountType: string | null | undefined): string {
  const t = (accountType ?? "").toUpperCase();
  if (t === "BUSINESS" || t === "CORPORATE") return "Corporate / Business";
  if (t === "INDIVIDUAL") return "Individual — Savings";
  return "Individual — Savings";
}

export function legalDisclaimer(generatedAt: Date): string {
  return (
    "This is a computer-generated statement and requires no physical signature. " +
    `Generated on ${longDateTime(generatedAt)}. Valid for official purposes.`
  );
}

const LAGOS_DMY = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Lagos",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

/** "01-Sep-2026", in Lagos time — the bank-statement date form. "—" for a missing date. */
export function statementDate(d: Date | null | undefined): string {
  if (!d || Number.isNaN(new Date(d).getTime())) return "—";
  const parts = Object.fromEntries(LAGOS_DMY.formatToParts(new Date(d)).map((p) => [p.type, p.value]));
  return `${parts.day}-${String(parts.month).slice(0, 3)}-${parts.year}`;
}

/** "02 - Oct - 2026", the printed-on form used in the summary box. */
export function printedDate(d: Date): string {
  return statementDate(d).replace(/-/g, " - ");
}

/**
 * The reference printed in the Reference Number column. A raw wallet UUID becomes the same
 * non-guessable "PP" + 12 character reference the customer sees on receipts and case screens
 * (transactions/displayReference.ts); anything else (a bank transfer's public reference, a card
 * provider's reference) is kept, shortened if it would not fit.
 */
export function statementReference(reference: string | null | undefined): string {
  if (!reference) return "—";
  const s = String(reference).trim();
  if (!s) return "—";
  const derived = displayReferenceFromUuid(s);
  if (derived) return derived;
  return s.length > 16 ? `${s.slice(0, 15)}…` : s;
}
