import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  REVEAL_BUDGET_MS,
  shouldHoldForOnePaint,
  shouldReserveBannerSlot,
  shouldShowDashboardSkeleton,
} from '../dashboardState';
import { bannerQuerySpec } from '../dashboardQueries';

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

const SCREEN = read('app/support/index.tsx');
const SCREEN_CODE = codeOnly(SCREEN);
const SKELETON = read('components/SupportSkeleton.tsx');

const skeletonConstant = (name: string): number => {
  const match = SKELETON.match(new RegExp(`export const ${name} = ([0-9_]+);`));
  expect(match, `${name} is not exported from SupportSkeleton.tsx`).not.toBeNull();
  return Number(match![1].replace(/_/g, ''));
};

const SUPPORT_SKELETON_BANNER_HEIGHT = skeletonConstant('SUPPORT_SKELETON_BANNER_HEIGHT');
const SUPPORT_SKELETON_TILE_HEIGHT = skeletonConstant('SUPPORT_SKELETON_TILE_HEIGHT');
const SUPPORT_SKELETON_TILE_COUNT = skeletonConstant('SUPPORT_SKELETON_TILE_COUNT');
const SUPPORT_SKELETON_FEEDBACK_HEIGHT = skeletonConstant('SUPPORT_SKELETON_FEEDBACK_HEIGHT');

const pending = { hasData: false, isPending: true, isError: false };
const settled = { hasData: true, isPending: false, isError: false };
const failed = { hasData: false, isPending: false, isError: true };

describe('shouldHoldForOnePaint', () => {
  it('holds while any section has no data yet', () => {
    expect(shouldHoldForOnePaint({ sections: [settled, settled, pending] })).toBe(true);
  });

  it('reveals once every section has answered', () => {
    expect(shouldHoldForOnePaint({ sections: [settled, settled, settled] })).toBe(false);
  });

  it('does not hold for a section that FAILED', () => {
    expect(shouldHoldForOnePaint({ sections: [settled, failed, settled] })).toBe(false);
  });

  it('gives up after the reveal budget', () => {
    expect(shouldHoldForOnePaint({ sections: [pending, pending], waitedPastBudget: true })).toBe(false);
  });

  it('never holds over content restored from disk', () => {
    expect(shouldHoldForOnePaint({ sections: [pending, pending], hydrated: true })).toBe(false);
  });

  it('reveals immediately when there is nothing to wait for', () => {
    expect(shouldHoldForOnePaint({ sections: [] })).toBe(false);
  });
});

describe('the dashboard rule and the general rule cannot drift', () => {
  it('shouldShowDashboardSkeleton is the general rule with three named sections', () => {
    const states = [pending, settled, failed];
    for (const wallet of states) {
      for (const transactions of states) {
        for (const account of states) {
          for (const hydrated of [undefined, true]) {
            for (const waitedPastBudget of [undefined, true]) {
              expect(
                shouldShowDashboardSkeleton({ wallet, transactions, account, hydrated, waitedPastBudget }),
                JSON.stringify({ wallet, transactions, account, hydrated, waitedPastBudget }),
              ).toBe(
                shouldHoldForOnePaint({
                  sections: [wallet, transactions, account],
                  hydrated,
                  waitedPastBudget,
                }),
              );
            }
          }
        }
      }
    }
  });
});

describe('the support screen holds all three sections behind one gate', () => {
  it('gates on the cases, the taxonomy AND the banner', () => {
    expect(SCREEN_CODE).toContain('shouldHoldForOnePaint({');
    const gateAt = SCREEN_CODE.indexOf('shouldHoldForOnePaint({');
    const gate = SCREEN_CODE.slice(gateAt, SCREEN_CODE.indexOf('shouldReserveBannerSlot({', gateAt));
    expect(gate).toContain('isPending,');
    expect(gate).toContain('taxonomyQ.isPending');
    expect(gate).toContain('bannerQ.isPending');
  });

  it('renders one skeleton instead of three loading states', () => {
    expect(SCREEN_CODE).toContain('{holdForOnePaint ? (');
    expect(SCREEN_CODE).toContain('<SupportSkeleton reserveBanner={reserveBanner} />');
  });

  it('reserves the banner slot under the same predicate the banner itself uses', () => {
    expect(SCREEN_CODE).toContain('shouldReserveBannerSlot({');
    expect(codeOnly(read('components/PromoBanner.tsx'))).toContain(
      'return isPending ? <View style={styles.reserved} /> : null;',
    );
  });

  it('bounds the wait with the shared budget rather than a local number', () => {
    expect(SCREEN_CODE).toContain('REVEAL_BUDGET_MS');
    expect(REVEAL_BUDGET_MS).toBe(2500);
  });

  it('sets the budget timer once from mount, not per request', () => {
    expect(SCREEN_CODE).toMatch(/setWaitedPastBudget\(true\), REVEAL_BUDGET_MS\);[\s\S]{0,120}\}, \[\]\);/);
  });
});

describe('one cache entry for the banner, two readers', () => {
  it('the screen and the component both go through the shared spec', () => {
    expect(SCREEN_CODE).toContain("bannerQuerySpec('support')");
    expect(codeOnly(read('components/PromoBanner.tsx'))).toContain('bannerQuerySpec(placement)');
  });

  it('keys on the placement, so support and home do not overwrite each other', () => {
    expect(bannerQuerySpec('support').key).toEqual(['active-banners', 'support']);
    expect(bannerQuerySpec('home').key).toEqual(['active-banners', 'home']);
    expect(bannerQuerySpec('support').path).toContain('placement=support');
  });

  it('agrees with the dashboard spec it replaces for the home placement', () => {
    const dashboard = read('lib/dashboardQueries.ts');
    expect(dashboard).toContain("key: ['active-banners', 'home']");
    expect(bannerQuerySpec('home').staleTime).toBe(60_000);
    expect(bannerQuerySpec('home').retry).toBe(false);
  });
});

describe('the skeleton is the same height as what replaces it', () => {
  const styleNumber = (source: string, key: string, prop: string): number | null => {
    const block = source.slice(source.indexOf(`${key}: {`));
    const match = block.slice(0, 400).match(new RegExp(`${prop}:\\s*([0-9.]+)`));
    return match ? Number(match[1]) : null;
  };

  it('matches the topic tile height', () => {
    expect(styleNumber(SCREEN, 'topicTile', 'minHeight')).toBe(SUPPORT_SKELETON_TILE_HEIGHT);
  });

  it('matches the topic tile width, so the tiles wrap onto the same rows', () => {
    expect(SCREEN).toContain("width: '31.5%'");
    expect(SKELETON).toContain('width="31.5%"');
  });

  it('reserves a tile for every category plus More', () => {
    const limit = Number(SCREEN.match(/const TOPIC_LIMIT = (\d+)/)?.[1]);
    expect(limit).toBe(8);
    expect(SUPPORT_SKELETON_TILE_COUNT).toBe(limit + 1);
  });

  it('matches the banner height PromoBanner reserves', () => {
    const banner = read('components/PromoBanner.tsx');
    expect(styleNumber(banner, 'reserved', 'height')).toBe(SUPPORT_SKELETON_BANNER_HEIGHT);
  });

  it('reserves a feedback row about the height of the real one', () => {
    const padding = styleNumber(SCREEN, 'summaryRow', 'paddingVertical') ?? 0;
    const icon = styleNumber(SCREEN, 'summaryIcon', 'height') ?? 0;
    expect(padding * 2 + icon).toBe(SUPPORT_SKELETON_FEEDBACK_HEIGHT);
  });

  it('uses the screen\'s own section gaps, so blocks sit where sections will', () => {
    expect(SCREEN).toContain('content: { paddingHorizontal: 20, paddingTop: 6, gap: 24 }');
    expect(SKELETON).toContain('root: { gap: 24 }');
    expect(SCREEN).toContain('section: { gap: 12 }');
    expect(SKELETON).toContain('section: { gap: 12 }');
  });
});
