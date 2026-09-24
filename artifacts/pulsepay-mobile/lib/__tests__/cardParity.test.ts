import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const REPO = join(MOBILE, '..', '..');

const read = (path: string) => readFileSync(path, 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const cardDetail = codeOnly(read(join(MOBILE, 'app', 'card-detail.tsx')));
const cardsTab = codeOnly(read(join(MOBILE, 'app', '(tabs)', 'cards.tsx')));
const webCards = codeOnly(
  read(join(REPO, 'artifacts', 'pulsepay-web', 'src', 'pages', 'VirtualCards.tsx')),
);
const serverRoutes = codeOnly(
  read(join(REPO, 'artifacts', 'api-server', 'src', 'routes', 'routes.ts')),
);
const mobileTypes = codeOnly(read(join(MOBILE, 'lib', 'types.ts')));

describe('withdrawal: pending is not complete', () => {
  it('the server tells the client whether the money has arrived', () => {
    expect(serverRoutes).toContain('pending: result.pending');
    expect(serverRoutes).toContain('PENDING_CONFIRMATION');
  });

  it('mobile reads pending back and words the two outcomes differently', () => {
    expect(cardDetail).toMatch(/result\??\.pending/);
    expect(cardDetail, 'a pending withdrawal must not claim to be complete').toMatch(
      /is being processed/i,
    );
    expect(cardDetail, 'the settled branch must read as finished, not as pending').toMatch(
      /has been added to your PulsePay wallet/i,
    );
    expect(cardDetail, 'do not promise a settlement time the provider controls').not.toMatch(
      /usually within a few minutes/i,
    );
  });

  it('web reads pending back too', () => {
    expect(webCards).toMatch(/result\??\.pending/);
    expect(webCards).toMatch(/on its way|once your card issuer confirms/i);
  });

  it('web takes the card from the withdraw envelope, not the envelope itself', () => {
    const at = webCards.indexOf('const withdrawMutation');
    expect(at, 'withdrawMutation not found — has it been renamed?').toBeGreaterThan(-1);
    const withdraw = webCards.slice(at, webCards.indexOf('const alertsMutation', at));
    expect(withdraw).toContain('result?.card');
    expect(withdraw).not.toContain('card: updated');
  });

  it('mobile sends an idempotency key, so a double tap cannot withdraw twice', () => {
    const withdraw = cardDetail.slice(
      cardDetail.indexOf('const submitWithdraw'),
      cardDetail.indexOf('const submitWithdraw') + 1600,
    );
    expect(withdraw).toContain('idempotencyKey');
  });

  it('both clients name the 409 rather than calling it a failure', () => {
    expect(cardDetail).toContain('WITHDRAWAL_ALREADY_PENDING');
    expect(webCards).toContain('WITHDRAWAL_ALREADY_PENDING');
  });

  it('neither client invites a retry on an indeterminate withdrawal', () => {
    expect(cardDetail).toContain('WITHDRAWAL_UNDER_REVIEW');
    expect(webCards).toContain('WITHDRAWAL_UNDER_REVIEW');
    const restrictions = codeOnly(read(join(MOBILE, 'lib', 'restrictions.ts')));
    const blocked = restrictions.slice(
      restrictions.indexOf('const BLOCKED'),
      restrictions.indexOf('const WAIT'),
    );
    expect(blocked, 'an unretryable withdrawal belongs in BLOCKED, not WAIT').toContain(
      'WITHDRAWAL_UNDER_REVIEW',
    );
  });
});

describe('card PIN: promise only what the issuer accepted', () => {
  it('the server reports whether the issuer took the PIN', () => {
    expect(serverRoutes).toContain('issuerPin');
    expect(serverRoutes).toContain('NOT_SUPPORTED');
  });

  it('mobile branches its success copy on it', () => {
    expect(cardDetail).toContain('issuerPin');
    expect(cardDetail).toMatch(/NOT_SUPPORTED/);
  });

  it('web branches its success copy on it', () => {
    expect(webCards).toContain('issuerPin');
    expect(webCards).toMatch(/issuerHoldsPin/);
  });

  it("neither client promises terminal use to a card that cannot have it", () => {
    for (const [name, source] of [
      ['mobile', cardDetail],
      ['web', webCards],
    ] as const) {
      expect(source, `${name}: PIN flow must be gated`).toMatch(
        /issuerHoldsPin === false \?\s*null/,
      );

      const promises = [
        ...source.matchAll(/POS, ATM|ATM, POS|POS and online|POS & ATM|POS and ATM/gi),
      ];
      expect(promises.length, `${name}: expected to find PIN copy to check`).toBeGreaterThan(0);
      for (const match of promises) {
        const at = match.index ?? 0;
        const context = source.slice(Math.max(0, at - 1800), at);
        expect(
          context,
          `${name}: "${match[0]}" at ${at} must sit inside the issuer-PIN gate`,
        ).toMatch(/issuerPin|issuerHoldsPin|atIssuer/);
      }
    }
  });
});

describe('card PIN: tell the customer BEFORE they choose one', () => {
  it('the server derives issuerHoldsPin on every card, not just in the set response', () => {
    const at = serverRoutes.indexOf('function toSafeCard');
    expect(at).toBeGreaterThan(-1);
    const body = serverRoutes.slice(at, at + 4000);
    expect(body).toContain('issuerHoldsPin');
    expect(body).toContain('cardPinSupported');
  });

  it('both clients type the field, so neither reads it by accident', () => {
    expect(mobileTypes).toContain('issuerHoldsPin');
    expect(webCards).toContain('issuerHoldsPin?: boolean');
  });

  it('both clients read it as !== false, so a missing field does not mislead', () => {
    for (const [name, source] of [
      ['mobile', cardDetail],
      ['web', webCards],
    ] as const) {
      expect(source, name).toMatch(/issuerHoldsPin\s*(===|!==)\s*false/);
    }
  });

  it('mobile does not show the Card PIN row at all for such a card', () => {
    const at = cardDetail.indexOf('label="Card PIN"');
    expect(at).toBeGreaterThan(-1);
    const before = cardDetail.slice(Math.max(0, at - 1600), at);
    expect(before).toMatch(/issuerHoldsPin === false \?\s*null/);
  });

  it('web does not show the Card PIN row at all for such a card', () => {
    const at = webCards.indexOf('settings-card-pin');
    expect(at).toBeGreaterThan(-1);
    const before = webCards.slice(Math.max(0, at - 1600), at);
    expect(before).toMatch(/issuerHoldsPin === false \?\s*null/);
  });

  it('and hides Connected Subscriptions where the issuer cannot answer', () => {
    for (const [name, source] of [
      ['mobile', cardDetail],
      ['web', webCards],
    ] as const) {
      expect(source, name).toMatch(/supportsMerchantTokens === false \?\s*null/);
    }
    expect(mobileTypes).toContain('supportsMerchantTokens');
    expect(webCards).toContain('supportsMerchantTokens?: boolean');
  });

  it('web explains it on the PIN entry screen, before any digits are typed', () => {
    expect(webCards).toContain('text-card-pin-issuer-notice');
  });
});

describe('card state: one rule, two clients', () => {
  it('the server derives and exposes it', () => {
    expect(serverRoutes).toContain('cardStateOf');
    expect(serverRoutes).toContain('stateLabel');
    expect(serverRoutes).toContain('canUnfreeze');
  });

  it('mobile shows the label rather than the raw status', () => {
    expect(cardDetail).toContain('stateLabel');
    expect(cardDetail, 'the raw storage status must not be rendered').not.toContain(
      'card.status.toUpperCase()',
    );
  });

  it('web shows the label rather than the raw status', () => {
    expect(webCards).toContain('stateLabel');
    expect(webCards, 'StatusBadge takes the card now, not a bare status string').not.toContain(
      'StatusBadge status={card.status}',
    );
  });

  it('both clients tell the customer why a card is frozen', () => {
    expect(cardDetail).toContain('freezeMessage');
    expect(webCards).toContain('freezeMessage');
  });

  it('neither client offers Unfreeze on a freeze the customer cannot lift', () => {
    expect(cardDetail).toContain('canUnfreeze');
    expect(webCards).toContain('canUnfreeze');
  });

  it('mobile gates money actions on state, not on a bare frozen check', () => {
    expect(cardDetail).toContain('cardUsable');
    expect(cardDetail).toContain('cardTransitioning');
  });
});

describe('recovery restriction: show the debt, not just a refusal', () => {
  it('the server exposes what is owed, and does so while restricted', () => {
    expect(serverRoutes).toContain('/api/cards/recovery');
    expect(serverRoutes).toContain('outstandingNgn');
  });

  it('mobile surfaces it on the cards tab', () => {
    expect(cardsTab).toContain('/api/cards/recovery');
    expect(cardsTab).toContain('restricted');
  });

  it('web surfaces it on the cards page', () => {
    expect(webCards).toContain('/api/cards/recovery');
    expect(webCards).toContain('card-recovery-banner');
  });

  it('mobile classifies the code as blocked, and lets the amount through', () => {
    const restrictions = codeOnly(read(join(MOBILE, 'lib', 'restrictions.ts')));
    expect(restrictions).toContain('RECOVERY_RESTRICTED');
    const errors = codeOnly(read(join(MOBILE, 'lib', 'errors.ts')));
    const dynamic = errors.slice(errors.indexOf('DYNAMIC_MESSAGE_CODES'));
    expect(dynamic).toContain('RECOVERY_RESTRICTED');
  });
});

describe('withdrawal FX: show the figure, from the server', () => {
  it('the preview endpoint exists', () => {
    expect(serverRoutes).toContain('withdraw/preview');
  });

  it('both clients call it', () => {
    expect(cardDetail).toContain('withdraw/preview');
    expect(webCards).toContain('withdraw/preview');
  });

  it('neither client still claims a bare spot rate', () => {
    expect(cardDetail).not.toContain('current spot rate');
    expect(webCards).not.toContain('current spot rate');
  });

  it('both show the fee as its own line rather than hiding it in the rate', () => {
    expect(cardDetail).toMatch(/Conversion fee/);
    expect(webCards).toMatch(/Conversion fee/);
  });

  it('neither client recomputes the withdrawal conversion locally', () => {
    const cardFx = codeOnly(read(join(MOBILE, 'lib', 'cardFx.ts')));
    expect(cardFx).not.toMatch(/function\s+computeWithdrawPreview/);
  });
});

describe('create-card: the purchase screen', () => {
  const createCard = codeOnly(read(join(MOBILE, 'app', 'create-card.tsx')));

  it('shows only the one-off fee in the main pricing block', () => {
    const pricingBlock = createCard.slice(
      createCard.indexOf('feeCard'),
      createCard.indexOf('feature,'),
    );
    expect(pricingBlock).toContain('Card creation');
    expect(pricingBlock, 'maintenance belongs in the confirmation, not here').not.toContain(
      'Maintenance',
    );
  });

  it('does the same on web', () => {
    const between = webCards.slice(
      webCards.indexOf('PRICING · '),
      webCards.indexOf('THE FEATURE BANNER'),
    );
    expect(between).toContain('Card creation');
    expect(between).not.toContain('Maintenance');
  });

  it('leads with the benefit rather than the terms', () => {
    for (const [name, source] of [['mobile', createCard], ['web', webCards]] as const) {
      expect(source, `${name} needs the feature banner`).toContain('Unlock Global Payments');
      expect(source).toContain('international subscriptions and stores');
    }
  });

  it('no longer quotes an FX rate or a suspension schedule on this screen', () => {
    const webCreate = webCards.slice(
      webCards.indexOf('Layout title="Create Virtual Card"'),
      webCards.indexOf('button-confirm-create'),
    );
    for (const [name, source] of [['mobile', createCard], ['web', webCreate]] as const) {
      expect(source, `${name} must not quote a rate here`).not.toMatch(/ngnPerUsd/);
      expect(source, `${name} must not list the termination schedule here`).not.toMatch(
        /terminatedAfterDays/,
      );
    }
  });

  it('reviews before charging, and discloses the recurring fee in that review', () => {
    expect(createCard).toContain('<CheckoutSheet');
    expect(createCard).toContain('priceRows()');
    expect(createCard).toContain("label: 'Monthly maintenance'");
    expect(createCard).toContain('every ${maintenance.everyDays} days');
    expect(createCard).toMatch(/Confirm & Pay/);

    expect(webCards).toContain('setConfirmCreate');
    expect(webCards).toContain('monthly maintenance fee charged');
    expect(webCards).toMatch(/Confirm & Pay/);
    expect(webCards).toContain('button-cancel-create');
  });

  it('does not let the CTA charge directly', () => {
    expect(createCard, 'mobile CTA must open the review sheet').toContain('setReviewOpen(true)');
    expect(createCard, 'mobile CTA must not post directly').not.toMatch(
      /onPress=\{\(\) => void handleCreate\(\)\}/,
    );
    expect(webCards, 'web CTA must open the confirmation').not.toContain(
      'onClick={() => createMutation.mutate()}',
    );
  });

  it('takes the transaction PIN before charging, on both clients', () => {
    expect(createCard).toContain('biometricScope="card_create"');
    expect(createCard).toContain('...(pin ? { pin } : {})');
    expect(webCards).toContain('input-create-pin');
    expect(webCards).toContain('...(pin ? { pin } : {})');
  });

  it('leaves room for the system navigation bar', () => {
    expect(createCard).toContain('insets.bottom + 48');
    expect(webCards).toContain('pb-8');
  });
});
