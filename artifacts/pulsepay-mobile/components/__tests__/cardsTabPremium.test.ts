/**
 * The five defects reported on the Cards tab, pinned so they cannot come back.
 *
 * Every one of these was reported from a screenshot, and every one of them is a
 * property of markup or of a style value rather than of behaviour — so there is
 * nothing to call and assert on. Mobile has no renderer in its test setup either:
 * the suite is pure logic plus source assertions. Reading the source is crude, and
 * it is the only mechanism available for "this control does not exist twice" or
 * "this caption is legible".
 *
 * The arithmetic that could be separated out was separated out — see
 * `lib/carousel.ts` and its tests, and `lib/layout.ts` for the inset terms. What is
 * left here is composition, and it is asserted here.
 *
 * The reported defects:
 *
 *   1. "Your Cards" collided with the status bar / camera notch.
 *   2. Two identical create-card controls, four inches apart.
 *   3. Cardholder names truncated on the card face.
 *   4. Cards stacked vertically; no way to tell how many there were.
 *   5. Portfolio Value: captions unreadable, the two currencies jammed together.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { computeScreenLayout, HERO_HEADER_BREATHING_ROOM } from '../../lib/layout';

const MOBILE = path.resolve(__dirname, '..', '..');

/**
 * Comments stripped before matching, without exception.
 *
 * Not optional on this codebase: the docblocks on these files quote the strings
 * that were REMOVED while explaining why — `newCardBtn`, `topPad + 18`,
 * `openFirstOrCreate` all appear in prose above the code that replaced them. A scan
 * that keeps comments finds the old value in its own obituary and reports the
 * defect as still present. That has already cost two rounds here.
 */
function code(...rel: string[]): string {
  return fs
    .readFileSync(path.join(MOBILE, ...rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const cardsTab = code('app', '(tabs)', 'cards.tsx');
const carousel = code('components', 'CardCarousel.tsx');
const cardItem = code('components', 'CardItem.tsx');
const cardDetail = code('app', 'card-detail.tsx');

/** The body of a single `StyleSheet.create` entry, e.g. `portfolioCaption`. */
function styleBlock(source: string, name: string): string {
  const at = source.search(new RegExp(`\\b${name}:\\s*\\{`));
  expect(at, `no \`${name}\` style declared`).toBeGreaterThan(-1);
  const open = source.indexOf('{', at);
  const close = source.indexOf('}', open);
  return source.slice(open, close + 1);
}

/** The alpha of a `rgba(255,255,255,x)` colour inside a style block. */
function whiteAlpha(source: string, name: string): number {
  const block = styleBlock(source, name);
  const m = block.match(/color:\s*'rgba\(255,\s*255,\s*255,\s*([\d.]+)\)'/);
  expect(m, `\`${name}\` has no rgba white colour to measure`).toBeTruthy();
  return Number(m![1]);
}

function numberIn(source: string, name: string, prop: string): number {
  const m = styleBlock(source, name).match(new RegExp(`${prop}:\\s*([\\d.]+)`));
  expect(m, `\`${name}\` declares no ${prop}`).toBeTruthy();
  return Number(m![1]);
}

/* ── 1. The header clears the status bar and the notch ───────────────────────── */

describe('1: the hero title does not collide with the status bar', () => {
  it('takes its top padding from the derived hero term, not a number at the call site', () => {
    expect(cardsTab).toMatch(/paddingTop:\s*heroTopPad/);
    // The exact expression that shipped the collision.
    expect(cardsTab).not.toMatch(/topPad\s*\+\s*\d/);
  });

  it('leaves more room than the bare inset, on every device shape', () => {
    /*
     * The inset was never the bug — react-native-safe-area-context asks for
     * `statusBars() | displayCutout()` on API 30+, so the cutout is inside
     * `insets.top` already. What was wrong was the fixed term after it. This
     * asserts the relationship rather than a number, so a future device with a
     * larger inset stays correct.
     */
    const devices = [
      { top: 59, bottom: 34 }, // iPhone with a Dynamic Island
      { top: 47, bottom: 34 }, // iPhone with a notch
      { top: 20, bottom: 0 }, // iPhone SE
      { top: 24, bottom: 24 }, // Android, status bar only
      { top: 40, bottom: 48 }, // Android hole-punch, gesture nav
    ];
    for (const platform of ['ios', 'android'] as const) {
      for (const insets of devices) {
        const { topPad, heroTopPad } = computeScreenLayout(platform, insets);
        expect(heroTopPad, `${platform} ${insets.top}`).toBeGreaterThan(topPad);
        expect(heroTopPad - topPad).toBe(HERO_HEADER_BREATHING_ROOM);
      }
    }
  });

  it('reserves enough air to absorb an under-reported cutout below API 30', () => {
    /*
     * Below Android 11 the inset comes from `systemWindowInsetTop`, which is the
     * status bar height and can be SHORTER than the display cutout. There is no
     * inset to correct there, so the fixed term has to cover the shortfall. 24 is
     * one status bar's worth.
     */
    expect(HERO_HEADER_BREATHING_ROOM).toBeGreaterThanOrEqual(24);
  });

  it('still accounts for the bottom edge, since it accounts for the top', () => {
    expect(cardsTab).toMatch(/tabBarClearance/);
  });
});

/* ── 2. One create-card control, not two ────────────────────────────────────── */

describe('2: the create-card CTA exists once', () => {
  it('has no floating button in the hero', () => {
    expect(cardsTab).not.toContain('newCardBtn');
    expect(cardsTab).not.toContain('newCardText');
  });

  it('offers nothing at all inside the hero gradient', () => {
    /*
     * Stronger than checking for one style name: the defect was a control in the
     * hero, and asserting on the region rather than on the implementation means a
     * differently-named replacement is caught too.
     */
    const open = cardsTab.indexOf('<LinearGradient');
    const close = cardsTab.indexOf('</LinearGradient>');
    expect(open).toBeGreaterThan(-1);
    const hero = cardsTab.slice(open, close);
    expect(hero).not.toContain('create-card');
    expect(hero).not.toContain('TouchableOpacity');
  });

  it('keeps the words the customer was shown, now in the management list', () => {
    /*
     * "+ New Card" was the hero pill's label, then the quick action row's. It is now a management
     * row reading "Request New Card" — still the customer's own words, and no longer competing for
     * attention with the three things they came to the tab to do.
     *
     * Creating a card is not a primary action: it happens once or twice in the life of an account,
     * where adding money happens weekly. It sat in the same visual weight as Fund and Freeze.
     */
    const open = cardsTab.indexOf('manageActions: ManageAction[]');
    const close = cardsTab.indexOf('];', open);
    const row = cardsTab.slice(open, close);
    expect(row).toContain("label: 'Request New Card'");
    expect(row).toContain("router.push('/create-card')");
  });

  it('routes to /create-card from exactly two places, which cannot both be on screen', () => {
    /*
     * The quick action row (cards exist) and the empty state (no cards). They are
     * mutually exclusive branches, so the customer is never shown two.
     */
    const hits = [...cardsTab.matchAll(/'\/create-card'/g)].length;
    expect(hits).toBe(2);
    expect(cardsTab).toMatch(/cards\.length === 0/);
  });
});

/* ── 3. The cardholder name fits ─────────────────────────────────────────────── */

describe('3: a full cardholder name is never truncated', () => {
  const holder = (() => {
    const at = cardItem.indexOf('CARD HOLDER');
    return cardItem.slice(at, cardItem.indexOf('</View>', at));
  })();

  it('scales the type down instead of dropping the tail', () => {
    expect(holder).toContain('adjustsFontSizeToFit');
  });

  it('bounds the shrink, so the name stays legible rather than becoming a smudge', () => {
    const m = holder.match(/minimumFontScale=\{([\d.]+)\}/);
    expect(m, 'adjustsFontSizeToFit without a minimumFontScale can shrink to nothing').toBeTruthy();
    const scale = Number(m![1]);
    expect(scale).toBeGreaterThanOrEqual(0.6);
    expect(scale).toBeLessThan(1);
    // 11.5pt base — the floor has to stay above the point where embossed weight
    // stops resolving on a 1x screen.
    expect(numberIn(cardItem, 'fieldValue', 'fontSize') * scale).toBeGreaterThanOrEqual(8);
  });

  it('keeps numberOfLines, which both props require to do anything', () => {
    expect(holder).toContain('numberOfLines={1}');
  });

  it('does not re-cap the field width', () => {
    // `maxWidth: 96` was the original cause: it truncated a name while leaving
    // empty space to its right.
    expect(styleBlock(cardItem, 'holderField')).not.toContain('maxWidth');
    expect(styleBlock(cardItem, 'holderField')).toContain('flex: 1');
  });
});

/* ── 4. A swipeable carousel with position dots ──────────────────────────────── */

describe('4: cards are paged sideways, and the count is visible', () => {
  it('the tab renders the carousel and no longer stacks a list of cards', () => {
    expect(cardsTab).toContain('<CardCarousel');
    expect(cardsTab).not.toContain('<FlatList');
    expect(cardsTab).not.toContain('ListHeaderComponent');
  });

  it('pages one full-width card at a time', () => {
    expect(carousel).toContain('horizontal');
    expect(carousel).toContain('pagingEnabled');
    // The page is the viewport width; the gutter is on the page, not the card.
    expect(carousel).toMatch(/styles\.page,\s*\{\s*width:\s*pageWidth\s*\}/);
    expect(styleBlock(carousel, 'page')).toContain('paddingHorizontal');
  });

  it('does not also set snapToInterval, which fights pagingEnabled', () => {
    /*
     * They are alternatives: `pagingEnabled` snaps in units of the scroll view's
     * width, `snapToInterval` in units you name. Setting both gives one gesture
     * two snap targets.
     */
    expect(carousel).not.toContain('snapToInterval');
  });

  it('shows dots only when there is somewhere to swipe to', () => {
    // One dot under one card is a control that cannot do anything, and it implies
    // cards the customer has not found.
    expect(carousel).toMatch(/cards\.length > 1/);
  });

  it('the dots are reachable, labelled, and readable without colour vision', () => {
    expect(carousel).toContain('accessibilityRole="button"');
    expect(carousel).toContain('pageDotLabel');
    expect(carousel).toMatch(/accessibilityState=\{\{\s*selected:/);
    expect(carousel).toContain('hitSlop');
    // The active dot changes SHAPE as well as colour — the width goes to 22 from
    // 7 — so the signal survives a colour-vision deficiency.
    expect(carousel).toMatch(/width:\s*22/);
    expect(carousel).toMatch(/width:\s*7/);
  });

  it('clamps the active index through the tested arithmetic, not inline division', () => {
    expect(carousel).toContain('pageIndexFromOffset');
    expect(carousel).toContain('pageOffset');
    // The expression this replaced. `Math.round(x / w)` overscrolls off both ends.
    expect(carousel).not.toMatch(/Math\.round\([^)]*contentOffset/);
  });

  it('renders every card up front, so a swipe never lands on a blank page', () => {
    expect(carousel).toContain('initialNumToRender');
    expect(carousel).toContain('windowSize');
  });
});

/* ── 4b. The actions below the carousel act on the card above them ───────────── */

describe('4b: Fund / Freeze / Manage operate on the active card', () => {
  it('the first-live-card handler is gone', () => {
    /*
     * `openFirstOrCreate` opened `cards.find(c => c.status !== 'terminated')` —
     * the first live card, whichever one you were looking at. Ambiguous under a
     * vertical stack; wrong under a carousel, where the buttons sit beneath one
     * specific card face.
     */
    expect(cardsTab).not.toContain('openFirstOrCreate');
    expect(cardsTab).not.toContain("cards.find((c) => c.status !== 'terminated')");
  });

  it('the carousel publishes the active card and the tab holds it', () => {
    expect(carousel).toContain('onActiveChange');
    expect(cardsTab).toContain('onActiveChange');
    expect(cardsTab).toMatch(/const target = activeCard \?\? cards\[0\]/);
  });

  it('memoises the callback, or the carousel republishes on every parent render', () => {
    expect(cardsTab).toMatch(/useCallback\(\(card: Card \| undefined\) => setActiveCard\(card\)/);
  });

  it('re-clamps when the list shrinks, not only when the offset changes', () => {
    // Terminating the last of three cards is not a scroll event.
    expect(carousel).toContain('cards.length');
    expect(carousel).toContain('clampPageIndex');
  });

  it('names the freeze action from the derived state, not raw status', () => {
    /*
     * `status === 'frozen'` covers a customer freeze AND a PulsePay one, and only
     * the first is theirs to lift — so reading it here would offer "Unfreeze" for
     * a freeze the detail screen then correctly refuses to lift.
     */
    expect(cardsTab).toContain("target?.state === 'FROZEN_BY_CUSTOMER'");
    expect(cardsTab).toMatch(/label: frozenByCustomer \? 'Unfreeze' : 'Freeze'/);
  });

  it('Fund is a shortcut to the funding form, not a fourth way to open the same screen', () => {
    expect(cardsTab).toMatch(/openTarget\(\{ intent: 'fund' \}\)/);
    expect(cardDetail).toMatch(/intent \?: string|intent\?: string/);
    // Generalised to cover `withdraw` too — see the next case for why both are here now.
    expect(cardDetail).toContain("intent === 'fund' || intent === 'withdraw'");
  });

  it('Withdraw is a shortcut on the same terms, because the detail screen no longer has one', () => {
    /*
     * The detail screen used to carry Fund and Withdraw directly beneath the revealed card number.
     * That screen exists to be READ — the number, the CVV, the billing address for a foreign
     * checkout — so money movement was moved off it.
     *
     * Withdraw had to move WITH Fund rather than after it: taking the button off the detail screen
     * while leaving no other entry point would have left money sitting on a card with no way to
     * take it off.
     */
    expect(cardsTab).toMatch(/openTarget\(\{ intent: 'withdraw' \}\)/);
    expect(cardDetail).not.toMatch(/title="Fund"/);
    expect(cardDetail).not.toMatch(/title="Withdraw"/);
  });

  it('a withdrawal shortcut is dropped for an empty card, not just an unusable one', () => {
    // Opening the form for a card with no balance means typing an amount to be refused for
    // something the screen already knew. Funding has no such condition.
    expect(cardDetail).toContain("(moneyIntent === 'fund' || balance > 0)");
  });

  it('the shortcut waits for the card and is dropped if it cannot be funded', () => {
    /*
     * Applying the intent in `useState`'s initialiser would open the funding form
     * for a frozen or terminated card, because on the first render the card has
     * not loaded and nothing knows. The customer would type an amount and be
     * refused for a state the screen already knew about.
     *
     * The effect now waits on `cardsQ.isLoading` rather than on `!card` — a card id that is
     * not in the list must still resolve so the render can reach "Card not found." instead of
     * spinning forever — and it clears `resolvingFundIntent` so the render shows a spinner,
     * not the detail screen, until the destination is known. That last part is the flash fix:
     * `card-alerts`/`cardSectionPinGate` covers it in full, this only checks the safety
     * property that an unusable card is never opened onto the funding form.
     */
    const at = cardDetail.indexOf('fundIntentApplied');
    expect(at, 'no one-shot guard on the fund intent').toBeGreaterThan(-1);
    const effect = cardDetail.slice(at, cardDetail.indexOf('}, [moneyIntent', at));
    expect(effect).toContain('cardsQ.isLoading');
    /*
     * Only a usable card opens either form. The condition now also covers `withdraw`, which is
     * additionally gated on a balance — see the case above.
     */
    expect(effect).toMatch(
      /moneyIntent && card && cardUsable && \(moneyIntent === 'fund' \|\| balance > 0\)/,
    );
    /*
     * The management intents are deliberately NOT gated on usability: reading your limits or your
     * transaction history is something you can do on a frozen or empty card, and refusing that would
     * invent a restriction the server does not have.
     */
    expect(effect).toMatch(/if \(viewIntent && card\)/);
    // One-shot: without it, closing the form back to `detail` is undone at once.
    expect(effect).toContain('fundIntentApplied.current = true');
    expect(cardDetail).not.toMatch(/useState<Mode>\(intent/);
  });
});

/* ── 5. Portfolio Value ──────────────────────────────────────────────────────── */

describe('5: Portfolio Value is legible and the currencies are separated', () => {
  it('sits on its own elevated surface', () => {
    /*
     * A drop shadow is invisible against a near-black gradient, so elevation is a
     * lighter fill plus a defined edge.
     */
    const panel = styleBlock(cardsTab, 'portfolioPanel');
    expect(panel).toContain('backgroundColor');
    expect(panel).toContain('borderWidth');
    expect(panel).toContain('borderRadius');
  });

  it('every caption on the hero clears the alpha it was reported at', () => {
    /*
     * As shipped: the section label at 0.40 and both currency captions at 0.35
     * white on a #161D2B gradient — roughly 2.1:1, where AA for small text is
     * 4.5:1. The largest number on the screen sat above a caption that could not
     * be read to tell you what currency it was in.
     */
    expect(whiteAlpha(cardsTab, 'portfolioLabel')).toBeGreaterThanOrEqual(0.6);
    expect(whiteAlpha(cardsTab, 'portfolioCaption')).toBeGreaterThanOrEqual(0.6);
    expect(whiteAlpha(cardsTab, 'heroSub')).toBeGreaterThanOrEqual(0.6);
    expect(whiteAlpha(cardsTab, 'pillText')).toBeGreaterThanOrEqual(0.8);
  });

  it('sets the captions at a size that resolves', () => {
    // 9.5pt with 0.8 tracking was decorative. These carry the currency.
    expect(numberIn(cardsTab, 'portfolioCaption', 'fontSize')).toBeGreaterThanOrEqual(10.5);
  });

  it('separates NGN from USD with a rule rather than a gap', () => {
    /*
     * Was two figures side by side with `gap: 20` and a hairline between them,
     * which read as one crowded row. NGN is now the primary figure and USD a
     * labelled secondary row beneath a full-width rule.
     */
    const rule = styleBlock(cardsTab, 'portfolioRule');
    expect(rule).toContain('backgroundColor');
    expect(rule).toMatch(/marginTop|marginBottom/);
    expect(cardsTab).toContain('portfolioSecondary');
    // The cramped arrangement, gone.
    expect(cardsTab).not.toContain('portfolioDivider');
    expect(cardsTab).not.toMatch(/marginTop:\s*-\d/);
  });

  it('gives the naira figure clear primacy', () => {
    expect(numberIn(cardsTab, 'portfolioNgn', 'fontSize')).toBeGreaterThan(
      numberIn(cardsTab, 'portfolioUsd', 'fontSize') * 1.4,
    );
  });

  it('shrinks a large portfolio instead of wrapping it out of the panel', () => {
    // Tens of millions of naira is thirteen glyphs plus separators and a sign. At
    // a fixed size that wraps and pushes the rule and the USD row out of the card.
    const at = cardsTab.indexOf('styles.portfolioNgn');
    const el = cardsTab.slice(at, cardsTab.indexOf('>', at));
    expect(el).toContain('adjustsFontSizeToFit');
    expect(el).toContain('numberOfLines={1}');
  });
});


describe('the action hierarchy: three primary pills, then a management list', () => {
  const pillBlock = () => {
    const open = cardsTab.indexOf('pillActions: PillAction[]');
    expect(open, 'the primary action row moved').toBeGreaterThan(-1);
    return cardsTab.slice(open, cardsTab.indexOf('];', open));
  };
  const manageBlock = () => {
    const open = cardsTab.indexOf('manageActions: ManageAction[]');
    expect(open, 'the management list moved').toBeGreaterThan(-1);
    return cardsTab.slice(open, cardsTab.indexOf('];', open));
  };

  it('offers exactly the three things somebody opens this tab to do', () => {
    /*
     * Money on, money off, stop the card. The five-tile grid this replaces gave equal weight to
     * "New Card" — something that happens once or twice in the life of an account — and to adding
     * money, which happens weekly. Nothing read as primary because everything was styled the same.
     */
    const block = pillBlock();
    expect(block).toContain("label: 'Add Money'");
    expect(block).toContain("label: 'Withdraw'");
    expect(block).toMatch(/label: frozenByCustomer \? 'Unfreeze' : 'Freeze'/);
    expect([...block.matchAll(/label:/g)]).toHaveLength(3);
  });

  it('says "Add Money" rather than "Fund"', () => {
    // Funding is what the ledger does; adding money is what the customer does.
    expect(pillBlock()).not.toContain("label: 'Fund'");
  });

  it('makes one of them visibly primary', () => {
    /*
     * The grid rendered every label in `mutedForeground` on a card background — the lowest-contrast
     * text on the screen, on the controls most likely to be pressed.
     */
    expect(pillBlock()).toContain("emphasis: 'primary'");
    expect(cardsTab).toContain('backgroundColor: colors.primary');
    expect(cardsTab).toContain('colors.primaryForeground');
  });

  it('has a management list of three rows, replacing the icon grid', () => {
    const block = manageBlock();
    expect(block).toContain("label: 'Card Details & Limits'");
    expect(block).toContain("label: 'Card Transaction History'");
    expect(block).toContain("label: 'Request New Card'");
    expect([...block.matchAll(/label:/g)]).toHaveLength(3);
    // The grid is gone, not merely hidden.
    expect(cardsTab).not.toContain('quickActions');
    expect(cardsTab).not.toContain('styles.actionItem');
  });

  it('sends every management row somewhere DIFFERENT', () => {
    /*
     * The grid had "Freeze" and "Manage" both landing on the detail screen in the identical state —
     * two controls for one outcome, which is the duplication this tab was rebuilt to remove and
     * which had crept back.
     */
    const block = manageBlock();
    expect(block).toContain("intent: 'card-controls'");
    expect(block).toContain("intent: 'transactions'");
    expect(block).toContain("router.push('/create-card')");
  });

  it('truncates no button label anywhere on the tab', () => {
    /*
     * "Card Transaction History" cannot be rendered under a 16px icon in a fifth of the screen
     * width, and clipping it to "Card Transact…" is how an app stops looking like a bank.
     *
     * The one remaining `numberOfLines` is on the portfolio VALUE, which pairs it with
     * `adjustsFontSizeToFit` — that shrinks a long amount rather than cutting it off, which is the
     * opposite behaviour and correct for a number.
     */
    const clipped = [...cardsTab.matchAll(/numberOfLines/g)];
    expect(clipped).toHaveLength(1);
    const at = cardsTab.indexOf('numberOfLines');
    expect(cardsTab.slice(at, at + 120)).toContain('adjustsFontSizeToFit');
  });

  it('lets a pill wrap rather than clip when the text needs more room', () => {
    // A large accessibility font must move a pill to a second line, not shave its label.
    const styles = cardsTab.slice(cardsTab.indexOf('primaryActionRow: {'));
    expect(styles.slice(0, 260)).toContain("flexWrap: 'wrap'");
  });
});
