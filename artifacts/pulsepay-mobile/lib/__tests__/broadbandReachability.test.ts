/**
 * Can a customer actually reach and buy Smile / Spectranet broadband?
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The bug this file exists to make impossible
 *
 * Broadband vending shipped COMPLETE and UNREACHABLE. `vtpass-bills.ts` could vend
 * `smile-direct` and `spectranet`, the provider chain was wired, the refund semantics were
 * right, and there were tests over all of it. No customer could buy a single bundle, because
 * the only entry point to a data purchase was a screen whose first move is to infer the network
 * from a phone number — an inference performed by 9PSB, which sells four mobile networks and has
 * never heard of Smile. `isVtpassOnlyNetwork(network)` was therefore never true for broadband and
 * the entire path was dead code.
 *
 * Every test that existed passed. That is the point worth keeping: a capability can be correct at
 * every layer and still be worth nothing, and no unit test of any one layer notices. What was
 * missing was an assertion about the CHAIN — that a tap on a menu the customer can see leads to a
 * screen that exists, which calls endpoints the server actually serves, with the field names the
 * server actually reads.
 *
 * ## Why the guard is generalised
 *
 * `everyMenuDestinationExists` does not mention broadband. It walks EVERY route offered by Home
 * and by the Services list and asserts a screen file exists for it, so the next capability added
 * to a menu cannot ship pointing at nothing. Broadband is then checked specifically, end to end.
 *
 * The client half of the contract is asserted here and the server half in the api-server suite
 * (`broadband.test.ts`). Both sides assert the same literal paths and field names, so drift on
 * either side fails on that side rather than silently becoming a 404 in a customer's hands.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUICK_ACTIONS, SERVICE_ROWS } from '../homeActions';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
/**
 * Source with comments removed.
 *
 * Not optional. These assertions look for code, and the files they read carry long explanatory
 * docblocks that quote the very identifiers being searched for — so an unstripped match can be
 * satisfied by prose describing a thing rather than the thing itself. That has produced false
 * passes in this repo before.
 */
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

/**
 * The screen file an expo-router route resolves to, or null.
 *
 * Mirrors the router's own resolution: `/broadband` is `app/broadband.tsx`, `/support` is
 * `app/support/index.tsx`, and a group segment like `/(tabs)/transfer` is a real directory on
 * disk. Kept deliberately literal rather than importing the router — the value of this check is
 * that it reads the filesystem the build will ship.
 */
function screenFileFor(route: string): string | null {
  const rel = route.replace(/^\//, '');
  for (const candidate of [`app/${rel}.tsx`, `app/${rel}/index.tsx`]) {
    if (existsSync(join(MOBILE, candidate))) return candidate;
  }
  return null;
}

describe('every destination a customer is offered actually exists', () => {
  /*
   * The generalised guard. A menu row is a promise; this is the assertion that the promise can be
   * kept. It is cheap, it names the offender, and it would have caught the broadband gap the
   * moment the row was added without a screen — or, as actually happened, would have caught the
   * inverse by making the missing row conspicuous.
   */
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
    /*
     * The row is only reachable because `more.tsx` maps over SERVICE_ROWS and pushes `s.route`.
     * A screen that hardcoded its rows would ignore the entry entirely — which is precisely the
     * shape of failure this whole file is about, one layer up.
     */
    const more = code('app/(tabs)/more.tsx');
    expect(more).toMatch(/SERVICE_ROWS/);
    expect(more).toMatch(/router\.push\(/);
  });

  it('does NOT touch the Home Airtime/Data/Electricity/Cable arrangement', () => {
    /*
     * An explicit requirement, and the reason broadband went to Services in the first place.
     * Asserted as an absence: broadband must not appear in the quick-action grid at all, and the
     * four bill tiles must still lead it in the same order.
     */
    expect(QUICK_ACTIONS.map((a) => a.route)).not.toContain('/broadband');
    expect(QUICK_ACTIONS.slice(0, 4).map((a) => a.label)).toEqual([
      'Airtime',
      'Data',
      'Electricity',
      'Cable TV',
    ]);
  });
});

describe('the broadband screen can complete a purchase', () => {
  const screen = code('app/broadband.tsx');

  it('lists providers from the server rather than a hardcoded pair', () => {
    /*
     * Hardcoding ["Smile","Spectranet"] in the client is how a screen comes to offer a provider
     * the server cannot vend — the failure then lands at the moment the customer commits money,
     * which is the worst possible place for it.
     */
    expect(screen).toMatch(/['"`]\/api\/broadband\/providers['"`]/);
  });

  it('loads that provider’s real, server-priced bundles', () => {
    expect(screen).toMatch(/\/api\/broadband\/plans\?provider=/);
  });

  it('pays through the audited data route, not a private one', () => {
    /*
     * `POST /api/data/topup` carries the idempotency mutex, PIN step-up, KYC and compliance
     * limits, fraud scoring and the `data_enabled` kill switch. A second money-moving path for
     * broadband would have none of them, so this is a security assertion, not a tidiness one.
     */
    expect(screen).toMatch(/api\.post<PurchaseResponse>\(['"`]\/api\/data\/topup['"`]/);
  });

  it('posts the two fields that make it a BROADBAND purchase', () => {
    /*
     * The server distinguishes the two products by the presence of `provider`, and reads the
     * destination from `customerId`. Post `network`/`phoneNumber` instead and this becomes a
     * mobile-data buy against a Smile account number.
     */
    expect(screen).toMatch(/^\s*provider,\s*$/m);
    expect(screen).toMatch(/^\s*customerId: account\.trim\(\),\s*$/m);
    expect(screen).toMatch(/^\s*planId,\s*$/m);
  });

  it('never infers a network from a phone number', () => {
    /*
     * The whole reason this screen exists. A broadband account is not a mobile line, so there is
     * nothing to detect — and re-introducing detection here would re-introduce the unreachability
     * bug, because detection can never answer "Smile".
     */
    expect(screen, 'broadband must not detect a network').not.toMatch(/detectNetwork/);
    expect(screen, 'a broadband account is not a phone line').not.toMatch(/phoneNumber:/);
  });

  it('makes the provider an explicit choice, with no default', () => {
    /*
     * Smile and Spectranet account numbers look alike, so a silently pre-selected provider is a
     * payment to the wrong network that the customer had no reason to check.
     */
    expect(screen).toMatch(/useState<string \| null>\(null\)/);
  });

  it('reads the provider’s verdict instead of claiming success on any 2xx', () => {
    expect(screen).toMatch(/describePurchaseOutcome\(result, purchaseDescription\)/);
    expect(screen).toMatch(/shouldCelebrate\(purchaseOutcome\)/);
  });

  it('collects a PIN, so the debit gate can be satisfied', () => {
    /*
     * `/api/data/topup` sits behind `requirePinForDebit`. A bill screen without a PIN step cannot
     * pay at all — the server's "Your transaction PIN is required." renders as a form error the
     * customer has no way to clear. That shipped on four screens once already.
     */
    expect(screen).toMatch(/CheckoutSheet/);
    expect(screen).toMatch(/onAuthorize=\{\(pin\) => void submitPurchase\(pin\)\}/);
    expect(screen).toMatch(/describePinOutcome/);
  });

  it('offers biometrics under a scope the server will actually honour', () => {
    /*
     * `TxnBiometricScope` is a closed union. An invented scope is not a friendlier label for the
     * same grant — it is a grant the server refuses, so Face ID would fail every time.
     */
    expect(screen).toMatch(/biometricScope="(transfer|card_fund|card_reveal|card_terminate)"/);
  });

  it('does not re-apply a discount the server already applied', () => {
    /*
     * `GET /api/broadband/plans` returns `payable` with the percentage control and any flat rule
     * already applied. Passing `discountKind` would have the sheet discount that figure a second
     * time and quote a total BELOW the real charge — and the sheet's total is what the customer
     * is agreeing to.
     */
    expect(screen, 'the server already priced this').not.toMatch(/discountKind=/);
  });

  it('never reports a lost response as a failure', () => {
    /*
     * Three outcomes, not two. A transport failure may have debited the wallet, so telling the
     * customer it failed invites the retry that debits twice.
     */
    expect(screen).toMatch(/isIndeterminateOutcome/);
    expect(screen).toMatch(/UnconfirmedDebit/);
  });
});
