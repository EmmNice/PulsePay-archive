/**
 * The support centre arrives in one piece, or it does not arrive.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported: *"support screen doesn't load automatically, it loads one after the other — I thought you
 * fixed this issue on all PulsePay app"*. The second half is the important half.
 *
 * ## It was never a waterfall
 *
 * All three server-driven sections start together and none waits on another; there was no `enabled`
 * gate and no chained request. What made it look sequential is that each section had its OWN loading
 * gate, and the three gates reserved three different heights:
 *
 *   · the notice banner reserved 150px, then collapsed to 0 for the great majority of accounts, which
 *     have no active notice — and it sits at the TOP, so its collapse dragged the whole screen up;
 *   · the taxonomy showed a centred ~24px spinner, then replaced it with three rows of 92px tiles;
 *   · "My feedback" had a four-way branch whose spinner, empty card and populated row are all
 *     different heights again.
 *
 * Three independently honest loading states adding up to a screen that moves three times.
 *
 * ## Why the fix had to change `dashboardState.ts` too
 *
 * The dashboard had been fixed months earlier — and the customer had noticed, which is what *"I
 * thought you fixed this issue on all PulsePay app"* means. But the rule was written as
 * `shouldShowDashboardSkeleton({ wallet, transactions, account })`: a signature only one screen can
 * ever satisfy. The reasoning inside it was never about wallets, so no other screen could reuse it and
 * every other screen kept the piecemeal reveal. That is the actual defect this file guards against —
 * a general rule locked inside a specific signature.
 */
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

/** Line comments first — a line comment containing slash-star would otherwise open a phantom block. */
const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

const SCREEN = read('app/support/index.tsx');
const SCREEN_CODE = codeOnly(SCREEN);
const SKELETON = read('components/SupportSkeleton.tsx');

/**
 * The skeleton's exported constants, read out of its SOURCE rather than imported.
 *
 * `components/SupportSkeleton.tsx` imports `react-native`, whose Flow-typed `index.js` uses
 * `import typeof`, which the Vitest transform in this package cannot parse — the same limitation
 * documented in `dashboardContrast.test.ts` and the reason there is no renderer here. Reading the
 * declaration is the available substitute, and it fails loudly if a constant is renamed or removed.
 */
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
    /*
     * A skeleton cannot express "unavailable", so holding one over a dead endpoint is a lie shaped
     * like patience. The section states its own failure instead — the support screen's cases card has
     * a "Try again" for exactly this.
     */
    expect(shouldHoldForOnePaint({ sections: [settled, failed, settled] })).toBe(false);
  });

  it('gives up after the reveal budget', () => {
    /*
     * Waiting for everything is right when everything is a moment away and wrong when one request has
     * stalled. Past the budget, real content with one section still filling in beats a grey box.
     */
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
    /*
     * Asserted behaviourally, not by reading the source: for every combination of the three sections
     * the two functions must agree. That is what stops the dashboard quietly acquiring different
     * semantics from every other screen — which is precisely how the support screen ended up with the
     * old behaviour after the dashboard was fixed.
     */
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
    /*
     * All three, or the gate is decoration — a section left out still arrives on its own afterwards,
     * which is the reported defect. The banner is included precisely because it is at the TOP: its
     * late arrival or late collapse moves everything below it.
     */
    expect(SCREEN_CODE).toContain('shouldHoldForOnePaint({');
    const gateAt = SCREEN_CODE.indexOf('shouldHoldForOnePaint({');
    /* Searched FROM the call site: both names also appear in the import list above it. */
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
    /*
     * Otherwise the fix trades one shift for another: a skeleton with no banner block, then a content
     * pass that immediately reserves 150px. `PromoBanner` reserves while `isPending`; the screen has
     * to do the same, off the same cache entry.
     */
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
    /*
     * A timer that restarted on refetch could hold the skeleton open indefinitely — this screen polls
     * its cases every 20 seconds. An empty dependency array is the property.
     */
    expect(SCREEN_CODE).toMatch(/setWaitedPastBudget\(true\), REVEAL_BUDGET_MS\);[\s\S]{0,120}\}, \[\]\);/);
  });
});

describe('one cache entry for the banner, two readers', () => {
  it('the screen and the component both go through the shared spec', () => {
    /*
     * The screen runs the banner query so its gate can reserve the slot; the component runs it to draw
     * the banner. A hand-written second copy that drifted on the key or the staleTime would give them
     * separate entries — the gate waiting on one response while the banner drew from another, with the
     * layout shift back and an extra request behind it. Home got away with a hardcoded copy because it
     * has one placement; a second hardcoded copy is how the first drift happens.
     */
    expect(SCREEN_CODE).toContain("bannerQuerySpec('support')");
    expect(codeOnly(read('components/PromoBanner.tsx'))).toContain('bannerQuerySpec(placement)');
  });

  it('keys on the placement, so support and home do not overwrite each other', () => {
    expect(bannerQuerySpec('support').key).toEqual(['active-banners', 'support']);
    expect(bannerQuerySpec('home').key).toEqual(['active-banners', 'home']);
    expect(bannerQuerySpec('support').path).toContain('placement=support');
  });

  it('agrees with the dashboard spec it replaces for the home placement', () => {
    /*
     * `DASHBOARD_QUERIES.banners` is the hardcoded home copy, still read by the dashboard's prefetch
     * list. If this function disagreed with it, the prefetch would warm a key nothing asks for — a
     * no-op that looks like a working optimisation.
     */
    const dashboard = read('lib/dashboardQueries.ts');
    expect(dashboard).toContain("key: ['active-banners', 'home']");
    expect(bannerQuerySpec('home').staleTime).toBe(60_000);
    expect(bannerQuerySpec('home').retry).toBe(false);
  });
});

describe('the skeleton is the same height as what replaces it', () => {
  /*
   * The whole mechanism. Everything BELOW the gated sections — "Help you may need", the live-chat
   * button — is local and paints immediately either way, so if the skeleton were shorter than the
   * content the static half would still be shoved down when the content landed, and the fix would have
   * moved the shift rather than removed it.
   *
   * The numbers are duplicated from the screen's stylesheet, the same trade `DashboardSkeleton` makes;
   * these assertions are what makes the duplication safe.
   */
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
    /*
     * `TOPIC_LIMIT` is 8 and the grid appends a "More" tile, so nine. A count rather than a row count,
     * so this stays correct if the limit changes — the tiles wrap themselves.
     */
    const limit = Number(SCREEN.match(/const TOPIC_LIMIT = (\d+)/)?.[1]);
    expect(limit).toBe(8);
    expect(SUPPORT_SKELETON_TILE_COUNT).toBe(limit + 1);
  });

  it('matches the banner height PromoBanner reserves', () => {
    const banner = read('components/PromoBanner.tsx');
    expect(styleNumber(banner, 'reserved', 'height')).toBe(SUPPORT_SKELETON_BANNER_HEIGHT);
  });

  it('reserves a feedback row about the height of the real one', () => {
    /*
     * `paddingVertical: 15` twice plus a 34px icon is 64. Asserted as arithmetic against the real
     * style rather than as a magic number, because the row's padding is the thing that would change.
     */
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
