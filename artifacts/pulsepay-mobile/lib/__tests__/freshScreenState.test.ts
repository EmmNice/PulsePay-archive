import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  hasLeftScreen,
  isInsideScreen,
  SUBSCRIPTIONS_SECTION_ROUTES,
  TRANSACTIONS_SECTION_ROUTES,
} from '../screenInstanceLogic';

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
    expect(hasLeftScreen(['/electricity'], null, '/electricity')).toBe(false);
  });

  it('is a departure when the pathname moves off the route', () => {
    expect(hasLeftScreen(['/electricity'], '/electricity', '/money')).toBe(true);
  });

  it('is not a departure while still on the route', () => {
    expect(hasLeftScreen(['/electricity'], '/electricity', '/electricity')).toBe(false);
  });

  it('is not a departure when arriving from elsewhere', () => {
    expect(hasLeftScreen(['/electricity'], '/money', '/electricity')).toBe(false);
  });

  describe('the card section, which spans three routes', () => {
    it('does not treat opening a card as leaving the list', () => {
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/cards', '/card-detail')).toBe(false);
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/card-detail', '/cards')).toBe(false);
      expect(hasLeftScreen(CARD_SECTION_ROUTES, '/cards', '/create-card')).toBe(false);
    });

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
      expect(isInsideScreen(CARD_SECTION_ROUTES, '/card-detail?id=7')).toBe(true);
      expect(isInsideScreen(CARD_SECTION_ROUTES, '/card-detail/settings')).toBe(true);
    });
  });

  describe('prefix matching cannot over-match', () => {
    it('matches on a segment boundary, not a substring', () => {
      expect(isInsideScreen(['/cards'], '/cards-archive')).toBe(false);
      expect(isInsideScreen(['/cards'], '/cards')).toBe(true);
      expect(isInsideScreen(['/cards'], '/cards/1')).toBe(true);
    });

    it('treats the Home route as matching only itself', () => {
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
  ['app/transactions.tsx', 'TRANSACTIONS_SECTION_ROUTES'],
  ['app/transaction-detail.tsx', "'/transaction-detail'"],
  ['app/security.tsx', "'/security'"],
  ['app/name-change.tsx', "'/name-change'"],
  ['app/settings.tsx', "'/settings'"],
  ['app/limit-upgrade.tsx', "'/limit-upgrade'"],
  ['app/notifications.tsx', "'/notifications'"],
  ['app/profile.tsx', "'/profile'"],
  ['app/account.tsx', "'/account'"],
  ['app/account-details.tsx', "'/account-details'"],
  ['app/referrals.tsx', "'/referrals'"],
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
    const code = codeOnly(read(rel));
    const defaults = code.match(/export default function/g) ?? [];
    expect(defaults.length, `${rel} has ${defaults.length} default exports`).toBe(1);
    expect(code, `${rel} still exports the inner component`).toMatch(
      /export default function \w+Route\(/,
    );
  });

  it('covers the screens the audit named as worst', () => {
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
    for (const rel of ['app/card-detail.tsx', 'app/create-card.tsx', 'app/(tabs)/cards.tsx']) {
      const code = codeOnly(read(rel));
      expect(code).toContain('CARD_SECTION_ROUTES');
      expect(code, `${rel} hardcodes the card routes instead of importing them`).not.toMatch(
        /useScreenInstance\(\[/,
      );
    }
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
    const auth = codeOnly(read('context/AuthContext.tsx'));
    expect(auth).toContain('clearQueryCacheForAuthChange');
    const screens = WRAPPED.map(([rel]) => codeOnly(read(rel))).join('\n');
    expect(screens, 'no screen wrapper may clear the cache').not.toContain(
      'clearQueryCacheForAuthChange',
    );
  });
});

describe('the four surfaces that persist on purpose are exempt', () => {
  const EXEMPT: ReadonlyArray<[string, string]> = [
    ['app/(tabs)/fin.tsx', 'the conversation'],
    ['app/business/_layout.tsx', 'the KYB draft'],
  ];

  it.each(EXEMPT)('%s is not wrapped, because %s must survive', (rel) => {
    const code = codeOnly(read(rel as string));
    expect(code, `${rel} was wrapped, which discards state it is documented to keep`).not.toContain(
      'useScreenInstance',
    );
  });

  it('Fin still has its own absence-based reset', () => {
    expect(codeOnly(read('app/(tabs)/fin.tsx'))).toContain('onFinThreadReset');
  });

  it('the card-section unlock is still route-driven and still not focus-driven', () => {
    const ctx = codeOnly(read('context/CardSessionContext.tsx'));
    expect(ctx).toContain('usePathname');
    expect(ctx).toContain('const insideSection = isCardSectionRoute(pathname);');
    expect(ctx).toMatch(/if \(!insideSection\) lock\(\)/);
    const gate = codeOnly(read('components/SectionPinGate.tsx'));
    expect(gate, 'the gate must not own the unlock').not.toContain('setUnlocked');
    expect(gate, 'only the route-driven session may lock').not.toMatch(/\block\(\)/);
  });
});
