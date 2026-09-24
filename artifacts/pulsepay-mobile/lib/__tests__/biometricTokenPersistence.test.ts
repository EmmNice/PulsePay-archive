import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const raw = fs.readFileSync(path.resolve(__dirname, '../biometricLogin.ts'), 'utf8');
const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const store = (() => {
  const at = src.indexOf('export async function storeBiometricToken');
  const next = src.indexOf('\nexport ', at + 1);
  return src.slice(at, next > -1 ? next : undefined);
})();

describe('storeBiometricToken resilience', () => {
  it('retries the write before giving up', () => {
    expect(store).toMatch(/attempt < 2|attempt \+= 1|for \(let attempt/);
    expect(store).toMatch(/setTimeout/);
  });

  it('only un-enrols after the retry also fails, not on the first failure', () => {
    const clearAt = store.indexOf('clearBiometricToken');
    const firstAttemptGuard = store.indexOf('attempt === 0');
    expect(clearAt).toBeGreaterThan(-1);
    expect(firstAttemptGuard).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(firstAttemptGuard);
  });

  it('still writes the token behind the OS authentication gate', () => {
    expect(store).toMatch(/requireAuthentication:\s*true/);
    expect(store).toMatch(/WHEN_UNLOCKED_THIS_DEVICE_ONLY/);
  });

  it('never stores the token without authentication as a fallback', () => {
    expect(store).not.toMatch(/requireAuthentication:\s*false/);
  });
});
