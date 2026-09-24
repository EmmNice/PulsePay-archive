import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { computeScreenLayout, HERO_HEADER_BREATHING_ROOM } from '../../lib/layout';

const MOBILE = path.resolve(__dirname, '..', '..');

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

function styleBlock(source: string, name: string): string {
  const at = source.search(new RegExp(`\\b${name}:\\s*\\{`));
  expect(at, `no \`${name}\` style declared`).toBeGreaterThan(-1);
  const open = source.indexOf('{', at);
  const close = source.indexOf('}', open);
  return source.slice(open, close + 1);
}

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

describe('1: the hero title does not collide with the status bar', () => {
  it('takes its top padding from the derived hero term, not a number at the call site', () => {
    expect(cardsTab).toMatch(/paddingTop:\s*heroTopPad/);
    expect(cardsTab).not.toMatch(/topPad\s*\+\s*\d/);
  });

  it('leaves more room than the bare inset, on every device shape', () => {
    const devices = [
      { top: 59, bottom: 34 },
      { top: 47, bottom: 34 },
      { top: 20, bottom: 0 },
      { top: 24, bottom: 24 },
      { top: 40, bottom: 48 },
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
    expect(HERO_HEADER_BREATHING_ROOM).toBeGreaterThanOrEqual(24);
  });

  it('still accounts for the bottom edge, since it accounts for the top', () => {
    expect(cardsTab).toMatch(/tabBarClearance/);
  });
});

describe('2: the create-card CTA exists once', () => {
  it('has no floating button in the hero', () => {
    expect(cardsTab).not.toContain('newCardBtn');
    expect(cardsTab).not.toContain('newCardText');
  });

  it('offers nothing at all inside the hero gradient', () => {
    const open = cardsTab.indexOf('<LinearGradient');
    const close = cardsTab.indexOf('</LinearGradient>');
    expect(open).toBeGreaterThan(-1);
    const hero = cardsTab.slice(open, close);
    expect(hero).not.toContain('create-card');
    expect(hero).not.toContain('TouchableOpacity');
  });

  it('keeps the words the customer was shown, now in the management list', () => {
    const open = cardsTab.indexOf('manageActions: ManageAction[]');
    const close = cardsTab.indexOf('];', open);
    const row = cardsTab.slice(open, close);
    expect(row).toContain("label: 'Request New Card'");
    expect(row).toContain("router.push('/create-card')");
  });

  it('routes to /create-card from exactly two places, which cannot both be on screen', () => {
    const hits = [...cardsTab.matchAll(/'\/create-card'/g)].length;
    expect(hits).toBe(2);
    expect(cardsTab).toMatch(/cards\.length === 0/);
  });
});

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
    expect(numberIn(cardItem, 'fieldValue', 'fontSize') * scale).toBeGreaterThanOrEqual(8);
  });

  it('keeps numberOfLines, which both props require to do anything', () => {
    expect(holder).toContain('numberOfLines={1}');
  });

  it('does not re-cap the field width', () => {
    expect(styleBlock(cardItem, 'holderField')).not.toContain('maxWidth');
    expect(styleBlock(cardItem, 'holderField')).toContain('flex: 1');
  });
});

describe('4: cards are paged sideways, and the count is visible', () => {
  it('the tab renders the carousel and no longer stacks a list of cards', () => {
    expect(cardsTab).toContain('<CardCarousel');
    expect(cardsTab).not.toContain('<FlatList');
    expect(cardsTab).not.toContain('ListHeaderComponent');
  });

  it('pages one full-width card at a time', () => {
    expect(carousel).toContain('horizontal');
    expect(carousel).toContain('pagingEnabled');
    expect(carousel).toMatch(/styles\.page,\s*\{\s*width:\s*pageWidth\s*\}/);
    expect(styleBlock(carousel, 'page')).toContain('paddingHorizontal');
  });

  it('does not also set snapToInterval, which fights pagingEnabled', () => {
    expect(carousel).not.toContain('snapToInterval');
  });

  it('shows dots only when there is somewhere to swipe to', () => {
    expect(carousel).toMatch(/cards\.length > 1/);
  });

  it('the dots are reachable, labelled, and readable without colour vision', () => {
    expect(carousel).toContain('accessibilityRole="button"');
    expect(carousel).toContain('pageDotLabel');
    expect(carousel).toMatch(/accessibilityState=\{\{\s*selected:/);
    expect(carousel).toContain('hitSlop');
    expect(carousel).toMatch(/width:\s*22/);
    expect(carousel).toMatch(/width:\s*7/);
  });

  it('clamps the active index through the tested arithmetic, not inline division', () => {
    expect(carousel).toContain('pageIndexFromOffset');
    expect(carousel).toContain('pageOffset');
    expect(carousel).not.toMatch(/Math\.round\([^)]*contentOffset/);
  });

  it('renders every card up front, so a swipe never lands on a blank page', () => {
    expect(carousel).toContain('initialNumToRender');
    expect(carousel).toContain('windowSize');
  });
});

describe('4b: Fund / Freeze / Manage operate on the active card', () => {
  it('the first-live-card handler is gone', () => {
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
    expect(carousel).toContain('cards.length');
    expect(carousel).toContain('clampPageIndex');
  });

  it('names the freeze action from the derived state, not raw status', () => {
    expect(cardsTab).toContain("target?.state === 'FROZEN_BY_CUSTOMER'");
    expect(cardsTab).toMatch(/label: frozenByCustomer \? 'Unfreeze' : 'Freeze'/);
  });

  it('Fund is a shortcut to the funding form, not a fourth way to open the same screen', () => {
    expect(cardsTab).toMatch(/openTarget\(\{ intent: 'fund' \}\)/);
    expect(cardDetail).toMatch(/intent \?: string|intent\?: string/);
    expect(cardDetail).toContain("intent === 'fund' || intent === 'withdraw'");
  });

  it('Withdraw is a shortcut on the same terms, because the detail screen no longer has one', () => {
    expect(cardsTab).toMatch(/openTarget\(\{ intent: 'withdraw' \}\)/);
    expect(cardDetail).not.toMatch(/title="Fund"/);
    expect(cardDetail).not.toMatch(/title="Withdraw"/);
  });

  it('a withdrawal shortcut is dropped for an empty card, not just an unusable one', () => {
    expect(cardDetail).toContain("(moneyIntent === 'fund' || balance > 0)");
  });

  it('the shortcut waits for the card and is dropped if it cannot be funded', () => {
    const at = cardDetail.indexOf('fundIntentApplied');
    expect(at, 'no one-shot guard on the fund intent').toBeGreaterThan(-1);
    const effect = cardDetail.slice(at, cardDetail.indexOf('}, [moneyIntent', at));
    expect(effect).toContain('cardsQ.isLoading');
    expect(effect).toMatch(
      /moneyIntent && card && cardUsable && \(moneyIntent === 'fund' \|\| balance > 0\)/,
    );
    expect(effect).toMatch(/if \(viewIntent && card\)/);
    expect(effect).toContain('fundIntentApplied.current = true');
    expect(cardDetail).not.toMatch(/useState<Mode>\(intent/);
  });
});

describe('5: the portfolio dashboard is gone, replaced by the active card\'s balance', () => {
  it('has no portfolio panel left', () => {
    expect(cardsTab).not.toContain('PORTFOLIO VALUE');
    expect(cardsTab).not.toContain('portfolioPanel');
    for (const dead of ['portfolioLabel', 'portfolioNgn', 'portfolioCaption', 'portfolioRule', 'portfolioSecondary', 'portfolioUsd']) {
      expect(cardsTab, `${dead} survived`).not.toContain(dead);
    }
  });

  it('shows the balance of the card the customer is looking at', () => {
    const at = cardsTab.indexOf('card-available-balance');
    expect(at).toBeGreaterThan(-1);
    const block = cardsTab.slice(at, at + 900);
    expect(block).toContain('Available balance');
    expect(block).toContain('target.currency');
  });

  it('sits between the card and the actions, so it reads as belonging to the card', () => {
    const balance = cardsTab.indexOf('card-available-balance');
    const carousel = cardsTab.indexOf('<CardCarousel');
    const actions = cardsTab.indexOf('primaryActionRow');
    expect(carousel).toBeLessThan(balance);
    expect(balance).toBeLessThan(actions);
  });

  it('shrinks a long amount rather than clipping it', () => {
    const at = cardsTab.indexOf('card-available-balance');
    const block = cardsTab.slice(at, at + 900);
    expect(block).toContain('adjustsFontSizeToFit');
    expect(block).toContain('numberOfLines');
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
    const block = pillBlock();
    expect(block).toContain("label: 'Add Money'");
    expect(block).toContain("label: 'Withdraw'");
    expect(block).toMatch(/label: frozenByCustomer \? 'Unfreeze' : 'Freeze'/);
    expect([...block.matchAll(/label:/g)]).toHaveLength(3);
  });

  it('says "Add Money" rather than "Fund"', () => {
    expect(pillBlock()).not.toContain("label: 'Fund'");
  });

  it('makes one of them visibly primary', () => {
    expect(pillBlock()).toContain("emphasis: 'primary'");
    expect(cardsTab).toContain('backgroundColor: colors.primary');
    expect(cardsTab).toContain('colors.primaryForeground');
  });

  it('has a management list of four rows, replacing the icon grid', () => {
    const block = manageBlock();
    expect(block).toContain("label: 'Card Details'");
    expect(block).toContain("label: 'Transactions'");
    expect(block).toContain("label: 'Settings'");
    expect(block).toContain("label: 'Request New Card'");
    expect([...block.matchAll(/label:/g)]).toHaveLength(4);
    expect(cardsTab).not.toContain('quickActions');
    expect(cardsTab).not.toContain('styles.actionItem');
  });

  it('sends every management row somewhere DIFFERENT', () => {
    const block = manageBlock();
    expect(block).toContain("intent: 'reveal'");
    expect(block).toContain("intent: 'transactions'");
    expect(block).toContain("intent: 'settings'");
    expect(block).toContain("router.push('/create-card')");
  });

  it('truncates no button label anywhere on the tab', () => {
    const clipped = [...cardsTab.matchAll(/numberOfLines/g)];
    expect(clipped).toHaveLength(1);
    const at = cardsTab.indexOf('numberOfLines');
    expect(cardsTab.slice(at, at + 120)).toContain('adjustsFontSizeToFit');
  });

  it('lets a pill wrap rather than clip when the text needs more room', () => {
    const styles = cardsTab.slice(cardsTab.indexOf('primaryActionRow: {'));
    expect(styles.slice(0, 260)).toContain("flexWrap: 'wrap'");
  });
});
