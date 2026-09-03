/**
 * Four bugs reported from a real device, pinned.
 *
 * Source-text assertions, which is this package's established idiom for structural
 * properties (see `supportChatResponsiveness.test.ts`). Every one of these was invisible
 * in code review and obvious in a screenshot, so what they pin is the *shape* that made
 * each one possible.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('the white header above dark screens', () => {
  const layout = strip(read('app/_layout.tsx'));

  it('defaults the root stack to no header', () => {
    /*
     * A white native bar reading a lowercase "business" appeared above the dark Business
     * verification screen. `app/business/_layout.tsx` sets headerShown:false for the
     * screens INSIDE its stack, but that cannot hide the header the ROOT stack draws for
     * the `business` route itself — and `business` was never registered here, so it
     * inherited react-navigation's default of true.
     *
     * A default is asserted rather than a per-route entry precisely because the bug was
     * an omission: any future route group would reintroduce it.
     */
    expect(layout).toMatch(/<Stack\s+screenOptions=\{\{\s*headerShown:\s*false/);
  });

  it('leaves no route group able to inherit a visible header', () => {
    // Every screen in this app draws its own header, so there should be no opt-in.
    expect(layout).not.toMatch(/headerShown:\s*true/);
  });
});

describe('the CBN regulatory notice', () => {
  const reactivate = strip(read('app/(auth)/reactivate.tsx'));

  it('requires an explicit true rather than defaulting on', () => {
    /*
     * Was `params.cbnCeiling !== 'false'`, so ANY other value — including a missing
     * param — printed a notice telling the customer that, per CBN regulations, a ₦20,000
     * daily limit now applied. It showed on an ordinary re-login where no limit was
     * applied at all.
     *
     * `AuthContext` had already been corrected the same way (`body.cbnCeiling === true`),
     * so the two layers contradicted each other and the screen's default won.
     */
    expect(reactivate).toMatch(/params\.cbnCeiling === 'true'/);
    expect(reactivate).not.toMatch(/params\.cbnCeiling !== 'false'/);
  });

  it('still has copy for the case where the limit genuinely applies', () => {
    // The fix is to stop over-claiming, not to remove a real warning: a customer whose
    // device really changed IS capped and must be told before they try to transfer.
    expect(reactivate).toMatch(/CBN regulatory notice/);
  });
});

describe('the blank Vault screen', () => {
  const vault = strip(read('app/vault-detail.tsx'));

  it('renders loading and error states', () => {
    /*
     * The screen had a single guard — `{vault && mode === 'detail' && …}` — and no branch
     * for pending or failed. So it rendered a correct header above a completely empty
     * body, with nothing to read and nothing to tap, for as long as the query failed.
     * Which was permanently: `GET /api/vault/:id` did not exist.
     */
    expect(vault).toMatch(/vaultQ\.isLoading/);
    expect(vault).toMatch(/vaultQ\.isError/);
  });

  it('offers a retry rather than a dead end', () => {
    expect(vault).toMatch(/button-vault-retry/);
    expect(vault).toMatch(/vaultQ\.refetch\(\)/);
  });
});

describe('the downloaded receipt', () => {
  const tx = read('app/transaction-detail.tsx');

  it('captures the detail rows, not only the summary card', () => {
    /*
     * `receiptCardRef` wrapped the summary card alone, and the reference, gateway
     * reference, date and time live in a SIBLING card. So the PNG receipt carried an
     * amount and a status but no date and no reference — useless as proof of payment,
     * which is the only reason to download one. The PDF was always complete because it
     * renders from `receiptData()` instead of photographing the screen.
     *
     * Asserted by position: the capture wrapper must open before the detail rows and
     * close after them.
     */
    const refAt = tx.indexOf('ref={receiptCardRef}');
    const detailAt = tx.indexOf('<DetailRow label="Date"');
    const referenceAt = tx.indexOf('<DetailRow\n              label="Reference"');
    expect(refAt).toBeGreaterThan(-1);
    expect(detailAt).toBeGreaterThan(refAt);
    if (referenceAt > -1) expect(referenceAt).toBeGreaterThan(refAt);
  });

  it('keeps collapsable={false}, which Android capture needs', () => {
    // Without it the platform may flatten the view out of the native hierarchy and
    // captureRef has nothing to photograph.
    const at = tx.indexOf('ref={receiptCardRef}');
    expect(tx.slice(at, at + 200)).toMatch(/collapsable=\{false\}/);
  });
});

describe('the purchase copy reads like a bank', () => {
  const outcome = read('lib/purchaseOutcome.ts');

  it('does not promise a delivery time it cannot keep', () => {
    /*
     * "It usually lands within a minute" was shown for a top-up the provider had already
     * rejected with responseCode 300. Removed as much for accuracy as for tone.
     */
    expect(outcome).not.toMatch(/lands within a minute/i);
  });

  it('still guarantees an automatic refund', () => {
    // The substance has to survive the restandardised tone.
    expect(outcome).toMatch(/refunded automatically/i);
    expect(outcome).toMatch(/refunded in full/i);
  });

  it('names the state plainly in every branch', () => {
    for (const title of ['Transaction successful', 'Transaction in progress', 'Transaction not completed']) {
      expect(outcome).toContain(title);
    }
  });
});
