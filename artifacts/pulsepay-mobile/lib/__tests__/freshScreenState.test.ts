/**
 * A screen you leave and come back to is a fresh screen. Stale UI state cannot survive re-entry.
 *
 * ## The instruction
 *
 * *"When a user leaves any screen and later enters that screen again, it should load as a fresh
 * screen… Clear stale transient UI state such as error messages, failed PIN attempts, modals, alerts,
 * form inputs, loading/error states, and temporary selections when the screen is exited. Do not clear
 * legitimate persistent data that should survive navigation, such as saved account data or transaction
 * history. Apply this consistently across the app, not only the Cards screen."*
 *
 * ## Why the app did not do this
 *
 * Two facts, both already documented in the codebase before this change:
 *
 *   1. Tab screens **never unmount** — `(tabs)/_layout.tsx` sets no `unmountOnBlur` and no `lazy`.
 *   2. A pushed screen navigated away from and back to is **not remounted either**;
 *      `app/support/index.tsx` uses `useFocusEffect` precisely because a mount effect does not fire on
 *      the return trip.
 *
 * So `electricity.tsx` held 27 pieces of state across visits, `card-detail.tsx` held a **decrypted
 * card PAN** in `reveal`, and there was no reset convention anywhere — four `useFocusEffect` uses in
 * the whole app, two of them data refetches and one a keyboard focus.
 *
 * ## Why a remount key and not a reset function
 *
 * A reset function is a hand-maintained list of fields. With 27 of them on one screen, the day
 * somebody adds a 28th and forgets the list is the day the bug returns — and no test can catch a field
 * nobody wrote down. A key discards the component instance, so state added tomorrow is covered by code
 * written today. That is the whole argument, and it is why the assertions below check that screens are
 * WRAPPED rather than checking that particular fields get cleared.
 *
 * ## Why the pure logic is unit-tested and the wiring is not
 *
 * `.harness/expo-router-shim.ts` stubs `usePathname` to a constant `'/'`, so the hook's effect cannot
 * be exercised at runtime here. The decision was therefore extracted into two pure functions that ARE
 * exercised — including the cases that have already caused a real bug — and the wiring is asserted by
 * enumeration. That split is deliberate: the interesting part is which transitions count as leaving,
 * and that part is real code with real tests.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/*
 * From the PURE module, not the hook. The hook imports `expo-router`, which drags
 * `expo-router/src/layouts/Stack.tsx` through a transform that rejects JSX — the suite fails to parse
 * before a single assertion runs. That is why the decision was split out; see its docblock.
 */
import {
  hasLeftScreen,
  isInsideScreen,
  SUBSCRIPTIONS_SECTION_ROUTES,
  TRANSACTIONS_SECTION_ROUTES,
} from '../screenInstanceLogic';

/**
 * The card section's routes, restated here rather than imported.
 *
 * `CardSessionContext` is a `.tsx` module and importing it into a `.ts` test drags JSX through a
 * transform that rejects it. Every other test in this directory reads that file as TEXT for the same
 * reason.
 *
 * A restated constant is a second definition, so `the shared list is the context's own` below asserts
 * these three strings appear in the context source — which turns the duplication into something a test
 * catches rather than something that silently drifts.
 */
const CARD_SECTION_ROUTES = ['/cards', '/card-detail', '/create-card'] as const;

const ROOT = path.join(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');

describe('what counts as leaving a screen', () => {
  it('is not a departure on the first render', () => {
    // Nothing has been left yet. Incrementing here would remount every screen on mount, for ever.
    expect(hasLeftScreen(['/electricity'], null, '/electricity')).toBe(false);
  });

  it('is a departure when the pathname moves off the route', () => {
    expect(hasLeftScreen(['/electricity'], '/electricity', '/money')).toBe(true);
  });

  it('is not a departure while still on the route', () => {
    expect(hasLeftScreen(['/electricity'], '/electricity', '/electricity')).toBe(false);
  });

  it('is not a departure when arriving from elsewhere', () => {
    /*
     * Arriving must not increment. The screen is mounting anyway, so a bump here would discard the
     * instance that was just created — a wasted double mount on every single navigation.
     */
    expect(hasLeftScreen(['/electricity'], '/money', '/electricity')).toBe(false);
  });

  describe('the card section, which spans three routes', () => {
    /*
     * ── THIS IS THE CASE THAT HAS ALREADY CAUSED A BUG ─────────────────────────
     *
     * `card-detail` and `create-card` are root-stack modals — siblings of the `(tabs)` navigator — so
     * opening a card BLURS the Cards tab. `SectionPinGate` used to re-lock on that blur, which
     * demanded the PIN again on every card opened and every return to the list. `CardSessionContext`
     * fixed it by keying on the pathname instead, and these assertions are why this hook uses the
     * same signal rather than focus.
     */
    it('does not treat opening a card as leaving the list', () => {
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/cards', '/card-detail')).toBe(false);
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/card-detail', '/cards')).toBe(false);
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/cards', '/create-card')).toBe(false);
    });

    /*
     * ── Reported: the receipt list jumped to the top ──────────────────────────
     *
     * "when I am scrolling through receipts and I tap a receipt to view it, after viewing, the list
     * automatically takes me to the top — that's another stress for someone looking for a particular
     * receipt."
     *
     * `/transaction-detail` is not a sub-path of `/transactions`, so opening a receipt read as LEAVING
     * the section and the list was discarded: the scroll position went, and so did the month, search
     * and category filters. The same defect as the card case above, in a second section.
     */
    it('does not treat opening a receipt as leaving the transactions list', () => {
      expect(hasLeftScreen(TRANSACTIONS_SECTION_ROUTES, '/transactions', '/transaction-detail')).toBe(
        false,
      );
      expect(hasLeftScreen(TRANSACTIONS_SECTION_ROUTES, '/transaction-detail', '/transactions')).toBe(
        false,
      );
    });

    it('still resets the transactions list when the customer genuinely leaves', () => {
      expect(hasLeftScreen(TRANSACTIONS_SECTION_ROUTES, '/transactions', '/money')).toBe(true);
      expect(hasLeftScreen(TRANSACTIONS_SECTION_ROUTES, '/transaction-detail', '/')).toBe(true);
    });

    it('counts a receipt opened with params as inside', () => {
      expect(isInsideScreen(TRANSACTIONS_SECTION_ROUTES, '/transaction-detail?id=190')).toBe(true);
    });

    it('applies the same rule to the subscriptions list', () => {
      expect(
        hasLeftScreen(SUBSCRIPTIONS_SECTION_ROUTES, '/subscriptions', '/subscription-detail'),
      ).toBe(false);
      expect(hasLeftScreen(SUBSCRIPTIONS_SECTION_ROUTES, '/subscriptions', '/money')).toBe(true);
    });

    it('keeps the sections independent, so none suppresses another', () => {
      // A receipt is not part of the subscriptions section and must not stop it resetting.
      expect(
        hasLeftScreen(SUBSCRIPTIONS_SECTION_ROUTES, '/subscriptions', '/transaction-detail'),
      ).toBe(true);
      expect(isInsideScreen(TRANSACTIONS_SECTION_ROUTES, '/subscription-detail')).toBe(false);
      expect(isInsideScreen(TRANSACTIONS_SECTION_ROUTES, '/transactions-archive')).toBe(false);
    });

    it('does treat leaving the section entirely as leaving', () => {
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/card-detail', '/money')).toBe(true);
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/cards', '/')).toBe(true);
    });

    it('counts a parameterised card route as inside', () => {
      // `/card-detail?id=7` has not left the section, and neither has a nested segment.
      expect(isInsideScreen(CARD_SECTION_ROUTES, '/card-detail?id=7')).toBe(true);
      expect(isInsideScreen(CARD_SECTION_ROUTES, '/card-detail/settings')).toBe(true);
    });
  });

  describe('prefix matching cannot over-match', () => {
    it('matches on a segment boundary, not a substring', () => {
      /*
       * `/cards-archive` is a different screen. A substring match would make it look like part of the
       * card section, so leaving the section for it would not reset — and worse, IT would never reset
       * either.
       */
      expect(isInsideScreen(['/cards'], '/cards-archive')).toBe(false);
      expect(isInsideScreen(['/cards'], '/cards')).toBe(true);
      expect(isInsideScreen(['/cards'], '/cards/1')).toBe(true);
    });

    it('treats the Home route as matching only itself', () => {
      /*
       * THE bug caught while writing this. Without a special case, `/` reduces the boundary rule to
       * `startsWith('/')`, which is true of every route in the app — so Home would count as "inside"
       * everywhere and would never reset, and so would anything else registered under `/`. A prefix
       * that silently matches everything is the worst failure available here, because the feature
       * looks switched on.
       */
      expect(isInsideScreen(['/'], '/')).toBe(true);
      expect(isInsideScreen(['/'], '/money')).toBe(false);
      expect(isInsideScreen(['/'], '/card-detail')).toBe(false);
      expect(hasLeftScreen(['/'], '/', '/money')).toBe(true);
      expect(hasLeftScreen(['/'], '/money', '/settings')).toBe(false);
    });

    it('ignores a query string and a trailing slash', () => {
      expect(isInsideScreen(['/transaction-detail'], '/transaction-detail?id=9')).toBe(true);
      expect(isInsideScreen(['/settings'], '/settings/')).toBe(true);
    });
  });
});

/**
 * Every screen that holds transient UI state, and the route that keeps it mounted.
 *
 * Enumerated rather than globbed, so adding a screen is a deliberate act that puts it under this rule
 * — and so the exemptions below have to be argued rather than happening by omission.
 */
const WRAPPED: ReadonlyArray<[string, string]> = [
  ['app/electricity.tsx', "'/electricity'"],
  ['app/cable.tsx', "'/cable'"],
  ['app/airtime.tsx', "'/airtime'"],
  ['app/data-plans.tsx', "'/data-plans'"],
  ['app/broadband.tsx', "'/broadband'"],
  ['app/send-external.tsx', "'/send-external'"],
  ['app/send-internal.tsx', "'/send-internal'"],
  ['app/vault-detail.tsx', "'/vault-detail'"],
  ['app/vault-create.tsx', "'/vault-create'"],
  ['app/add-money.tsx', "'/add-money'"],
  /*
   * The LIST is keyed on the whole section, the DETAIL on its own route. That asymmetry is deliberate
   * and is the fix for a reported bug: opening a receipt used to count as leaving `/transactions`, so
   * the list was discarded and came back scrolled to the top with its month/search/category filters
   * cleared. The detail keeps a single-route key so opening receipt A, going back and opening receipt B
   * still mounts a fresh screen instead of reusing A's state.
   */
  ['app/transactions.tsx', 'TRANSACTIONS_SECTION_ROUTES'],
  ['app/transaction-detail.tsx', "'/transaction-detail'"],
  ['app/security.tsx', "'/security'"],
  ['app/name-change.tsx', "'/name-change'"],
  ['app/settings.tsx', "'/settings'"],
  ['app/limit-upgrade.tsx', "'/limit-upgrade'"],
  ['app/notifications.tsx', "'/notifications'"],
  ['app/profile.tsx', "'/profile'"],
  ['app/account.tsx', "'/account'"],
  ['app/referrals.tsx', "'/referrals'"],
  // Same asymmetry, same reason, as the transactions pair above.
  ['app/subscriptions.tsx', 'SUBSCRIPTIONS_SECTION_ROUTES'],
  ['app/subscription-detail.tsx', "'/subscription-detail'"],
  ['app/diagnostics.tsx', "'/diagnostics'"],
  ['app/(tabs)/money.tsx', "'/money'"],
  ['app/(tabs)/index.tsx', "'/'"],
  ['app/card-detail.tsx', 'CARD_SECTION_ROUTES'],
  ['app/create-card.tsx', 'CARD_SECTION_ROUTES'],
  ['app/(tabs)/cards.tsx', 'CARD_SECTION_ROUTES'],
];

describe('every screen with transient state is remounted on departure', () => {
  it.each(WRAPPED)('%s is keyed on its route', (rel, prefixes) => {
    const code = codeOnly(read(rel));
    expect(code, `${rel} does not use the hook`).toContain('useScreenInstance');
    expect(code, `${rel} is keyed on the wrong route`).toContain(
      `key={useScreenInstance(${prefixes})}`,
    );
  });

  it.each(WRAPPED)('%s exposes exactly one default export', (rel) => {
    /*
     * The wrapper pattern un-exports the original component. Two default exports would not compile,
     * but an original left exported is a live second entry point that nothing keys — a route could
     * import it and get the un-reset version.
     */
    const code = codeOnly(read(rel));
    const defaults = code.match(/export default function/g) ?? [];
    expect(defaults.length, `${rel} has ${defaults.length} default exports`).toBe(1);
    expect(code, `${rel} still exports the inner component`).toMatch(
      /export default function \w+Route\(/,
    );
  });

  it('covers the screens the audit named as worst', () => {
    /*
     * A guard on the enumeration itself. The list is only as good as its coverage, and these five hold
     * the most transient state in the app — `electricity` 27 fields, `cable` 26, `send-external` 22,
     * `card-detail` 20 including a decrypted PAN.
     */
    const files = WRAPPED.map(([rel]) => rel);
    for (const rel of [
      'app/electricity.tsx',
      'app/cable.tsx',
      'app/send-external.tsx',
      'app/card-detail.tsx',
      'app/data-plans.tsx',
    ]) {
      expect(files, `${rel} is missing from the enumeration`).toContain(rel);
    }
  });

  it('keys the three card screens on ONE shared list', () => {
    /*
     * They must all agree about what "the section" is. If any of them used its own literal, opening a
     * card would count as leaving the list for that screen and it would remount mid-flow — the exact
     * defect `CardSessionContext` was written to fix, arrived at from a new direction.
     */
    for (const rel of ['app/card-detail.tsx', 'app/create-card.tsx', 'app/(tabs)/cards.tsx']) {
      const code = codeOnly(read(rel));
      expect(code).toContain('CARD_SECTION_ROUTES');
      expect(code, `${rel} hardcodes the card routes instead of importing them`).not.toMatch(
        /useScreenInstance\(\[/,
      );
    }
    /*
     * And the shared list is the context's own, so it cannot drift from the lock behaviour. Also
     * checks the three strings this file restates really are the three the context uses — see the
     * note on `CARD_SECTION_ROUTES` above.
     */
    const ctx = codeOnly(read('context/CardSessionContext.tsx'));
    expect(ctx).toContain('export const CARD_SECTION_ROUTES');
    for (const route of CARD_SECTION_ROUTES) {
      expect(ctx, `the context no longer lists ${route}`).toContain(`'${route}'`);
    }
  });
});

describe('the reset is route-driven, not focus-driven', () => {
  const HOOK = codeOnly(read('hooks/useScreenInstance.ts'));

  it('watches the pathname', () => {
    expect(HOOK).toContain('usePathname');
  });

  it('does not use focus or blur at all', () => {
    /*
     * `blur` fires when a screen is COVERED, not only when it is left, so a blur-driven reset would
     * destroy a flow the moment it pushed a modal. `cardSectionPinGate.test.ts` forbids exactly this
     * in `SectionPinGate` for the same reason.
     */
    expect(HOOK).not.toContain('useFocusEffect');
    expect(HOOK).not.toContain('useIsFocused');
    expect(HOOK).not.toContain("addListener('blur'");
    expect(HOOK).not.toContain('unmountOnBlur');
  });

  it('increments only on departure', () => {
    expect(HOOK).toMatch(/if \(hasLeftScreen\(list, previous\.current, pathname\)\)/);
    expect(HOOK).toMatch(/setInstance\(\(n\) => n \+ 1\)/);
  });
});

describe('legitimately persistent data is untouched', () => {
  const HOOK = codeOnly(read('hooks/useScreenInstance.ts'));

  it('the hook goes nowhere near the query cache', () => {
    /*
     * The second half of the instruction, and the half that would be expensive to get wrong. Balances,
     * transactions, beneficiaries, cards and the virtual account live in react-query, are disk-
     * persisted, and are cleared ONLY at an auth boundary. A remounted screen re-reads them from cache
     * — so re-entry is fast and shows the same figures rather than a spinner.
     */
    for (const forbidden of [
      'queryClient',
      'invalidateQueries',
      'removeQueries',
      'resetQueries',
      'clear()',
      'AsyncStorage',
      'SecureStore',
    ]) {
      expect(HOOK, `the hook must not touch ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('the query client is still cleared only at an auth boundary', () => {
    // Unchanged by this work, and asserted here because a screen-reset feature is exactly the kind of
    // change that would be tempted to reach for it.
    const auth = codeOnly(read('context/AuthContext.tsx'));
    expect(auth).toContain('clearQueryCacheForAuthChange');
    const screens = WRAPPED.map(([rel]) => codeOnly(read(rel))).join('\n');
    expect(screens, 'no screen wrapper may clear the cache').not.toContain(
      'clearQueryCacheForAuthChange',
    );
  });
});

describe('the four surfaces that persist on purpose are exempt', () => {
  /**
   * Each entry names the file, the state that must survive, and where the reason is written down.
   * Exemptions are listed so they are decisions rather than omissions — the failure mode of a
   * consistency rule is a screen quietly left out of it.
   */
  const EXEMPT: ReadonlyArray<[string, string]> = [
    /*
     * Fin is a tab that never unmounts, and its thread is deliberately preserved: a reply landing
     * mid-flight must not be overwritten. It resets on ABSENCE DURATION instead, via
     * `onFinThreadReset` and `FIN_FRESH_THREAD_AFTER_MS` — a different and better-suited trigger,
     * because a conversation is not transient UI state.
     */
    ['app/(tabs)/fin.tsx', 'the conversation'],
    /*
     * The KYB draft spans six steps of one submission. Remounting on navigation between them would
     * discard directors already entered. `app/business/_layout.tsx` holds it and accepts, in writing,
     * that leaving the flow loses a half-filled form.
     */
    ['app/business/_layout.tsx', 'the KYB draft'],
  ];

  it.each(EXEMPT)('%s is not wrapped, because %s must survive', (rel) => {
    const code = codeOnly(read(rel as string));
    expect(code, `${rel} was wrapped, which discards state it is documented to keep`).not.toContain(
      'useScreenInstance',
    );
  });

  it('Fin still has its own absence-based reset', () => {
    // Exempt from THIS mechanism, not exempt from resetting. The trigger is the gap, not the visit.
    expect(codeOnly(read('app/(tabs)/fin.tsx'))).toContain('onFinThreadReset');
  });

  it('the card-section unlock is still route-driven and still not focus-driven', () => {
    /*
     * The load-bearing exemption. `CardSessionContext` survives above the navigator on purpose, and
     * `cardSectionPinGate.test.ts` forbids `useFocusEffect` and `setUnlocked` in `SectionPinGate`.
     * Re-asserted here because this change touches all three card screens, and breaking it would
     * reintroduce a PIN prompt on every card opened.
     */
    const ctx = codeOnly(read('context/CardSessionContext.tsx'));
    expect(ctx).toContain('usePathname');
    /*
     * Still route-driven via `isCardSectionRoute`, now read once into `insideSection` and used for
     * both the re-lock and the value the gate consults to decide whether to auto-prompt. The
     * predicate is unchanged; only the plumbing was factored.
     */
    expect(ctx).toContain('const insideSection = isCardSectionRoute(pathname);');
    expect(ctx).toMatch(/if \(!insideSection\) lock\(\)/);
    const gate = codeOnly(read('components/SectionPinGate.tsx'));
    /*
     * The gate DOES use `useFocusEffect` now — to decide when offering the biometric is legitimate,
     * which is what keeps the OS sheet off Home when this subtree is remounted on departure. What
     * must never come back is focus-driven LOCKING: that is what demanded the PIN again on every card
     * opened, because a modal push blurs the tab. So the assertion is about the lock, not the hook.
     */
    expect(gate, 'the gate must not own the unlock').not.toContain('setUnlocked');
    expect(gate, 'only the route-driven session may lock').not.toMatch(/\block\(\)/);
  });
});
