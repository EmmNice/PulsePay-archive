import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isLockSuppressed, withLockSuppressed, __resetLockSuppression, RETURN_GRACE_MS } from '../lockSuppression';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

describe('taking a photo does not lock or sign the customer out', () => {
  it('keeps the lock off while the camera is open and for a moment after', async () => {
    __resetLockSuppression();
    vi.useFakeTimers();
    let during = false;
    await withLockSuppressed(async () => { during = isLockSuppressed(); });
    expect(during).toBe(true);
    expect(isLockSuppressed()).toBe(true);
    vi.advanceTimersByTime(RETURN_GRACE_MS);
    expect(isLockSuppressed()).toBe(false);
    vi.useRealTimers();
  });
  it('wraps every camera and photo picker in the app', () => {
    for (const f of ['components/DocumentCapture.tsx', 'components/SelfieCapture.tsx', 'app/kyc/address.tsx', 'app/limit-upgrade.tsx', 'app/name-change.tsx']) {
      const src = read(f);
      expect(src, f).not.toMatch(/await ImagePicker\.launch/);
      expect(src, f).toContain('withLockSuppressed(');
    }
  });
});

describe('the transaction list shows the bank or biller logo', () => {
  it('draws the same logo as the transaction screen', () => {
    const item = read('components/TransactionItem.tsx');
    expect(item).toContain('<CounterpartyLogo spec={mark}');
  });
});

describe('a card being created shows no internal code', () => {
  it('drops the request id from the progress note', () => {
    expect(read('app/create-card.tsx')).not.toContain('issuanceId.slice(0, 8)');
  });
});
