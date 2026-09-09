/**
 * Card behaviour that mobile, web and the server must agree on.
 *
 * Source-text assertions read off disk, following `cardPinSeparation.test.ts`: there is no
 * component renderer in this environment, and the properties below are about which FIELD a
 * screen reads and which PROMISE it makes — both of which are visible in the source and
 * neither of which a renderer would check any better.
 *
 * Every case here is a bug that shipped. Each one was invisible in review because the code
 * looked complete: it called the right endpoint, handled the error, and showed a success
 * message. What it got wrong was believing the response.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const REPO = join(MOBILE, '..', '..');

const read = (path: string) => readFileSync(path, 'utf8');

/** Comments stripped, so prose about the behaviour cannot satisfy a check about the code. */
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
/*
 * The mobile card type. Read because a field the server derives is only usable by a client
 * that declares it — an undeclared field is read as `undefined`, which for `issuerHoldsPin`
 * silently means "assume the issuer holds a PIN" and reintroduces the false promise.
 */
const mobileTypes = codeOnly(read(join(MOBILE, 'lib', 'types.ts')));

// ── A withdrawal that has not settled must not be reported as done ───────────

describe('withdrawal: pending is not complete', () => {
  /*
   * The important one. A Swerv USD card settles by webhook, so a successful call means the
   * issuer ACCEPTED the withdrawal — not that the money moved. Both clients discarded the
   * response and told the customer it was done, sending them to look for money that had not
   * arrived. The server says which it is; the clients have to read it.
   */
  it('the server tells the client whether the money has arrived', () => {
    expect(serverRoutes).toContain('pending: result.pending');
    expect(serverRoutes).toContain('PENDING_CONFIRMATION');
  });

  it('mobile reads pending back and words the two outcomes differently', () => {
    expect(cardDetail).toMatch(/result\??\.pending/);
    /*
     * The property is unchanged: a pending withdrawal must not claim to be complete. The wording is
     * not — "on its way … once they confirm" was replaced with institutional copy on a supplied spec,
     * because the old version both narrated PulsePay's own activity and attributed the wait to a
     * third party's confirmation.
     *
     * Matched on "being processed", which is the phrase carrying the not-yet-complete meaning, and
     * paired with an assertion that the completed branch says something DIFFERENT — that contrast is
     * what this test is really for, and a single regex on one branch could pass with both branches
     * identical.
     */
    expect(cardDetail, 'a pending withdrawal must not claim to be complete').toMatch(
      /is being processed/i,
    );
    expect(cardDetail, 'the settled branch must read as finished, not as pending').toMatch(
      /has been added to your PulsePay wallet/i,
    );
    /*
     * And no time estimate on the pending branch. The old copy promised "usually within a few
     * minutes", which this platform cannot honour — settlement arrives on a provider webhook, and a
     * lost webhook is picked up by the reconciler on a 15-minute sweep. Naming a duration we do not
     * control is how "it didn't go through" gets reported four minutes later.
     */
    expect(cardDetail, 'do not promise a settlement time the provider controls').not.toMatch(
      /usually within a few minutes/i,
    );
  });

  it('web reads pending back too', () => {
    expect(webCards).toMatch(/result\??\.pending/);
    expect(webCards).toMatch(/on its way|once your card issuer confirms/i);
  });

  it('web takes the card from the withdraw envelope, not the envelope itself', () => {
    /*
     * The withdraw route nests the card under `card`, unlike freeze/unfreeze/fund which
     * spread it. Web did `setView({ card: updated })` with the whole envelope, so the detail
     * screen received an object whose `.status` and `.balance` were undefined.
     *
     * Scoped to `withdrawMutation` deliberately: the identical line inside `fundMutation` is
     * CORRECT, because fund really does return a bare card. An assertion across the whole
     * file would forbid the right code along with the wrong code.
     */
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
    // A withdrawal already settling is not the customer's mistake, and it will be possible
    // shortly. "Failed" is both wrong and alarming.
    expect(cardDetail).toContain('WITHDRAWAL_ALREADY_PENDING');
    expect(webCards).toContain('WITHDRAWAL_ALREADY_PENDING');
  });

  it('neither client invites a retry on an indeterminate withdrawal', () => {
    /*
     * `WITHDRAWAL_UNDER_REVIEW` carries `retryable: false` because the issuer may already
     * have moved the money. "Try again" is the one instruction that could cost the customer
     * twice, so this code must be recognised rather than falling into a generic
     * retry-friendly error path.
     */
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

// ── The card PIN promise ─────────────────────────────────────────────────────

describe('card PIN: promise only what the issuer accepted', () => {
  /*
   * Swerv documents its PIN endpoint for NGN Verve cards only, so a USD card comes back
   * `issuerPin: "NOT_SUPPORTED"` and the PIN governs PulsePay's own checks alone. Both
   * clients unconditionally promised ATM and POS use, which a customer discovers is false at
   * a cash machine — the worst possible place to find out.
   */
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
    /*
     * ── This assertion was rewritten when the accommodation changed shape ───────
     *
     * It used to require every "POS & ATM" phrase to sit within 400 characters of an
     * `issuerHoldsPin` / `issuerPin` / `atIssuer` condition — i.e. it enforced that the COPY was
     * branched. That was the right test for the old design, where a USD cardholder was still offered
     * PIN setup and the wording softened afterwards.
     *
     * The row is now HIDDEN outright for a card whose issuer holds no PIN, at the product owner's
     * request: a four-digit code a customer is asked to choose, remember and confirm, which nothing
     * they will ever touch can validate, is a dead control rather than a feature needing careful
     * words. With the row gone, the copy inside it is unconditionally true — and the old assertion
     * failed precisely because the branch it demanded had become unreachable.
     *
     * So the guarantee is asserted where it now lives, and it is a stronger one: the whole flow is
     * gated, not the sentence. `matchAll` is kept for the position of EVERY occurrence — a mutation
     * test once caught `indexOf` re-checking the first match and never examining the second.
     */
    for (const [name, source] of [
      ['mobile', cardDetail],
      ['web', webCards],
    ] as const) {
      // 1. The entry point is gated on the capability.
      expect(source, `${name}: PIN flow must be gated`).toMatch(
        /issuerHoldsPin === false \?\s*null/,
      );

      // 2. Any terminal promise is either inside that gate or itself conditional. Both clients keep
      //    a conditional notice on the PIN entry screen as a belt-and-braces for a deep link.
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
  /*
   * ## The gap this closes
   *
   * The block above only made the SUCCESS copy honest. The customer was still offered PIN
   * setup identically on every card, chose a four-digit PIN, confirmed it, and only then read
   * that no card machine would ever ask for it.
   *
   * Swerv have now confirmed this is permanent, not provisional: there is no PIN-management
   * API for USD Visa or Mastercard virtual cards, and those products "are intended for
   * online/card-not-present transactions and are not expected to require a card PIN". So the
   * answer is knowable for every card at the moment it is listed, and withholding it until the
   * end was a choice rather than a limitation.
   *
   * The server therefore derives `issuerHoldsPin` in `toSafeCard` — the same place `state` and
   * `canUnfreeze` are derived, and for the same reason: one rule, two clients.
   */
  it('the server derives issuerHoldsPin on every card, not just in the set response', () => {
    /*
     * Scoped to `toSafeCard`. Finding the string anywhere in a 15,000-line routes file would
     * also match the PIN-set handler, which is exactly the post-hoc answer this replaces.
     */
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
    /*
     * The compatibility rule, and it matters in both directions. A truthy check would tell
     * every customer their PIN is PulsePay-only the moment the field were absent — during a
     * rolling deploy, or against an older server — which is its own false statement.
     */
    for (const [name, source] of [
      ['mobile', cardDetail],
      ['web', webCards],
    ] as const) {
      expect(source, name).toMatch(/issuerHoldsPin\s*(===|!==)\s*false/);
    }
  });

  it('mobile does not show the Card PIN row at all for such a card', () => {
    /*
     * Was: the hint must mention `issuerHoldsPin` — i.e. the wording must be branched. The row is
     * now absent instead, which is what the product owner asked for and a stronger guarantee than
     * carefully-worded access to a PIN no terminal will validate. Asserted by looking BEFORE the row
     * for the gate that wraps it.
     */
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
    /*
     * The same shape of defect, found in the same report: Swerv has no merchant-token API, so that
     * row opened a screen whose only possible outcome was "Something went wrong on our side. Please
     * try again" — a retry prompt for the impossible.
     */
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
    // A visible notice, not just softened wording — the entry screen is the last moment at
    // which the explanation is still useful.
    expect(webCards).toContain('text-card-pin-issuer-notice');
  });
});

// ── The card state, derived once on the server ───────────────────────────────

describe('card state: one rule, two clients', () => {
  it('the server derives and exposes it', () => {
    expect(serverRoutes).toContain('cardStateOf');
    expect(serverRoutes).toContain('stateLabel');
    expect(serverRoutes).toContain('canUnfreeze');
  });

  it('mobile shows the label rather than the raw status', () => {
    /*
     * `card.status.toUpperCase()` showed customers the literal string `FREEZE_PENDING`, and
     * could not tell a freeze they applied apart from one PulsePay imposed.
     */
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
    // The reason and its exit used to be visible only by tapping Unfreeze and reading the
    // 403 — which reads as a fault rather than a balance to settle.
    expect(cardDetail).toContain('freezeMessage');
    expect(webCards).toContain('freezeMessage');
  });

  it('neither client offers Unfreeze on a freeze the customer cannot lift', () => {
    expect(cardDetail).toContain('canUnfreeze');
    expect(webCards).toContain('canUnfreeze');
  });

  it('mobile gates money actions on state, not on a bare frozen check', () => {
    /*
     * `status === 'frozen'` is false for `freeze_pending`, so a card mid-freeze counted as
     * usable and offered Fund and Withdraw buttons the server refuses.
     */
    expect(cardDetail).toContain('cardUsable');
    expect(cardDetail).toContain('cardTransitioning');
  });
});

// ── The recovery restriction has to be explainable ───────────────────────────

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
    // In DYNAMIC_MESSAGE_CODES so the server's own message — which names the naira still
    // owed — reaches the customer instead of being replaced by static copy.
    const dynamic = errors.slice(errors.indexOf('DYNAMIC_MESSAGE_CODES'));
    expect(dynamic).toContain('RECOVERY_RESTRICTED');
  });
});

// ── The withdrawal quote ─────────────────────────────────────────────────────

describe('withdrawal FX: show the figure, from the server', () => {
  it('the preview endpoint exists', () => {
    expect(serverRoutes).toContain('withdraw/preview');
  });

  it('both clients call it', () => {
    expect(cardDetail).toContain('withdraw/preview');
    expect(webCards).toContain('withdraw/preview');
  });

  it('neither client still claims a bare spot rate', () => {
    /*
     * "Converted to ₦ at the current spot rate" was wrong twice: it gave no figure, and a
     * withdrawal deducts a conversion fee from the proceeds, so it is not the spot rate.
     */
    expect(cardDetail).not.toContain('current spot rate');
    expect(webCards).not.toContain('current spot rate');
  });

  it('both show the fee as its own line rather than hiding it in the rate', () => {
    expect(cardDetail).toMatch(/Conversion fee/);
    expect(webCards).toMatch(/Conversion fee/);
  });

  it('neither client recomputes the withdrawal conversion locally', () => {
    /*
     * Funding mirrors the server's arithmetic on purpose (see lib/cardFx.ts). Withdrawal
     * must NOT: the server locks its quote onto the withdrawal row, so a second calculation
     * here could only disagree with the figure the customer is actually paid.
     */
    const cardFx = codeOnly(read(join(MOBILE, 'lib', 'cardFx.ts')));
    expect(cardFx).not.toMatch(/function\s+computeWithdrawPreview/);
  });
});


// ── The create-card screen ───────────────────────────────────────────────────

/**
 * The screen where somebody decides to buy. Every rule below exists because the previous
 * version broke it, and all of them have to hold on BOTH clients or the two apps describe
 * the same purchase differently.
 */
describe('create-card: the purchase screen', () => {
  const createCard = codeOnly(read(join(MOBILE, 'app', 'create-card.tsx')));

  it('shows only the one-off fee in the main pricing block', () => {
    /*
     * The recurring fee moved to the confirmation dialog. Two prices side by side on the
     * decision screen read as "this costs $4.50", and the one the customer is about to be
     * charged is $3.
     */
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
    // Replaces four sentences of grey text that quoted an FX rate and listed a suspension
    // schedule on the screen where somebody decides to buy.
    for (const [name, source] of [['mobile', createCard], ['web', webCards]] as const) {
      expect(source, `${name} needs the feature banner`).toContain('Unlock Global Payments');
      expect(source).toContain('international subscriptions and stores');
    }
  });

  it('no longer quotes an FX rate or a suspension schedule on this screen', () => {
    /*
     * A rate belongs where a conversion happens — funding and withdrawal both quote it live
     * — and it is stale the moment it renders anywhere else.
     */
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
    /*
     * Creating a card is an immediate non-refundable debit AND it starts a recurring charge.
     * The CTA must open a review step, not fire the mutation — and that step is where the
     * monthly fee is stated, beside the button that begins it.
     *
     * ## What changed, and what did not
     *
     * Mobile's review used to be an `AppDialog` with the disclosure as prose in its message
     * body, and this test pinned `confirmAndCreate` and the sentence "monthly maintenance fee
     * charged every". Both are gone, because the server now requires the transaction PIN for
     * this debit and the screen moved to `CheckoutSheet` — the same review-and-authorise sheet
     * the transfers and bill flows use. A sixth bespoke way of asking for the same four digits
     * is how customers lose the ability to recognise a real prompt.
     *
     * The REQUIREMENT is unchanged and is what is asserted: a review step exists, it is not
     * bypassable, and the recurring commitment is disclosed there. Only its form moved — from a
     * sentence to a labelled row carrying both the amount and the cadence.
     */
    expect(createCard).toContain('<CheckoutSheet');
    expect(createCard).toContain('priceRows()');
    // Amount AND cadence, so "Monthly maintenance" cannot degrade to a bare figure.
    expect(createCard).toContain("label: 'Monthly maintenance'");
    expect(createCard).toContain('every ${maintenance.everyDays} days');
    expect(createCard).toMatch(/Confirm & Pay/);

    // Web still uses its own dialog, and still says it in full.
    expect(webCards).toContain('setConfirmCreate');
    expect(webCards).toContain('monthly maintenance fee charged');
    expect(webCards).toMatch(/Confirm & Pay/);
    expect(webCards).toContain('button-cancel-create');
  });

  it('does not let the CTA charge directly', () => {
    // The regression that matters: wiring the button straight back to the mutation removes
    // the disclosure — and now the PIN step — without removing anything visible.
    expect(createCard, 'mobile CTA must open the review sheet').toContain('setReviewOpen(true)');
    expect(createCard, 'mobile CTA must not post directly').not.toMatch(
      /onPress=\{\(\) => void handleCreate\(\)\}/,
    );
    expect(webCards, 'web CTA must open the confirmation').not.toContain(
      'onClick={() => createMutation.mutate()}',
    );
  });

  it('takes the transaction PIN before charging, on both clients', () => {
    /*
     * Added when `POST /api/cards/create` gained `requirePinForDebit`. It was the last money-out
     * route in the product with no PIN on it — a live session could spend from the wallet and
     * start a subscription without proving anything.
     *
     * Both clients are asserted here because the web app is the one easily forgotten: it is not
     * the one being demonstrated, and a server gate its client does not feed makes card creation
     * fail for every web customer.
     */
    expect(createCard).toContain('biometricScope="card_create"');
    expect(createCard).toContain('...(pin ? { pin } : {})');
    expect(webCards).toContain('input-create-pin');
    expect(webCards).toContain('...(pin ? { pin } : {})');
  });

  it('leaves room for the system navigation bar', () => {
    // The CTA sat hard against the gesture bar and its last pixels were unreachable.
    expect(createCard).toContain('insets.bottom + 48');
    expect(webCards).toContain('pb-8');
  });
});
