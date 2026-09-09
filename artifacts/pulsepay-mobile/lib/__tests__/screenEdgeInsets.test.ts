/**
 * A screen may not use a safe-area inset at one edge and ignore the other.
 *
 * ## The defect this generalises
 *
 * #325 fixed four screens that reserved dead bottom clearance for a pay bar that pinned
 * itself, and encoded the rule in `transferLayout.test.ts` against a list:
 * `PINNED_BAR_SCREENS = ['send-external', 'cable', 'electricity', 'data-plans']`.
 *
 * The list was the problem. Seven other screens had the *inverse* of the same bug and none of
 * them pinned a bar, so none of them were in the list and none were checked:
 *
 *   send-internal · add-money · airtime · vault-create · vault-detail
 *   (auth)/forgot-password · (auth)/reset-password
 *
 * Every one of them wrote `paddingTop: insets.top + 16` for its header and then accounted for
 * the bottom edge with nothing at all. Their CTAs are the last child inside the scroll
 * container, so on a gesture-navigation Android device the button ran flush into the system
 * navigation bar: the lower part of the tap target belonged to the OS, and a tap that landed
 * there went Home. On `send-internal` that button sends money; on `vault-detail` it breaks a
 * locked vault.
 *
 * `vault-create` was worse than the others and in a different way — it had no scroll container
 * at all, and its first field is `autoFocus`. With the keyboard up there was no way to reach
 * "Create Vault", so at a large font scale the vault could not be created.
 *
 * ## Why this test is a directory walk and not a list
 *
 * A list of screens to check has to be extended by whoever adds the eighth screen, which is
 * exactly what did not happen the first time. Reading the directory means a new screen is
 * covered on the day it lands, and the rule is stated once:
 *
 *   **if you read `insets.top`, account for the bottom edge too.**
 *
 * Both edges come from the same hook and the same device. Using one and not the other is not a
 * judgement call about spacing; it is an oversight, and it is mechanically detectable.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = path.join(__dirname, '..', '..', 'app');

/**
 * Comments stripped before matching.
 *
 * Not optional: every screen fixed here carries a docblock that names `insets.bottom` while
 * explaining why it is needed, so a source scan that keeps comments finds the word in the prose
 * and passes on a screen that never uses the value. That exact false pass has already cost two
 * rounds on this codebase.
 */
function strip(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function screenFiles(dir = APP_DIR): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    // `components/__tests__` holds test files, which position nothing.
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : screenFiles(full);
    return entry.isFile() && entry.name.endsWith('.tsx') ? [full] : [];
  });
}

/**
 * ── AND THE SAME WALK OVER `components/` ─────────────────────────────────────────
 *
 * The rule above was right and its reach was not. This suite walked `app/` only, on the
 * assumption that a screen lives in `app/`. Two components ARE whole screens:
 * `PurchaseResult` and `UnconfirmedDebit` are each `return`ed as the entire body of five
 * and four routes respectively, so they own their screen's edges — and neither of them
 * accounted for the bottom one.
 *
 * `PurchaseResult` was the reported defect. It padded its top with `insets.top + 60`,
 * had no scroll container and no bottom padding at all, and once a receipt card was
 * added the content grew past the viewport. What fell off the bottom was the **Done
 * button**: the customer finished a successful payment and had no way forward except
 * the system back gesture. `UnconfirmedDebit` had the identical shape, and there it is
 * worse — that screen is shown when a debit's outcome is UNKNOWN, and the control that
 * could go off the bottom is the only route to finding out whether the money moved.
 *
 * This is the second time the same lesson has been paid for in this file: the first
 * version used a LIST of screens and missed seven, so it was replaced with a walk of
 * `app/`. The walk was still a list — of directories. So it now walks both, and the
 * check for "is this a screen?" is the honest one: does it read a safe-area inset at
 * all? Anything that does is positioning itself against a device edge, wherever the
 * file happens to live.
 */
const COMPONENT_DIR = path.join(__dirname, '..', '..', 'components');

const screens = [
  ...screenFiles().map((file) => ({
    label: path.relative(APP_DIR, file),
    code: strip(fs.readFileSync(file, 'utf8')),
  })),
  ...screenFiles(COMPONENT_DIR).map((file) => ({
    label: `components/${path.relative(COMPONENT_DIR, file)}`,
    code: strip(fs.readFileSync(file, 'utf8')),
  })),
];

describe('both screen edges are accounted for', () => {
  it('finds screens to check at all', () => {
    // Guards the walk itself. A test that silently examines zero files passes forever.
    expect(screens.length).toBeGreaterThan(25);
  });

  /*
   * The three accepted ways to account for the bottom edge:
   *
   *   `insets.bottom`      — a pushed screen padding its own content or its pinned bar
   *   `tabBarClearance`    — a tab screen reserving room for the bar that overlays it
   *   `bottomPad`          — the same value from useScreenLayout, named
   *
   * Anything else is a hardcoded guess, which is the failure `lib/layout.ts` exists to prevent.
   */
  const ACCOUNTS_FOR_BOTTOM = /insets\.bottom|tabBarClearance|bottomPad/;

  it.each(screens.filter((s) => /insets\.top/.test(s.code)).map((s) => [s.label, s.code]))(
    '%s uses insets.top, so it also accounts for the bottom edge',
    (label, code) => {
      expect(
        ACCOUNTS_FOR_BOTTOM.test(code),
        `${label} pads its header with insets.top but accounts for the bottom edge with ` +
          `nothing. Whatever sits last in its scroll container runs flush into the Android ` +
          `navigation bar, and if that is a button, part of its tap target belongs to the OS. ` +
          `Add paddingBottom: Math.max(insets.bottom, 12) + 16 to the scroll content, or ` +
          `tabBarClearance if this is a tab screen.`,
      ).toBe(true);
    },
  );
});

/* ────────────────────────────────────────────────────────────────────────────
 * Screens whose CTA is INSIDE the scroll container
 *
 * The distinction that split the two rules apart. `transferLayout.test.ts` covers screens that
 * pin a bar outside the scroll view, where bottom clearance is dead air and must be absent.
 * These screens keep the button inline, where clearance is load-bearing and must be present.
 *
 * Both are the same underlying requirement — the space a bar occupies is reserved exactly once,
 * by whichever of the two owns it — and stating it for only one arrangement is what let seven
 * screens ship with neither.
 * ──────────────────────────────────────────────────────────────────────────── */

const INLINE_CTA_SCREENS = [
  'send-internal',
  'add-money',
  'airtime',
  'vault-create',
  'vault-detail',
] as const;

function screenCode(name: string): string {
  return strip(fs.readFileSync(path.join(APP_DIR, `${name}.tsx`), 'utf8'));
}

describe.each(INLINE_CTA_SCREENS)('%s: an inline CTA needs real clearance', (name) => {
  const code = screenCode(name);

  it('has a scroll container at all', () => {
    /*
     * vault-create did not. A form whose submit button cannot be scrolled to is not tight, it
     * is broken — and `autoFocus` on its first field meant the keyboard was already up.
     */
    expect(code).toContain('<ScrollView');
  });

  it('sizes that container explicitly rather than relying on a default', () => {
    /*
     * The same ambiguity that made send-external reserve 120px "in case": with no explicit
     * flex, how tall the scroll view is comes down to React Native's default sizing, which is
     * not a thing a reader can state — and it decides whether the last field is reachable.
     */
    expect(code).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
  });

  it('takes its bottom clearance from the device, not from a constant', () => {
    /*
     * `Math.max(insets.bottom, 12)` rather than a number: 120 and 150 were both shipped as
     * "clearance" on screens that turned out not to need any, because a constant cannot be
     * checked against the device it is meant to describe. The floor covers a device reporting
     * a zero inset, where flush-to-edge still reads as clipped.
     */
    expect(code).toMatch(/paddingBottom:\s*Math\.max\(insets\.bottom/);
  });

  it('reserves no three-figure bottom padding', () => {
    const offenders = [...code.matchAll(/paddingBottom:\s*(\d{3,})/g)].map((m) => m[1]);
    expect(
      offenders,
      `${name} hardcodes ${offenders.join(', ')}px of bottom padding. The inset at the call ` +
        `site already covers the navigation bar; this is dead air on top of it.`,
    ).toEqual([]);
  });

  it('lets short content fill the height instead of clustering at the top', () => {
    /*
     * The visible half of "there is too much space and it scrolls". Without flexGrow a form
     * shorter than the viewport sits under the header with a band of empty background below,
     * which reads as unfinished rather than airy — most obviously on send-internal's success
     * state, which was pinned 40px from the top of an otherwise empty screen.
     */
    const at = code.indexOf('content: {');
    expect(at, `${name} should declare a \`content\` style`).toBeGreaterThan(-1);
    expect(code.slice(at, code.indexOf('}', at) + 1)).toContain('flexGrow: 1');
  });
});


/* ── A bottom sheet may not hardcode the distance to the system navigation ────── */

/**
 * The defect this generalises.
 *
 * The "Automate a bill" sheet in `app/subscriptions.tsx` carried `paddingBottom: 34` on its outer
 * container. 34 is the iPhone home-indicator height — the exact hardcoded-sum mistake the docblock
 * at the top of `lib/layout.ts` was written about. On Android's three-button navigation the bottom
 * inset is around 48dp, so the sheet's closing paragraph rendered UNDERNEATH the back, home and
 * recents buttons. Reported as the sheet colliding with the phone's buttons.
 *
 * ## Why the existing walk above did not catch it
 *
 * That rule is "if you read insets.top, account for the bottom edge somewhere in the file", and
 * `subscriptions.tsx` passed it the whole time: it already used `bottomPad` for the subscription
 * LIST. The sheet is a second, independent surface in the same file, and a file-level check cannot
 * see that one of two surfaces was left out.
 *
 * ## The rule
 *
 * A sheet is drawn by a full-screen `Modal`, so it overlays the tab bar and the only thing beneath
 * it is the system navigation. Its clearance therefore has exactly one correct source — the bottom
 * inset — and any literal is a guess that is right on one device family. So: no style whose name
 * ends in "sheet" may carry a numeric `paddingBottom`.
 *
 * Matched on the naming convention every one of these files already follows (`sheet`, `modalSheet`)
 * rather than by trying to identify the container structurally, which is not reliably detectable in
 * source text.
 */
describe('a bottom sheet derives its clearance from the inset', () => {
  const BOTTOM_ANCHORED = (code: string) =>
    code.includes('<Modal') && code.includes("justifyContent: 'flex-end'");

  /** `  sheet: { ... }` / `  modalSheet: { ... }` — a top-level entry in a StyleSheet.create. */
  const SHEET_STYLE = /^ {2}([A-Za-z]*[Ss]heet)\s*:\s*\{([^}]*)\}/gm;

  const sheetScreens = screens.filter((s) => BOTTOM_ANCHORED(s.code));

  it('finds bottom sheets to check at all', () => {
    // Guards the walk. If the Modal or flex-end convention changes, this fails rather than
    // silently examining nothing.
    expect(sheetScreens.length).toBeGreaterThan(5);
  });

  it.each(sheetScreens.map((s) => [s.label, s.code]))(
    '%s: no sheet container hardcodes its bottom padding',
    (label, code) => {
      const offenders: string[] = [];
      for (const [, name, body] of code.matchAll(SHEET_STYLE)) {
        if (/paddingBottom:\s*[0-9]/.test(body)) offenders.push(name);
      }
      expect(
        offenders,
        `${label} hardcodes paddingBottom on ${offenders.join(', ')}. A sheet overlays the tab bar, ` +
          `so the only thing below it is the system navigation — the clearance must come from ` +
          `bottomPad / insets.bottom. A literal is correct on one device family and puts the last ` +
          `line of the sheet under the Android navigation buttons everywhere else.`,
      ).toEqual([]);
    },
  );

  it('the subscriptions sheet in particular reserves the inset', () => {
    /*
     * Named explicitly because this is the one that was reported, and because the generic rule above
     * only proves the absence of a literal — not that the right value was put in its place.
     */
    const subs = screens.find((s) => s.label === 'subscriptions.tsx');
    expect(subs, 'app/subscriptions.tsx must be in the walk').toBeTruthy();
    expect(subs!.code).toContain('paddingBottom: bottomPad + SHEET_BOTTOM_BREATHING_ROOM');
  });
});
