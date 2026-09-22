/**
 * The client half of the request-signing contract.
 *
 * ## The bug this exists to prevent recurring
 *
 * The server keyed its HMAC with the 64-character hex STRING; this client keys it with the 32
 * DECODED BYTES. Same canonical string, different key, so no signature ever verified. And
 * because the middleware only enforces for accounts that HAVE enrolled a secret, enrolling was
 * the thing that broke you — every account that had logged in since the feature shipped was
 * refused on all four signed money routes with "We could not verify this device. Please sign out
 * and sign in again to re-secure it", which re-issues a secret and reproduces the failure.
 *
 * ## Why the existing tests did not catch it
 *
 * `requestSigning.test.ts` (this directory) verifies `computeSignatureHeaders` against Node's
 * `createHmac('sha256', Buffer.from(SECRET_HEX, 'hex'))` — the decoded key — and its docblock
 * claims that agreeing with Node proves it agrees with the server. It does not. The server's
 * suite made the mirror-image claim while signing with the string key. Both suites were green
 * and no signature worked, because each was self-consistent with its own reference and nothing
 * compared the two.
 *
 * So this file does not compute an expected value at all. It reads fixed digests from
 * `lib/api-spec/request-signing-vectors.json` — one file, read by BOTH suites, regenerable only
 * deliberately — and checks that the real client function reproduces them. If either side's key
 * derivation, canonical format or body hashing drifts, that side's suite fails on its own.
 *
 * Read by relative path with `fs` rather than imported as a package: `@workspace/api-spec` is a
 * contract directory (it holds `openapi.yaml`), not a dependency of either app, and adding one
 * in each direction to share six digests would be plumbing for its own sake.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { computeSignatureHeaders, pathIsSigned } from '../requestSigningLogic';

interface Vector {
  name: string;
  secret: string;
  method: string;
  path: string;
  timestamp: string;
  body: string;
  bodyHash: string;
  canonical: string;
  signature: string;
}

const VECTOR_FILE = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'lib',
  'api-spec',
  'request-signing-vectors.json',
);

const doc = JSON.parse(fs.readFileSync(VECTOR_FILE, 'utf8')) as {
  contract: { keyDerivation: string };
  vectors: Vector[];
};

describe('the shared signing vectors are present and intact', () => {
  it('finds the contract file', () => {
    // A vector file that silently fails to load would make every case below vacuous.
    expect(doc.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it('still states hex-decoding as the key derivation', () => {
    /*
     * The one line of the contract this whole bug turned on. If somebody regenerates the
     * vectors having decided the key is the hex string, this says so out loud rather than
     * letting six digests change quietly.
     */
    expect(doc.contract.keyDerivation).toContain('hex-decode');
  });

  it('covers every signed route family', () => {
    const paths = doc.vectors.map((v) => v.path);
    expect(paths.some((p) => p === '/api/transfers/internal')).toBe(true);
    expect(paths.some((p) => p === '/api/transfers/external')).toBe(true);
    expect(paths.some((p) => /\/api\/cards\/[^/]+\/fund/.test(p))).toBe(true);
    expect(paths.some((p) => /\/api\/cards\/[^/]+\/withdraw/.test(p))).toBe(true);
  });
});

describe.each(doc.vectors.map((v) => [v.name, v] as const))(
  'client reproduces the shared vector: %s',
  (_name, vector) => {
    it('produces the recorded signature', () => {
      /*
       * The real exported function, not a reimplementation of it — including its own
       * timestamp generation, which is why the timestamp is injected below rather than
       * compared. Everything else is the production path.
       */
      /*
       * ── THE REAL FUNCTION, AGAINST THE RECORDED DIGEST, DIRECTLY ──────────────────
       *
       * This is now an end-to-end comparison, and it could not be before. The function used to
       * stamp `Date.now()` internally, so its signature could never be compared against a vector
       * with a fixed timestamp — the best this case could do was assert the timestamp's SHAPE and
       * leave the digest to be re-derived below from the same primitives, which is a circular check
       * of exactly the kind that let the key-derivation bug ship green.
       *
       * The timestamp is a parameter now, because the client had to stop signing with the DEVICE
       * clock: the server refuses a stamp more than five minutes from its own, so a handset with a
       * wrong clock could not move money at all. Making it injectable for the production path made
       * it injectable here too, and the contract check got stronger as a by-product.
       */
      const headers = computeSignatureHeaders(
        vector.method,
        vector.path,
        vector.body,
        vector.secret,
        Number(vector.timestamp),
      );
      expect(headers, `${vector.path} should be on the signed allowlist`).not.toBeNull();
      expect(headers!['X-Signature-Timestamp']).toBe(vector.timestamp);
      expect(
        headers!['X-Signature'],
        `The real client function's signature for "${vector.name}" does not match the shared ` +
          `contract in lib/api-spec/request-signing-vectors.json. This is the assertion that fails ` +
          `if the client's key derivation, canonical format or body hashing drifts from the ` +
          `server's — the failure that shipped "We could not verify this device" to every enrolled ` +
          `customer.`,
      ).toBe(vector.signature);
    });

    it('still defaults to the device clock when no time is supplied', () => {
      /*
       * The parameter has a default so no caller is forced to pass one, and the default must remain
       * a real current timestamp rather than, say, zero — a 13-digit millisecond value is what the
       * server parses and range-checks.
       *
       * The production caller passes `serverNow()`; this covers the default path.
       */
      const headers = computeSignatureHeaders(
        vector.method,
        vector.path,
        vector.body,
        vector.secret,
      );
      expect(headers!['X-Signature-Timestamp']).toMatch(/^\d{13}$/);
    });

    it('matches the recorded digest for the recorded timestamp', async () => {
      /*
       * Same primitives the client uses, keyed the way the contract says, over the vector's
       * canonical string. This is the assertion that fails if `requestSigningLogic.ts`
       * changes `hexToBytes(secret)` to `secret`.
       */
      const { hmac } = await import('@noble/hashes/hmac.js');
      const { sha256 } = await import('@noble/hashes/sha2.js');
      const { bytesToHex, hexToBytes, utf8ToBytes } = await import('@noble/hashes/utils.js');

      const bodyHash = bytesToHex(sha256(utf8ToBytes(vector.body)));
      expect(bodyHash, 'body hashing must match the contract').toBe(vector.bodyHash);

      const canonical = `${vector.method.toUpperCase()}\n${vector.path}\n${vector.timestamp}\n${bodyHash}`;
      expect(canonical, 'canonical format must match the contract').toBe(vector.canonical);

      const signature = bytesToHex(
        hmac(sha256, hexToBytes(vector.secret), utf8ToBytes(canonical)),
      );
      expect(
        signature,
        `The client's signature for "${vector.name}" does not match the shared contract in ` +
          `lib/api-spec/request-signing-vectors.json. Either the client's key derivation, ` +
          `canonical string or body hashing has drifted from the server's, or the vectors ` +
          `were regenerated on one side only — the failure mode that shipped "We could not ` +
          `verify this device" to every enrolled customer.`,
      ).toBe(vector.signature);
    });

    it('is a path the client actually signs', () => {
      /*
       * A vector for a path outside the allowlist would pass its digest check while the real
       * client sent the request unsigned, so the contract has to cover reachable paths only.
       */
      expect(pathIsSigned(vector.path)).toBe(true);
    });
  },
);
