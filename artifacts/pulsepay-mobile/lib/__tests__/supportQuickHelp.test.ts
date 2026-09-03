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
import {
  QUICK_HELP,
  QUICK_HELP_TABS,
  quickHelpDestination,
  quickHelpFor,
} from '../supportQuickHelp';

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

describe('every route hint points to a real screen', () => {
  /*
   * The assistant is the destination now, but each item keeps a `route` as a hint of
   * where the answer ultimately leads. Kept honest here so the hint cannot rot into
   * naming a screen this build does not contain.
   */
  it.each(QUICK_HELP.filter((i) => i.kind === 'route'))(
    '$id names a real screen in its route hint',
    (item) => {
      const route = item.route!;
      // expo-router maps /foo to app/foo.tsx, and /foo to app/foo/index.tsx.
      const asFile = path.join(MOBILE, 'app', `${route.replace(/^\//, '')}.tsx`);
      const asDir = path.join(MOBILE, 'app', route.replace(/^\//, ''), 'index.tsx');
      expect(
        fs.existsSync(asFile) || fs.existsSync(asDir),
        `${route} resolves to neither ${asFile} nor ${asDir}`,
      ).toBe(true);
    },
  );
});

describe('routing a tap', () => {
  it('opens the assistant with the question prefilled, not a task screen', () => {
    /*
     * Reported: tapping a question and being dumped on /kyc (or /profile) is not
     * help — the customer wanted the answer, not the screen. Every quick-help item
     * now opens PulsePay Support with the question already typed in.
     */
    const limit = QUICK_HELP.find((i) => i.id === 'increase-limit')!;
    expect(quickHelpDestination(limit)).toEqual({
      pathname: '/support/chat',
      params: { prefill: limit.question },
    });
  });

  it('carries the question through as the opening message', () => {
    // The point of tapping a stated question is not having to type it again.
    const dest = quickHelpDestination({
      id: 'x',
      question: 'Why was I charged twice?',
      kind: 'chat',
      icon: 'help-circle',
      groups: ['transaction'],
    });
    expect(dest.pathname).toBe('/support/chat');
    expect(dest.params?.prefill).toBe('Why was I charged twice?');
  });

  it('resolves every item to the assistant', () => {
    for (const item of QUICK_HELP) {
      expect(quickHelpDestination(item)).toEqual({
        pathname: '/support/chat',
        params: { prefill: item.question },
      });
    }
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

  it('lays the topic grid out four across, as the reference does', () => {
    // 23% with space-between fits four tiles and their gaps on a row; the old
    // two-across (48.5%) layout was the rejected design.
    expect(source).toMatch(/width:\s*'23%'/);
    expect(source).not.toMatch(/width:\s*'48\.5%'/);
  });

  it('still credits the assistant', () => {
    // Guarded elsewhere too, and deliberate — the engine is credited once per
    // surface. Deleting it has been a mistake once already.
    expect(source).toContain('Powered by PulseAssist');
  });
});
