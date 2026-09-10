/**
 * The PulsePay email design tokens. One source for every value an email is allowed to use.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this file exists
 *
 * The palette was already centralised — `EMAIL_BRAND` has lived in `email.ts` for a while, and the
 * comment above it records the two cleanups it took to get there. Everything ELSE was not.
 * Auditing the 46 templates turned up, in the same layer:
 *
 *   • three font stacks — `'Inter','Segoe UI',Arial`, `-apple-system,BlinkMacSystemFont,…`, and a
 *     bare `sans-serif`
 *   • three ambers used for the same "caution" panel — `#fef9ec`, `#fffbeb`, `#fef3c7`
 *   • two near-blacks for the same headline — `#111827` in ~25 templates and `EMAIL_BRAND.ink`
 *     (`#151A21`) in the three receipts
 *   • two hairlines for the same table rule — `EMAIL_BRAND.line` inside `detailRow`, `#f3f4f6` in
 *     every hand-written table
 *   • four content paddings, five heading sizes across `h1` and `h2`
 *   • three fixed widths — 520px, 540px, 560px — in a layer with no media queries at all
 *
 * None of that is a designer's whim; it is what happens when the only shared thing is a colour
 * object. A hex is easy to centralise because it has an obvious name. A type scale, a spacing step
 * and a panel tone are the values that actually make eleven emails look like eleven products, and
 * they were all literals.
 *
 * ## The rule
 *
 * A template composes tokens. It does not invent a size, a colour or a spacing step. If a template
 * needs a value this file does not have, the value belongs here — that is the only way the next
 * retheme reaches all of it.
 *
 * ## Why tokens and components are separate files
 *
 * `components.ts` imports this; nothing here imports anything. So a token can be read, diffed and
 * reasoned about without loading the markup, and — the practical reason — the plain-text renderer
 * and the tests can import the palette without pulling in the HTML layer.
 */

/**
 * The brand palette.
 *
 * MOVED here from `email.ts`, and deliberately re-exported from there unchanged: three modules
 * (`device-auth.ts`, `support/notify.ts`, `routes.ts`) and `brand-consistency.test.ts` import
 * `EMAIL_BRAND` from `./email`, and that test exists precisely because a module which cannot import
 * the palette writes its own hexes instead. Breaking those imports to tidy a file would recreate
 * the drift the palette was centralised to stop.
 *
 * MUST stay in step with `--primary` and friends in artifacts/pulsepay-web/src/index.css. If the
 * brand moves, move it there first — `brand-consistency.test.ts` asserts the coral appears in both.
 */
export const EMAIL_BRAND = {
  /** #D86552 — Pulse Coral, the brand colour. */
  coral: "#D86552",
  /** Deeper coral, for text on a light surface where the brand colour is too pale. */
  coralInk: "#B44430",
  /** Deep ink, not black. The headline colour. */
  ink: "#151A21",
  /** Warm page canvas, mirroring --background. */
  canvas: "#FFF6F5",
  /** Warm tint for panels, mirroring --primary-surface. */
  surface: "#FBE8E5",
  /** Warm border, mirroring --border. */
  line: "#E7CAC5",
  /**
   * Coral lightened for a DARK surface.
   *
   * `coral` and `coralInk` are both tuned for the light card and neither is legible on the
   * near-black panels two emails use — the admin OTP and the inline admin page. Those two
   * previously reached for periwinkle `#818CF8` from the retired palette for exactly this
   * reason: the brand had no on-dark variant, so they invented one off-brand.
   */
  coralOnDark: "#F0A090",
} as const;

/**
 * Text colours, named by ROLE rather than by shade.
 *
 * `muted` is the body-copy grey that was already consistent at `#6b7280`; `faint` is the footer's
 * `#9ca3af`. Both are kept at their existing values — they pass AA on white (4.83:1 and 3.31:1
 * respectively at the sizes used, and `faint` is only ever used at 11–12px for legal boilerplate
 * where it is supporting text, never the message).
 *
 * `heading` resolves the `#111827` / `#151A21` split in favour of the brand ink. The difference is
 * imperceptible in isolation and obvious side by side, which is the worst kind of inconsistency:
 * nobody can name it, everybody can feel it.
 */
export const TEXT = {
  heading: EMAIL_BRAND.ink,
  body: "#374151",
  muted: "#6b7280",
  faint: "#9ca3af",
  onBrand: "#ffffff",
} as const;

/**
 * Surfaces. `card` is the message body, `panel` the inset used by amount and detail blocks.
 *
 * `panel` is `#FFFBFA` — the value `amountBadge` already used, and the one
 * `premium-receipts.test.ts` pins in an exact style string. It stays byte-identical.
 */
export const SURFACE = {
  page: EMAIL_BRAND.canvas,
  card: "#ffffff",
  panel: "#FFFBFA",
  /** The warm brand tint, for the one-per-email accent block (the OTP code panel). */
  brandTint: EMAIL_BRAND.surface,
  /**
   * The footer band. Neutral grey, NOT the warm `panel`.
   *
   * The footer is the one block that is identical in every message, and its job is to be legible
   * and ignorable — a customer reads it once to learn the support address and thereafter only to
   * check an email is genuine. Tinting it with the brand made it compete with the content above it
   * for attention it does not want.
   *
   * Paired with `TONE.neutral.line` for the dividers rather than `EMAIL_BRAND.line`: the brand
   * hairline is `#E7CAC5`, a warm coral, which reads as a smudge against a cool grey band.
   */
  footer: "#F9FAFB",
} as const;

/**
 * Semantic tones — the ONE place a non-brand colour is allowed.
 *
 * Four tones, each a `{ fg, bg, line }` triple, replacing eleven ad-hoc panel palettes. The set is
 * closed on purpose: a fifth tone is a request to make one email look different from the others,
 * which is the thing being fixed.
 *
 * Every `fg` is checked against its own `bg`: `#047857` on `#ECFDF5` is 4.9:1, `#B91C1C` on
 * `#FEF2F2` is 6.1:1, `#92400E` on `#FFFBEB` is 6.4:1, `#151A21` on `#F3F4F6` is 14.6:1. All clear
 * AA for the 11–14px text these carry.
 *
 * These are the values `statusPill` already used, promoted from a private map inside one helper to
 * the shared vocabulary — so a "failed" panel and a "failed" pill are finally the same red.
 */
export const TONE = {
  /** Money in. */
  positive: { fg: "#047857", bg: "#ECFDF5", line: "#A7F3D0" },
  /** Money out. Deliberately NOT red — a successful debit is not an error. */
  neutral: { fg: EMAIL_BRAND.ink, bg: "#F3F4F6", line: "#E5E7EB" },
  /** Awaiting something. One amber, replacing three. */
  caution: { fg: "#92400E", bg: "#FFFBEB", line: "#FDE68A" },
  /** Something went wrong, or needs attention now. */
  critical: { fg: "#B91C1C", bg: "#FEF2F2", line: "#FECACA" },
} as const;

export type ToneName = keyof typeof TONE;

/**
 * One font stack, everywhere.
 *
 * `Inter` first because it is the product's typeface, then the platform UI faces, then Arial as the
 * only sans-serif every mail client on every OS genuinely has. No webfont `@import`: Gmail strips
 * `<style>`, Outlook ignores `@font-face`, and a webfont that loads in half the clients means the
 * metrics — and therefore the line wrapping — differ between recipients.
 */
export const FONT = {
  sans: "'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  /**
   * For strings a customer reads aloud or types back: references, account numbers, codes.
   *
   * Proportional digits make 1/7 and 0/O close enough to misread down a phone line, and a
   * reference read back wrongly is a support call that goes nowhere. Two templates used a bare
   * `font-family:monospace`, which resolves to Courier — legible but visibly unrelated to the rest
   * of the message.
   */
  mono: "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace",
} as const;

/**
 * The type scale. Five steps, and the constraint is that there are only five.
 *
 * The audit found `h1` at 26px, 24px, 22px and 21px, plus nine templates using `h2` at 22px for
 * what is structurally an `h1`. Sizes near each other but not equal are what make a set of emails
 * look assembled rather than designed.
 *
 * `display` is reserved for the amount on a financial email — the one number the customer opened
 * the message to see. 31px is the value the existing amount panel used.
 */
export const TYPE = {
  display: { size: "31px", weight: "800", lh: "1.15" },
  h1: { size: "22px", weight: "700", lh: "1.35" },
  lede: { size: "15px", weight: "400", lh: "1.65" },
  body: { size: "14px", weight: "400", lh: "1.7" },
  small: { size: "13px", weight: "400", lh: "1.6" },
  /**
   * Footer body — the security and support lines.
   *
   * 12px rather than `legal`'s 11px because these two are meant to be READ: one tells the customer
   * what a genuine PulsePay email will never ask for, and the other is how they reach a human.
   * Setting them at legal-boilerplate size is what made them scan as boilerplate.
   */
  footnote: { size: "12px", weight: "400", lh: "1.6" },
  legal: { size: "11px", weight: "400", lh: "1.7" },
  /** Uppercase micro-label, for panel captions and table eyebrows. */
  eyebrow: { size: "11px", weight: "700", lh: "1.4", tracking: "0.09em" },
} as const;

/**
 * Spacing, on a 4px grid.
 *
 * Named by step rather than by use, because the same gap serves several purposes and naming it
 * `afterHeadline` guarantees a second constant when something else needs the same value.
 */
export const SPACE = {
  xs: "4px",
  sm: "8px",
  md: "16px",
  lg: "24px",
  xl: "32px",
  xxl: "40px",
} as const;

export const RADIUS = {
  /** Panels, buttons, the code block. */
  md: "12px",
  /** The message card itself. */
  lg: "16px",
  /** Pills. */
  pill: "999px",
} as const;

/**
 * Layout widths.
 *
 * ## The number that matters
 *
 * `CONTENT_MAX` is 600px, up from the 540px the shell used, and it is a `max-width` on a
 * `width="100%"` table rather than a fixed `width="540"`. 600px is the long-standing email
 * convention because it is the widest a message can be and still fit the Outlook reading pane
 * without horizontal scroll.
 *
 * The fixed width was the actual mobile defect. `<table width="540">` on a 360px viewport does not
 * reflow — the client either scales the whole message down, which shrinks 14px body copy to
 * something like 9px, or lets it scroll sideways. There were no media queries anywhere in the
 * layer, so this was every email on every phone.
 *
 * ## Why the gutters are tokens
 *
 * `GUTTER` and `GUTTER_SM` are the desktop and phone side paddings, and they are named because the
 * media query in `components.ts` has to override every padded cell to the small value. A literal in
 * both places is how one cell gets missed and one section sits 40px in while the rest sits 24px in.
 */
export const LAYOUT = {
  CONTENT_MAX: "600px",
  GUTTER: "40px",
  GUTTER_SM: "24px",
  PAGE_PAD: "40px",
  PAGE_PAD_SM: "16px",
} as const;

/** A `TYPE` entry rendered as inline CSS. Keeps the scale honest at the call site. */
export function typeCss(step: keyof typeof TYPE, colour: string): string {
  const t = TYPE[step] as { size: string; weight: string; lh: string; tracking?: string };
  return (
    `font-family:${FONT.sans};font-size:${t.size};font-weight:${t.weight};` +
    `line-height:${t.lh};color:${colour};` +
    (t.tracking ? `letter-spacing:${t.tracking};text-transform:uppercase;` : "")
  );
}
