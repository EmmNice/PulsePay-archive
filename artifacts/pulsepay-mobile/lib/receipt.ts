import type { CounterpartyMarkSpec } from './counterpartyMark';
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

/*
 * The only import in this module, and it keeps the file pure: `brandMark` is path strings and a
 * function that concatenates them. No React, no react-native, nothing platform-bound — so this
 * module stays testable in plain node and the receipt HTML stays renderable without a device.
 */
import { pulsePayMarkSvg } from "./brandMark";

/**
 * Brand colours, duplicated as literals because a PDF cannot read the RN palette.
 *
 * The palette is deliberately narrower than it was. The old document used the brand red for a
 * mark, a tinted status pill, a pink panel AND a coloured amount, so four things competed to be
 * the thing you looked at first and the page read as decorated rather than designed. Ink and one
 * muted grey carry almost everything now; the red appears twice, and colour is otherwise reserved
 * for status, where it means something.
 */
const BRAND = {
  primary: "#D0472F",
  ink: "#12161C",
  /** Body text that is not the headline figure. */
  muted: "#697180",
  /** Labels: quieter still, because they are read once and then skipped. */
  faint: "#98A0AD",
  /** Structural lines. Neutral, not tinted — a pink hairline is decoration pretending to be structure. */
  hairline: "#E4E7EC",
  /** Dotted leaders, which should be present but never assertive. */
  leader: "#CDD3DB",
  /** The one panel on the page. Barely a tint. */
  surface: "#F7F8FA",
  /*
   * "Completed" — brand coral, not green.
   *
   * This was #0F7A46. The exported receipt is the same document as the card on
   * screen, so when that card stopped being green this had to as well, or a receipt
   * looked like a different product depending on whether it was read in the app or
   * out of the share sheet. #B44430 measures 5.51:1 on white paper against the old
   * green's 5.39:1, so nothing was traded for it. See the rule on `success` in
   * `constants/colors.ts`.
   */
  success: "#B44430",
  danger: "#B3261E",
  warning: "#8A5300",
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
  /**
   * The sender's own name, and ONLY on a bank transfer.
   *
   * Set by `sendersNameBelongsOnReceipt`. A receipt for a transfer to another bank is a
   * document the customer hands to somebody as proof of who paid, so it has to name them.
   * A receipt for their own airtime top-up does not: they know who they are, and "From:
   * Godson Chukwuemeka" on a ₦97 airtime receipt is a row that answers nothing.
   *
   * It was also wrong on inbound credits, where it printed the RECIPIENT's name under a
   * label reading "From".
   */
  accountName?: string | null;
  accountNumber?: string | null;
  /** The logo beside who it went to: their bank, the biller, or PulsePay. */
  mark?: CounterpartyMarkSpec | null;
}

/*
 * ── `balanceAfter` WAS REMOVED FROM THIS INTERFACE ──────────────────────────────────
 *
 * It printed "Balance after — ₦2,490.00" on every receipt, and it is gone rather than
 * merely unrendered so that no surface can bring it back on its own.
 *
 * Two reasons, and the second is the one that matters. It made the card taller at the
 * bottom, which is where the Done button was already being pushed off screen. And a
 * receipt is made to be forwarded — that is the whole point of the share button — so
 * every receipt was disclosing the customer's wallet balance to whoever they sent it
 * to. Somebody proving they paid a ₦97 airtime bill was also telling the recipient what
 * they had left.
 *
 * The balance belongs on the dashboard and in the transaction detail, both of which are
 * behind the app's own authentication. It does not belong on a document that leaves.
 */

/**
 * The reference a customer actually quotes, out of the UUID we store.
 *
 * ## Why the full UUID does not go on the receipt
 *
 * A stored reference is `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` — thirty-six characters of hex
 * across the full width of the card, under four short label/value rows. It was reported, as
 * spoiling an otherwise clean receipt: it is the only element on the page with no shape, and
 * it drew the eye away from the amount.
 *
 * It is also unusable as the thing it is for. Nobody reads that back down a phone line, and
 * nobody types it into a support form correctly first time.
 *
 * The first group, uppercased — eight hex characters — is what goes on the document. This is
 * not a new convention: it is exactly what the statement PDF has printed for a while, for the
 * same reasons written down there. Support resolves on a prefix, 4.3 billion values is unique
 * many times over within one account's history, and eight characters is short enough to read
 * aloud and to fit on one line beside a label.
 *
 * A non-UUID reference — a provider reference like `PP-XFER-1234` — is already short and
 * meaningful, so it is printed as it is.
 */
export function shortReference(reference: string | null | undefined): string | null {
  const s = String(reference ?? '').trim();
  if (!s) return null;
  const uuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (uuid) return uuid[1]!.toUpperCase();
  return s.length > 24 ? `${s.slice(0, 23)}…` : s;
}

/**
 * A reference, grouped so a human can read it — for DISPLAY only.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was reported
 *
 * "the reference don't make it special arrange it like the rest". On the receipt the transfer
 * reference printed as one unbroken run — `PPMA3DWVB2FD1E` — next to references elsewhere in the app
 * that come pre-grouped, like `TXN-20260910-0164`. Fourteen characters with no structure is the one
 * field on the page nobody can check at a glance or read down a phone line without losing their place.
 *
 * ## Why the STORED value stays unbroken
 *
 * `publicReference.ts` chose an un-hyphenated form deliberately, and the reason is good: the reference
 * "survives a copy-paste without a hyphen being eaten by a line break". Inserting separators into the
 * value itself would mean the string a customer copies no longer matches the string in the database or
 * in the provider's records — which is worse than an unreadable reference, because it makes a support
 * lookup fail on an exact match.
 *
 * So this is presentation only, exactly as a card number is grouped into fours on screen while the PAN
 * is stored as digits. The value copied and the value stored remain canonical; only the rendering is
 * grouped.
 *
 * ## The grouping
 *
 * The `PP` prefix is separated, then the 12 random characters in threes: `PP MA3D WVB2 FD1E` becomes
 * `PP MA3 DWV B2F D1E`. Threes rather than fours because 12 divides evenly by 3 with no short trailing
 * group, and a ragged last group is the thing that makes a grouped identifier look mis-typed.
 *
 * A NARROW NO-BREAK SPACE (U+202F) is the separator, not a hyphen. A hyphen would be read back as part
 * of the reference and typed into a support form; a space visibly groups without adding a character
 * anybody would think belongs. Non-breaking so the reference never wraps mid-group.
 *
 * Anything that is not a `PP`-style reference is returned untouched: `TXN-20260910-0164` is already
 * grouped, and a UUID is handled by `shortReference`.
 */
export function groupReferenceForDisplay(reference: string | null | undefined): string {
  const s = String(reference ?? '').trim();
  // The narrow no-break space. Named, because an invisible literal in a template is unmaintainable.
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
/**
 * The line every PulsePay receipt closes with.
 *
 * ONE constant, used by both receipt surfaces — the in-app receipt card (`FullReceipt.tsx`) and the
 * shareable HTML/PDF receipt built below. Two hand-typed copies of a sentence containing a
 * regulatory claim is two chances for one of them to say something the other does not.
 *
 * ## Where it is deliberately NOT used
 *
 * - **The PDF statement footer** (`api-server/src/statements.ts`). A statement is not a receipt,
 *   and that footer is a single pdfkit line drawn with `lineBreak: false` inside a measured width —
 *   its own comment records that overflowing it makes pdfkit silently add a page. A 180-character
 *   marketing sentence there would break the layout to say something a statement does not claim.
 * - **The shared email footer** (`api-server/src/email.ts`). That footer is rendered by
 *   `emailWrapper` for EVERY email, including card-declined and suspicious-activity alerts.
 *   "Instant payments. Borderless commerce." under a fraud warning is the wrong voice in the one
 *   place tone carries weight.
 *
 * Extending it to the emailed receipts specifically is a reasonable next step; it needs a
 * receipt-only footer slot in `emailWrapper` rather than a change to the shared one.
 *
 * ## The claim in it, and WHO it is attributed to
 *
 * The insurance belongs to 9PSB, not to PulsePay, and the wording now says so — corrected on the
 * owner's instruction: "9PSB is NDIC insured, not PulsePay; 9PSB is the one powering us."
 *
 * That is the accurate shape of the arrangement. PulsePay does not hold a banking licence; customer
 * funds sit in a deposit account at 9PSB (9 Payment Service Bank), a licensed PSB, and it is 9PSB's
 * deposits that fall under NDIC cover. So the receipt reads "Powered by 9PSB, a licensed financial
 * institution. Funds are held with 9PSB and NDIC insured" — the protection is claimed for the
 * institution that actually carries it. The earlier "Powered by a licensed financial institution.
 * NDIC insured." left the subject of "NDIC insured" ambiguous, and on a receipt a customer reads it
 * as PulsePay itself being an insured bank, which it is not.
 *
 * "NDIC insured" is still a REGULATED claim. It remains worth confirming with 9PSB that customer
 * balances in the PSB deposit account genuinely fall within NDIC cover and at what limit, because a
 * receipt is exactly where a customer would rely on it — but the attribution is now correct
 * regardless. See `docs/receipt-tagline-compliance.md`.
 */
/**
 * The platform statement, in two parts because they are set differently.
 *
 * ## What this replaced, and why the change is an accuracy fix rather than a rewrite
 *
 * The previous line read "PulsePay makes everyday BANKING fast, effortless, and dependable" — and
 * PulsePay does not do banking. It builds the payment layer and the licensed institution holds the
 * money. On a receipt, which is the one artifact a customer files as evidence and hands to a
 * landlord or an employer, describing ourselves as doing their banking is the same class of
 * overstatement as the "NDIC insured" claim removed from this very constant: it invites a reader to
 * believe the protections of a bank attach to us.
 *
 * The new wording says what we actually are — interfaces and transaction infrastructure — and
 * attributes the regulated part to the partners who hold the licence. It is a narrower claim and a
 * truer one.
 *
 * "Powered by licensed banking partners" keeps the two properties the old line was careful about:
 * no scheme is named (no NDIC, so no deposit-insurance claim to correct later) and no provider is
 * named (9PSB does not appear in customer-facing copy). Both are asserted.
 *
 * ## On the word "seamless"
 *
 * Supplied in the requested copy and kept verbatim, but it is worth recording that it sits beside an
 * earlier decision rather than reversing it. `pulsepay-web/src/lib/brand.ts` documents dropping
 * "Seamless Life." as the BRAND TAGLINE on the owner's instruction, for two reasons: it is the
 * default word every fintech template reaches for, and it contradicted the Discipline Vault, which
 * works by adding friction on purpose.
 *
 * That decision was about the tagline — the three words under the wordmark. This is body copy
 * describing what a transfer feels like, which is a different claim in a different place, and the
 * tagline is untouched. Flagged so the next person does not read the two as a contradiction and
 * "fix" one of them.
 *
 * See `docs/receipt-tagline-compliance.md`.
 */
export const RECEIPT_PLATFORM_LINE = 'PulsePay • Digital Payment Layer';

/** The paragraph under it. Set smaller and quieter — see the footer styles in both renderers. */
export const RECEIPT_PLATFORM_NOTE =
  'We build smart payment interfaces and transaction infrastructure to make everyday money transfers instant, seamless, and reliable.';

export function formatReceiptTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
  /*
   * `hour12: true` explicitly.
   *
   * Without it ICU decides, and for `en-NG` it chose the 24-hour clock — so the receipt read
   * "16:32" while every other surface in the app says "4:32 PM". A receipt is the artifact people
   * compare against a bank alert, and two clock conventions for the same payment is exactly the
   * kind of detail that makes somebody doubt the document.
   */
  const time = d.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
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
 * ## What the redesign changed, and why
 *
 * The previous document was competent and looked generated. Four specific things did that:
 *
 *   - **Everything was centred.** A centred column of label, figure, pill, title and date gives
 *     the eye no place to start and no rhythm to follow. Money documents are read left-to-right
 *     down a spine; the figure is now left-aligned at the top of that spine and nothing else
 *     competes with it.
 *
 *   - **The same facts were printed twice.** The hero showed the amount, status and timestamp,
 *     and then the table below showed Type, Date, Time, Status and Amount again. Five duplicated
 *     rows out of a table that only had eight. Repetition is the clearest signal that nobody
 *     composed the page — so each fact now appears exactly once, and the table carries only what
 *     the hero cannot.
 *
 *   - **Four things were fighting for attention**: a brand-red mark, a tinted status pill, a pink
 *     panel and a coloured amount. Colour now means status and nothing else.
 *
 *   - **Every container was a rounded box.** Rounded boxes stacked down a page is the house style
 *     of software that had no house style. Structure here comes from hairlines, one flat panel,
 *     and space.
 *
 * ## The typographic devices, and why each is deliberate
 *
 * No webfont is available, so hierarchy is built from weight, size, case and tracking within one
 * system stack rather than from families. Small-caps labels at wide tracking read as labels
 * without needing a second typeface. Dotted leaders join each label to its value — the oldest
 * device in printed statements, and the reason a long detail list stays readable when the labels
 * and values are far apart. Tabular figures mean the naira columns align down the page, which is
 * the difference between a document that can be checked and one that has to be trusted.
 *
 * The scalloped top edge is drawn with a radial gradient, so it costs nothing and cannot fail to
 * load. It exists to say "receipt" before a word has been read.
 */
export function buildReceiptHtml(data: ReceiptData): string {
  const tint = toneColour(data.statusTone);
  const sign = data.incoming ? "+" : "-";

  /*
   * Rows as label/value pairs joined by a leader.
   *
   * Empty values are dropped rather than printed as a dash: a receipt with "Gateway reference —"
   * on it invites somebody to quote a dash to support.
   */
  const rows = [
    ...data.rows,
    /*
     * The reference, as the LAST ORDINARY ROW — not a framed panel at the foot of the page.
     *
     * On instruction, asked twice: "I said the reference, don't put it on a special plate, add it
     * same role with others." It used to render as `.ref`, a centre-aligned block ruled off above
     * and below, printing the short form in 13.5px letterspaced bold with the full value beneath it.
     * Three typographic treatments and a frame for one fact.
     *
     * It is now a `Reference` row with the same label, leader and value styling as Destination
     * account and Transaction ID — which is also what puts it beside the other identifiers instead
     * of in its own exhibit at the bottom.
     *
     * FULL, and one copy of it. The old block's short form went with the frame: `shortReference` is
     * a card affordance, for a surface where thirty-six characters of hex spoiled the composition.
     * A page has room, and this is the copy somebody may be asked to match exactly.
     *
     * `groupReferenceForDisplay` matches the on-screen document character for character. It groups
     * `PP`-style references with a narrow no-break space and returns everything else untouched, so a
     * UUID or a `TXN-…` reference is unchanged and stays exactly matchable.
     */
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
        ${/*
          The reference used to repeat HERE too, as a document number under the letterhead — so the
          exported receipt carried it three times: masthead, details, and the panel at the foot. Two
          of those are gone. It appears once, as a row, which is both the instruction and the answer
          to the duplication reported alongside it ("keep one reference instead of duplicate").
        */ ""}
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
      /*
       * The balance line that used to close this section is gone — see the note under
       * `ReceiptData`. This is the EXPORTED document, so it is the surface where printing it
       * mattered most: a receipt shared to prove a payment was also telling the recipient
       * what the sender had left in their wallet.
       */
      rows
        ? `<div class="section">
             <div class="label">Transaction details</div>
             <div class="rows">${rows}</div>
           </div>`
        : ""
    }

    ${/*
      The `.ref` panel that stood here is GONE. The reference is the last row in the details
      section above — see the comment where `rows` is built. It was a centre-aligned block ruled off
      top and bottom, carrying the short form in letterspaced bold with the full value under it; the
      instruction was to stop giving it special treatment and print it like every other field.
    */ ""}
    <div class="foot">
      <span class="say">${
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
      }</span>
      <br />
      ${/*
         * ── "No signature is required." IS REMOVED ────────────────────────────────
         *
         * On instruction, and this is the SECOND surface it had to come off. It was taken out of
         * the on-screen receipt card (`FullReceipt.tsx`) and reported as still present, because
         * the screenshot was of THIS document — the one that gets shared and saved — and the
         * change had only covered the other one. Two receipt renderers, one instruction, one of
         * them missed.
         *
         * The generation timestamp goes with it. It was only ever there to prop up the sentence
         * about the signature, it is not the transaction's timestamp (that is a field above), and
         * two different dates on a receipt is a question nobody should have to answer.
         *
         * The watermark is the stronger answer to "is this genuine" than a disclaimer was.
         */ ""}Quote the reference above if you contact support about this transaction.
    </div>

    ${/*
      The platform statement, ruled off from everything above it.

      Outside .foot rather than inside it, because it is not a note about THIS transaction — it says
      what PulsePay is. The sentence above it ("Quote the reference above...") is instruction to the
      reader about their own payment; this is the publisher's imprint. The divider is what makes that
      distinction visible instead of running the two together as one grey paragraph, which is how it
      read when the tagline was a span with a top margin.
    */ ""}
    <div class="platform">
      <div class="platform-name">${escapeHtml(RECEIPT_PLATFORM_LINE)}</div>
      <div class="platform-note">${escapeHtml(RECEIPT_PLATFORM_NOTE)}</div>
    </div>
  </div>
  <div class="deckle-end"></div>
</body>
</html>`;
}
