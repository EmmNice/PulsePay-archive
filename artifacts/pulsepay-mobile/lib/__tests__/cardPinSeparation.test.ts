import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) =>
  readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the card PIN flow', () => {
  const cardDetail = read('app/card-detail.tsx');

  it('tells the customer this is the CARD PIN, not the transaction PIN', () => {
    expect(cardDetail).toMatch(/card PIN/i);
    expect(cardDetail).toMatch(/transaction PIN/i);

    expect(cardDetail, 'the card PIN must say it is for POS/ATM').toMatch(/POS|ATM/i);
    expect(cardDetail, 'the transaction PIN must be distinguished from the card PIN').toMatch(
      /moving money|move money|transfers|authorises/i,
    );

    expect(cardDetail, 'the card-PIN step must say what this PIN is NOT for').toMatch(
      /not for moving money|isn't used at ATMs|secures card actions/i,
    );
  });

  it('collects the new card PIN twice before doing anything with it', () => {
    expect(cardDetail).toContain("'confirm'");
    expect(cardDetail).toContain('Re-enter your card PIN');
    expect(cardDetail).toContain('Those PINs do not match');
  });

  it('sends BOTH secrets to the server, under their own names', () => {
    const code = codeOnly(cardDetail);
    expect(code).toMatch(/pin\/set`,\s*\{\s*pin:\s*newCardPin,\s*transferPin\s*\}/);
  });

  it('names the transaction PIN when it switches to asking for it', () => {
    expect(cardDetail).toContain('Now confirm with your transaction PIN');
  });

  it('returns to the first step on a mismatch, not the second', () => {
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

  it('leaves the card PIN to the card itself, where a naira card sets it', () => {
    expect(security).not.toContain('title="Card PIN"');
    expect(read('app/card-detail.tsx')).toContain("'card-pin': 'Card PIN'");
  });
});

describe('PinStepUp names which PIN it wants', () => {
  const component = read('components/PinStepUp.tsx');

  it('defaults to the transaction PIN', () => {
    expect(component).toContain("const DEFAULT_PIN_TITLE = 'Confirm with your transaction PIN'");
    expect(component).toContain('title = DEFAULT_PIN_TITLE');
  });

  it('lets a caller override the heading', () => {
    expect(component).toContain('title?: string');
    expect(component).toMatch(/title !== DEFAULT_PIN_TITLE \? \(/);
    expect(component).toMatch(/<Text style=\{\[styles\.reasonTitle[^>]*>\{title\}<\/Text>/);
  });
});

describe('the card reveal lets the customer copy what they were shown', () => {
  const cardDetail = codeOnly(read('app/card-detail.tsx'));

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
    const call = cardDetail.slice(cardDetail.indexOf('api.delete(`/api/cards/${cardId}`'));
    expect(call.slice(0, 200)).toContain('transferPin');
    expect(call.slice(0, 200)).toContain('biometricAuthorization');
  });

  it('card controls take the TRANSACTION PIN, not the card PIN', () => {
    const controls = cardDetail.slice(cardDetail.indexOf('const updateControls'));

    const parked = controls.slice(0, controls.indexOf('};'));
    expect(parked, 'the toggle must not reach the network on its own').not.toContain('api.patch');
    expect(parked).toContain("setMode('controls-pin')");

    const prompt = cardDetail.slice(cardDetail.indexOf("mode === 'controls-pin' && ("));
    const block = prompt.slice(0, prompt.indexOf('/>'));
    expect(block).toContain('<PinStepUp');
    expect(block, 'the controls prompt must not retitle the PIN it asks for').not.toContain(
      'title=',
    );

    expect(block).toContain('biometricScope="card_fund"');
  });

  it('freeze takes no PIN either', () => {
    const freeze = cardDetail.slice(cardDetail.indexOf('const toggleFreeze'));
    const body = freeze.slice(0, freeze.indexOf('};'));
    expect(body).toMatch(/freeze|unfreeze/);
    expect(body).not.toContain('transferPin');
  });
});
