/**
 * PulsePay's own logo colour. Like Visa's blue or Glo's green, a brand mark keeps its colour in every
 * theme; only the app's own accents follow the theme.
 */
export const PULSEPAY_BRAND_FILL = '#D0472F';

const colors = {
  light: {
    text: '#151A21',
    tint: '#D86552',
    background: '#FDFCFC',
    foreground: '#151A21',
    card: '#F7F3F3',
    cardForeground: '#151A21',
    primary: '#D86552',
    primaryFill: '#D0472F',
    primaryForeground: '#FFFFFF',
    secondary: '#F0EBEA',
    secondaryForeground: '#151A21',
    muted: '#F9F6F6',
    mutedForeground: '#5F6872',
    accent: '#FBE8E5',
    accentForeground: '#9F3724',
    destructive: '#C0271F',
    destructiveForeground: '#FFFFFF',
    border: '#E5DDDC',
    input: '#DCD2D0',
    success: '#B44430',
    successForeground: '#FFFFFF',
    credit: '#187A4E',
    creditForeground: '#FFFFFF',
    warning: '#9A5B0F',
    warningForeground: '#FFFFFF',
    /** Menu and service icon tiles: a solid pastel with a dark glyph, the same in every theme. */
    tile: '#F4B8AC',
    tileInk: '#1C1A1F',
  },
  /** Dark is graphite: a warm charcoal, not black. Used for Dark and for System at night. */
  dark: {
    text: '#F4F4F5',
    tint: '#D86552',
    background: '#1C1A1F',
    foreground: '#F4F4F5',
    card: '#28252B',
    cardForeground: '#F4F4F5',
    primary: '#E07A68',
    primaryFill: '#D34E36',
    primaryForeground: '#FFFFFF',
    secondary: '#332F36',
    secondaryForeground: '#F4F4F5',
    muted: '#2E2B31',
    mutedForeground: '#ABA6B0',
    accent: '#3B211D',
    accentForeground: '#F0A091',
    destructive: '#E5484D',
    destructiveForeground: '#FFFFFF',
    border: '#3A363D',
    input: '#46414A',
    success: '#F0A091',
    successForeground: '#1C1A1F',
    credit: '#3DD68C',
    creditForeground: '#1C1A1F',
    warning: '#F5B54A',
    warningForeground: '#1C1A1F',
    /** Menu and service icon tiles: a solid pastel with a dark glyph, the same in every theme. */
    tile: '#F4B8AC',
    tileInk: '#1C1A1F',
  },

  /**
   * Violet: a deep violet app with violet accents and no coral. Mobile-only, chosen in App
   * preferences. Contrast is AA for every text token on background and card.
   */
  violet: {
    text: '#F5F3FF',
    tint: '#A78BFA',
    background: '#1A1033',
    foreground: '#F5F3FF',
    card: '#261A47',
    cardForeground: '#F5F3FF',
    primary: '#A78BFA',
    primaryFill: '#7C3AED',
    primaryForeground: '#FFFFFF',
    secondary: '#33255C',
    secondaryForeground: '#F5F3FF',
    muted: '#2B1F4E',
    mutedForeground: '#BFB5E0',
    accent: '#3B2A6B',
    accentForeground: '#DDD6FE',
    destructive: '#F87171',
    destructiveForeground: '#FFFFFF',
    border: '#3A2C63',
    input: '#4A3A7A',
    success: '#C4B5FD',
    successForeground: '#1A1033',
    credit: '#4ADE80',
    creditForeground: '#1C1A1F',
    warning: '#FBBF24',
    warningForeground: '#1A1033',
    /** Menu and service icon tiles: a solid pastel with a dark glyph, the same in every theme. */
    tile: '#C4B5FD',
    tileInk: '#1A1033',
  },

  radius: 10,
};

export default colors;
