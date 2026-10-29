/**
 * Email design tokens.
 *
 * The palette is neutral with one accent. Coral is the brand, so it is used sparingly: the
 * masthead rule, the wordmark, links and the primary action. Everything structural (page,
 * hairlines, panels) is a cool grey, which is what makes a statement or a receipt read as a
 * financial document rather than a marketing message.
 */
export const EMAIL_BRAND = {
  coral: "#D86552",
  /** Coral darkened to 4.6:1 on white, for text and links. */
  coralInk: "#B44430",
  ink: "#101828",
  canvas: "#F2F4F7",
  surface: "#FDF3F1",
  /** The frame around every email, like Kuda's coloured border. */
  frame: "#D0472F",
  /** The masthead wordmark tint on the frame. */
  wordmark: "#FCD9D1",
  line: "#E4E7EC",
  coralOnDark: "#F0A090",
} as const;

/**
 * The one image any email loads: the masthead (coral diagonal band with the PulsePay mark on a
 * round white badge), served from our own domain. Transparent around the band, so a dark-mode
 * client shows its own colour there instead of a white slab. Fixed size and alt text, so a client
 * that blocks images still lays out the same and reads "PulsePay".
 */
export const BRAND_HEADER = {
  src: "https://pulsepay.com.ng/brand/email-wordmark.png",
  alt: "PulsePay",
  width: 520,
  height: 130,
} as const;

export const TEXT = {
  heading: EMAIL_BRAND.ink,
  body: "#344054",
  muted: "#667085",
  faint: "#98A2B3",
  onBrand: "#ffffff",
} as const;

export const SURFACE = {
  page: EMAIL_BRAND.frame,
  card: "#ffffff",
  panel: "#F9FAFB",
  brandTint: EMAIL_BRAND.surface,
  footer: EMAIL_BRAND.canvas,
} as const;

export const TONE = {
  positive: { fg: "#067647", bg: "#ECFDF3", line: "#ABEFC6" },
  neutral: { fg: "#344054", bg: "#F2F4F7", line: "#E4E7EC" },
  caution: { fg: "#93370D", bg: "#FFFAEB", line: "#FEDF89" },
  critical: { fg: "#B42318", bg: "#FEF3F2", line: "#FECDCA" },
} as const;

export type ToneName = keyof typeof TONE;

export const FONT = {
  sans: "'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  mono: "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace",
} as const;

export const TYPE = {
  display: { size: "32px", weight: "700", lh: "1.15" },
  h1: { size: "22px", weight: "700", lh: "1.3" },
  lede: { size: "15px", weight: "400", lh: "1.6" },
  body: { size: "14px", weight: "400", lh: "1.65" },
  small: { size: "13px", weight: "400", lh: "1.6" },
  footnote: { size: "12px", weight: "400", lh: "1.6" },
  legal: { size: "11px", weight: "400", lh: "1.65" },
  eyebrow: { size: "11px", weight: "600", lh: "1.4", tracking: "0.08em" },
} as const;

export const SPACE = {
  xs: "4px",
  sm: "8px",
  md: "16px",
  lg: "24px",
  xl: "32px",
  xxl: "40px",
} as const;

export const RADIUS = {
  sm: "8px",
  md: "10px",
  lg: "14px",
  pill: "999px",
} as const;

export const LAYOUT = {
  CONTENT_MAX: "600px",
  GUTTER: "40px",
  GUTTER_SM: "24px",
  PAGE_PAD: "40px",
  PAGE_PAD_SM: "12px",
} as const;

export function typeCss(step: keyof typeof TYPE, colour: string): string {
  const t = TYPE[step] as { size: string; weight: string; lh: string; tracking?: string };
  return (
    `font-family:${FONT.sans};font-size:${t.size};font-weight:${t.weight};` +
    `line-height:${t.lh};color:${colour};` +
    (t.tracking ? `letter-spacing:${t.tracking};text-transform:uppercase;` : "")
  );
}
