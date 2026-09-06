/**
 * The support taxonomy survives a restart.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was slow, and why it was invisible
 *
 * Help & support opened on a spinner every cold start. Both support screens already requested the
 * taxonomy with a one-hour `staleTime`, which reads like a cache — but React Query's cache is in
 * memory, so it died with the process. The data had been fetched dozens of times and never once
 * survived a launch. On a poor connection that is the whole of the reported slowness.
 *
 * The machinery to fix it already existed and was already wired: `saveQueryCache` writes the cache
 * on backgrounding and `hydrateQueryCache` restores it after auth. What it does NOT do is persist
 * anything not on the allowlist, and the taxonomy was not on it. One entry.
 *
 * ## Why this needs a test at all
 *
 * Because the failure mode is silence. If the key here and the key in the screens drift apart,
 * nothing breaks: the screens work, the data loads, and the only symptom is that the screen is slow
 * again — which nobody notices until it is reported a second time. So the link between the two is
 * asserted rather than assumed.
 */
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
    /*
     * Persist and prefetch are separate decisions and this is the first entry to take one without
     * the other. The reveal is about two seconds of idle time on a mobile connection and it belongs
     * to the first viewport — spending part of it on a screen most customers will not open today
     * would slow down the one they will.
     */
    expect(SUPPORT_CATEGORIES.prefetch).toBe(false);
    expect(PREFETCH_SPECS).not.toContain(SUPPORT_CATEGORIES);
  });

  it('keeps its one-hour freshness window', () => {
    // Unchanged from what both screens already declared; only the durability is new.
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
    /*
     * The drift that would silently switch persistence off. Comments are stripped so the
     * explanation of this change cannot satisfy its own assertion.
     */
    for (const rel of SCREENS) {
      const code = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^[ \t]*\/\/.*$/gm, '');
      expect(code, rel).not.toMatch(/queryKey: \['support', 'categories'\]/);
      expect(code, rel).not.toMatch(/api\.get<[^>]*>\('\/api\/support\/categories'\)/);
    }
  });

  it('shares one cache entry between them, so visiting either warms both', () => {
    // Same key means one entry, one fetch, and one thing written to disk.
    for (const rel of SCREENS) {
      expect(read(rel), rel).toContain('SUPPORT_CATEGORIES.key');
    }
  });
});

describe('the allowlist rule still holds for everything else', () => {
  it('keeps the things a stale copy would misrepresent off disk', () => {
    /*
     * The taxonomy is a reference list: a category list from this morning is still true. A
     * marketing banner and an unread badge are not — a campaign can end overnight and a stale
     * count is worse than a late one. Adding the taxonomy must not have loosened the rule.
     */
    expect(isPersistableKey(DASHBOARD_QUERIES.banners.key)).toBe(false);
    expect(isPersistableKey(DASHBOARD_QUERIES.unreadCount.key)).toBe(false);
  });

  it('still refuses a key nobody declared', () => {
    // Defaults to no. A new query becomes persistable by a deliberate edit, never by existing.
    expect(isPersistableKey(['cards'])).toBe(false);
    expect(isPersistableKey(['support', 'tickets'])).toBe(false);
  });

  it('does not persist the support cases themselves', () => {
    /*
     * Worth stating explicitly, because it is the neighbouring query on the same screen. Case
     * STATUSES change and the screen refetches them on focus for that reason; a status painted
     * from disk would be a claim about an open complaint, which is exactly the category of stale
     * value this allowlist exists to keep out.
     */
    expect(PERSISTED_KEYS.has('support/tickets')).toBe(false);
  });
});
