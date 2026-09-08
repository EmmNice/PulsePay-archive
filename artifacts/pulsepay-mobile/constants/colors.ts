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
    /* See the rule above the dark values. Deep coral: 5.51:1 on white as a solid
       fill, 4.67:1 as a glyph on the `accent` surface. */
    success: '#B44430',
    successForeground: '#FFFFFF',
    /* Money arrived. The only green in the product. */
    credit: '#187A4E',
    creditForeground: '#FFFFFF',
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
    /*
     * ── GREEN MEANS MONEY ARRIVED. NOTHING ELSE. ────────────────────────────────
     *
     * `success` was green — #187A4E light, #3DD68C dark — and it was doing two
     * unrelated jobs. It coloured the big tick on every confirmation screen ("your
     * PIN is set", "transfer sent", "airtime delivered") AND it coloured a credit
     * amount in the transaction list. Those are not the same statement, and only
     * one of them needs a colour of its own.
     *
     * The first job was reported as simply off-brand: a coral product handing the
     * customer a bright green screen at the most memorable moment it has. Green is
     * not in the PulsePay palette, and a confirmation is exactly where a brand
     * should be most itself. Approval is not a hue — it is a tick, a heading and a
     * button, all of which say "it worked" without borrowing another brand's colour.
     *
     * The second job is real information and it keeps its green. In a list of
     * movements, green-for-in against neutral-for-out is read before any word is,
     * and there is no coral equivalent: coral is already the colour of every button
     * on the screen, so using it for a credit would make the amount look tappable
     * and would collapse the distinction between money in and money out.
     *
     * So the token split follows the two meanings:
     *
     *   success / successForeground   an operation completed. BRAND CORAL.
     *   credit  / creditForeground    money came in. GREEN, and only here.
     *
     * Splitting it at the token rather than editing ~35 call sites is deliberate:
     * a convention that lives in 35 places is a convention until the next person
     * reaches for `colors.success` on a confirmation screen. `successIsBrandCoral`
     * enforces the split, and `credit` has exactly the handful of call sites listed
     * there.
     *
     * The light coral is #B44430 rather than `primary` #D86552, and this one is
     * light-mode only: #D86552 measures 3.01:1 against the `accent` surface, under
     * the 4.5:1 floor, while #B44430 gives 4.67:1. Dark mode takes #F0A091 —
     * 7.92:1 on the card — because a deep coral on a near-black card is invisible.
     */
    success: '#F0A091',
    successForeground: '#0F1115',
    /* Money arrived. The only green in the product. */
    credit: '#3DD68C',
    creditForeground: '#0F1115',
    warning: '#F5B54A',
    warningForeground: '#0F1115',
  },
  radius: 10,
};

export default colors;
