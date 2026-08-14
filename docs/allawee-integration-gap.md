# Allawee integration: implementation vs published contract

Status: **open — blocks real card issuance.** Recorded during the pre-mobile
engineering audit. Nothing here is speculative: the customer-registration row was
confirmed against the live provider, and the rest is a direct reading of
[the Allawee API docs](https://docs.allawee.com/).

## Why this was invisible

`card_provider_adapter.ts` treats anything other than an `ALLAWEE_API_KEY`
beginning with `live_` as mock mode (`EFFECTIVE_MOCK`), and issues cards locally
with `MOCK-USD-…` / `MOCK-NGN-…` identifiers. Every card in the database is a
mock card, and `isMockCard()` short-circuits freeze, unfreeze and terminate before
any provider call. So the card lifecycle passes end-to-end while the code that
would talk to the issuer has never successfully run.

The one call that was *not* behind that gate was customer pre-registration, which
is how the mismatch surfaced: it reached Allawee and was rejected.

## Confirmed live

`POST /customers`, sent by `allawee.createCustomer`:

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

## Gap table

| Call | Implementation sends | Contract expects |
| --- | --- | --- |
| `POST /customers` | flat `{firstName, lastName, email, bvn, dateOfBirth, phone}` | `{name, reference, type:"individual", claims:{individualInformation, individualAddress, individualIdentity}, verifications:["tier-2"], metadata}` |
| `POST /cards` | `{currency, nameOnCard, fundingAmount, userId}` | `{program, reference, customer, amount, cardHolderName, debitCurrency, fxHash (FX only), controls, metadata}` — `program`, `reference` and `customer` are required and none are sent |
| create-card response | reads `cardNumber`, `cvv`, `expiryMonth`, `expiryYear`, `balance`, `cardType` | returns `{id, type, network, status:"inactive", currency, customer, program, details:{cardHolderName}}` — no PAN, no CVV, no expiry, no balance |
| card state after create | recorded `active` | provider returns `inactive`; a card must be activated via `POST secure.allawee.com/cards/:id/activate` with CVV + cardholder PIN |
| PAN / CVV retrieval | expected from the create response | separate card-secrets call on the **secure** base URL (`secure.allawee.com`), which the client does not use at all |
| `POST /cards/:id/block` | matches | matches |
| `POST /cards/:id/unblock` | matches | matches |
| `DELETE /cards/:id` | matches | matches (permanent, as assumed) |

Status vocabulary also differs: the provider's `type` is `virtual`/`physical` and
its scheme field is `network`, while the client reads `cardType` for the scheme.

## What is missing before this can work

Engineering cannot close this alone:

1. **A card program ID.** `POST /cards` requires `program` (`c.prg.…`), created
   in the Allawee dashboard. There is no environment variable for it because the
   client never sent one.
2. **A live (`live_`) key** in a non-production environment, or confirmation that
   Allawee's test keys exercise the real issuing API. With a test key the adapter
   mocks everything, so no amount of code change can be verified.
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
