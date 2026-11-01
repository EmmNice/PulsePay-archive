import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('"The Latest" on the home screen', () => {
  const home = read('app/(tabs)/index.tsx');
  const carousel = read('components/LatestCarousel.tsx');

  it('sits directly under the promo banner', () => {
    expect(home).toMatch(/<PromoBanner \/>\s*<LatestCarousel \/>/);
  });

  it('reads what the staff console published', () => {
    expect(carousel).toContain("'/api/content/latest'");
  });

  it('renders nothing when nothing is published, so Home has no empty gap', () => {
    expect(carousel).toContain('if (items.length === 0) return null;');
  });

  it('opens only in-app screens from the shared registry, or https links', () => {
    expect(carousel).toContain('resolveBannerDestination(card.ctaDestination)');
    expect(carousel).toMatch(/ctaType === 'url' && card\.ctaUrl && \/\^https:/);
  });

  it('loads relative images from the API host', () => {
    expect(carousel).toContain('`${API_BASE}${url}`');
  });
});
