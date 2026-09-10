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
     * Asserts the PROPERTY, not the sentence — and now actually does.
     *
     * The note here already said that, having been burned once by pinning marketing copy: "the
     * requirement is that both PINs are named and distinguished, not that a particular phrase
     * survives." The line immediately under it was then `toContain('This is your CARD PIN')`, an exact
     * sentence, which contradicted the note and failed the moment that copy was cut.
     *
     * It was cut for a reported reason. The screen carried a bordered panel with a title and two full
     * sentences, plus a weak-PIN warning banner, and together they pushed the keypad's last row off
     * the bottom of the display — the owner's words were "they is too much word on that place I am
     * trying to create my card pin". The distinction now lives in one line under the step heading.
     *
     * So the assertions below are the property: the card PIN is tied to where it is used, money
     * movement is named as something else, and the switch to the transaction PIN is explicit. None of
     * them care which words carry it.
     */
    // Both secrets are named somewhere in the flow.
    expect(cardDetail).toMatch(/card PIN/i);
    expect(cardDetail).toMatch(/transaction PIN/i);

    // Each is tied to where it is actually used, so the names are not bare labels.
    expect(cardDetail, 'the card PIN must say it is for POS/ATM').toMatch(/POS|ATM/i);
    expect(cardDetail, 'the transaction PIN must be distinguished from the card PIN').toMatch(
      /moving money|move money|transfers|authorises/i,
    );

    /*
     * And the distinction must reach the customer at the moment of entry rather than only in a
     * heading, because that is where the dangerous mistake happens: typing the code that moves your
     * money into a prompt that stores it as a POS PIN.
     */
    expect(cardDetail, 'the card-PIN step must say what this PIN is NOT for').toMatch(
      /not for moving money|isn't used at ATMs|secures card actions/i,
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
    /*
     * The overwhelming majority of call sites authorise money-out.
     *
     * Now a named constant rather than an inline literal, because a second place depends on the exact
     * string: the prompt compares `title` against it to decide whether a caller has something
     * different to say (see the next test). Asserted on the constant's VALUE so this still fails if
     * the wording changes, which is the property that matters.
     */
    expect(component).toContain("const DEFAULT_PIN_TITLE = 'Confirm with your transaction PIN'");
    expect(component).toContain('title = DEFAULT_PIN_TITLE');
  });

  it('lets a caller override the heading', () => {
    /*
     * So the card-PIN flow can say which secret it is asking for at each step. This is the test that
     * caught the heading being dropped entirely when the prompt was standardised on a shared
     * "ENTER PIN" header — which would have left the customer choosing a new card PIN and then
     * authorising with no indication that the second prompt wants a DIFFERENT four digits.
     *
     * It is now rendered only for an overridden title: the default would otherwise print
     * "Confirm with your transaction PIN" directly beneath a header reading ENTER PIN. The
     * conditional is what the assertion checks, because `{title}` alone was satisfied while the line
     * was unreachable.
     */
    expect(component).toContain('title?: string');
    expect(component).toMatch(/title !== DEFAULT_PIN_TITLE \? \(/);
    expect(component).toMatch(/<Text style=\{\[styles\.reasonTitle[^>]*>\{title\}<\/Text>/);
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

  it('card controls take the TRANSACTION PIN, not the card PIN', () => {
    /*
     * This assertion used to read "card controls take no PIN at all", on the premise
     * that every control is RESTRICTIVE or trivially reversible.
     *
     * The premise was wrong. Raising a per-transaction ceiling, or switching online
     * payments back on, increases what can be spent from the card with no further
     * authorisation — exposure goes up even though no money moves at that moment. And
     * lowering a limit is not the protective action it looks like: an attacker who
     * quietly sets every limit to zero has denied the customer their own card.
     *
     * The PRINCIPLE the old test was defending — making a card safer must never be
     * harder than making it riskier — survives intact, and is carried by FREEZE, which
     * is still instant and ungated. The test below this one is what holds that.
     *
     * What matters *here*, in a file about telling the two secrets apart, is WHICH PIN
     * the new gate asks for. It is the transaction PIN: the change is a financial
     * authorisation, not something a POS terminal would ever ask for.
     */
    const controls = cardDetail.slice(cardDetail.indexOf('const updateControls'));

    // The toggle itself sends nothing. It parks the change and switches to the keypad.
    const parked = controls.slice(0, controls.indexOf('};'));
    expect(parked, 'the toggle must not reach the network on its own').not.toContain('api.patch');
    expect(parked).toContain("setMode('controls-pin')");

    /*
     * The prompt is `PinStepUp` with NO `title` override, so it inherits that
     * component's default heading — asserted above as 'Confirm with your transaction
     * PIN'. A `title` added here would be the exact edit that turns this into a prompt
     * the customer answers with their card PIN, so its absence is the assertion.
     */
    /*
     * Anchored on the JSX occurrence specifically. `mode === 'controls-pin'` also appears
     * earlier, in the back-button handler, and anchoring on the bare comparison windows
     * over that instead and passes for the wrong reason.
     */
    const prompt = cardDetail.slice(cardDetail.indexOf("mode === 'controls-pin' && ("));
    const block = prompt.slice(0, prompt.indexOf('/>'));
    expect(block).toContain('<PinStepUp');
    expect(block, 'the controls prompt must not retitle the PIN it asks for').not.toContain(
      'title=',
    );

    // And it is scoped to a card-spending grant, not to a card-PIN operation.
    expect(block).toContain('biometricScope="card_fund"');
  });

  it('freeze takes no PIN either', () => {
    // A protective action must be instant in an emergency.
    const freeze = cardDetail.slice(cardDetail.indexOf('const toggleFreeze'));
    const body = freeze.slice(0, freeze.indexOf('};'));
    expect(body).toMatch(/freeze|unfreeze/);
    expect(body).not.toContain('transferPin');
  });
});
