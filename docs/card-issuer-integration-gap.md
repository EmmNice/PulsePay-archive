# the issuer integration: implementation vs published contract

Status: **open — blocks real card issuance.** Recorded during the pre-mobile
engineering audit. Nothing here is speculative: the customer-registration row was
confirmed against the live provider, and the rest is a direct reading of
the retired issuer's API documentation.

**Scope update, 2026-08-19:** product decision moved NGN virtual card issuance
to 9PSB (see `docs/9psb-card-issuance-open-questions.md`); the issuer is now the
issuer for USD cards only. Everything below is unaffected by that split — the
gap is in the issuer's own request/response contract and applies to whichever
currency the issuer issues, so it must still be fixed before any real the issuer
card can be created.

**Scope update, 2026-08-31:** Swerv (Swervpay) is now implemented as a USD card
issuer — see `docs/swerv-card-integration.md`. That integration was written
against Swerv's published OpenAPI document precisely to avoid repeating what this
document records, and its adapter is verified by tests that encrypt with the
provider's own documented scheme rather than assuming it.

This does not close the gap below, and it does not retire the issuer. Routing is
per-currency configuration (`PROVIDER_CARD_ISSUING_USD`), so both issuers can be
configured at once and existing the issuer cards continue to be addressed at the issuer
— cards now record their issuer in `virtual_cards.provider` rather than having it
re-derived from currency, so a routing change no longer retargets cards that
already exist. If the issuer is to keep issuing anything, the five items below still
have to be resolved. If it is not, the decision to retire it should be recorded
here explicitly rather than left implicit in a routing variable.

## Why this was invisible

Every card in the database is a `MOCK-USD-…` / `MOCK-NGN-…` card left over from
when fabrication switched on automatically for any non-`live_` key, and
`isMockCard()` short-circuits freeze, unfreeze and terminate before any provider
call. So the card lifecycle passes end-to-end on those cards without the issuer
being involved at all.

Fabrication now requires an explicit `ALLOW_MOCK_CARDS=true`, which is **not**
set here, so new card requests do reach the issuer — and fail. The audit environment
uses the issuer's *test* key, so these are real API calls served by the provider's
test environment: no live financial infrastructure was touched, and the contract
errors below are the provider's own validation.

## Confirmed live

`POST /customers`, sent by `the issuer.createCustomer`:

```
status 400  code "bad-request"  message "Validation failed"
detail [{"property":"firstName","error":"property firstName should not exist"},
        {"property":"lastName", ...}, {"property":"email", ...},
        {"property":"bvn", ...}, {"property":"dateOfBirth", ...},
        {"property":"phone", ...}]
```

Every field is rejected as unknown. The provider validates against a whitelist,
and the request bears no resemblance to the documented body — this call has never
succeeded.

`POST /cards`, sent by `the issuer.createCard` once pre-registration was taken out of
the way, fails the same way:

```
500 Card issuance failed at the provider: Validation failed
```

So both writes in the issuing path are rejected on contract grounds. No card was
created.

## Gap table

| Call | Implementation sends | Contract expects |
| --- | --- | --- |
| `POST /customers` | flat `{firstName, lastName, email, bvn, dateOfBirth, phone}` | `{name, reference, type:"individual", claims:{individualInformation, individualAddress, individualIdentity}, verifications:["tier-2"], metadata}` |
| `POST /cards` | `{currency, nameOnCard, fundingAmount, userId}` | `{program, reference, customer, amount, cardHolderName, debitCurrency, fxHash (FX only), controls, metadata}` — `program`, `reference` and `customer` are required and none are sent |
| create-card response | reads `cardNumber`, `cvv`, `expiryMonth`, `expiryYear`, `balance`, `cardType` | returns `{id, type, network, status:"inactive", currency, customer, program, details:{cardHolderName}}` — no PAN, no CVV, no expiry, no balance |
| card state after create | recorded `active` | provider returns `inactive`; a card must be activated via `POST secure.the issuer.com/cards/:id/activate` with CVV + cardholder PIN |
| PAN / CVV retrieval | expected from the create response | separate card-secrets call on the **secure** base URL (`secure.the issuer.com`), which the client does not use at all |
| `POST /cards/:id/block` | matches | matches |
| `POST /cards/:id/unblock` | matches | matches |
| `DELETE /cards/:id` | matches | matches (permanent, as assumed) |

Status vocabulary also differs: the provider's `type` is `virtual`/`physical` and
its scheme field is `network`, while the client reads `cardType` for the scheme.

## What is missing before this can work

Engineering cannot close this alone:

1. **A card program ID.** `POST /cards` requires `program` (`c.prg.…`), created
   in the issuer's dashboard. There is no environment variable for it because the
   client never sent one.
2. **Confirmation of what the test key may do.** Test-key calls do reach the
   provider, so request shapes can be verified without touching live issuing —
   but whether a card program and a funded test account exist behind this key is
   an account question, not a code question.
3. **Structured address data.** `individualAddress` wants city, state as an
   ISO-3166-2 code (`NG-LA`) and address lines. `users.address` is a single free
   text column, so KYC does not currently collect what the claim requires.
4. **FX handling for USD.** A USD card needs an `fxHash` obtained from the FX
   tools endpoint; there is no equivalent in the current flow.
5. **Confirmation of the activation model.** Cards arrive `inactive` and need a
   cardholder PIN. PulsePay has no such step, and the security work deliberately
   destroys the CVV after issuance — which the activation call requires. The
   sequencing needs a decision before it is built.

## Recommendation

Do not ship card issuance to mobile on this client. A mobile release multiplies
the audience for a feature whose provider path has never executed successfully,
and the required changes are not a refactor: they touch the request bodies, the
response mapping, the card state machine, the secure-endpoint split, KYC data
collection and the CVV lifecycle. Treat it as one deliberate piece of work with
the five items above resolved first.
