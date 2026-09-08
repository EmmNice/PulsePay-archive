/**
 * The mobile palette against the web one.
 *
 * ## Why this test exists
 *
 * `constants/colors.ts` is a hand-maintained transcription of the web app's CSS custom
 * properties: React Native has no `hsl()` in its style system, so the HSL tokens in
 * `pulsepay-web/src/index.css` are converted to hex by hand and pasted in.
 *
 * That arrangement has already failed once, and the file's own docblock records it: the
 * previous header claimed it mirrored `index.css` "exactly" and gave
 * `hsl(221,83%,53%) → #2563EB`, while the web app had been coral for two design
 * generations. The mobile app was a different-coloured product carrying a comment
 * asserting it was the same one.
 *
 * Nothing detected that, because no test read both files. Grepping either tree for the
 * other's token file found only prose. This is that missing test.
 *
 * ## Why a tolerance, and why it is small
 *
 * The comparison is HSL → 8-bit RGB, and different tools round the final channel
 * differently — `hsl(9 63% 58%)` lands on #D76550 or #D86552 depending on whether the
 * intermediate is rounded or truncated. A ±2/255 tolerance absorbs that and nothing else:
 * the failure this test is built for was blue against coral, a distance of over 100 per
 * channel. A tolerance wide enough to hide a hue change would defeat the point.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO = path.join(__dirname, '..', '..', '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
}

/** The `:root` block of the web stylesheet — light mode, which is what mobile transcribes. */
function webLightVars(): Record<string, string> {
  const css = read('artifacts/pulsepay-web/src/index.css');
  const start = css.indexOf(':root');
  const end = css.indexOf('.dark');
  expect(start, 'index.css should declare :root').toBeGreaterThan(-1);
  expect(end, 'index.css should declare a .dark scope').toBeGreaterThan(start);
  const root = css.slice(start, end);
  const vars: Record<string, string> = {};
  for (const m of root.matchAll(/(--[\w-]+):\s*([^;]+);/g)) vars[m[1]!] = m[2]!.trim();
  return vars;
}

/** The `light` palette out of the mobile constants file. */
function mobileLightTokens(): Record<string, string> {
  const source = read('artifacts/pulsepay-mobile/constants/colors.ts');
  const start = source.indexOf('light: {');
  const end = source.indexOf('dark: {');
  expect(start, 'colors.ts should declare a light palette').toBeGreaterThan(-1);
  expect(end, 'colors.ts should declare a dark palette').toBeGreaterThan(start);
  const block = source.slice(start, end);
  const tokens: Record<string, string> = {};
  for (const m of block.matchAll(/(\w+):\s*'(#[0-9A-Fa-f]{6})'/g)) tokens[m[1]!] = m[2]!.toUpperCase();
  return tokens;
}

function hslToRgb(value: string): [number, number, number] | null {
  const m = value.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/);
  if (!m) return null;
  const h = Number(m[1]);
  const s = Number(m[2]) / 100;
  const l = Number(m[3]) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let rgb: [number, number, number];
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  const m0 = l - c / 2;
  return rgb.map((v) => Math.round((v + m0) * 255)) as [number, number, number];
}

const hexToRgb = (hex: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** The largest per-channel difference, in 1/255 steps. */
function channelDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.max(...a.map((c, i) => Math.abs(c - b[i]!)));
}

/**
 * Which mobile token transcribes which web custom property.
 *
 * `border` maps to `--card-border` rather than a `--border`: both exist in the stylesheet
 * with the same value, and the card border is the one mobile's surfaces actually draw.
 */
const TRANSCRIBED: Record<string, string> = {
  primary: '--primary',
  primaryFill: '--primary-fill',
  primaryForeground: '--primary-foreground',
  background: '--background',
  card: '--card',
  cardForeground: '--card-foreground',
  border: '--card-border',
  input: '--input',
  foreground: '--foreground',
  mutedForeground: '--muted-foreground',
  secondary: '--secondary',
  muted: '--muted',
  accent: '--accent',
  destructiveForeground: '--destructive-foreground',
  successForeground: '--success-foreground',
  /*
   * `credit` is mobile's new name for the green that means "money arrived"; its ink is
   * the same white web puts on `--success`, so it transcribes cleanly.
   */
  creditForeground: '--success-foreground',
  warningForeground: '--warning-foreground',
};

/** Rounding only. See the docblock — a hue change is ~100 per channel, not 2. */
const ROUNDING_TOLERANCE = 2;

/**
 * Status colours where the two clients genuinely differ, with the measured distance.
 *
 * These are NOT rounding. They are recorded rather than corrected because every mobile
 * value here passes WCAG AA against its own foreground, and in the `warning` case has MORE
 * contrast headroom than the web value (5.42:1 against white, versus 4.78:1) — so
 * "syncing" it would be a small legibility regression made for tidiness. Repainting a
 * status colour is a design decision; this table makes the current state explicit and
 * fails if the gap ever widens.
 *
 * `secondaryForeground` and `accentForeground` are the same story: mobile reuses its ink
 * colour where web derives a slightly lifted one.
 */
const KNOWN_DIVERGENCES: Record<string, { webVar: string; maxDistance: number; why: string }> = {
  warning: {
    webVar: '--warning',
    maxDistance: 24,
    why: 'mobile #9A5B0F is deeper; 5.42:1 on white against web #B25B10 at 4.78:1',
  },
  secondaryForeground: {
    webVar: '--secondary-foreground',
    maxDistance: 11,
    why: 'mobile reuses its ink #151A21 where web lifts to 215 22% 14%',
  },
  destructive: { webVar: '--destructive', maxDistance: 5, why: 'hand-tuned, both pass AA on white' },
  accentForeground: { webVar: '--accent-foreground', maxDistance: 4, why: 'hand-tuned deep coral' },
  /*
   * `credit` is the token that used to be called `success`, and it still matches web's
   * `--success` to within rounding — 3/255 — because it is the same green it always was.
   * Only the NAME changed on mobile, to say what the colour is for.
   */
  credit: { webVar: '--success', maxDistance: 3, why: 'hand-tuned, both pass AA on white' },
  /*
   * ── A DELIBERATE HUE CHANGE, NOT A DRIFT ──────────────────────────────────────
   *
   * 156/255 apart, which is about as far as two colours get. Mobile's `success` is now
   * brand coral #B44430 and web's `--success` is still green #18774B.
   *
   * This is recorded rather than corrected because it is a design decision that has
   * only been carried out on one client so far. Green was retired on mobile as the
   * colour of a completed operation — a coral product was handing the customer a
   * bright green screen at the moment a payment landed — and green now means one
   * thing, money arriving, which is what `credit` above is for. Web has 281 references
   * to its `--success` token and its own credit/debit surfaces to separate first, so
   * flipping the CSS variable there would repaint web's transaction list at the same
   * time and could not be verified in this change.
   *
   * The shared artefact was NOT left to diverge: both receipt documents —
   * `mobile/lib/receipt.ts` and `web/src/features/receipts/receiptDocument.ts` — were
   * retinted together, because one transaction shared from either client has to
   * produce one document.
   *
   * The ratchet still does its job. If web's `--success` moves, this fails and someone
   * has to decide; and when web is migrated, this entry becomes a small number again
   * or moves back into TRANSCRIBED.
   */
  success: {
    webVar: '--success',
    maxDistance: 156,
    why: 'mobile retired green for completed operations; web --success not yet migrated',
  },
};

describe('the mobile palette is derived from the web one', () => {
  const web = webLightVars();
  const mobile = mobileLightTokens();

  it('found both token sets', () => {
    // Without this, every assertion below could pass against an empty object.
    expect(Object.keys(web).length).toBeGreaterThan(30);
    expect(Object.keys(mobile).length).toBeGreaterThan(15);
  });

  it.each(Object.entries(TRANSCRIBED))(
    '%s matches %s within rounding',
    (token, webVar) => {
      const raw = web[webVar];
      expect(raw, `${webVar} should exist in index.css`).toBeTruthy();
      const wanted = hslToRgb(raw!);
      expect(wanted, `${webVar} should be an HSL triplet, got "${raw}"`).not.toBeNull();
      const actual = mobile[token];
      expect(actual, `${token} should exist in colors.ts`).toBeTruthy();

      const distance = channelDistance(wanted!, hexToRgb(actual!));
      expect(
        distance,
        `${token} (${actual}) is ${distance}/255 from ${webVar} (${raw}). ` +
          `If the web token changed on purpose, transcribe it here; if this is a new ` +
          `divergence, it belongs in KNOWN_DIVERGENCES with a reason.`,
      ).toBeLessThanOrEqual(ROUNDING_TOLERANCE);
    },
  );

  it.each(Object.entries(KNOWN_DIVERGENCES))(
    '%s diverges by no more than the distance already recorded',
    (token, { webVar, maxDistance }) => {
      /*
       * A ratchet, not an exemption. The gap may close; it must not widen. If the web value
       * moves further away, this fails and someone has to decide which is right — which is
       * the conversation the missing test was costing us.
       */
      const wanted = hslToRgb(web[webVar]!);
      expect(wanted, `${webVar} should be an HSL triplet`).not.toBeNull();
      const distance = channelDistance(wanted!, hexToRgb(mobile[token]!));
      expect(
        distance,
        `${token} has drifted further from ${webVar} (now ${distance}/255, recorded ${maxDistance}).`,
      ).toBeLessThanOrEqual(maxDistance);
    },
  );

  it('accounts for every colour in the mobile light palette', () => {
    /*
     * The sweep that makes the two tables above meaningful. Without it, a token could be
     * added to colors.ts with no web counterpart and nothing would notice — which is how
     * the palettes drifted apart the first time.
     *
     * `text` and `tint` are Expo template names kept as aliases; they are asserted to equal
     * the tokens they alias rather than mapped to a web variable of their own.
     */
    const ALIASES = ['text', 'tint'];
    const accounted = new Set([
      ...Object.keys(TRANSCRIBED),
      ...Object.keys(KNOWN_DIVERGENCES),
      ...ALIASES,
    ]);
    const unaccounted = Object.keys(mobile).filter((t) => !accounted.has(t));
    expect(
      unaccounted,
      `these mobile tokens have no recorded web source: ${unaccounted.join(', ')}`,
    ).toEqual([]);
  });

  it('keeps the Expo template aliases pointing at the real tokens', () => {
    expect(mobile.text).toBe(mobile.foreground);
    expect(mobile.tint).toBe(mobile.primary);
  });

  it('keeps coral as one brand hue across both clients', () => {
    /*
     * The specific regression the file's docblock describes. Asserted on hue rather than
     * on a hex, because that is the property that was wrong: the mark was blue.
     */
    for (const webVar of ['--primary', '--primary-fill', '--background', '--card']) {
      const hue = Number(web[webVar]!.match(/^(\d+)/)![1]);
      expect(hue, `${webVar} should sit on the coral hue`).toBeLessThanOrEqual(20);
    }
    // And the mobile transcription must be a warm colour, i.e. red channel dominant.
    for (const token of ['primary', 'primaryFill', 'background', 'card']) {
      const [r, g, b] = hexToRgb(mobile[token]!);
      expect(r, `${token} (${mobile[token]}) should be warm, not blue`).toBeGreaterThan(b);
      expect(r).toBeGreaterThanOrEqual(g);
    }
  });

  it('does not put white text on the identity coral', () => {
    /*
     * Mirrors the rule web states in its own token comments: #D86552 is 3.56:1 against
     * white and fails AA, which is why `primaryFill` exists. Both clients must keep the
     * two values distinct, or the split silently stops meaning anything.
     */
    expect(mobile.primary).not.toBe(mobile.primaryFill);
    const luminance = (hex: string) => {
      const [r, g, b] = hexToRgb(hex).map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const onWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);
    // The fill is the one that carries white text, so it must be the darker of the two.
    expect(onWhite(mobile.primaryFill!)).toBeGreaterThan(onWhite(mobile.primary!));
    expect(onWhite(mobile.primaryFill!)).toBeGreaterThanOrEqual(4.5);
  });

  it('records that mobile has no spacing or typography tokens', () => {
    /*
     * Not a failure — a boundary. Web exposes `--space-*` and `--font-*` through
     * tailwind.config.ts; mobile has neither, and its layout numbers are named constants in
     * lib/layout.ts instead. This assertion exists so that the absence is a documented
     * decision rather than something a reader has to rediscover, and so that adding a
     * spacing scale to mobile is a visible change here.
     */
    const mobileConstants = read('artifacts/pulsepay-mobile/constants/colors.ts');
    expect(mobileConstants).not.toContain('spacing');
    expect(mobileConstants).toContain('radius');
    expect(read('artifacts/pulsepay-mobile/lib/layout.ts')).toMatch(/TAB_BAR_ROW|WEB_HEADER_HEIGHT/);
  });
});
