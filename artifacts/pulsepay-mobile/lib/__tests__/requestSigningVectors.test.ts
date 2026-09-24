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
    expect(doc.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it('still states hex-decoding as the key derivation', () => {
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
      const headers = computeSignatureHeaders(
        vector.method,
        vector.path,
        vector.body,
        vector.secret,
      );
      expect(headers!['X-Signature-Timestamp']).toMatch(/^\d{13}$/);
    });

    it('matches the recorded digest for the recorded timestamp', async () => {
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
      expect(pathIsSigned(vector.path)).toBe(true);
    });
  },
);
