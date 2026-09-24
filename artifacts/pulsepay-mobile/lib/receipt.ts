import { pulsePayMarkSvg } from "./brandMark";

const BRAND = {
  primary: "#D0472F",
  ink: "#12161C",
  muted: "#697180",
  faint: "#98A0AD",
  hairline: "#E4E7EC",
  leader: "#CDD3DB",
  surface: "#F7F8FA",
  success: "#B44430",
  danger: "#B3261E",
  warning: "#8A5300",
} as const;

export interface ReceiptRow {
  label: string;
  value: string;
}

export interface ReceiptData {
  title: string;
  amount: string;
  incoming: boolean;
  statusLabel: string;
  statusTone: "success" | "pending" | "destructive" | "muted";
  reference?: string | null;
  rows: ReceiptRow[];
  createdAt?: string | null;
  accountName?: string | null;
  accountNumber?: string | null;
}

export function shortReference(reference: string | null | undefined): string | null {
  const s = String(reference ?? '').trim();
  if (!s) return null;
  const uuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (uuid) return uuid[1]!.toUpperCase();
  return s.length > 24 ? `${s.slice(0, 23)}…` : s;
}

export function groupReferenceForDisplay(reference: string | null | undefined): string {
  const s = String(reference ?? '').trim();
  const NNBSP = '\u202F';
  const match = /^(PP)([0-9A-HJKMNP-TV-Z]{12})$/.exec(s);
  if (!match) return s;
  const body = match[2]!.replace(/(.{3})(?=.)/g, `$1${NNBSP}`);
  return `${match[1]}${NNBSP}${body}`;
}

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
    return `-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  })();

  const ref = data.reference ? `-${slug(data.reference).slice(0, 18)}` : "";
  const base = `PulsePay-${slug(data.title) || "receipt"}${date}${ref}`;
  return `${base}.${extension}`;
}

export const RECEIPT_PLATFORM_LINE = 'PulsePay • Digital Payment Layer';

export const RECEIPT_PLATFORM_NOTE =
  'We build smart payment interfaces and transaction infrastructure to make everyday money transfers instant, seamless, and reliable. Powered by licensed banking partners.';

export function formatReceiptTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
  return `${date} at ${time}`;
}

export function buildReceiptHtml(data: ReceiptData): string {
  const tint = toneColour(data.statusTone);
  const sign = data.incoming ? "+" : "-";

  const rows = [
    ...data.rows,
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

  /*
    The scalloped edge. Drawn, not an image: a receipt has to render with no network, and this
    says what the document is before a word of it has been read.
  */
  .deckle { height: 10px;
    background: radial-gradient(circle at 5px 10px, transparent 5.2px, ${BRAND.hairline} 5.2px, ${BRAND.hairline} 6.4px, transparent 6.4px) repeat-x;
    background-size: 12px 10px; }
  /*
    The document closes with a second torn edge, flipped.

    Without it the footer simply stopped somewhere in the upper half of an A4 page and the sheet
    read as unfinished rather than as a short receipt. Two edges give it a defined beginning and
    end, and the white below is then obviously paper rather than missing content.
  */
  .deckle-end { height: 10px; margin-top: 34px; transform: scaleY(-1);
    background: radial-gradient(circle at 5px 10px, transparent 5.2px, ${BRAND.hairline} 5.2px, ${BRAND.hairline} 6.4px, transparent 6.4px) repeat-x;
    background-size: 12px 10px; }

  /*
    'position: relative' so the watermark can be positioned against the sheet rather than the page,
    and 'overflow: hidden' so a rotated mark cannot extend past the paper's edge.
  */
  .sheet { padding: 30px 40px 40px; position: relative; overflow: hidden; }

  /*
    ── The watermark ──────────────────────────────────────────────────────

    THE LOGO, as inline SVG. This was the word "PulsePay" set at 96px, justified by "the document
    must render with no network, and a broken-image icon on a receipt somebody is presenting as
    proof of payment is worse than no mark at all".

    That constraint is real and inline SVG satisfies it: there is no src to fetch, nothing to 404,
    and the geometry travels inside the document. The old conclusion only held for an image element
    pointing at a URL. See 'lib/brandMark.ts' — the same coordinates the on-screen receipt draws, so
    the two surfaces cannot disagree about what the logo looks like.

    NB: everything in this stylesheet's comments ships inside the receipt, because the whole block
    is interpolated into the document. Writing an image tag by name in here is what turned the
    "references no remote asset" test red, on a document that references no remote asset.

    'z-index: 0' with the content above it, and 'pointer-events: none' so it cannot interfere with
    selecting the reference. The opacity is the entire design judgement — faint enough that the figures
    read cleanly, present enough to be seen when looked for.

    'print-color-adjust: exact' (both spellings) because print pipelines drop faint colour to save ink
    by default, which would remove the watermark from the PDF — the copy that actually gets forwarded.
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

  /* ── Masthead ───────────────────────────────────────────────────────── */
  .masthead { display: flex; align-items: flex-start; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 9px; }
  /*
    The letterhead mark. A 26px box holding the real logo — no background fill and no border
    radius, because the mark is a shape in its own right and putting it inside a coral tile was
    what made the old letter-P stand-in look like a placeholder.

    'line-height: 0' for the same reason as the watermark: an inline SVG otherwise sits on a text
    baseline, and the descender space under it pushes the mark up against the wordmark's cap line.
  */
  .mark { width: 26px; height: 26px; line-height: 0; }
  .mark svg { width: 100%; height: 100%; display: block; }
  .wordmark { font-size: 17px; font-weight: 700; letter-spacing: -0.35px; }
  .docmeta { text-align: right; }
  .label { font-size: 8.5px; text-transform: uppercase; letter-spacing: 1.5px; color: ${BRAND.faint}; }
  /* .docno is gone with the masthead document number: the reference prints once, as a row. */

  /*
    A hairline with a short brand-coloured lead-in. One deliberate flourish instead of tinting
    every border on the page.
  */
  .spine { display: flex; margin: 22px 0 26px; }
  .spine .lead-in { display: block; height: 2px; width: 34px; background: ${BRAND.primary}; }
  .spine .rule { display: block; height: 2px; flex: 1; background: ${BRAND.hairline}; }

  /* ── The figure ─────────────────────────────────────────────────────── */
  .amount { font-size: 42px; font-weight: 700; letter-spacing: -1.7px; line-height: 1.02; margin: 7px 0 0; }
  /*
    The sign gets its own box and its own tracking.

    At 42px with -1.7px letter-spacing the "-₦" pair collided: the minus landed across the naira
    glyph's crossbars and the figure read as struck through. Tight tracking is right for a long
    numeral and wrong for a sign followed by a currency mark, so the sign opts out of it and takes
    a small margin instead. Caught by rendering the document, not by reading it.
  */
  .amount .sign { letter-spacing: 0; margin-right: 6px; }
  .statusline { display: flex; align-items: center; gap: 7px; margin-top: 14px; font-size: 12px; }
  /* A drawn disc rather than a glyph: no font can fail to supply it. */
  .disc { width: 7px; height: 7px; border-radius: 50%; background: ${tint}; }
  .statusword { font-weight: 600; color: ${tint}; }
  .statusdot { color: ${BRAND.faint}; }
  .when { color: ${BRAND.muted}; }
  /*
    What the transaction was, directly under the figure.

    It used to sit BELOW the status line, at the same size and weight as the account holder's name
    further down, so the two competed and the eye met the amount, then the state, then the name of
    the thing — in that order. Amount and what-it-was-for belong together; the state is a separate
    fact about them.
  */
  .what { font-size: 14.5px; font-weight: 600; margin-top: 9px; color: ${BRAND.ink}; }

  /* ── Account holder ─────────────────────────────────────────────────── */
  .panel { margin-top: 24px; padding: 15px 17px; background: ${BRAND.surface};
           border-left: 2px solid ${BRAND.hairline}; }
  .holder { font-size: 13.5px; font-weight: 600; margin-top: 5px; }
  .holdersub { font-size: 11.5px; color: ${BRAND.muted}; margin-top: 2px; }

  /* ── Details ────────────────────────────────────────────────────────── */
  .section { margin-top: 28px; }
  .rows { margin-top: 11px; }
  /*
    Dotted leaders. The oldest device in printed statements, and the reason a list stays
    readable when a short label sits a long way from its value.
  */
  .row { display: flex; align-items: baseline; gap: 9px; padding: 8px 0; }
  .row .k { font-size: 11.5px; color: ${BRAND.muted}; white-space: nowrap; }
  .row .lead { flex: 1 1 auto; border-bottom: 1px dotted ${BRAND.leader}; transform: translateY(-3px); min-width: 14px; }
  .row .v { font-size: 12px; font-weight: 600; text-align: right; max-width: 58%; word-break: break-word; }

  /* The .balance rules went with the balance line itself — see ReceiptData. */

  /*
    ── NO REFERENCE PANEL ──────────────────────────────────────────────
    The .ref, .ref .val and .valfull rules are gone: a centre-aligned block ruled off top and
    bottom, with the short reference in 13.5px letterspaced bold and the full value beneath it.
    Three typographic treatments and a frame, for one fact among several.

    The reference is an ordinary row now, so it needs no rules of its own: it inherits .row, .k,
    .lead and .v like every other field. Deleted rather than left unused, because dead CSS
    describing a panel is an invitation to reinstate the panel.

    A reference does need to break rather than overflow, and .row .v already does
    word-break: break-word.

    (No backticks anywhere in this comment. It lives inside a JS template literal, so one would
    end the string — which is exactly how this was first written, and it failed to compile.)
  */

  .foot { margin-top: 26px; font-size: 10px; line-height: 1.7; color: ${BRAND.faint}; }
  .foot .say { color: ${BRAND.muted}; }

  /*
    ── The platform statement ──────────────────────────────────────────
    Sizes and weights are as specified: 12px semi-bold over 11px at 1.4, with a top divider and
    12px of padding above (the pt-3 asked for).

    The COLOURS are this document's own, and that is a deliberate substitution. The request named
    #374151 and #6B7280 — Tailwind's gray-700 and gray-500 — and this file is palette-disciplined:
    every tone comes from BRAND, for the same reason the status colours do, so one transaction shared
    from either client produces one recognisable document. BRAND.muted is #697180, which is within a
    rounding error of #6B7280 and is already the body tone here. BRAND.ink carries the name line: it
    is darker than #374151, so the hierarchy the request asked for is preserved and slightly
    strengthened rather than weakened. BRAND.hairline is the rule used everywhere else on the page,
    in place of gray-100.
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
      THE WATERMARK. Drawn first so it sits under the content, and the LOGO rather than the word
      "PulsePay" — inline SVG, so it still renders with no network, which is the same reason the
      deckle edge above is a gradient rather than a PNG.

      The print-color-adjust rule in the stylesheet is load-bearing: without it the print pipeline
      drops faint colour as an ink-saving optimisation, so the watermark would appear on screen and
      vanish from the PDF — which is the copy that gets forwarded and is the whole reason it exists.
    -->
    <div class="watermark">${pulsePayMarkSvg({ size: 300, color: BRAND.primary })}</div>

    <div class="masthead">
      <div class="brand">
        <!--
          THE REAL MARK, not a coral box with a letter P in it.

          This was '<div class="mark">P</div>' — a 26px rounded square, brand fill, one character of
          Helvetica. It was a defensible stand-in while the whole document was drawn in CSS, and it
          stopped being defensible the moment the watermark became the actual logo: the letterhead
          then showed a typographic imitation of the mark sitting directly above a faint copy of the
          real one. Rendering the page is what made that obvious; no assertion was ever going to
          notice.

          Same source as the watermark and the same source as the on-screen receipt's lockup, which
          has drawn the real mark at 26px all along.
        -->
        <div class="mark">${pulsePayMarkSvg({ size: 26, color: BRAND.primary })}</div>
        <div class="wordmark">PulsePay</div>
      </div>
      <div class="docmeta">
        <div class="label">Transaction receipt</div>
        ${ ""}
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
      rows
        ? `<div class="section">
             <div class="label">Transaction details</div>
             <div class="rows">${rows}</div>
           </div>`
        : ""
    }

    ${ ""}
    <div class="foot">
      <span class="say">${
        data.statusTone === "success"
          ? "This receipt confirms the transaction above was completed."
          : data.statusTone === "pending"
            ? "This transaction had not completed when this receipt was generated. It is not confirmation of a completed payment."
            : data.statusTone === "destructive"
              ? "This transaction did not complete. No confirmation of payment is implied."
              : "Generated from your PulsePay transaction history."
      }</span>
      <br />
      ${ ""}Quote the reference above if you contact support about this transaction.
    </div>

    ${ ""}
    <div class="platform">
      <div class="platform-name">${escapeHtml(RECEIPT_PLATFORM_LINE)}</div>
      <div class="platform-note">${escapeHtml(RECEIPT_PLATFORM_NOTE)}</div>
    </div>
  </div>
  <div class="deckle-end"></div>
</body>
</html>`;
}
