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

  /*
   * ── THIS BLOCK USED TO ASSERT THE OPPOSITE ──────────────────────────────────────
   *
   * It required a `receiptCardRef` capture wrapper spanning the summary card AND the detail rows,
   * because the first version photographed the summary card alone and the PNG came out with an
   * amount and a status but no date and no reference — useless as proof of payment.
   *
   * Widening the crop fixed that symptom and left the real one: the thing being photographed was
   * an APP SURFACE. Reported directly — "why is the image download not looking like the view
   * receipt and the pdf format, the one with our logo on it". A themed card with no letterhead and
   * no watermark is not the same artifact as the PDF, however much of the screen it includes.
   *
   * So the capture is gone from this screen entirely, and the assertions invert: the image must
   * come from `FullReceiptDocument` via `ViewFullReceipt`, which is what `PurchaseResult.tsx` and
   * the two send screens already did. This screen was missed out of that change.
   */
  it('never photographs the summary card', () => {
    /*
     * The original defect, asserted as an absence so it cannot come back. `receiptCardRef` was the
     * card wrapper; there is no ref on the card at all now.
     */
    expect(tx).not.toContain('receiptCardRef');
  });

  it('photographs the DOCUMENT, from the off-screen mount', () => {
    // `useReceiptDocumentCapture` renders a `FullReceiptDocument` off-screen purely so the Image
    // download has a subject that looks like the PDF.
    expect(tx).toContain('useReceiptDocumentCapture(receiptData())');
    expect(tx).toContain('captureRef={documentRef}');
    expect(tx).toContain('{documentNode}');
  });

  it('mounts the subject OUTSIDE the ScrollView, or the capture comes out blank', () => {
    /*
     * A view positioned 10,000px to the left of a scrolling container is exactly what a platform is
     * entitled to clip or recycle out of the drawn tree, and view-shot photographs what was drawn.
     * Asserted by position: the mount must come after the ScrollView closes.
     */
    const closeAt = tx.lastIndexOf('</ScrollView>');
    const mountAt = tx.indexOf('{documentNode}');
    expect(closeAt).toBeGreaterThan(-1);
    expect(mountAt).toBeGreaterThan(closeAt);
  });

  it('calls the hook above the early returns, because hooks are not conditional', () => {
    /*
     * `isLoading` and `isError` both return early. A hook called after either one throws "rendered
     * fewer hooks than expected" on the error path only — the path least likely to be exercised
     * before release.
     */
    const hookAt = tx.indexOf('useReceiptDocumentCapture(');
    const firstReturn = tx.indexOf('if (isLoading) {');
    expect(hookAt).toBeGreaterThan(-1);
    expect(firstReturn).toBeGreaterThan(hookAt);
  });

  it('keeps the share row inside the full receipt too', () => {
    // Asked for explicitly: "you add the download on view full — keep it there, also add the image
    // before the view full". Both places offer both formats; they are the same two files.
    expect(tx).toContain('<ViewFullReceipt receipt={receiptData()} />');
    expect(tx).toMatch(/<ShareReceipt[\s\S]{0,300}label="Download receipt"/);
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
