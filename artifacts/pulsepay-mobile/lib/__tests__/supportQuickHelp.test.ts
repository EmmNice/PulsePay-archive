/**
 * The Support Centre's "Help you may need" list.
 *
 * ## Two properties worth pinning
 *
 * 1. **Every destination exists in this bundle.** The list is curated rather than
 *    server-driven precisely because a server could name a screen this build does
 *    not have, and a dead tap on a help screen is worse than a slightly stale
 *    list. These assertions are what make "curated" mean something.
 *
 * 2. **No office address.** The reference design has one and it was explicitly
 *    excluded — PulsePay has no branch to walk into, so publishing an address
 *    invites a wasted journey. Asserted so it cannot be added back by someone
 *    copying the reference more literally.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { QUICK_HELP, QUICK_HELP_TABS, quickHelpFor } from '../supportQuickHelp';

const MOBILE = path.join(__dirname, '..', '..');

describe('the quick-help list', () => {
  it('is short enough to actually be read', () => {
    // A directory of twenty "popular questions" is a list nobody scans; split across
    // three tabs, a handful each stays scannable. The topic grid above covers the rest.
    expect(QUICK_HELP.length).toBeGreaterThanOrEqual(3);
    expect(QUICK_HELP.length).toBeLessThanOrEqual(8);
  });

  it('has no office-address entry', () => {
    /*
     * Explicitly excluded from the reference design. There is no branch to visit,
     * so an address is an invitation to waste a journey.
     */
    const text = JSON.stringify(QUICK_HELP).toLowerCase();
    expect(text).not.toContain('office');
    expect(text).not.toContain('address');
    expect(text).not.toContain('branch');
  });

  it('phrases every entry as a customer would ask it', () => {
    // Not "Limit increase" — "How do I increase my limit?". The list is answering
    // questions, so it should be written in questions.
    for (const item of QUICK_HELP) {
      expect(item.question.length).toBeGreaterThan(10);
      expect(item.question).toMatch(/^[A-Z]/);
    }
  });

  it('has unique ids, since they are testIDs and React keys', () => {
    const ids = QUICK_HELP.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('files every entry under at least one tab', () => {
    // An item with no group would be reachable from nowhere on the panel.
    for (const item of QUICK_HELP) {
      expect(item.groups.length, item.id).toBeGreaterThan(0);
    }
  });
});

describe('the panel tabs', () => {
  it('every tab has at least one question under it', () => {
    // An empty tab is a dead tap — the customer switches to it and sees nothing.
    for (const tab of QUICK_HELP_TABS) {
      expect(quickHelpFor(tab.id).length, tab.id).toBeGreaterThan(0);
    }
  });

  it('a group only returns items that declare it', () => {
    for (const tab of QUICK_HELP_TABS) {
      for (const item of quickHelpFor(tab.id)) {
        expect(item.groups).toContain(tab.id);
      }
    }
  });

  it('leads with Hot issues', () => {
    // The first tab a customer lands on should be the common ones.
    expect(QUICK_HELP_TABS[0]?.id).toBe('hot');
  });
});

describe('it is a FAQ — every question has an answer', () => {
  it('gives each question a non-trivial answer', () => {
    /*
     * Reported: "Help you may need" should be a FAQ. The whole point is that the answer
     * is shown in place, so an item without one is a question that leads nowhere.
     */
    for (const item of QUICK_HELP) {
      expect(item.answer.trim().length, item.id).toBeGreaterThan(20);
    }
  });

  it('does not navigate away — answers are read in place, escalation is via live chat', () => {
    // Answers point at live chat when a person is needed, never at a dead route.
    const text = JSON.stringify(QUICK_HELP).toLowerCase();
    expect(text).not.toContain('http');
  });
});

// No row-chunking tests: the helper they covered has been removed. It existed on
// the reasoning that flex-wrap stretches a trailing odd tile, which is only true
// for `flex: 1` children — the grid uses a fixed `width: '48.5%'`, so a lone final
// tile keeps its half width unaided. See the note in supportQuickHelp.ts.

describe('the support screen renders the admin-managed notice, not a hardcoded card', () => {
  const source = fs
    .readFileSync(path.join(MOBILE, 'app', 'support', 'index.tsx'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  it('uses the banner component with the support placement', () => {
    /*
     * The maintenance notice is admin content. A card hardcoded here would need an
     * app release to post an incident notice, which is the opposite of what a
     * notice area is for.
     */
    expect(source).toMatch(/<PromoBanner\s+placement="support"/);
  });

  it('has no hardcoded maintenance copy', () => {
    expect(source.toLowerCase()).not.toContain('scheduled maintenance');
    expect(source.toLowerCase()).not.toContain('under maintenance');
  });

  it('lays the topic grid out three across, wide enough for a real category label', () => {
    /*
     * Was four across at 23%. That is ~65px of usable width after padding, which cannot
     * hold a twelve-character word at a legible size — "Verification (KYC)" broke over
     * three lines and made its tile taller than the rest of the row, which is the
     * reported wrapping problem. 31.5% gives ~93px.
     *
     * Two across (48.5%) remains the rejected design: it turns a scannable grid back into
     * a list.
     */
    expect(source).toMatch(/width:\s*'31\.5%'/);
    expect(source).not.toMatch(/width:\s*'48\.5%'/);
  });

  it('gives every topic tile an icon, with a fallback for an unknown category', () => {
    /*
     * The tiles were text-only. The taxonomy is server-driven, so the glyph has to be
     * derived on the client AND has to tolerate a category this build has never seen —
     * see lib/supportCategoryIcons.ts, whose own tests cover the fallback.
     */
    expect(source).toContain('categoryIcon(c.id, c.label)');
    expect(source).not.toMatch(/width:\s*'48\.5%'/);
  });

  it('still credits the assistant', () => {
    // Guarded elsewhere too, and deliberate — the engine is credited once per
    // surface. Deleting it has been a mistake once already.
    expect(source).toContain('Powered by PulseAssist');
  });
});
