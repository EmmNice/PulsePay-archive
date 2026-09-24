export const EMAIL_BRAND = {
  coral: "#D86552",
  coralInk: "#B44430",
  ink: "#151A21",
  canvas: "#FFF6F5",
  surface: "#FBE8E5",
  line: "#E7CAC5",
  coralOnDark: "#F0A090",
} as const;

export const TEXT = {
  heading: EMAIL_BRAND.ink,
  body: "#374151",
  muted: "#6b7280",
  faint: "#9ca3af",
  onBrand: "#ffffff",
} as const;

export const SURFACE = {
  page: EMAIL_BRAND.canvas,
  card: "#ffffff",
  panel: "#FFFBFA",
  brandTint: EMAIL_BRAND.surface,
  footer: "#F9FAFB",
} as const;

export const TONE = {
  positive: { fg: "#047857", bg: "#ECFDF5", line: "#A7F3D0" },
  neutral: { fg: EMAIL_BRAND.ink, bg: "#F3F4F6", line: "#E5E7EB" },
  caution: { fg: "#92400E", bg: "#FFFBEB", line: "#FDE68A" },
  critical: { fg: "#B91C1C", bg: "#FEF2F2", line: "#FECACA" },
} as const;

export type ToneName = keyof typeof TONE;

export const FONT = {
  sans: "'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  mono: "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace",
} as const;

export const TYPE = {
  display: { size: "31px", weight: "800", lh: "1.15" },
  h1: { size: "22px", weight: "700", lh: "1.35" },
  lede: { size: "15px", weight: "400", lh: "1.65" },
  body: { size: "14px", weight: "400", lh: "1.7" },
  small: { size: "13px", weight: "400", lh: "1.6" },
  footnote: { size: "12px", weight: "400", lh: "1.6" },
  legal: { size: "11px", weight: "400", lh: "1.7" },
  eyebrow: { size: "11px", weight: "700", lh: "1.4", tracking: "0.09em" },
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
  md: "12px",
  lg: "16px",
  pill: "999px",
} as const;

export const LAYOUT = {
  CONTENT_MAX: "600px",
  GUTTER: "40px",
  GUTTER_SM: "24px",
  PAGE_PAD: "40px",
  PAGE_PAD_SM: "16px",
} as const;

export function typeCss(step: keyof typeof TYPE, colour: string): string {
  const t = TYPE[step] as { size: string; weight: string; lh: string; tracking?: string };
  return (
    `font-family:${FONT.sans};font-size:${t.size};font-weight:${t.weight};` +
    `line-height:${t.lh};color:${colour};` +
    (t.tracking ? `letter-spacing:${t.tracking};text-transform:uppercase;` : "")
  );
}
