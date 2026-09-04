/**
 * PulsePay brand design tokens for the Expo app.
 *
 * ## These were blue, and the header lied about it
 *
 * This file's previous docblock claimed it mirrored the web app's `index.css`
 * "exactly" and gave `hsl(221,83%,53%) → #2563EB`. The web app had been coral for
 * two design generations by then. So the mobile app was a different-coloured
 * product carrying a comment asserting it was the same one — the most expensive
 * kind of stale comment, because it stops anyone from checking.
 *
 * Now genuinely derived from the web tokens. HEX rather than HSL because React
 * Native has no `hsl()` support in its style system; the HSL source of each value
 * is given alongside so the two can be diffed by eye.
 *
 * | token          | web CSS var        | HSL           | hex     |
 * |----------------|--------------------|---------------|---------|
 * | primary        | --primary          | 9 63% 58%     | #D86552 |
 * | primaryFill    | --primary-fill     | 9 63% 50%     | #D0472F |
 * | background     | --background       | 9 100% 98%    | #FFF6F5 |
 * | card           | --card             | 9 72% 94%     | #FBE8E5 |
 * | border         | --border           | 9 42% 84%     | #E7CAC5 |
 * | foreground     | --foreground       | 215 22% 11%   | #151A21 |
 * | mutedForeground| --muted-foreground | 212 9% 41%    | #5F6872 |
 *
 * ## primary vs primaryFill
 *
 * White on #D86552 is 3.56:1 and fails WCAG AA for normal text. `primary` is the
 * identity — icons, active tab, links, the mark. `primaryFill` is the deeper step
 * that goes behind white button labels at 4.54:1. Do not put white text on
 * `primary`; that is what `primaryFill` is for.
 */
const colors = {
  light: {
    text: '#151A21',
    tint: '#D86552',
    background: '#FFF6F5',
    foreground: '#151A21',
    /* No pure white in the surface stack — the warm tint IS the brand, and a
       white card on a warm canvas reads as an unstyled sheet. */
    card: '#FBE8E5',
    cardForeground: '#151A21',
    primary: '#D86552',
    primaryFill: '#D0472F',
    primaryForeground: '#FFFFFF',
    secondary: '#F5DAD6',
    secondaryForeground: '#151A21',
    muted: '#F9EDEB',
    mutedForeground: '#5F6872',
    accent: '#FBE8E5',
    accentForeground: '#9F3724',
    destructive: '#C0271F',
    destructiveForeground: '#FFFFFF',
    border: '#E7CAC5',
    input: '#E4C4BE',
    success: '#187A4E',
    successForeground: '#FFFFFF',
    warning: '#9A5B0F',
    warningForeground: '#FFFFFF',
  },
  dark: {
    text: '#F4F5F6',
    tint: '#D86552',
    background: '#000000',   /* true black, per the Tier-1 brief */
    foreground: '#F4F5F6',
    card: '#1E1E2E',        /* per the brief */
    cardForeground: '#F4F5F6',
    /* The SAME coral as light mode. Pulse Coral is a brand constant, so dark mode
       is recognisably the same product rather than an unrelated theme. */
    primary: '#D86552',
    primaryFill: '#D34E36',
    primaryForeground: '#FFFFFF',
    secondary: '#31314A',
    secondaryForeground: '#F4F5F6',
    muted: '#26263A',
    mutedForeground: '#A5ACB5',
    accent: '#3B211D',
    accentForeground: '#F0A091',
    destructive: '#E5484D',
    destructiveForeground: '#FFFFFF',
    border: '#2A2A3C',      /* per the brief */
    input: '#3A3A55',
    success: '#3DD68C',
    successForeground: '#0F1115',
    warning: '#F5B54A',
    warningForeground: '#0F1115',
  },
  radius: 10,
};

export default colors;
