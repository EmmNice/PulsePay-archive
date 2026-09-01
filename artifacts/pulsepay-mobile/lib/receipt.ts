/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Transaction receipts — a real file, not a paragraph of text.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What was wrong
 *
 * "Share receipt" called `Share.share({ message })` with five lines of plain text. On
 * Android the share sheet is titled "Sharing text", there is no file, nothing lands in
 * Downloads, and nothing can be attached to an email or sent to an accountant. The
 * reported symptom was "i cannot download standard file or phot for transfer and airtime".
 *
 * A receipt is evidence. Somebody disputing a transfer, claiming an expense or proving a
 * payment to a landlord needs a document, and five lines of text pasted into WhatsApp is
 * not one.
 *
 * ## Why HTML, and why this file is pure
 *
 * `expo-print` renders HTML to a real PDF on both platforms with no server round trip, so
 * a receipt works offline and no customer data leaves the device to produce it.
 *
 * Everything here is a pure function over plain data. That is deliberate: the parts most
 * likely to be wrong on a receipt are the money, the date and the reference — and those
 * can then be asserted in a unit test rather than checked by eye on a device.
 *
 * ## Escaping
 *
 * Every interpolated value goes through `escapeHtml`. A transfer note is
 * customer-controlled text landing in a markup document; without escaping, a note
 * containing `<` silently corrupts the layout, and `</style><script>` is worse. That it is
 * the customer's OWN note is not a defence — a receipt can be forwarded, and the payer's
 * note is attacker-controlled from the payee's point of view.
 */

/** Brand colours, duplicated as literals because a PDF cannot read the RN palette. */
const BRAND = {
  primary: "#D0472F",
  ink: "#151A21",
  muted: "#5F6872",
  hairline: "#E7CAC5",
  surface: "#FFF6F5",
  success: "#187A4E",
  danger: "#C0271F",
  warning: "#9A5B0F",
} as const;

export interface ReceiptRow {
  label: string;
  value: string;
}

export interface ReceiptData {
  /** "Airtime purchase", "Transfer to bank" — what the customer did. */
  title: string;
  /** Formatted for display, e.g. "₦1,500.00". Formatting is the caller's job. */
  amount: string;
  /** True for money in, which flips the sign and the colour. */
  incoming: boolean;
  /** "Successful" | "Pending" | "Failed" — as shown on screen. */
  statusLabel: string;
  statusTone: "success" | "pending" | "destructive" | "muted";
  /** The reference a customer quotes. Never invented — omitted when absent. */
  reference?: string | null;
  rows: ReceiptRow[];
  /** ISO string; rendered as a full date and time. */
  createdAt?: string | null;
  /** Who it is for, when known. A receipt with no name is harder to use as evidence. */
  accountName?: string | null;
  accountNumber?: string | null;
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
 * A filename somebody can find again.
 *
 * `receipt.pdf` in a Downloads folder with forty other receipts is useless, so the type,
 * the reference and the date are all in the name. Sanitised to the characters every
 * filesystem and share target accepts — a reference is provider-controlled and a stray
 * slash would silently create a directory or fail the write.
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
    // Local date, matching what the receipt itself prints. A UTC date here would put a
    // late-evening Lagos transaction on the wrong day in the filename only.
    return `-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  })();

  const ref = data.reference ? `-${slug(data.reference).slice(0, 18)}` : "";
  const base = `PulsePay-${slug(data.title) || "receipt"}${date}${ref}`;
  return `${base}.${extension}`;
}

/** Long date and time, rendered the same way the detail screen does. */
export function formatReceiptTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" });
  return `${date} at ${time}`;
}

/**
 * The receipt document.
 *
 * Deliberately one self-contained HTML string with inline CSS and no external assets: no
 * webfont, no logo URL, no stylesheet. A receipt must render identically offline and on a
 * poor connection, and a document that reaches for a remote font produces a blank or
 * reflowed page on the one occasion somebody actually needs it.
 *
 * The wordmark is drawn with text and a CSS mark for the same reason.
 */
export function buildReceiptHtml(data: ReceiptData): string {
  const tint = toneColour(data.statusTone);
  const sign = data.incoming ? "+" : "-";
  const amountColour = data.incoming ? BRAND.success : BRAND.ink;

  const rows = data.rows
    .filter((r) => r.value !== undefined && r.value !== null && String(r.value).trim() !== "")
    .map(
      (r) => `
        <tr>
          <td class="k">${escapeHtml(r.label)}</td>
          <td class="v">${escapeHtml(r.value)}</td>
        </tr>`,
    )
    .join("");

  const holder = [data.accountName, data.accountNumber].filter(Boolean).join(" · ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(receiptFileName(data, "pdf"))}</title>
<style>
  @page { margin: 0; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body {
    margin: 0;
    padding: 40px 36px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    color: ${BRAND.ink};
    background: #ffffff;
  }
  .head { display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .mark {
    width: 30px; height: 30px; border-radius: 9px;
    background: ${BRAND.primary};
    display: flex; align-items: center; justify-content: center;
    color: #fff; font-weight: 700; font-size: 16px; line-height: 1;
  }
  .wordmark { font-size: 19px; font-weight: 700; letter-spacing: -0.4px; }
  .doctype { font-size: 10.5px; text-transform: uppercase; letter-spacing: 1.1px; color: ${BRAND.muted}; }
  .rule { height: 1px; background: ${BRAND.hairline}; margin: 22px 0 26px; }

  .amount-block { text-align: center; padding: 6px 0 22px; }
  .caption { font-size: 11.5px; text-transform: uppercase; letter-spacing: 1px; color: ${BRAND.muted}; }
  .amount { font-size: 40px; font-weight: 700; letter-spacing: -1.2px; margin: 8px 0 12px; color: ${amountColour}; }
  .pill {
    display: inline-block; padding: 5px 13px; border-radius: 999px;
    font-size: 12px; font-weight: 600;
    color: ${tint}; background: ${tint}1A; border: 1px solid ${tint}40;
  }
  .title { font-size: 14px; font-weight: 600; margin-top: 14px; }
  .when { font-size: 12px; color: ${BRAND.muted}; margin-top: 3px; }

  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  td { padding: 11px 0; font-size: 12.5px; vertical-align: top; border-bottom: 1px solid ${BRAND.hairline}; }
  td.k { color: ${BRAND.muted}; width: 42%; }
  td.v { text-align: right; font-weight: 600; word-break: break-word; }
  tr:last-child td { border-bottom: none; }

  .refbox {
    margin-top: 24px; padding: 14px 16px; border-radius: 12px;
    background: ${BRAND.surface}; border: 1px solid ${BRAND.hairline};
    text-align: center;
  }
  .refbox .caption { font-size: 10.5px; }
  .refbox .val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; font-weight: 700; margin-top: 4px; word-break: break-all; }

  .foot { margin-top: 30px; text-align: center; font-size: 10.5px; line-height: 1.65; color: ${BRAND.muted}; }
</style>
</head>
<body>
  <div class="head">
    <div class="brand">
      <div class="mark">P</div>
      <div>
        <div class="wordmark">PulsePay</div>
        ${holder ? `<div class="when">${escapeHtml(holder)}</div>` : ""}
      </div>
    </div>
    <div class="doctype">Transaction receipt</div>
  </div>

  <div class="rule"></div>

  <div class="amount-block">
    <div class="caption">${data.incoming ? "Amount received" : "Amount sent"}</div>
    <div class="amount">${escapeHtml(sign)}${escapeHtml(data.amount)}</div>
    <div class="pill">${escapeHtml(data.statusLabel)}</div>
    <div class="title">${escapeHtml(data.title)}</div>
    <div class="when">${escapeHtml(formatReceiptTimestamp(data.createdAt))}</div>
  </div>

  <table>${rows}</table>

  ${
    data.reference
      ? `<div class="refbox">
           <div class="caption">Reference</div>
           <div class="val">${escapeHtml(data.reference)}</div>
         </div>`
      : ""
  }

  <div class="foot">
    ${
      /*
       * Says what the document is and is not. A pending transaction's receipt is
       * evidence that it was ATTEMPTED, and printing "Successful" wording under a
       * pending status is how a receipt becomes misleading.
       */
      data.statusTone === "success"
        ? "This receipt confirms the transaction above was completed."
        : data.statusTone === "pending"
          ? "This transaction had not completed when this receipt was generated. It is not confirmation of a completed payment."
          : data.statusTone === "destructive"
            ? "This transaction did not complete. No confirmation of payment is implied."
            : "Generated from your PulsePay transaction history."
    }
    <br />
    Generated by PulsePay on ${escapeHtml(formatReceiptTimestamp(new Date().toISOString()))}.
    <br />
    Keep the reference above if you need to contact support about this transaction.
  </div>
</body>
</html>`;
}
