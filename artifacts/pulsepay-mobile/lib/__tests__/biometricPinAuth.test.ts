/**
 * Biometric authorisation of the TRANSACTION PIN — the mobile side.
 *
 * `lib/biometricPinAuth.ts` imports `react-native` and `expo-secure-store`, both
 * of which ship Flow-typed source a plain esbuild transform cannot parse — the
 * same constraint documented in `lockPolicy.ts` / `appLock.ts` and
 * `biometricLoginDisplay.ts` / `biometricLogin.ts`. So this file asserts the
 * properties that matter from SOURCE, the same technique
 * `cardPinSeparation.test.ts` and this file's sibling `appLock.test.ts` use for
 * the same reason.
 *
 * What is pinned:
 *   - biometric approval is a SEPARATE credential and a SEPARATE local storage
 *     key from quick sign-in (`biometricLogin.ts`) — confusing them would let an
 *     app-unlock credential authorise a payment;
 *   - enrolling requires the current PIN, sent to the server, never checked
 *     locally;
 *   - a failed exchange forgets the local credential rather than leaving a
 *     Face ID button that authenticates and then fails;
 *   - checking availability never touches the secret token, so it can never
 *     itself raise an OS prompt;
 *   - the four money-out screens send the resulting nonce as
 *     `biometricAuthorization`, never as `pin`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('a separate credential from quick sign-in', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));
  const loginSrc = codeOnly(read('lib/biometricLogin.ts'));

  it('uses its own Keychain key, distinct from the quick sign-in token', () => {
    expect(src).toContain('pulsepay_txn_biometric_token');
    expect(loginSrc).toContain('pulsepay_biometric_token');
    // Genuinely different strings, not the same constant re-exported.
    expect(src).not.toContain('"pulsepay_biometric_token"');
  });

  it('hits its own enrolment/authorise endpoints, not the login ones', () => {
    expect(src).toContain('/api/auth/biometric/pin/enroll');
    expect(src).toContain('/api/auth/biometric/pin/authorize');
    expect(src).toContain('/api/auth/biometric/pin/revoke');
    // Never posts to the sign-in endpoints from this module.
    expect(src).not.toContain('/api/auth/biometric/login');
    expect(src).not.toContain('/api/auth/biometric/enroll"');
  });
});

describe('enrolling requires the real PIN, verified server-side', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('sends the PIN to the server rather than checking it in this module', () => {
    const fn = src.slice(src.indexOf('export async function enrollTxnBiometric'));
    const body = fn.slice(0, fn.indexOf('\nexport '));
    expect(body).toContain('/api/auth/biometric/pin/enroll');
    expect(body).toMatch(/\{\s*deviceId,\s*pin\s*\}/);
    // No local comparison of any kind — the only judge of PIN correctness is the
    // server's checkPinForDebit, which carries the lockout and attempt counter.
    expect(body).not.toMatch(/pin\s*===/);
  });

  it('never leaves a live server credential with no protected local copy', () => {
    const fn = src.slice(src.indexOf('export async function enrollTxnBiometric'));
    const body = fn.slice(0, fn.indexOf('\nexport '));
    expect(body).toContain('if (!stored)');
    expect(body).toContain('/api/auth/biometric/pin/revoke');
  });
});

describe('a failed authorisation forgets the credential', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('clears the local token on any server refusal, rather than retrying with it', () => {
    const fn = src.slice(src.indexOf('export async function attemptTxnBiometricAuthorization'));
    const body = fn.slice(0, fn.length);
    const catchBlock = body.slice(body.indexOf('} catch'));
    expect(catchBlock).toContain('clearTxnBiometric()');
  });

  it('persists the ROTATED token on success, or clears it if storage fails', () => {
    const fn = src.slice(src.indexOf('export async function attemptTxnBiometricAuthorization'));
    const tryBlock = fn.slice(fn.indexOf('try {'), fn.indexOf('} catch'));
    expect(tryBlock).toContain('storeToken(res.token)');
    expect(tryBlock).toContain('if (!stored) await clearTxnBiometric()');
  });
});

describe('availability checks never touch the secret token', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  it('checkTxnBiometricAvailability calls no storage read at all', () => {
    const fn = src.slice(
      src.indexOf('export async function checkTxnBiometricAvailability'),
      src.indexOf('export async function isTxnBiometricEnrolledHere'),
    );
    expect(fn).not.toContain('readToken');
    expect(fn).not.toContain('SecureStore');
  });

  it('isTxnBiometricEnrolledHere reads a plain preference flag, not the Keychain', () => {
    const fn = src.slice(
      src.indexOf('export async function isTxnBiometricEnrolledHere'),
      src.indexOf('export function txnBiometricLabel'),
    );
    expect(fn).toContain('preferenceStore.get');
    expect(fn).not.toContain('SecureStore');
  });

  it('only attemptTxnBiometricAuthorization can raise the OS prompt', () => {
    // `readToken` — the function that actually calls `getItemAsync` with
    // `requireAuthentication: true` — must be called from exactly one exported
    // entry point, or a screen could accidentally show Face ID on mount.
    const callSites = [...src.matchAll(/readToken\(/g)];
    // One definition + one call site.
    expect(callSites.length).toBe(2);
  });
});

describe('scope is a named, fixed set — mirroring the server', () => {
  const src = codeOnly(read('lib/biometricPinAuth.ts'));

  /** The server's `TXN_BIOMETRIC_SCOPES`, in order. Kept here so the two sets are compared. */
  const SCOPES = [
    'transfer',
    'card_fund',
    'card_withdraw',
    /*
     * Issuing a card. Added when `POST /api/cards/create` gained a PIN gate — it was the last
     * money-out route with none, and it both debits an issuance fee and starts a recurring
     * monthly charge. Its own scope rather than `card_fund`, so a grant minted to top up a card
     * cannot authorise buying one.
     */
    'card_create',
    'card_reveal',
    'card_terminate',
    /*
     * PulseGifts. Two scopes rather than one, and neither folded into `transfer`: buying converts a
     * balance into a bearer instrument, and revealing hands over a spendable credential — usually on a
     * different day, which is why a grant minted at purchase must not still authorise a reveal.
     */
    'voucher_purchase',
    'voucher_reveal',
  ];

  it('carries exactly the server scope set, and no more', () => {
    /*
     * Was a single-line literal comparison against
     * `"transfer" | "card_fund" | "card_reveal" | "card_terminate"`. That broke the moment
     * `card_withdraw` was added and the union was reformatted across lines to carry the
     * note explaining why it is separate from `card_fund`.
     *
     * Asserted per member and with a count instead. The property that matters is that the
     * two sets are EQUAL — a scope the server does not know is a grant this client can
     * never redeem, and a scope the server knows that the client omits is an action that
     * silently loses biometric authorisation. Neither is expressible as one string
     * comparison that also survives a comment being added.
     */
    const union = src.slice(src.indexOf('export type TxnBiometricScope'));
    const declared = union.slice(0, union.indexOf(';'));
    for (const scope of SCOPES) {
      expect(declared, `missing ${scope}`).toContain(`"${scope}"`);
    }
    expect([...declared.matchAll(/"[a-z_]+"/g)]).toHaveLength(SCOPES.length);
  });
});

describe('the four money-out screens send a nonce, never a token, with the debit', () => {
  it('card-detail.tsx sends biometricAuthorization for fund, reveal and terminate', () => {
    const src = codeOnly(read('app/card-detail.tsx'));
    for (const call of ['/fund`', '/reveal`', 'api.delete(`/api/cards/${cardId}`']) {
      const at = src.indexOf(call);
      expect(at, `expected to find a call containing ${call}`).toBeGreaterThan(-1);
      const slice = src.slice(at, at + 300);
      expect(slice, call).toContain('biometricAuthorization');
    }
  });

  it('send-internal.tsx and send-external.tsx send biometricAuthorization on the transfer call', () => {
    for (const file of ['app/send-internal.tsx', 'app/send-external.tsx']) {
      const src = codeOnly(read(file));
      expect(src).toContain('biometricAuthorization');
      // Wired through PinStepUp's biometric props, scoped to "transfer".
      expect(src).toContain('biometricScope="transfer"');
      expect(src).toContain('onBiometricAuthorized=');
    }
  });

  it('card funding, reveal and termination are each scoped to their own action, not "transfer"', () => {
    const src = codeOnly(read('app/card-detail.tsx'));
    expect(src).toContain('biometricScope="card_fund"');
    expect(src).toContain('biometricScope="card_reveal"');
    expect(src).toContain('biometricScope="card_terminate"');
    // Never the transfer scope on a card action — a grant minted for "send money
    // to Jane" must not also authorise revealing a card's PAN and CVV.
    expect(src).not.toContain('biometricScope="transfer"');
  });
});

describe('PinStepUp: biometric-first, PIN always reachable', () => {
  const src = codeOnly(read('components/PinStepUp.tsx'));

  it('renders nothing extra when the feature is unavailable — the keypad is unchanged', () => {
    // "unavailable" must not appear as a rendered branch condition: only
    // "checking", "prompting" and the retry-on-"failed" are given UI. An account
    // that never enrolled must see exactly the keypad it always saw.
    expect(src).not.toMatch(/biometric\.state === 'unavailable'/);
  });

  it('the PIN pad is rendered unconditionally, never inside a biometric-only branch', () => {
    /*
     * `<PinKeypad`, where this looked for `<PinPad`. The component changed — a transaction PIN
     * now uses the drawn keypad on full screens as well as in sheets, because the system
     * keyboard put a clipboard button beside a secret and did not look like a bank. See the long
     * note in pinProcessingFeedback.test.ts.
     *
     * The RULE this test enforces is untouched and is the important part: whatever the keypad
     * is, biometrics must never be able to hide it. An account whose Face ID fails, or was
     * never enrolled, has to be able to type four digits.
     */
    const padAt = src.indexOf('<PinKeypad');
    expect(padAt).toBeGreaterThan(-1);
    // Not gated behind `biometricScope &&` or any biometric state check on the
    // same JSX conditional chain — it sits after the biometric ternary/chain ends.
    const before = src.slice(Math.max(0, padAt - 400), padAt);
    // The last biometric branch closes with `null}` before the pad is reached.
    expect(before.trimEnd().endsWith('null}') || before.includes(') : null}')).toBe(true);
  });

  it('accepts an optional biometricScope, defaulting to no biometric UI at all', () => {
    expect(src).toContain('biometricScope?: TxnBiometricScope');
  });
});
