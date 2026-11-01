import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUICK_ACTIONS, SERVICE_ROWS } from '../homeActions';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function screenFileFor(route: string): string | null {
  const rel = route.replace(/^\//, '');
  for (const candidate of [`app/${rel}.tsx`, `app/${rel}/index.tsx`]) {
    if (existsSync(join(MOBILE, candidate))) return candidate;
  }
  return null;
}

describe('every destination a customer is offered actually exists', () => {
  const everyDestination = [
    ...QUICK_ACTIONS.map((a) => ({ where: 'Home quick action', label: a.label, route: a.route })),
    ...SERVICE_ROWS.map((s) => ({ where: 'Services list', label: s.label, route: s.route })),
  ];

  it.each(everyDestination)('$where "$label" → $route has a screen', ({ route }) => {
    expect(screenFileFor(route), `${route} is offered to customers but no screen file exists`).not.toBeNull();
  });
});

describe('broadband is reachable from the Services tab', () => {
  it('appears in the Services list, with a route', () => {
    const row = SERVICE_ROWS.find((s) => s.route === '/broadband');
    expect(row, 'no Services row points at /broadband — the screen would be unreachable').toBeDefined();
    expect(row!.label).toBe('Broadband');
    expect(row!.icon).toBeTruthy();
  });

  it('the Services screen renders the rows it is given, so a new row needs no extra wiring', () => {
    const more = code('app/(tabs)/more.tsx');
    // filterServices returns SERVICE_ROWS (all of it for an empty search).
    expect(more).toMatch(/filterServices\(/);
    expect(more).toMatch(/router\.push\(/);
  });

  it('does NOT touch the Home Transfer/Airtime/Data/Electricity arrangement', () => {
    expect(QUICK_ACTIONS.map((a) => a.route)).not.toContain('/broadband');
    expect(QUICK_ACTIONS.slice(0, 4).map((a) => a.label)).toEqual([
      'Transfer',
      'Airtime',
      'Data',
      'Electricity',
    ]);
  });
});

describe('the broadband screen can complete a purchase', () => {
  const screen = code('app/broadband.tsx');

  it('lists providers from the server rather than a hardcoded pair', () => {
    expect(screen).toMatch(/['"`]\/api\/broadband\/providers['"`]/);
  });

  it('loads that provider’s real, server-priced bundles', () => {
    expect(screen).toMatch(/\/api\/broadband\/plans\?provider=/);
  });

  it('pays through the audited data route, not a private one', () => {
    expect(screen).toMatch(/api\.post<PurchaseResponse>\(['"`]\/api\/data\/topup['"`]/);
  });

  it('posts the two fields that make it a BROADBAND purchase', () => {
    expect(screen).toMatch(/^\s*provider,\s*$/m);
    expect(screen).toMatch(/^\s*customerId: account\.trim\(\),\s*$/m);
    expect(screen).toMatch(/^\s*planId,\s*$/m);
  });

  it('never infers a network from a phone number', () => {
    expect(screen, 'broadband must not detect a network').not.toMatch(/detectNetwork/);
    expect(screen, 'a broadband account is not a phone line').not.toMatch(/phoneNumber:/);
  });

  it('makes the provider an explicit choice, with no default', () => {
    expect(screen).toMatch(/useState<string \| null>\(null\)/);
  });

  it('reads the provider’s verdict instead of claiming success on any 2xx', () => {
    expect(screen).toMatch(/describePurchaseOutcome\(result, purchaseDescription\)/);
    expect(screen).toMatch(/shouldCelebrate\(purchaseOutcome\)/);
  });

  it('collects a PIN, so the debit gate can be satisfied', () => {
    expect(screen).toMatch(/CheckoutSheet/);
    expect(screen).toMatch(/onAuthorize=\{\(pin\) => void submitPurchase\(pin\)\}/);
    expect(screen).toMatch(/describePinOutcome/);
  });

  it('offers biometrics under a scope the server will actually honour', () => {
    expect(screen).toMatch(/biometricScope="(transfer|card_fund|card_reveal|card_terminate)"/);
  });

  it('does not re-apply a discount the server already applied', () => {
    expect(screen, 'the server already priced this').not.toMatch(/discountKind=/);
  });

  it('never reports a lost response as a failure', () => {
    expect(screen).toMatch(/isIndeterminateOutcome/);
    expect(screen).toMatch(/UnconfirmedDebit/);
  });
});
