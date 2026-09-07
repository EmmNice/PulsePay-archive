# 9PSB virtual card issuance — questions to send 9PSB

Status: **blocking.** PulsePay wants 9PSB to become the issuer of NGN virtual
cards (product decision, 2026-08-19). the issuer will continue to issue USD cards.

Nothing in any 9PSB documentation currently in this repo — the WAAS Postman
collection (`artifacts/api-server/docs/9psb-waas.postman.json`), the WAAS v3.1
review, the Tier 2 lifecycle doc, the BVN verification audit, or the VAS
doc-vs-code notes — describes a card-issuance endpoint. Everything documented
so far is wallets/NUBANs, BVN/NIN identity, wallet-tier upgrades, transfers and
bills. Before any code can be written against a real 9PSB card API, we need
9PSB to confirm the following, ideally as a Postman collection or API
reference in the same style as the WAAS documents already shared.

## Questions

1. **Does 9PSB WAAS offer virtual card issuance at all**, or is that a separate
   product/API from WAAS? If separate, what is its name and where is its
   documentation?

2. **Card creation.** Endpoint, method, and full request/response schema for
   issuing a new NGN virtual card against an existing 9PSB wallet
   (`accountNumber`). Specifically:
   - What identifiers are required — wallet account number, BVN, customer ID,
     something else?
   - What is returned immediately: PAN, CVV, expiry, or are those retrieved
     via a separate call (as the issuer's docs describe for their own product)?
   - Is the card created active immediately, or does it require a separate
     activation step (e.g. a PIN-set call), the way the issuer's `inactive` →
     `activate` flow works?
   - Card network — Verve only, or Mastercard/Visa options?

3. **Card funding.** Is a NGN card's balance a real balance held at the card
   network/processor that must be explicitly funded via an API call (mirroring
   the issuer's `fundVirtualCard`), or does 9PSB tie the card directly to the
   wallet balance with no separate funding step? This changes PulsePay's
   funding flow materially — right now NGN card funding is a purely local
   ledger operation with no provider call, and that may no longer be correct
   once 9PSB issues the card itself.

4. **Freeze / unfreeze / terminate.** Endpoints and request/response schemas
   for each. Is termination reversible, or — like the issuer — permanent
   (`DELETE`, no un-delete)?

5. **Card status / transaction history.** Endpoint to read current card status
   and to list card transactions (for statement display and reconciliation).

6. **PAN / CVV retrieval after creation.** If these are not returned at
   creation time, what is the endpoint to retrieve them for display to the
   cardholder, and does it require a PIN or other secondary auth (the issuer's
   flow requires a cardholder PIN and lives on a separate `secure.` host)?

7. **Webhooks.** Does 9PSB push card-transaction/status-change webhooks
   (analogous to their existing wallet-upgrade webhook), and if so, what is
   the payload shape and how is it authenticated/signed?

8. **Sandbox availability.** Can card issuance be tested in the 9PSB sandbox
   the way wallet/BVN operations currently are, or does it require a live
   card program that only exists in production? (the issuer's equivalent gap —
   requiring a `program` ID created in their dashboard before any card can be
   issued even in test mode — is exactly the kind of prerequisite we need
   confirmed up front, not discovered after code is written against a guess.)

9. **Pricing / fees.** Any 9PSB-side issuance fee, monthly maintenance fee, or
   per-transaction fee for NGN cards, separate from whatever PulsePay charges
   its own customers.

10. **Rate limits / KYC tier requirements.** Is there a minimum wallet tier
    (Tier 2? Tier 3?) required before a wallet is eligible for a card, the way
    PulsePay's own KYC-tier gate currently requires Tier 2 (NIN) before
    issuing any virtual card?

## Why this is being asked before any implementation starts

The equivalent gap already exists and has already cost real engineering time
once: `docs/card-issuer-integration-gap.md` documents that PulsePay's the issuer
integration was built against assumed/guessed request shapes instead of
the issuer's actual documented contract, and every card issuance since has failed
validation at the provider. The fix here is procedural, not just a code fix:
get the real contract before writing the adapter, not after.

## Where this plugs in once answered

`artifacts/api-server/src/payment/adapters/PsbAdapter.ts` — every
`createVirtualCard` / `freezeVirtualCard` / `unfreezeVirtualCard` /
`terminateVirtualCard` / `fundVirtualCard` / `withdrawFromVirtualCard` /
`getCardTransactions` method currently throws `UnsupportedOperationError`.
Implementing them against 9PSB's real contract, then flipping
`NGN_CARDS_VIA_9PSB=true` (see
`artifacts/api-server/src/cards/provider-routing.ts`), completes the switch
with no other code changes required — every call site already resolves the
issuer per-card-currency through that one flag.
