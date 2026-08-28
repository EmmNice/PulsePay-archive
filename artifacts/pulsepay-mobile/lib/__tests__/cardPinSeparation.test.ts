/**
 * The two PINs must never be confused for each other.
 *
 * PulsePay has TWO four-digit secrets, and they authorise different things:
 *
 *   • **Transaction PIN** — `users.transfer_pin_hash`, one per account. Authorises
 *     money leaving the wallet: transfers, card funding, revealing card
 *     credentials, terminating a card.
 *   • **Card PIN** — `virtual_cards.card_pin_hash`, one PER CARD. Authorises
 *     payments made WITH the card at an ATM, a POS terminal or online. It never
 *     authorises anything inside the app.
 *
 * ## Why this is worth a test file of its own
 *
 * The failure is silent and expensive. A customer who types their transaction PIN
 * into a card-PIN prompt has:
 *
 *   1. set the secret that moves their money as their card PIN — handing it to
 *      every POS terminal they ever tap; and
 *   2. possibly spent an attempt on the counter that pauses money-out for 24 hours.
 *
 * Nothing in the UI would report either. Two identical-looking four-digit prompts
 * are indistinguishable unless the copy distinguishes them, so the copy is the
 * control, and these assertions are what stop it being quietly reworded away.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) =>
  readFileSync(join(__dirname, '..', '..', relative), 'utf8');

/** Comments stripped, so prose about the old behaviour cannot satisfy a check. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the card PIN flow', () => {
  const cardDetail = read('app/card-detail.tsx');

  it('tells the customer this is the CARD PIN, not the transaction PIN', () => {
    /*
     * Asserts the PROPERTY, not the sentence.
     *
     * A first version of this pinned the exact marketing copy and then failed when the
     * wording was improved — which teaches the wrong lesson, because the requirement is
     * that both PINs are named and distinguished, not that a particular phrase survives.
     */
    expect(cardDetail).toContain('This is your CARD PIN');

    // Both secrets are named on the screen.
    expect(cardDetail).toMatch(/Card PIN/);
    expect(cardDetail).toMatch(/Transaction PIN/);

    // Each is tied to where it is actually used, so the names are not bare labels.
    expect(cardDetail, 'the card PIN must say it is for POS/ATM').toMatch(/POS|ATM/i);
    expect(cardDetail, 'the transaction PIN must say it moves money').toMatch(
      /moving money|move money|transfers/i,
    );
  });

  it('collects the new card PIN twice before doing anything with it', () => {
    /*
     * A mistyped card PIN is not recoverable by the customer — they discover it at
     * a POS terminal that declines them. Confirmation is the only place to catch it.
     */
    expect(cardDetail).toContain("'confirm'");
    expect(cardDetail).toContain('Re-enter your card PIN');
    expect(cardDetail).toContain('Those PINs do not match');
  });

  it('sends BOTH secrets to the server, under their own names', () => {
    /*
     * `POST /api/cards/:cardId/pin/set` takes `{ pin, transferPin }`: the new card
     * PIN, and the transaction PIN that authorises the change. Swapping them would
     * set the wallet PIN as the card PIN and still return 200.
     */
    const code = codeOnly(cardDetail);
    expect(code).toMatch(/pin\/set`,\s*\{\s*pin:\s*newCardPin,\s*transferPin\s*\}/);
  });

  it('names the transaction PIN when it switches to asking for it', () => {
    // The step where the secret being requested changes is the one that must say so.
    expect(cardDetail).toContain('Now confirm with your transaction PIN');
  });

  it('returns to the first step on a mismatch, not the second', () => {
    /*
     * Re-confirming against a PIN that may itself have been the typo would loop the
     * customer against the wrong target.
     */
    const code = codeOnly(cardDetail);
    const mismatch = code.slice(code.indexOf('Those PINs do not match'));
    expect(mismatch.slice(0, 200)).toContain("setCardPinStep('enter')");
    expect(mismatch.slice(0, 200)).toContain("setNewCardPin('')");
  });
});

describe('the security screen distinguishes them', () => {
  const security = read('app/security.tsx');

  it('calls the wallet PIN a transaction PIN and disclaims the card PIN', () => {
    expect(security).toContain('Transaction PIN');
    expect(security).toMatch(/Not your card PIN|Separate from your card PIN/);
  });

  it('mentions the card PIN as its own, separate thing', () => {
    expect(security).toContain('Card PIN');
    expect(security).toMatch(/ATM, POS and online card payments/i);
  });
});

describe('PinStepUp names which PIN it wants', () => {
  const component = read('components/PinStepUp.tsx');

  it('defaults to the transaction PIN', () => {
    // The overwhelming majority of call sites authorise money-out.
    expect(component).toContain("title = 'Confirm with your transaction PIN'");
  });

  it('lets a caller override the heading', () => {
    // So the card-PIN flow can say which secret it is asking for at each step.
    expect(component).toContain('title?: string');
    expect(component).toContain('{title}');
  });
});

describe('the card reveal lets the customer copy what they were shown', () => {
  const cardDetail = codeOnly(read('app/card-detail.tsx'));

  /*
   * Reported as missing/broken. It is not: `RevealRow` already wires
   * `Clipboard.setStringAsync` behind a `copyable` prop, and both the card number
   * and the CVV pass it. Asserted here so a future edit cannot silently drop it —
   * copying a 16-digit PAN or a 3-digit CVV by hand is exactly the kind of typing
   * that produces a wrong digit and a declined payment.
   */
  it('the card number row is copyable, copying the raw digits rather than the grouped display text', () => {
    const row = cardDetail.slice(
      cardDetail.indexOf('label="Card Number"'),
      cardDetail.indexOf('label="Card Number"') + 200,
    );
    expect(row).toContain('copyValue={reveal.fullCardNumber}');
    expect(row).toContain('copyable');
  });

  it('the CVV row is copyable', () => {
    expect(cardDetail).toContain('<RevealRow label="CVV" value={reveal.cvv} copyable={!!reveal.cvv} />');
  });
});

describe('the destructive and restrictive actions are gated differently', () => {
  const cardDetail = codeOnly(read('app/card-detail.tsx'));

  it('terminate takes the transaction PIN — or a biometric grant scoped to it', () => {
    // Irreversible at the issuer, so it is gated like money-out. `transferPin` and
    // `biometricAuthorization` are spread in conditionally, since the server's
    // `checkPinForDebit` accepts either.
    const call = cardDetail.slice(cardDetail.indexOf('api.delete(`/api/cards/${cardId}`'));
    expect(call.slice(0, 200)).toContain('transferPin');
    expect(call.slice(0, 200)).toContain('biometricAuthorization');
  });

  it('card controls take no PIN at all', () => {
    /*
     * Every control is RESTRICTIVE or trivially reversible — blocking online
     * payments, blocking contactless, capping a per-transaction amount. Making a
     * card safer must never be harder than making it riskier, so a customer who has
     * just spotted something wrong can clamp down immediately. The server agrees:
     * the route carries no PIN middleware.
     */
    const controls = cardDetail.slice(cardDetail.indexOf('const updateControls'));
    const body = controls.slice(0, controls.indexOf('};'));
    expect(body).toContain('/controls');
    expect(body).not.toContain('pin');
  });

  it('freeze takes no PIN either', () => {
    // A protective action must be instant in an emergency.
    const freeze = cardDetail.slice(cardDetail.indexOf('const toggleFreeze'));
    const body = freeze.slice(0, freeze.indexOf('};'));
    expect(body).toMatch(/freeze|unfreeze/);
    expect(body).not.toContain('transferPin');
  });
});
