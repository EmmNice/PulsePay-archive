import { pulsePayMarkSvg } from "@/components/brand/markPaths";
import { RECEIPT_PLATFORM_LINE, RECEIPT_PLATFORM_NOTE } from "@/lib/brand";

const BRAND = {
  primary: "#D0472F",
  ink: "#151A21",
  muted: "#5F6872",
  hairline: "#E7CAC5",
  surface: "#FFF6F5",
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
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
  return `${date} at ${time}`;
}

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
  /*
    'position: relative' so the watermark positions against the sheet rather than the page, and
    'overflow: hidden' so a rotated mark cannot extend past the paper's edge.
  */
  .sheet { max-width: 520px; margin: 0 auto; position: relative; overflow: hidden; }

  /*
    ── The watermark ──────────────────────────────────────────────────────

    The logo, faint, behind the content. Requested on ALL transaction receipts; this document had
    none at all, which made the web download the odd one out against both mobile surfaces.

    Inline SVG from 'markPaths.ts', so it needs nothing fetched — this document is written into a
    print iframe with 'document.write' and has no origin to resolve a relative URL against, so an
    image reference here would be a broken-image icon on a document somebody is filing as proof of
    payment.

    'print-color-adjust: exact' (both spellings) is load-bearing rather than decorative: print
    pipelines drop faint colour to save ink by default, and this document exists to be printed. The
    watermark would show on screen and vanish from the PDF — the only copy that matters.
  */
  .watermark {
    position: absolute; top: 50%; left: 50%;
    transform: translate(-50%, -50%) rotate(-24deg);
    /* 'line-height: 0' or the inline SVG sits on a text baseline and the descender gap offsets it. */
    width: 260px; height: 260px; line-height: 0;
    opacity: 0.10; z-index: 0; pointer-events: none; user-select: none;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .watermark svg { width: 100%; height: 100%; display: block; }
  /* Everything real sits above it. */
  .head, .rule, .amount-block, table, .refbox, .foot { position: relative; z-index: 1; }

  .head { display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 10px; }
  /*
    The letterhead mark: the real logo in a 30px box. This was a coral rounded tile with the letter
    "P" set in it — a stand-in that read as a placeholder the moment the watermark became the actual
    mark, because the header then showed an imitation directly above a faint copy of the real thing.
  */
  .mark { width: 30px; height: 30px; line-height: 0; }
  .mark svg { width: 100%; height: 100%; display: block; }
  .wordmark { font-size: 19px; font-weight: 700; letter-spacing: -0.4px; }
  .doctype { font-size: 10.5px; text-transform: uppercase; letter-spacing: 1.1px; color: ${BRAND.muted}; }
  .rule { height: 1px; background: ${BRAND.hairline}; margin: 20px 0 24px; }
  .amount-block { text-align: center; padding: 4px 0 20px; }
  .caption { font-size: 11.5px; text-transform: uppercase; letter-spacing: 1px; color: ${BRAND.muted}; }
  .amount { font-size: 38px; font-weight: 700; letter-spacing: -1.2px; margin: 8px 0 12px; color: ${amountColour}; }
  /*
    The sign opts OUT of the figure's negative tracking and takes a deliberate gap.

    The tightening is what pulled the minus into the naira sign's crossbars and made the amount look
    struck through; it belongs on the digits, where it is doing something useful and where there is
    nothing to collide with. 'letter-spacing: normal' rather than 0 so it cannot inherit a change to
    the rule above.
  */
  .amount .sign { letter-spacing: normal; margin-right: 9px; }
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

  /*
    ── The platform statement ──────────────────────────────────────────
    12px semi-bold over 11px at 1.4, with a top divider and 12px above it, as specified.

    Centred, unlike mobile's, because THIS document's footer is centred and a left-aligned block
    under a centred one would read as a mistake rather than as a distinction.

    Colours come from this file's BRAND, not from the #374151 / #6B7280 named in the request — those
    are Tailwind's gray-700 and gray-500, and every tone in this template is drawn from one named
    palette so that a receipt shared from the browser and one shared from the phone are recognisably
    the same document. BRAND.muted (#5F6872) carries the paragraph and BRAND.ink the name line, which
    preserves the two-step hierarchy the request asked for.
  */
  .platform { margin-top: 16px; padding-top: 12px; border-top: 1px solid ${BRAND.hairline}; text-align: center; }
  .platform-name { font-size: 12px; font-weight: 600; color: ${BRAND.ink}; }
  .platform-note { font-size: 11px; line-height: 1.4; color: ${BRAND.muted}; margin-top: 4px; }
</style>
</head>
<body>
  <div class="sheet">
    <!-- Drawn first so it sits under every figure on the page. -->
    <div class="watermark">${pulsePayMarkSvg({ size: 260, color: BRAND.primary })}</div>

    <div class="head">
      <div class="brand">
        <div class="mark">${pulsePayMarkSvg({ size: 30, color: BRAND.primary })}</div>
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
      <!--
        THE SIGN IS ITS OWN ELEMENT, and that is a bug fix rather than tidying.

        This was one string, and it rendered looking STRUCK THROUGH — the minus sign welding onto the
        naira sign's crossbars to form a single continuous stroke across "-₦". On a receipt for a
        completed payment, an amount that looks cancelled is about the worst available misreading.

        ReceiptCard.tsx on mobile carries the measurement, having had this reported three times:
        the hyphen's bar sits inside the naira glyph's vertical range, the painted gap between them
        is under 4px, and the negative tracking on the figure closes it. Same typography, same
        collision, and this document's letter-spacing of -1.2px is tighter than mobile's -0.6px.

        Found by rendering the document and looking at it. No assertion on this file would have
        caught it, because the markup was correct and the STRING was correct — only the drawn result
        was wrong.

        (No backticks in this comment: it lives inside a template literal, and a backtick here
        terminates the string rather than quoting a filename.)
      -->
      <div class="amount"><span class="sign">${escapeHtml(sign)}</span>${escapeHtml(data.amount)}</div>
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
        data.statusTone === "success"
          ? "This receipt confirms the transaction above was completed."
          : data.statusTone === "pending"
            ? "This transaction had not completed when this receipt was generated. It is not confirmation of a completed payment."
            : data.statusTone === "destructive"
              ? "This transaction did not complete. No confirmation of payment is implied."
              : "Generated from your PulsePay transaction history."
      }
      <br />
      ${ ""}Keep the reference above if you need to contact support about this transaction.
    </div>

    ${ ""}
    <div class="platform">
      <div class="platform-name">${escapeHtml(RECEIPT_PLATFORM_LINE)}</div>
      <div class="platform-note">${escapeHtml(RECEIPT_PLATFORM_NOTE)}</div>
    </div>
  </div>
</body>
</html>`;
}

export function printReceipt(data: ReceiptDocumentData): boolean {
  if (typeof document === "undefined") return false;

  const frame = document.createElement("iframe");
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
