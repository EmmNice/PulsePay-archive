/**
 * ─────────────────────────────────────────────────────────────────────────────
 * The web receipt document.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What was wrong
 *
 * `UnifiedReceipt`'s Download button produced `PulsePay-<ref>.txt` — a plain text file with
 * box-drawing characters for a border. That is not a receipt anybody can use: it cannot be
 * attached to an expense claim, it looks broken in any viewer that is not monospaced, and a
 * `.txt` file is not what somebody disputing a payment is asked for.
 *
 * The mobile app had the same defect (`Share.share({ message })`) and it is what the customer
 * reported. This is the same bug on the other client.
 *
 * ## Why print-to-PDF rather than a PDF library
 *
 * Every browser can already turn HTML into a proper PDF, and it is the mechanism users
 * recognise — the print dialog offers "Save as PDF" and also lets them actually print, which
 * is what a bank receipt is sometimes for. A PDF library would add roughly a quarter of a
 * megabyte to the bundle to reimplement something already installed on the device, and the
 * admin/customer bundles are already large.
 *
 * The document is deliberately the same shape as the mobile receipt so a customer who saves
 * one on their phone and one on their laptop gets the same artifact.
 *
 * ## Escaping
 *
 * Everything interpolated goes through `escapeHtml`. A narration is customer-controlled text
 * landing in a markup document, and receipts get forwarded — so from the recipient's point of
 * view the payer's narration is attacker-controlled.
 */

const BRAND = {
  primary: "#D0472F",
  ink: "#151A21",
  muted: "#5F6872",
  hairline: "#E7CAC5",
  surface: "#FFF6F5",
  /*
   * "Completed" — brand coral, not green, matching mobile's `lib/receipt.ts`.
   *
   * One transaction can be shared from either client and the recipient gets one
   * document, so these two palettes have to agree. 5.51:1 on white against the old
   * #187A4E's 4.52:1 on this surface.
   *
   * NOTE: web's `--success` CSS token is still green, so web's own SCREENS still
   * show green confirmation ticks. Only the exported document is retinted here.
   */
  success: "#B44430",
  danger: "#C0271F",
  warning: "#9A5B0F",
} as const;

export interface ReceiptRow {
  label: string;
  value: string | null | undefined;
}

export interface ReceiptDocumentData {
  title: string;
  /** Already formatted, e.g. "₦1,500.00". Formatting is the caller's job. */
  amount: string;
  incoming?: boolean;
  statusLabel: string;
  statusTone: "success" | "pending" | "destructive" | "muted";
  reference?: string | null;
  timestamp?: string | number | Date | null;
  accountName?: string | null;
  rows: ReceiptRow[];
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toneColour(tone: ReceiptDocumentData["statusTone"]): string {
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

export function formatReceiptTimestamp(value?: string | number | Date | null): string {
  if (value === null || value === undefined || value === "") return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" });
  return `${date} at ${time}`;
}

/** A filename somebody can find again among forty other receipts. */
export function receiptFileName(data: Pick<ReceiptDocumentData, "title" | "reference" | "timestamp">): string {
  const slug = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 40);

  const date = (() => {
    if (data.timestamp === null || data.timestamp === undefined) return "";
    const d = data.timestamp instanceof Date ? data.timestamp : new Date(data.timestamp);
    if (Number.isNaN(d.getTime())) return "";
    return `-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();

  const ref = data.reference ? `-${slug(data.reference).slice(0, 18)}` : "";
  return `PulsePay-${slug(data.title) || "receipt"}${date}${ref}`;
}

export function buildReceiptHtml(data: ReceiptDocumentData): string {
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(receiptFileName(data))}</title>
<style>
  @page { margin: 14mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body {
    margin: 0; padding: 8px 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    color: ${BRAND.ink}; background: #fff;
  }
  .sheet { max-width: 520px; margin: 0 auto; }
  .head { display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .mark { width: 30px; height: 30px; border-radius: 9px; background: ${BRAND.primary};
          display: flex; align-items: center; justify-content: center; color: #fff;
          font-weight: 700; font-size: 16px; line-height: 1; }
  .wordmark { font-size: 19px; font-weight: 700; letter-spacing: -0.4px; }
  .doctype { font-size: 10.5px; text-transform: uppercase; letter-spacing: 1.1px; color: ${BRAND.muted}; }
  .rule { height: 1px; background: ${BRAND.hairline}; margin: 20px 0 24px; }
  .amount-block { text-align: center; padding: 4px 0 20px; }
  .caption { font-size: 11.5px; text-transform: uppercase; letter-spacing: 1px; color: ${BRAND.muted}; }
  .amount { font-size: 38px; font-weight: 700; letter-spacing: -1.2px; margin: 8px 0 12px; color: ${amountColour}; }
  .pill { display: inline-block; padding: 5px 13px; border-radius: 999px; font-size: 12px; font-weight: 600;
          color: ${tint}; background: ${tint}1A; border: 1px solid ${tint}40; }
  .title { font-size: 14px; font-weight: 600; margin-top: 14px; }
  .when { font-size: 12px; color: ${BRAND.muted}; margin-top: 3px; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 11px 0; font-size: 12.5px; vertical-align: top; border-bottom: 1px solid ${BRAND.hairline}; }
  td.k { color: ${BRAND.muted}; width: 42%; }
  td.v { text-align: right; font-weight: 600; word-break: break-word; }
  tr:last-child td { border-bottom: none; }
  .refbox { margin-top: 22px; padding: 14px 16px; border-radius: 12px; background: ${BRAND.surface};
            border: 1px solid ${BRAND.hairline}; text-align: center; }
  .refbox .val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px;
                 font-weight: 700; margin-top: 4px; word-break: break-all; }
  .foot { margin-top: 28px; text-align: center; font-size: 10.5px; line-height: 1.65; color: ${BRAND.muted}; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="head">
      <div class="brand">
        <div class="mark">P</div>
        <div>
          <div class="wordmark">PulsePay</div>
          ${data.accountName ? `<div class="when">${escapeHtml(data.accountName)}</div>` : ""}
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
      <div class="when">${escapeHtml(formatReceiptTimestamp(data.timestamp))}</div>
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
         * A pending transaction's receipt is evidence it was ATTEMPTED. Printing
         * confirmation wording under a pending status is how a receipt becomes a document
         * somebody relies on wrongly — and it gets handed to a landlord or an employer.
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
      Generated by PulsePay on ${escapeHtml(formatReceiptTimestamp(new Date()))}.
      <br />
      Keep the reference above if you need to contact support about this transaction.
    </div>
  </div>
</body>
</html>`;
}

/**
 * Hand the receipt to the browser's print engine, which is how a real PDF is produced.
 *
 * A hidden iframe rather than `window.open`, because a popup is blocked by default in every
 * browser unless it is inside a user gesture and often even then — and a Download button that
 * silently does nothing is the bug this replaces, not an improvement on it.
 *
 * Returns whether printing was started, so the caller can tell the customer if it was not.
 */
export function printReceipt(data: ReceiptDocumentData): boolean {
  if (typeof document === "undefined") return false;

  const frame = document.createElement("iframe");
  // Off-screen rather than display:none — a display:none iframe does not lay out in some
  // browsers, and printing it produces a blank page.
  frame.setAttribute("aria-hidden", "true");
  frame.style.position = "fixed";
  frame.style.right = "0";
  frame.style.bottom = "0";
  frame.style.width = "0";
  frame.style.height = "0";
  frame.style.border = "0";
  frame.style.visibility = "hidden";

  document.body.appendChild(frame);

  const cleanup = () => {
    // Deferred: removing the iframe while the print dialog is still reading it produces a
    // blank sheet in Safari.
    window.setTimeout(() => {
      if (frame.parentNode) frame.parentNode.removeChild(frame);
    }, 1000);
  };

  try {
    const doc = frame.contentWindow?.document;
    if (!doc) {
      cleanup();
      return false;
    }
    doc.open();
    doc.write(buildReceiptHtml(data));
    doc.close();

    /*
     * The document title becomes the suggested PDF filename in Chrome and Safari, which is
     * why it is set to the receipt name rather than left as the host page's title.
     */
    doc.title = receiptFileName(data);

    const win = frame.contentWindow;
    if (!win) {
      cleanup();
      return false;
    }
    win.focus();
    win.print();
    cleanup();
    return true;
  } catch {
    cleanup();
    return false;
  }
}
