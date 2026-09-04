---
inclusion: manual
---

# Swerv (card issuer) — confirmed contract

Answers given by Swerv in writing. Recorded here because three of them are **permanent
limitations** that constrain how card code may be written, and two of them were being violated.

## Card status vocabulary — CONFIRMED

```
PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE)
```

Note the **imperative mood** on the terminal pair: `FREEZE` and `TERMINATE`, not `FROZEN` and
`TERMINATED`.

We were matching only the past participles. Four of the six values normalised to `null`, and
`null` means "unknown — never guess", so the card kept whatever status PulsePay last believed.
For a working card that is `active`, which meant **a card Swerv had frozen or destroyed went on
reading as active and spendable** — offered to the customer, failing at the network every time.

Handled in `src/cards/status.ts`:

- `normalizeProviderCardStatus` returns settled states only, and now accepts `freeze` /
  `terminate` alongside the participles.
- `classifyProviderIssuanceStatus` covers the issuance ladder. **`APPROVED` is not active** — it
  is the step before it, and treating it as spendable hands the customer a card number that does
  not work yet. `FAILED` is its own outcome and is deliberately **not** mapped to `terminated`: a
  card that never existed is not a card that was destroyed, and the remedies differ.

Pinned by `src/cards/__tests__/swervStatusVocabulary.test.ts`, which is written from the ladder
above rather than from our own constants — so it fails if Swerv extends it.

## Sandbox can only simulate FUNDING — not card activity

Sandbox simulates wallet/collection funding only. It **cannot** emit `card.transaction` webhooks
for APPROVED / DECLINED / REVERSE, and cannot emit `card.charges`.

Consequence: **the card webhook path can never be exercised end-to-end before production.** It
must be covered by tests against constructed payloads, and those tests are the only gate that
exists. Do not propose "verify in sandbox first" for anything on the card webhook path.

Simulation endpoints (funding only):

- `https://docs.swervpay.co/api-reference/wallets/credit`
- `https://docs.swervpay.co/api-reference/collections/credit`
- `https://docs.swervpay.co/api-reference/checkouts/credit`

Sandbox webhook registration: `https://sandbox.swervpay.co/api/v1/webhook` — sandbox issues its
own `X-SWERV-SECRET`.

## No HMAC on standard financial webhooks — NO TIMELINE

Asked for a timeline. Answer: **no.** This is not "coming later", it is the permanent state.

So authentication of a standard financial webhook is a **static shared secret in
`X-SWERV-SECRET` over HTTPS**, and nothing more. That means:

- The secret is a bearer credential. Anyone who obtains it can forge any financial event.
- Comparison must stay constant-time, and a missing or unset secret must **reject**, never pass.
  `PaymentConfig` logs loudly when `SWERV_WEBHOOK_SECRET` is unset and webhooks are refused.
- **Never treat a webhook body as sufficient authority to move money that is not idempotent.**
  Replay protection cannot come from a signature, so it has to come from our own idempotency.

`SWERV_WEBHOOK_SIGNING_KEY` exists for the endpoints that *do* sign. Do not assume it applies to
the financial ones.

## No originating transaction ID on `card.charges` — NO TIMELINE

Asked for a timeline. Answer: **no.**

`card.charges.reference` identifies the fee, not the transaction that caused it. There is no
identifier linking a charge back to its originating authorisation, so a fee **cannot** be
attributed to a specific card transaction.

Already reflected in `src/cards/declineReasons.ts` and `src/cards/failures.ts`. Do not write code
that reconstructs the link by timestamp or amount proximity — that is a guess about money, and it
would silently attribute a fee to the wrong transaction.

## Card product matrix

`USD` + `MASTERCARD` + `DEFAULT` is valid. Mastercard USD is **not** restricted to `LITE` — both
work. No code change needed; recorded so nobody adds a restriction that does not exist.

## Customer KYC tiers

Per `https://docs.swervpay.co/customer/introduction#perform-kyc-for-a-customer`. Check that page
before assuming a ceiling — do not hardcode "2 is the maximum".
