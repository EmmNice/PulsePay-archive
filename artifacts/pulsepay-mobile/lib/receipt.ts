import type { CounterpartyMarkSpec } from './counterpartyMark';
/**
 * Transaction receipts rendered as an HTML document, which `expo-print` turns into a PDF
 * on the device with no server round trip.
 *
 * Everything here is a pure function over plain data so the money, date and reference can
 * be unit tested. Every interpolated value goes through `escapeHtml`: a transfer note is
 * customer-controlled, and a forwarded receipt makes the payer's note untrusted input for
 * the payee.
 */

// The only import, and it is platform-free, so this module stays testable in plain node.
import { pulsePayMarkSvg } from "./brandMark";

/**
 * Brand colours, duplicated as literals because a PDF cannot read the RN palette.
 * Colour is reserved for status; ink and one muted grey carry the rest.
 */
const BRAND = {
  primary: "#D0472F",
  ink: "#12161C",
  /** Body text that is not the headline figure. */
  muted: "#697180",
  /** Labels. */
  faint: "#98A0AD",
  /** Structural lines, neutral rather than tinted. */
  hairline: "#E4E7EC",
  /** Dotted leaders. */
  leader: "#CDD3DB",
  /** The one panel on the page. */
  surface: "#F7F8FA",
  // "Completed" uses brand coral, not green, to match the on-screen card (5.51:1 on white).
  // See the rule on `success` in `constants/colors.ts`.
  success: "#B44430",
  danger: "#B3261E",
  warning: "#8A5300",
} as const;

export interface ReceiptRow {
  label: string;
  value: string;
}

export interface ReceiptData {
  /** "Airtime purchase", "Transfer to bank": what the customer did. */
  title: string;
  /** Formatted for display, e.g. "₦1,500.00". Formatting is the caller's job. */
  amount: string;
  /** True for money in, which flips the sign and the colour. */
  incoming: boolean;
  /** "Successful" | "Pending" | "Failed", as shown on screen. */
  statusLabel: string;
  statusTone: "success" | "pending" | "destructive" | "muted";
  /** The reference a customer quotes. Omitted when absent, never invented. */
  reference?: string | null;
  rows: ReceiptRow[];
  /** ISO string; rendered as a full date and time. */
  createdAt?: string | null;
  /**
   * The sender's own name, set only on outbound bank transfers by `sendersNameBelongsOnReceipt`,
   * where the receipt is proof of who paid.
   */
  accountName?: string | null;
  accountNumber?: string | null;
  /** The logo beside who it went to: their bank, the biller, or PulsePay. */
  mark?: CounterpartyMarkSpec | null;
}

// There is no balance field: receipts get forwarded, so they must not disclose the wallet balance.

/**
 * The short reference a customer quotes: the first UUID group, uppercased, as the statement PDF
 * prints it. Support resolves on that prefix. Non-UUID provider references are returned as they are.
 */
export function shortReference(reference: string | null | undefined): string | null {
  const s = String(reference ?? '').trim();
  if (!s) return null;
  const uuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (uuid) return uuid[1]!.toUpperCase();
  return s.length > 24 ? `${s.slice(0, 23)}…` : s;
}

/**
 * Groups a `PP`-style reference for display only, e.g. `PPMA3DWVB2FD1E` becomes `PP MA3 DWV B2F D1E`.
 *
 * The stored value stays unbroken so copy-paste and support lookups match exactly. The separator is
 * a narrow no-break space (U+202F), which nobody types back as part of the reference and which never
 * wraps. Anything else is returned untouched.
 */
export function groupReferenceForDisplay(reference: string | null | undefined): string {
  const s = String(reference ?? '').trim();
  // Named, because an invisible literal is unmaintainable.
  const NNBSP = '\u202F';
  const match = /^(PP)([0-9A-HJKMNP-TV-Z]{12})$/.exec(s);
  if (!match) return s;
  const body = match[2]!.replace(/(.{3})(?=.)/g, `$1${NNBSP}`);
  return `${match[1]}${NNBSP}${body}`;
}

/** Minimal, complete HTML escaping for text interpolated into the document. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toneColour(tone: ReceiptData["statusTone"]): string {
  switch (tone) {
    case "success":
      return BRAND.success;
    case "destructive":
      return BRAND.danger;
    case "pending":
      return BRAND.warning;
    default:
      return BRAND.muted;
  }
}

/**
 * A findable filename with the type, reference and date. Sanitised because the reference is
 * provider-controlled and a stray slash would create a directory or fail the write.
 */
export function receiptFileName(
  data: Pick<ReceiptData, "title" | "reference" | "createdAt">,
  extension: "pdf" | "png",
): string {
  const slug = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 40);

  const date = (() => {
    if (!data.createdAt) return "";
    const d = new Date(data.createdAt);
    if (Number.isNaN(d.getTime())) return "";
    // Local date, matching the receipt. UTC would put a late-evening Lagos transaction on the wrong day.
    return `-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  })();

  const ref = data.reference ? `-${slug(data.reference).slice(0, 18)}` : "";
  const base = `PulsePay-${slug(data.title) || "receipt"}${date}${ref}`;
  return `${base}.${extension}`;
}

/**
 * The platform statement printed at the foot of every receipt, in two parts because they are set
 * differently. PulsePay is not a bank, so the copy claims no banking or NDIC cover for it and names
 * no provider. "Seamless" here is body copy; it was dropped only as the brand tagline (`brand.ts`).
 * See `docs/receipt-tagline-compliance.md`.
 */
export const RECEIPT_PLATFORM_LINE = 'PulsePay • Digital Payment Layer';

/** The paragraph under it, set smaller and quieter. */
export const RECEIPT_PLATFORM_NOTE =
  'We build smart payment interfaces and transaction infrastructure to make everyday money transfers instant, seamless, and reliable.';

/** Long date and time, rendered the same way the detail screen does. */
export function formatReceiptTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
  // ICU defaults `en-NG` to the 24-hour clock; the rest of the app shows "4:32 PM".
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
  return `${date} at ${time}`;
}

/**
 * The receipt document: one self-contained HTML string with inline CSS and no external assets,
 * so it renders identically offline. Each fact appears once and colour is used only for status.
 */
export function buildReceiptHtml(data: ReceiptData): string {
  const tint = toneColour(data.statusTone);
  const sign = data.incoming ? "+" : "-";

  // Empty values are dropped rather than printed as a dash, which somebody might quote to support.
  const rows = [
    ...data.rows,
    // The full reference as an ordinary last row, grouped exactly as the on-screen receipt shows it.
    ...(data.reference
      ? [{ label: "Reference", value: groupReferenceForDisplay(data.reference) }]
      : []),
  ]
    .filter((r) => r.value !== undefined && r.value !== null && String(r.value).trim() !== "")
    .map(
      (r) => `
        <div class="row">
          <span class="k">${escapeHtml(r.label)}</span>
          <span class="lead"></span>
          <span class="v">${escapeHtml(r.value)}</span>
        </div>`,
    )
    .join("");

  const holderLine = [data.accountNumber ? `PulsePay · ${data.accountNumber}` : "PulsePay"]
    .filter(Boolean)
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(receiptFileName(data, "pdf"))}</title>
<style>
  @page { margin: 0; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; background: #ffffff; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    color: ${BRAND.ink};
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum" 1, "kern" 1;
  }

  /* The scalloped edge, drawn in CSS so the receipt renders with no network. */
  .deckle { height: 10px;
    background: radial-gradient(circle at 5px 10px, transparent 5.2px, ${BRAND.hairline} 5.2px, ${BRAND.hairline} 6.4px, transparent 6.4px) repeat-x;
    background-size: 12px 10px; }
  /* A second torn edge, flipped, so a short receipt has a clear end on an A4 page. */
  .deckle-end { height: 10px; margin-top: 34px; transform: scaleY(-1);
    background: radial-gradient(circle at 5px 10px, transparent 5.2px, ${BRAND.hairline} 5.2px, ${BRAND.hairline} 6.4px, transparent 6.4px) repeat-x;
    background-size: 12px 10px; }

  /*
    'position: relative' so the watermark can be positioned against the sheet rather than the page,
    and 'overflow: hidden' so a rotated mark cannot extend past the paper's edge.
  */
  .sheet { padding: 30px 40px 40px; position: relative; overflow: hidden; }

  /*
    The watermark: the logo as inline SVG, so nothing is fetched. It uses the same coordinates as
    the on-screen receipt (see 'lib/brandMark.ts').
    These comments ship inside the receipt. Naming an image tag here fails the "references no
    remote asset" test.
    'pointer-events: none' keeps the reference selectable. 'print-color-adjust: exact' (both
    spellings) stops print pipelines dropping the faint mark from the PDF.
  */
  .watermark {
    position: absolute; top: 50%; left: 50%;
    transform: translate(-50%, -50%) rotate(-24deg);
    /*
      Sized in the element rather than on the <svg> so the mark scales with the box and the
      rotation has a square to spin. 'line-height: 0' because an inline <svg> otherwise sits on a
      text baseline and the descender gap pushes the mark off centre.
    */
    width: 300px; height: 300px; line-height: 0;
    opacity: 0.10;
    z-index: 0; pointer-events: none; user-select: none;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .watermark svg { width: 100%; height: 100%; display: block; }
  /* Everything real sits above it. */
  .masthead, .spine, .amount, .statusline, .what, .panel, .rows, .foot,
  .deckle-end, .totalrow { position: relative; z-index: 1; }

  .masthead { display: flex; align-items: flex-start; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 9px; }
  /*
    The letterhead logo, with no fill or radius because the mark is a shape in its own right.
    'line-height: 0' for the same baseline reason as the watermark.
  */
  .mark { width: 26px; height: 26px; line-height: 0; }
  .mark svg { width: 100%; height: 100%; display: block; }
  .wordmark { font-size: 17px; font-weight: 700; letter-spacing: -0.35px; }
  .docmeta { text-align: right; }
  .label { font-size: 8.5px; text-transform: uppercase; letter-spacing: 1.5px; color: ${BRAND.faint}; }

  /* A hairline with a short brand-coloured lead-in, instead of tinting every border. */
  .spine { display: flex; margin: 22px 0 26px; }
  .spine .lead-in { display: block; height: 2px; width: 34px; background: ${BRAND.primary}; }
  .spine .rule { display: block; height: 2px; flex: 1; background: ${BRAND.hairline}; }

  .amount { font-size: 42px; font-weight: 700; letter-spacing: -1.7px; line-height: 1.02; margin: 7px 0 0; }
  /*
    The sign opts out of the tight tracking. Otherwise the minus lands across the naira glyph's
    crossbars and the figure reads as struck through.
  */
  .amount .sign { letter-spacing: 0; margin-right: 6px; }
  .statusline { display: flex; align-items: center; gap: 7px; margin-top: 14px; font-size: 12px; }
  /* A drawn disc rather than a glyph: no font can fail to supply it. */
  .disc { width: 7px; height: 7px; border-radius: 50%; background: ${tint}; }
  .statusword { font-weight: 600; color: ${tint}; }
  .statusdot { color: ${BRAND.faint}; }
  .when { color: ${BRAND.muted}; }
  /* What the transaction was, directly under the figure and above the status line. */
  .what { font-size: 14.5px; font-weight: 600; margin-top: 9px; color: ${BRAND.ink}; }

  .panel { margin-top: 24px; padding: 15px 17px; background: ${BRAND.surface};
           border-left: 2px solid ${BRAND.hairline}; }
  .holder { font-size: 13.5px; font-weight: 600; margin-top: 5px; }
  .holdersub { font-size: 11.5px; color: ${BRAND.muted}; margin-top: 2px; }

  .section { margin-top: 28px; }
  .rows { margin-top: 11px; }
  /* Dotted leaders keep a short label readable when its value sits far away. */
  .row { display: flex; align-items: baseline; gap: 9px; padding: 8px 0; }
  .row .k { font-size: 11.5px; color: ${BRAND.muted}; white-space: nowrap; }
  .row .lead { flex: 1 1 auto; border-bottom: 1px dotted ${BRAND.leader}; transform: translateY(-3px); min-width: 14px; }
  .row .v { font-size: 12px; font-weight: 600; text-align: right; max-width: 58%; word-break: break-word; }

  /*
    The reference is an ordinary row and needs no rules of its own; .row .v already breaks long values.
    No backticks in these comments: the stylesheet is inside a JS template literal.
  */

  .foot { margin-top: 26px; font-size: 10px; line-height: 1.7; color: ${BRAND.faint}; }
  .foot .say { color: ${BRAND.muted}; }

  /*
    The platform statement. Colours come from BRAND rather than Tailwind's gray-700/gray-500, so
    both clients produce the same document. BRAND.muted is close to gray-500 and BRAND.ink is darker
    than gray-700.
  */
  .platform { margin-top: 16px; padding-top: 12px; border-top: 1px solid ${BRAND.hairline}; }
  .platform-name { font-size: 12px; font-weight: 600; color: ${BRAND.ink}; }
  .platform-note { font-size: 11px; line-height: 1.4; color: ${BRAND.muted}; margin-top: 4px; }
</style>
</head>
<body>
  <div class="deckle"></div>
  <div class="sheet">
    <!--
      Drawn first so it sits under the content. It relies on the print-color-adjust rule above to
      appear in the PDF.
    -->
    <div class="watermark">${pulsePayMarkSvg({ size: 300, color: BRAND.primary })}</div>

    <div class="masthead">
      <div class="brand">
        <!-- The real logo, from the same source as the watermark and the on-screen receipt. -->
        <div class="mark">${pulsePayMarkSvg({ size: 26, color: BRAND.primary })}</div>
        <div class="wordmark">PulsePay</div>
      </div>
      <div class="docmeta">
        <div class="label">Transaction receipt</div>
        ${/* No document number here: the reference appears once, as a row. */ ""}
      </div>
    </div>

    <div class="spine"><span class="lead-in"></span><span class="rule"></span></div>

    <div class="label">${data.incoming ? "Amount received" : "Amount sent"}</div>
    <div class="amount"><span class="sign">${escapeHtml(sign)}</span>${escapeHtml(data.amount)}</div>
    <div class="what">${escapeHtml(data.title)}</div>
    <div class="statusline">
      <span class="disc"></span>
      <span class="statusword">${escapeHtml(data.statusLabel)}</span>
      <span class="statusdot">·</span>
      <span class="when">${escapeHtml(formatReceiptTimestamp(data.createdAt))}</span>
    </div>

    ${
      data.accountName
        ? `<div class="panel">
             <div class="label">Account holder</div>
             <div class="holder">${escapeHtml(data.accountName)}</div>
             <div class="holdersub">${escapeHtml(holderLine)}</div>
           </div>`
        : ""
    }

    ${
      // No balance line: see the note under `ReceiptData`.
      rows
        ? `<div class="section">
             <div class="label">Transaction details</div>
             <div class="rows">${rows}</div>
           </div>`
        : ""
    }

    ${/* The reference is the last row of the details section, not a separate panel. */ ""}
    <div class="foot">
      <span class="say">${
        // A pending receipt only shows the payment was attempted, so it must not read as confirmation.
        data.statusTone === "success"
          ? "This receipt confirms the transaction above was completed."
          : data.statusTone === "pending"
            ? "This transaction had not completed when this receipt was generated. It is not confirmation of a completed payment."
            : data.statusTone === "destructive"
              ? "This transaction did not complete. No confirmation of payment is implied."
              : "Generated from your PulsePay transaction history."
      }</span>
      <br />
      ${/*
         * No signature line or generation timestamp, matching `FullReceipt.tsx`. Keep the two
         * renderers in step.
         */ ""}Quote the reference above if you contact support about this transaction.
    </div>

    ${/* Outside .foot because it describes PulsePay, not this transaction. */ ""}
    <div class="platform">
      <div class="platform-name">${escapeHtml(RECEIPT_PLATFORM_LINE)}</div>
      <div class="platform-note">${escapeHtml(RECEIPT_PLATFORM_NOTE)}</div>
    </div>
  </div>
  <div class="deckle-end"></div>
</body>
</html>`;
}
