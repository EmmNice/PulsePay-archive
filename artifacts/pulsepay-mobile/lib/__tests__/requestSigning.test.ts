/**
 * HMAC request signing — the mobile side.
 *
 * `computeSignatureHeaders` and the path allowlist are pure functions with no
 * react-native import, so — unlike `biometricPinAuth.ts` and `appHardening.ts`
 * — this module IS fully testable, not just source-assertable. These tests
 * verify the actual bytes against Node's `crypto` module computing the same
 * HMAC-SHA256 independently, which is what proves interoperability with the
 * server's implementation in api-server/src/requestSigning.ts: both sides
 * compute `HMAC-SHA256(secret, "METHOD\nPATH\nTIMESTAMP\nBODY_SHA256_HEX")`,
 * and if this file's assertions match Node's `crypto` module bit-for-bit, they
 * match the server's `createHmac("sha256", ...)` bit-for-bit too — the same
 * primitive, verified from two independent implementations.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { computeSignatureHeaders } from '../requestSigningLogic';

const SECRET_HEX = 'a'.repeat(64); // 32 bytes, matching the server's randomBytes(32)

function referenceSignature(method: string, path: string, timestamp: string, body: string): string {
  const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex');
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${bodyHash}`;
  return createHmac('sha256', Buffer.from(SECRET_HEX, 'hex')).update(canonical, 'utf8').digest('hex');
}

const REAL_DATE_NOW = Date.now;
afterEach(() => {
  Date.now = REAL_DATE_NOW;
});

describe('computeSignatureHeaders: interoperability with the server', () => {
  it('produces a signature matching an independent Node crypto computation, for a transfer', () => {
    Date.now = () => 1_700_000_000_000;
    const body = JSON.stringify({ toUserId: 'u2', amount: 500 });
    const headers = computeSignatureHeaders('POST', '/api/transfers/internal', body, SECRET_HEX);

    expect(headers).not.toBeNull();
    expect(headers!['X-Signature-Timestamp']).toBe('1700000000000');
    expect(headers!['X-Signature']).toBe(
      referenceSignature('POST', '/api/transfers/internal', '1700000000000', body),
    );
  });

  it('matches for card funding too', () => {
    Date.now = () => 1_700_000_000_001;
    const body = JSON.stringify({ amountNgn: 5000 });
    const headers = computeSignatureHeaders('POST', '/api/cards/abc123/fund', body, SECRET_HEX);
    expect(headers!['X-Signature']).toBe(
      referenceSignature('POST', '/api/cards/abc123/fund', '1700000000001', body),
    );
  });

  it('matches for card withdrawal, with no body', () => {
    // The empty-body case (bodyHash of ""). Uses card withdraw, which is still signed —
    // vault moves are no longer signed (internal wallet↔vault).
    Date.now = () => 1_700_000_000_002;
    const headers = computeSignatureHeaders('POST', '/api/cards/9/withdraw', undefined, SECRET_HEX);
    expect(headers!['X-Signature']).toBe(
      referenceSignature('POST', '/api/cards/9/withdraw', '1700000000002', ''),
    );
  });

  it('lower-case method signs identically to upper-case, matching the server\'s uppercasing', () => {
    Date.now = () => 1_700_000_000_003;
    const a = computeSignatureHeaders('post', '/api/transfers/internal', '{}', SECRET_HEX);
    const b = computeSignatureHeaders('POST', '/api/transfers/internal', '{}', SECRET_HEX);
    expect(a!['X-Signature']).toBe(b!['X-Signature']);
  });

  it('changing a single byte of the body changes the signature entirely', () => {
    Date.now = () => 1_700_000_000_004;
    const a = computeSignatureHeaders('POST', '/api/transfers/internal', '{"amount":500}', SECRET_HEX);
    const b = computeSignatureHeaders('POST', '/api/transfers/internal', '{"amount":501}', SECRET_HEX);
    expect(a!['X-Signature']).not.toBe(b!['X-Signature']);
  });

  it('the same body signed for two different paths produces different signatures', () => {
    Date.now = () => 1_700_000_000_005;
    const body = '{"amount":500}';
    const a = computeSignatureHeaders('POST', '/api/transfers/internal', body, SECRET_HEX);
    const b = computeSignatureHeaders('POST', '/api/cards/x/fund', body, SECRET_HEX);
    expect(a!['X-Signature']).not.toBe(b!['X-Signature']);
  });
});

describe('the path allowlist', () => {
  it('signs internal and external transfers', () => {
    expect(computeSignatureHeaders('POST', '/api/transfers/internal', '{}', SECRET_HEX)).not.toBeNull();
    expect(computeSignatureHeaders('POST', '/api/transfers/external', '{}', SECRET_HEX)).not.toBeNull();
  });

  it('signs card fund and withdraw, for any cardId', () => {
    expect(computeSignatureHeaders('POST', '/api/cards/abc/fund', '{}', SECRET_HEX)).not.toBeNull();
    expect(computeSignatureHeaders('POST', '/api/cards/xyz-123/withdraw', '{}', SECRET_HEX)).not.toBeNull();
  });

  it('does NOT sign vault deposit or withdraw (internal wallet↔vault move)', () => {
    // Money never leaves the customer here, so the signature layer buys nothing —
    // and requiring it locked customers out of their own savings. Mirrors the server.
    expect(computeSignatureHeaders('POST', '/api/vault/42/deposit', '{}', SECRET_HEX)).toBeNull();
    expect(computeSignatureHeaders('POST', '/api/vault/42/withdraw', '{}', SECRET_HEX)).toBeNull();
  });

  it('does NOT sign card reveal or card termination — not wired server-side', () => {
    expect(computeSignatureHeaders('POST', '/api/cards/abc/reveal', '{}', SECRET_HEX)).toBeNull();
    expect(computeSignatureHeaders('DELETE', '/api/cards/abc', '{}', SECRET_HEX)).toBeNull();
  });

  it('does NOT sign ordinary reads — balance, transactions, profile', () => {
    expect(computeSignatureHeaders('GET', '/api/auth/user', undefined, SECRET_HEX)).toBeNull();
    expect(computeSignatureHeaders('GET', '/api/transactions', undefined, SECRET_HEX)).toBeNull();
  });

  it('a path that merely starts with a signed prefix but is a different resource is not matched loosely', () => {
    // "/api/transfers/internal-history" must not be treated as "/api/transfers/internal"
    // by a naive prefix check that forgot the trailing boundary.
    expect(computeSignatureHeaders('GET', '/api/transfers/internal-history', undefined, SECRET_HEX)).toBeNull();
  });
});

describe('returns null, never throws, with no secret', () => {
  it('returns null for a signed path when secret is null', () => {
    expect(computeSignatureHeaders('POST', '/api/transfers/internal', '{}', null)).toBeNull();
  });
});

describe('the Keychain-backed wrapper (lib/requestSigning.ts) — asserted from source', () => {
  /*
   * `requestSigning.ts` imports react-native (for `Platform.OS`) via
   * `secureStorage.ts`, which ships Flow-typed source this bundler-free test
   * runner cannot execute — the same constraint `biometricPinAuth.ts` and
   * `appHardening.ts` document. So the properties that matter here are pinned
   * from source, and the actual cryptography is covered above against the
   * PURE logic module it delegates to.
   */
  const fs = require('node:fs');
  const path = require('node:path');
  const src: string = fs.readFileSync(path.join(__dirname, '..', 'requestSigning.ts'), 'utf8');

  it('returns null on web for both read and write — no Keychain to use', () => {
    const getFn = src.slice(src.indexOf('export async function getStoredSigningSecret'));
    expect(getFn.slice(0, 200)).toContain('if (isWeb) return null;');

    const storeFn = src.slice(src.indexOf('export async function storeSigningSecret'));
    expect(storeFn.slice(0, 100)).toContain('if (isWeb) return;');
  });

  it('never throws on a read failure — returns null instead', () => {
    const getFn = src.slice(
      src.indexOf('export async function getStoredSigningSecret'),
      src.indexOf('export async function storeSigningSecret'),
    );
    expect(getFn).toContain('} catch {');
    expect(getFn).toContain('return null;');
  });

  it('re-exports the pure computeSignatureHeaders rather than redefining it', () => {
    expect(src).toContain('export { computeSignatureHeaders, pathIsSigned } from "./requestSigningLogic";');
  });
});


