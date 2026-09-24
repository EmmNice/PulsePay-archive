import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DASHBOARD_QUERIES,
  PERSISTED_KEYS,
  PREFETCH_SPECS,
  SUPPORT_CATEGORIES,
  isPersistableKey,
} from '../dashboardQueries';

const MOBILE = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');

describe('the taxonomy is allowed onto disk', () => {
  it('is persistable', () => {
    expect(isPersistableKey(SUPPORT_CATEGORIES.key)).toBe(true);
    expect(PERSISTED_KEYS.has(SUPPORT_CATEGORIES.key.join('/'))).toBe(true);
  });

  it('is not prefetched during the launch reveal', () => {
    expect(SUPPORT_CATEGORIES.prefetch).toBe(false);
    expect(PREFETCH_SPECS).not.toContain(SUPPORT_CATEGORIES);
  });

  it('keeps its one-hour freshness window', () => {
    expect(SUPPORT_CATEGORIES.staleTime).toBe(60 * 60_000);
  });

  it('points at the endpoint the screens actually call', () => {
    expect(SUPPORT_CATEGORIES.path).toBe('/api/support/categories');
    expect([...SUPPORT_CATEGORIES.key]).toEqual(['support', 'categories']);
  });
});

describe('both support screens read the spec rather than a copy of it', () => {
  const SCREENS = ['app/support/index.tsx', 'app/support/create.tsx'];

  it('takes key, path and staleness from the shared constant', () => {
    for (const rel of SCREENS) {
      const src = read(rel);
      expect(src, rel).toMatch(/queryKey: \[\.\.\.SUPPORT_CATEGORIES\.key\]/);
      expect(src, rel).toMatch(/SUPPORT_CATEGORIES\.path/);
      expect(src, rel).toMatch(/staleTime: SUPPORT_CATEGORIES\.staleTime/);
    }
  });

  it('hardcodes neither the key nor the path', () => {
    for (const rel of SCREENS) {
      const code = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^[ \t]*\/\/.*$/gm, '');
      expect(code, rel).not.toMatch(/queryKey: \['support', 'categories'\]/);
      expect(code, rel).not.toMatch(/api\.get<[^>]*>\('\/api\/support\/categories'\)/);
    }
  });

  it('shares one cache entry between them, so visiting either warms both', () => {
    for (const rel of SCREENS) {
      expect(read(rel), rel).toContain('SUPPORT_CATEGORIES.key');
    }
  });
});

describe('the allowlist rule still holds for everything else', () => {
  it('keeps the things a stale copy would misrepresent off disk', () => {
    expect(isPersistableKey(DASHBOARD_QUERIES.banners.key)).toBe(false);
    expect(isPersistableKey(DASHBOARD_QUERIES.unreadCount.key)).toBe(false);
  });

  it('still refuses a key nobody declared', () => {
    expect(isPersistableKey(['cards'])).toBe(false);
    expect(isPersistableKey(['support', 'tickets'])).toBe(false);
  });

  it('does not persist the support cases themselves', () => {
    expect(PERSISTED_KEYS.has('support/tickets')).toBe(false);
  });
});
