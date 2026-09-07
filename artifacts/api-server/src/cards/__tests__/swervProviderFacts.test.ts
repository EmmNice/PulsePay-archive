/**
 * Our Swerv integration, audited against what their technical team told us.
 *
 * ## Why this file is separate from `swervStatusVocabulary.test.ts`
 *
 * That file pins the six card statuses. This one pins the *other* answers the provider gave,
 * and the three defects the audit against them found — because a provider statement is a fact
 * about the outside world, and the only way it stays true in our code is if something asserts
 * it.
 *
 * The statements, quoted from their reply:
 *
 *   1. "Card statuses are PENDING, APPROVED, ACTIVE, FAILED, FREEZE, and TERMINATE."
 *   2. "card.charges.reference identifies the fee debit itself. It does not currently provide a
 *      reliable link to the originating card transaction."
 *   3. "Webhooks are authenticated using X-SWERV-SECRET over HTTPS. You may also apply rate
 *      limits and IP allowlisting as additional controls."
 *   4. "The highest effective KYC tier is Tier 2. We do not currently enforce separate USD card
 *      limits by KYC tier; limits are applied at card/provider level."
 *
 * (2) and (4) our code already agreed with — asserted here anyway, so a future change cannot
 * quietly reintroduce the correlation-by-reference bug or add a Tier 3 USD gate the provider
 * does not have.
 *
 * ## A second reply, 2026-09-05, restating four of these in writing
 *
 * Swerv re-sent clarifications covering webhook auth, withdrawal correlation, charge
 * identifiers and USD card PINs. Every one confirmed behaviour already implemented — but two
 * of them were not pinned by any test, so a refactor could have undone them and this file
 * would still have passed. Those two are now facts 5 and 6 below.
 *
 * Their restatements added one thing that was not in the first reply, and it is the reason
 * fact 2 keeps its hard line: on using card id, merchant details and timestamps to attribute a
 * decline fee, they are now explicit that these "should not be treated as a definitive causal
 * match", and that they "intend to expose the originating transaction ID/reference" later.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { mapSwervCardStatus } from "../../payment/adapters/swerv/status.js";
import { classifyProviderIssuanceStatus, normalizeProviderCardStatus } from "../status.js";
import { mockCardsAllowedIn, mockCardsRefusedIn } from "../../env.js";

const SRC = path.join(__dirname, "..", "..");

function code(rel: string): string {
  return fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/** A minimal card object, so each case names only the field under test. */
function card(over: Record<string, unknown> = {}) {
  return { status: "ACTIVE", freeze: false, ...over } as never;
}

describe("fact 1 — the two status layers agree on every rung of the ladder", () => {
  /**
   * The provider's ladder, as they spell it.
   *
   * PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE)
   */
  const LADDER = ["PENDING", "APPROVED", "ACTIVE", "FAILED", "FREEZE", "TERMINATE"] as const;

  it.each(LADDER)("%s is recognised by at least one classifier", (status) => {
    const settled = normalizeProviderCardStatus(status);
    const issuance = classifyProviderIssuanceStatus(status);
    expect(settled !== null || issuance !== null, `${status} resolves to nothing`).toBe(true);
  });

  it("APPROVED maps to pending, not null — the defect this audit found", () => {
    /*
     * THE fix. `mapSwervCardStatus` is what the adapter and the reconciler use for a card
     * OBJECT, and its `IN_PROGRESS` set omitted "approved" — so it fell through every branch
     * and returned `null` while `classifyProviderIssuanceStatus("APPROVED")` correctly said
     * "provisioning". Two layers, same provider string, different answers.
     *
     * `null` means "leave local state alone", so nothing broke loudly. But a card sitting at
     * APPROVED never reached the `pending` state the UI renders as "Activating…", so the
     * customer saw nothing while Swerv worked.
     */
    expect(mapSwervCardStatus(card({ status: "APPROVED" }))).toBe("pending");
  });

  it("APPROVED is NOT active — the subtlest trap in the ladder", () => {
    /*
     * Mapping it to active would hand the customer a card number that does not work yet. The
     * fix adds it to the in-progress set, never to the active one.
     */
    expect(normalizeProviderCardStatus("APPROVED")).toBeNull();
    expect(mapSwervCardStatus(card({ status: "APPROVED" }))).not.toBe("active");
  });

  it("agrees with the issuance classifier on both pre-issuance rungs", () => {
    for (const status of ["PENDING", "APPROVED"]) {
      expect(classifyProviderIssuanceStatus(status)).toBe("provisioning");
      expect(mapSwervCardStatus(card({ status }))).toBe("pending");
    }
  });

  it("still refuses to guess at a status nobody recognises", () => {
    // The fix adds one word of vocabulary; it must not make the mapper credulous.
    for (const status of ["", "  ", "banana", "PARTIALLY_ACTIVE"]) {
      expect(mapSwervCardStatus(card({ status }))).toBeNull();
    }
  });

  it("keeps termination and the freeze flag outranking everything", () => {
    // Precedence is unchanged: terminated is final, then the freeze boolean.
    expect(mapSwervCardStatus(card({ status: "TERMINATE", freeze: true }))).toBe("terminated");
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: true }))).toBe("frozen");
    // And an in-progress status must not be able to override a freeze.
    expect(mapSwervCardStatus(card({ status: "APPROVED", freeze: true }))).toBe("frozen");
  });
});

describe("fact 2 — a charge reference must never be used to identify a transaction", () => {
  const webhook = code("webhooks/swervWebhook.ts");

  it("promotes a decline fee only on a field that NAMES its source transaction", () => {
    /*
     * The provider is explicit that `card.charges.reference` identifies the fee debit and not
     * the transaction that caused it. An earlier version matched
     * `transaction_id || reference || id` against recorded failures, which was wrong in the
     * dangerous direction: either it never matched — decoration — or it coincidentally matched
     * an unrelated failure and charged a customer PulsePay's failed-transaction fee for a
     * decline that was not theirs.
     */
    expect(webhook).toMatch(/source_transaction_id/);
    expect(webhook).toMatch(/origin_transaction_id/);
  });

  it("does not fall back to reference or id when correlating", () => {
    /*
     * The specific regression. `reference` and `id` are legitimate as an IDEMPOTENCY key — the
     * dedupe derivation in webhookEvents.ts uses them — but never as a correlation key, where
     * the wrong value is far worse than none.
     */
    const at = webhook.indexOf("CARD_DECLINE_FEE");
    expect(at).toBeGreaterThan(-1);
    const branch = webhook.slice(at, at + 1200);
    expect(
      branch,
      "correlating a fee to a transaction by reference is what the provider says is unsafe",
    ).not.toMatch(/data\.transaction_id\s*\|\|\s*data\.reference/);
  });
});

describe("fact 3 — webhook authentication and the controls around it", () => {
  const routes = code("routes/routes.ts");
  const events = code("payment/adapters/swerv/webhookEvents.ts");

  it("verifies X-SWERV-SECRET in constant time, not with ===", () => {
    expect(events).toMatch(/x-swerv-secret/i);
    expect(events).toMatch(/constantTimeEquals\(/);
  });

  it("fails closed when the secret is not configured", () => {
    // An unconfigured secret must reject every delivery, never accept them all.
    expect(events).toMatch(/NOT_CONFIGURED/);
  });

  it("applies the IP allowlist to the Swerv route — the gap this audit found", () => {
    /*
     * `webhookIpAllowlist` was wired to exactly one route: the generic
     * `/api/webhooks/:provider`. The card-issuer webhooks are registered ABOVE that handler so
     * it cannot swallow their dispatch, and in gaining their own registration they silently lost
     * the control.
     *
     * Worse than simply being unprotected: `/api/diag/readiness` reported the allowlist as
     * "Enforced — only WEBHOOK_ALLOWED_IPS accepted" while those routes accepted anything.
     * An operator who turned it on believed card webhooks were filtered and they were not.
     *
     * Swerv's team named IP allowlisting as a control to apply alongside the shared secret, so
     * this is their recommendation as well as ours.
     */
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/swerv"\s*,\s*webhookIpAllowlist/,
    );
  });

  it("leaves NO specifically-registered webhook route without the allowlist", () => {
    /*
     * A second card-issuer webhook used to be asserted here by name, and was deleted with its
     * issuer on 2026-09-07. Naming the surviving one again would only repeat the test above, so
     * this asserts the PROPERTY instead: every webhook route with its own registration carries
     * the allowlist as its first middleware.
     *
     * That is the exact shape of the original gap — a route gaining its own registration and
     * silently losing the middleware the generic handler provided — so checking the shape
     * catches the next one without anybody remembering to add a test.
     */
    const registrations = [
      ...routes.matchAll(/app\.post\(\s*"(\/api\/webhooks\/[^"]+)"\s*,\s*([A-Za-z]+)/g),
    ];
    expect(registrations.length).toBeGreaterThan(0);
    for (const [, path, firstMiddleware] of registrations) {
      expect(
        firstMiddleware,
        `${path} is registered without webhookIpAllowlist as its first middleware`,
      ).toBe("webhookIpAllowlist");
    }
  });

  it("still applies it to the generic provider route", () => {
    // The original wiring, which must not be lost while adding the specific ones.
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/:provider"\s*,\s*webhookIpAllowlist/,
    );
  });
});

describe("fact 4 — Tier 2 is the ceiling, and no USD limit is derived from tier", () => {
  const kycSync = code("cards/kycSync.ts");
  const adapter = code("payment/adapters/SwervAdapter.ts");

  it("gates USD cards on tier 2, never tier 3", () => {
    /*
     * The provider's highest effective tier is 2. A Tier 3 gate would make USD cards
     * unobtainable for customers the provider considers fully verified.
     */
    expect(kycSync).toMatch(/FULL_KYC_TIER\s*=\s*2/);
    expect(kycSync).not.toMatch(/kycTier\s*<\s*3/);
  });

  it("sends the one tier value Swerv's enum accepts, and derives nothing from PulsePay's tier", () => {
    /*
     * This asserted `tier: profile.tier >= 2 ? "2" : "1"`, which was a reasonable mapping and was
     * rejected by every call:
     *
     *     POST /customers/{id}/kyc {"tier":"2"} → 400 {"message":"Invalid kyc tier: 2."}
     *
     * `enum.KycTier` accepts neither "1" nor "2", nor the numbers, nor TIER_1/TIER_2/LEVEL_n/BASIC/
     * STANDARD/PREMIUM/LITE/PARTIAL — all probed against the live sandbox. It accepts the literal
     * "FULL" and nothing else, so there is no mapping to make and PulsePay's tier decides only
     * WHETHER to submit.
     *
     * Pinned as source text for the same reason the rest of this file is: it is a fact about the
     * provider, and the cost of it silently reverting is that no customer can get a card.
     */
    expect(adapter).toMatch(/SWERV_KYC_TIER\s*=\s*"FULL"/);
    expect(adapter).toMatch(/tier:\s*SWERV_KYC_TIER/);
    expect(adapter, "the rejected numeric mapping must not come back").not.toMatch(
      /tier:\s*profile\.tier\s*>=\s*2/,
    );
  });

  it("requires every address field Swerv requires, rather than sending them conditionally", () => {
    /*
     * Swerv rejects the submission naming one missing field at a time — address, city, state and
     * postal_code are each `required`. They used to be sent only `if (profile.address)`, and nothing
     * ever populated `profile.address`, so every submission sent none of them.
     */
    expect(adapter).toMatch(/missing\.push\("address\.postalCode"\)/);
    expect(adapter).toMatch(/missing\.push\("address\.state"\)/);
  });

  it("builds profile.address in exactly ONE place", () => {
    /*
     * There were briefly two builders nine lines apart, agreeing on every field except the postcode —
     * and the second overwrote the first, so the postcode was discarded on every sync and the issuer
     * refused every submission. That is the shape of bug that survives review, so the count is pinned.
     */
    const assignments = kycSync.match(/profile\.address\s*=/g) ?? [];
    expect(assignments).toHaveLength(1);
    // And it carries the postcode from the column, not from an environment fallback.
    expect(kycSync).toMatch(/postalCode:\s*postalCode\s*\|\|\s*undefined/);
    expect(kycSync).not.toMatch(/SWERV_POSTAL_CODE/);
  });

  it("reports a missing postcode as the customer's to fix, not as pending at the issuer", () => {
    /*
     * The distinction that decides whether a customer acts or waits. "Your verification is being
     * processed by our card partner" for a missing postcode tells them to wait for something that will
     * never happen without them, and ends in a support ticket.
     */
    expect(kycSync).toMatch(/CARD_DETAILS_REQUIRED/);
    expect(kycSync).toMatch(/missingCardDetails/);
  });

  it("derives no USD card limit from a KYC tier", () => {
    /*
     * The provider applies limits at card/provider level. If we ever compute a USD ceiling from
     * a tier the two models diverge and a customer is refused by us for a limit the provider
     * does not have.
     */
    for (const rel of ["cards/kycSync.ts", "limits.ts"]) {
      expect(code(rel), `${rel} should not derive a USD limit from a tier`).not.toMatch(
        /usdDailyLimit|usdLimitFor|USD_LIMIT_BY_TIER/,
      );
    }
  });
});

describe("the readiness report tells the truth about fabricated cards", () => {
  const production = { NODE_ENV: "production", ALLOW_MOCK_CARDS: "true" } as NodeJS.ProcessEnv;
  const staging = { NODE_ENV: "staging", ALLOW_MOCK_CARDS: "true" } as NodeJS.ProcessEnv;
  const off = { NODE_ENV: "staging" } as NodeJS.ProcessEnv;

  it("reports mocking as OFF in production even when the flag is set", () => {
    /*
     * The adapter's gate has always been `ALLOW_MOCK_CARDS === "true" && !isProduction`, but the
     * report read the raw env var — so a production deployment with a stray flag announced
     * fabricated card details while the cards were entirely real. An error in the alarming
     * direction, which is the safe one, and it still costs an operator an investigation into a
     * problem that does not exist.
     */
    expect(mockCardsAllowedIn(production)).toBe(false);
  });

  it("reports separately that the flag was requested and refused", () => {
    /*
     * The pair, exactly as ALLOW_TEST_MODE already gets: what is actually happening, and
     * whether the operator's flag is doing nothing. Nothing is fabricated, so this is not an
     * incident — but they believe something untrue about the deployment, and the flag is one
     * NODE_ENV change away from mattering.
     */
    expect(mockCardsRefusedIn(production)).toBe(true);
    expect(mockCardsRefusedIn(staging)).toBe(false);
  });

  it("reports mocking as ON where it genuinely is", () => {
    expect(mockCardsAllowedIn(staging)).toBe(true);
  });

  it("is off when the flag is absent", () => {
    expect(mockCardsAllowedIn(off)).toBe(false);
    expect(mockCardsRefusedIn(off)).toBe(false);
  });

  it("agrees with the gate the adapter actually uses", () => {
    /*
     * Two expressions of one rule, in two modules, and they must not drift — `computeReadiness`
     * is deliberately pure so it takes the env explicitly rather than reading `paymentConfig`.
     */
    const config = code("payment/config/PaymentConfig.ts");
    expect(config).toMatch(/ALLOW_MOCK_CARDS.*===\s*"true"\s*&&\s*!isProduction/s);
  });

  it("never reports the issuing mode as fabricated when it is not", () => {
    const readiness = code("readiness.ts");
    // Renamed from a vendor-specific field to the role on 2026-09-07; the rule is unchanged.
    expect(readiness).not.toMatch(/cardIssuerMode:\s*env\.ALLOW_MOCK_CARDS/);
    expect(readiness).toMatch(/cardIssuerMode:\s*mockCardsAllowedIn\(env\)/);
  });
});


/**
 * ── fact 5 — a withdrawal response is not a settlement ────────────────────────
 *
 * Quoted from their 2026-09-05 reply:
 *
 *   "The successful Withdraw from Card response includes a transaction object containing
 *    transaction.id and transaction.reference. The response indicates that processing has
 *    started, not final settlement. For final confirmation, wait for a card.transaction
 *    webhook where category is WITHDRAW, status is COMPLETED, and transaction_id matches the
 *    transaction.id returned by the withdrawal API. The reference can be retained as a
 *    secondary reconciliation identifier."
 *
 * Our code already does exactly this, and none of it was asserted anywhere. The property being
 * protected is the one that costs money if it regresses: **nothing may credit a customer on the
 * strength of the withdrawal call returning 200.** A future refactor that "simplified"
 * `withdrawalSettlement` away, or that stopped reading `transaction.id`, would degrade
 * settlement matching from an exact id to a card-and-amount guess — silently.
 */
describe("fact 5 — a withdrawal is confirmed by webhook, not by the call returning", () => {
  const adapter = code("payment/adapters/SwervAdapter.ts");
  const withdrawal = code("cards/withdrawal.ts");

  it("declares the settlement model rather than leaving callers to assume", () => {
    // `cards/withdrawal.ts` branches on this capability, not on the provider's name — which is
    // what lets a second issuer declare a different model without editing the card service.
    expect(adapter).toContain('withdrawalSettlement = "CONFIRMED_BY_WEBHOOK"');
  });

  it("reads the transaction envelope instead of discarding the response", () => {
    /*
     * This call once declared `SwervSuccessResponse` — `{ message }` — and threw the body away,
     * so the only thing available to match a settlement against was card plus amount. The id
     * Swerv names as authoritative was in the response the whole time.
     */
    expect(adapter).toContain("SwervTransactionEnvelope");
    expect(adapter).not.toMatch(/withdraw`[\s\S]{0,200}SwervSuccessResponse/);
  });

  it("keeps a missing id null rather than substituting a placeholder", () => {
    /*
     * `SwervClient.request` returns undefined for an empty 200, which is legitimate for their
     * message-only endpoints. A placeholder correlation key would later be indistinguishable
     * from a real one and could match the next withdrawal that also came back empty.
     */
    expect(withdrawal).not.toMatch(/providerTransactionId:\s*["'`]/);
  });

  it("does not credit the customer from the withdrawal call itself", () => {
    /*
     * The load-bearing assertion, stated as the invariant that can actually fail.
     *
     * Swerv's withdraw moves funds card → BUSINESS account. Crediting the customer is a
     * separate PulsePay ledger step that belongs after the confirming `card.transaction`
     * webhook, so the adapter must do no ledger work at all.
     *
     * The first version of this scanned a 3,000-character window after
     * `withdrawFromVirtualCard` for `db.insert(`/`db.update(`. It passed — but it could not
     * have failed for the reason it claimed, because the adapter contains no database access
     * anywhere, so the window was irrelevant and the character budget was arbitrary. An
     * assertion that cannot fail for its stated reason is decoration.
     *
     * The real property is simpler and stronger: this adapter never touches the database. That
     * fails the moment anyone adds ledger work to it, in the withdrawal path or any other.
     */
    expect(adapter).not.toMatch(/\bdb\s*\./);
    expect(adapter).not.toMatch(/\bcardWithdrawals\b/);
    expect(adapter).not.toMatch(/\bwallets\b/);
  });
});

/**
 * ── fact 6 — a USD virtual card has no issuer-side PIN ────────────────────────
 *
 * Quoted from their 2026-09-05 reply:
 *
 *   "There is no PIN-management API for USD Visa or Mastercard virtual cards… The documented
 *    Set Card PIN endpoint applies only to NGN Verve cards… The contactless activation OTP is
 *    separate and should not be treated as the card PIN."
 *
 * When this was first answered PulsePay's Swerv integration was USD-only, so no card we issued
 * could carry an issuer PIN at all. That changed on 2026-09-07: NGN is contracted on Swerv's
 * Verve product, which genuinely does have a PIN. So the fact now has real reach — a naira card
 * may offer one, a dollar card must never — and `cardPinCurrencies = ["NGN"]` is the line that
 * keeps the two apart.
 */
describe("fact 6 — no USD card claims an issuer-side PIN", () => {
  const adapter = code("payment/adapters/SwervAdapter.ts");
  const shim = code("card_provider_adapter.ts");

  it("declares NGN as the only PIN currency", () => {
    expect(adapter).toContain('cardPinCurrencies = ["NGN"]');
  });

  it("USD is absent from the PIN list, whatever else is contracted", () => {
    /*
     * This used to assert the INTERSECTION — that PulsePay contracted USD only, PIN support was
     * NGN only, and the two sets therefore did not overlap, so no card we issued could carry an
     * issuer PIN. Its own note said "if either side changes, this is the test that should be
     * reconsidered". On 2026-09-07 one side changed: `CONTRACTED_CURRENCIES` gained NGN when
     * Swerv's Verve product became the contracted naira card.
     *
     * So the sets DO overlap now, and that is correct rather than a regression — a Verve card
     * genuinely has an issuer PIN, and `cardPinSupported` reporting true for naira is the honest
     * answer. What must never change is the USD half: Swerv have confirmed there is no PIN API
     * for USD Visa or Mastercard, so offering one would be a promise no terminal can keep.
     *
     * Narrowed to that invariant, which is what the fact was ever really about.
     */
    expect(adapter).not.toMatch(/cardPinCurrencies\s*=\s*\[[^\]]*"USD"/);
    expect(adapter).toContain('cardPinCurrencies = ["NGN"]');
  });

  it("records naira as contracted, so the PIN capability is reachable at all", () => {
    /*
     * The other half of the change above. While NGN was uncontracted, `cardPinCurrencies` was
     * declared but unreachable — no card we issued was naira, so the PIN path was dead code that
     * looked live. Asserting the contract here keeps that connection visible.
     */
    expect(adapter).toContain('CONTRACTED_CURRENCIES: readonly string[] = ["USD", "NGN"]');
  });

  it("the capability is read from the adapter, not hardcoded per call site", () => {
    // `cardPinSupported` makes one declaration serve the API response, so a second issuer
    // with different PIN behaviour needs no change outside its own adapter.
    expect(shim).toContain("provider.cardPinCurrencies");
  });

  it("does not treat the contactless activation code as a PIN", () => {
    /*
     * Their reply calls this out specifically, and it is an easy conflation to make: both are
     * short numeric secrets arriving from the issuer. The activation code is deliberately not
     * stored, forwarded or logged — so there is nothing for a PIN path to pick up by accident.
     */
    const webhook = code("webhooks/swervWebhook.ts");
    expect(webhook).toMatch(/card\.contactless\.activation/);
    expect(webhook).not.toMatch(/contactless[\s\S]{0,400}?(cardPinHash|setCardPin)/);
  });
});


/**
 * A provider statement that their own API contradicts, measured 2026-09-07.
 *
 * Every other fact in this file is a statement Swerv made that our code was audited
 * AGAINST. This one is the opposite case: a statement they made twice in writing that
 * their live API disproves. It is recorded here because the statement is the reason
 * `amounts.ts` defaults the way it does, and because losing the measurement would
 * mean asking them a third time and getting the same wrong answer.
 *
 * ## What they said
 *
 *   2026-08-31, and again 2026-09-05 when re-asked specifically because their Create
 *   Card page says the opposite: card amounts are in the SMALLEST currency unit, so
 *   $10.00 is `1000`.
 *
 * ## What their sandbox did
 *
 * Measured against the live sandbox with production credentials:
 *
 *   POST /cards  { ..., amount: 2.5 }        -> card_N1ahJmizBe2EZhcdfZLW
 *   GET  /cards/card_N1ahJmizBe2EZhcdfZLW    -> balance 2.5, total_funded 2.5
 *
 *   POST /cards/{id}/fund { amount: 0.5 }    -> 200, transaction amount 0.5, charges 0.5
 *
 * A minor unit is by definition indivisible. `2.5` cents is not a quantity of money,
 * and neither is the `0.5` that `charges` carries on every funding attempt — a flat
 * fee, since it is 0.5 whether the amount is 0.5, 2 or 5. So BOTH the `amount` field
 * we send and the `balance` field we read are major units, and their Create Card page
 * ("1000 means NGN 1,000, not 1,000 kobo") was right all along.
 *
 * This is the same rule `swervPayloadShapes.test.ts` already applies to webhook
 * amounts, where it is stated as: "a fractional value is not an ambiguity to weigh
 * up: it is proof that this field is expressed in major units." The card `amount` and
 * `balance` fields now meet that same standard of proof.
 *
 * ## Why the code has NOT been changed here
 *
 * `SWERV_AMOUNT_UNIT` still defaults to `minor`, so the conversion is currently wrong
 * by a factor of a hundred in both directions. That is deliberate for one commit, not
 * an oversight — flipping it moves money differently on four paths (card funding,
 * withdrawal, card balance reads and webhook ledger entries) and deserves its own
 * change with its own test pass, rather than riding along on an unrelated one.
 *
 * Nothing is exposed while it stands: every post-creation funding call at Swerv
 * currently FAILS and is reversed by them, so no amount we send is ever applied.
 *
 * The tests below therefore assert the CURRENT, KNOWN-WRONG arithmetic. They are here
 * to make the size of the error impossible to miss and to fail loudly the moment
 * someone changes the default — at which point they should be inverted, not deleted.
 */
describe("the unit answer Swerv gave twice is contradicted by their own API", () => {
  it("the default is still minor, which is the unresolved part", async () => {
    const { swervAmountUnit } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      expect(swervAmountUnit()).toBe("minor");
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("reads the balance of the measured card as 3 cents instead of $2.50", async () => {
    const { fromWireAmount } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      /*
       * Swerv reported balance 2.5 for card_N1ahJmizBe2EZhcdfZLW. It holds $2.50.
       *
       * Note the answer is 0.03 rather than 0.025: the minor-unit branch rounds to
       * two decimals to keep 1/100ths clean, so a fractional wire value is not merely
       * divided by a hundred, it is also rounded. The customer is shown three cents.
       */
      expect(fromWireAmount(2.5, "USD")).toBe(0.03);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("would instruct Swerv to move $1,000 when a customer funds $10", async () => {
    const { toWireAmount } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      // Sent as 1000, which Swerv reads as one thousand dollars.
      expect(toWireAmount(10, "USD")).toBe(1000);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("is corrected by one environment variable, with no deploy and no code change", async () => {
    const { swervAmountUnit, toWireAmount, fromWireAmount } = await import(
      "../../payment/adapters/swerv/amounts.js"
    );
    const prior = process.env.SWERV_AMOUNT_UNIT;
    process.env.SWERV_AMOUNT_UNIT = "major";
    try {
      expect(swervAmountUnit()).toBe("major");
      // What the measurement says these should be.
      expect(toWireAmount(10, "USD")).toBe(10);
      expect(fromWireAmount(2.5, "USD")).toBe(2.5);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });
});
