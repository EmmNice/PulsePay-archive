import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'components', 'PromoBanner.tsx'),
  'utf8',
);
const SUPPORT_SOURCE = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'app', 'support', 'index.tsx'),
  'utf8',
);
const HOME_SOURCE = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'app', '(tabs)', 'index.tsx'),
  'utf8',
);

describe('PromoBanner navigation', () => {
  it('keeps every active campaign manually reachable', () => {
    expect(SOURCE).toContain('const banners = data ?? []');
    expect(SOURCE).toContain('promo-banner-previous');
    expect(SOURCE).toContain('promo-banner-next');
    expect(SOURCE).toContain('Previous promotion');
    expect(SOURCE).toContain('Next promotion');
    expect(SOURCE).toMatch(/banners\.length > 1/);
    expect(SOURCE).not.toContain('data?.[0]');
  });

  it('never changes campaigns automatically or polls for them', () => {
    expect(SUPPORT_SOURCE).toContain('<PromoBanner placement="support" />');
    for (const consumer of [SOURCE, HOME_SOURCE]) {
      expect(consumer).toContain('refetchInterval: false');
    }
    expect(SOURCE).not.toMatch(/setInterval|setTimeout/);
    expect(SOURCE).not.toMatch(/useEffect\s*\([^)]*setCurrent/);
  });

  it('exposes accessible controls and the current position', () => {
    expect(SOURCE).toMatch(/accessibilityRole="button"[\s\S]*accessibilityLabel="Previous promotion"/);
    expect(SOURCE).toMatch(/accessibilityRole="button"[\s\S]*accessibilityLabel="Next promotion"/);
    expect(SOURCE).toContain('accessibilityLiveRegion="polite"');
    expect(SOURCE).toContain('Promotion ${currentIndex + 1} of ${banners.length}');
  });
});
