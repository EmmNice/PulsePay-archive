# Incident — the NGN card balance was never held by the issuer

**Date of investigation:** 2026-09-09
**Reported as:** "I had approximately ₦3,000 on my Naira card. I froze it and unfroze it, and the
balance displayed ₦1." Separately: "I initiate a card money movement, my wallet is debited, the
money does not appear, and the operation goes silent."
**Classification:** card system **NOT READY**. Customer funds are affected.
**Status of this document:** evidence and analysis only. **No financial record was modified and no
balance was patched.**

---

## 1. Summary

Freeze/unfreeze did not take the money. It revealed that the money had never been on the card.

PulsePay issues a **real** Swerv NGN (Verve) card, and then funds it **only in its own database**.
`card_provider_adapter.fundCardNgn` makes no provider call at all — it returns the amount it was
given. So `virtual_cards.balance` for an NGN card is a local number with no asset behind it, while
the issuer's balance for that card has been **₦1 since the moment it was created**.

Freezing the card caused Swerv to emit `card.updated` carrying its authoritative balance. That
handler writes the balance absolutely — correctly — so the local figure was replaced with the
issuer's ₦1. The freeze was the messenger, not the cause.

**Where the money went: nowhere.** It never left PulsePay. The wallet debit is real; the card credit
was bookkeeping. Net **₦2,998** of the customer's money is recorded as a card balance that no issuer
holds, and the customer additionally paid a **₦2,500** issuance fee for a card that holds ₦1.

---

## 2. The affected card

| Field | Value |
|---|---|
| Internal id | `6` |
| Provider card id | `card_nHfPo6M13UmSuaT7hR8f` |
| Provider | Swerv (sandbox) |
| Currency / scheme | NGN / Verve |
| Customer | `3e1loro86p6msrnrchq`, wallet `9` |
| Created | 2026-09-07 19:32:41 UTC |

### The three balances, at the time of investigation

| Source | Value | How obtained |
|---|---|---|
| Issuer (authoritative) | **₦1.00** | live `GET /cards/{id}` — `balance: 1`, `total_funded: 1` |
| `virtual_cards.balance` (displayed) | **₦1.00** | database |
| `card_transactions` derived | **₦2,999.00** | `SUM(CREDIT) − SUM(DEBIT)`, SUCCESS, excluding FEE |
| **Unbacked** | **₦2,998.00** | ledger − issuer |

Swerv has recorded exactly **one** transaction on this card in its entire lifetime:

```
txn_MNrTUGhUkCxWNkw3SJig   ref_7kcASUy5w6Pzhu9yngx7
CREDIT 1 NGN   category FUNDING   status COMPLETED   2026-09-07T19:32:41Z
```

`total_funded: 1` is the single most important number in this document. Every naira the customer
paid in is absent from it.

---

## 3. Where the ₦1 comes from — proven, not assumed

It is not a minimum-balance default, not a fallback, and not a cast of a boolean.

`SwervAdapter.createVirtualCard` sends `amount: SWERV_CARD_CREATION_MINIMUM_AMOUNT` on
`POST /cards`, where that constant is `1`. Swerv validate the field with `gt`, so the request is
rejected without it — the constant's own docblock records the probe that established this. Swerv
book that ₦1 as a `FUNDING` credit, which is why `total_funded` is `1` and why the `card.created`
webhook arrived carrying `balance: 1`.

So ₦1 is the mandatory card-creation minimum. It is the only money the issuer has ever received for
this card.

---

## 4. Timeline of the reported incident

All times UTC. Sources: `card_lifecycle_events`, `card_webhook_events` (durable inbox with
`raw_payload`), `card_transactions`, `transactions`, `security_events`, and live Swerv reads.

| # | Time | Event | Provider call | Wallet | Local card balance |
|---|---|---|---|---|---|
| T0 | 09-07 19:32:40.893 | Issuance fee | — | **−₦2,500** (tx 116) | — |
| T0a | 09-07 19:32:41 | `POST /cards` `amount: 1` → card created | ✔ | — | ₦1 stored from provider read |
| T0b | 09-07 19:32:42.182 | `card.transaction` CREDIT 1 NGN FUNDING (`card_balance: 1`) | webhook | — | **₦2** — the same ₦1 added again |
| T0c | 09-07 19:32:42.187 | `card.created` → reconcile, `settled → active` | ✔ `GET /cards` | — | ₦2 |
| T1 | 09-09 18:27:17 | Fund ₦2,000 | **none** | −₦2,000 (tx 150) | ₦2,002 |
| T2 | 09-09 18:28:12 | Withdraw ₦2,000 | **none** | +₦2,000 (tx 151) | ₦2 |
| T3 | 09-09 18:28:33 | Withdraw ₦2 | **none** | +₦2 (tx 152) | ₦0 |
| T4 | 09-09 18:29:21 | Fund ₦2,000 | **none** | −₦2,000 (tx 153) | ₦2,000 |
| T5 | 09-09 18:33:43 | Fund ₦1,000 | **none** | −₦1,000 (tx 154) | **₦3,000** |
| T6 | 09-09 18:34:02 | Card credentials revealed | — | — | ₦3,000 |
| T7 | 09-09 18:34:19.219 | **FREEZE** by customer → `POST /cards/{id}/freeze` → `ACCEPTED {"status":"frozen","confirmed":false}` | ✔ | — | ₦3,000 |
| T8 | 09-09 18:34:19.544 | `card.updated {"status":"FREEZE","balance":1}` → **`balance := 1 NGN`** | webhook | — | **₦1.00** |
| T9 | 09-09 18:34:19.8 / 18:34:20.1 | Reconcile → `frozen`, CONFIRMED | ✔ `GET /cards` | — | ₦1.00 |
| T10 | 09-09 18:34:45.370 | **UNFREEZE** by customer → `ACCEPTED {"status":"active","confirmed":false}` | ✔ | — | ₦1.00 |
| T11 | 09-09 18:34:45.523 | `card.updated {"status":"ACTIVE","balance":1}` → `balance := 1 NGN` | webhook | — | ₦1.00 |
| T12 | 09-09 18:34:45.615 | Reconcile → `active`, CONFIRMED | ✔ `GET /cards` | — | ₦1.00 |

**The exact line responsible for the change from ₦3,000 to ₦1:** the balance write in
`handleCardUpdated` (`webhooks/swervWebhook.ts`), which sets `virtual_cards.balance` to the issuer's
reported figure. It is correct code. It produced a destructive result only because the value it
replaced was fiction.

### Why the display read ₦3,000 while the card ledger read ₦2,999

The ₦1 creation minimum was counted twice: once by `storage.createVirtualCard`, which stores the
provider's balance on the new row, and again by the `card.transaction` FUNDING webhook, which at the
time applied a relative `balance + amount`. The duplicate existed **only** in
`virtual_cards.balance` and never in `card_transactions`, so the ₦1 gap between the two is the
fingerprint of that double count. It also explains why a ₦2 withdrawal at T3 was authorised: the
guarded debit requires `balance >= amount`, and the balance was ₦2.

That relative increment has since been replaced with an absolute read of the issuer's
`card_balance` (PR #478), so this particular duplication no longer occurs. It is recorded here
because it is part of the arithmetic of this incident.

---

## 5. Freeze and unfreeze did not alter money — confirmed

- `cards/lifecycle.ts` contains **no** write to `virtual_cards.balance`. Verified by scanning every
  balance write in the package.
- No ledger row of any kind was created by the freeze or the unfreeze. `card_transactions` has no
  row between T5 (18:33:43) and the investigation.
- The card was **not** recreated or replaced: the provider card id, the internal row id, and the
  provider's `created_at` are unchanged across the whole timeline, and Swerv reports
  `re_issued: false`.
- The audit trail is complete and correct in `card_lifecycle_events`: `FREEZE` → `freeze_pending` →
  reconcile → `frozen` → `UNFREEZE` → `unfreeze_pending` → reconcile → `active`, each row carrying
  the provider operation, the provider's verbatim response, and the actor.

The only defensible criticism of the freeze path is cosmetic: two `card_provider_sync_failed`
security events were raised at `severity: low` for a provider that answered
`{"confirmed": false}` — which is Swerv's normal asynchronous acknowledgement, not a failure.

---

## 6. Root cause 1 — the NGN card money path does not reach the issuer

`artifacts/api-server/src/card_provider_adapter.ts`:

```ts
export async function fundCardNgn(params: {
  cardId: string;
  amountNgn: number;
}): Promise<{ amountNgn: number }> {
  return { amountNgn: params.amountNgn };
}
```

and, for the return leg:

```ts
export async function withdrawFromCard(params) {
  if (params.currency !== "USD") {
    return { settlement: "CONFIRMED", providerTransactionId: null, providerRef: null };
  }
  …
}
```

`routes.ts` then debits the wallet and increments `virtual_cards.balance`, and answers **HTTP 200**
with the new balance. Nothing fails, so nothing is reported: this is not a silent *failure*, it is a
silent **no-op** reported as success.

The docblock states the reasoning — nothing in 9PSB's documentation describes a card funding call,
so one was not invented. That reasoning is defensible in isolation. What makes it a financial defect
is the combination:

1. the card is **not** a 9PSB card and **not** a mock — it is a real Swerv card, issued through
   `CONTRACTED_CURRENCIES = ["USD", "NGN"]`, and Swerv charged the creation minimum for it;
2. Swerv expose the same `POST /cards/{id}/fund` endpoint used successfully for USD;
3. so the local-only path is not "pending a provider contract" — it bypasses a provider that is
   already integrated, already holding the card, and already reporting a balance that PulsePay
   overwrites its own figures with.

`SwervAdapter.fundVirtualCard` is nonetheless **not** safe to call for NGN as written: its signature
is `(cardId, amountUsd)` and it converts with `toWireAmount(amountUsd, "USD")`, hardcoding the USD
unit. Routing naira through it unchanged would send a wrong-by-100× amount under the account's
minor-unit rule. **This requires a deliberate change and a provider-verified unit decision — it must
not be a quick patch.**

---

## 7. Root cause 2 — "debited but the money disappears"

Two distinct paths produce the reported experience.

### 7a. NGN card funding — no provider involvement

As above. The customer is debited, the card's displayed balance rises, and the issuer is never told.
The money is recoverable only by "withdrawing" it, which is another local-only movement. Once
`card.updated` arrives from any cause — a freeze, an unfreeze, or a spend — the local figure is
replaced by the issuer's and the recorded balance is gone. That is exactly what happened at T8.

### 7b. USD card funding — an indeterminate outcome nothing resolves

Swerv answer the synchronous fund call with `PROCESSING`, which is not a settled state. The route
behaves correctly and conservatively: it keeps the debit, refuses to credit the card locally
(a refund would double-pay if the issuer did apply it), raises a **critical**
`card_funding_indeterminate` security event, and answers **HTTP 202** —
"We are still confirming this funding."

Nothing ever closes that state. There are **five** such events for this customer and **none is
acknowledged**:

| security_events.id | Time | Amount |
|---|---|---|
| 1282 | 09-08 09:46:39 | ₦1,000 → $0.70 |
| 1357 | 09-09 07:11:50 | ₦2,000 → $1.41 |
| 1366 | 09-09 15:01:26 | ₦2,000 → $1.41 |
| 1387 | 09-09 18:00:04 | ₦2,000 → $1.41 |
| 1388 | 09-09 18:02:39 | ₦2,000 → $1.41 |

In practice the `card.transaction` webhook settles the balance seconds later, and the USD card's
ledger does reconcile with Swerv. But **no code verifies that, closes the alert, or would notice if
the webhook never arrived.** The customer's experience — "it goes silent" — is accurate: HTTP 202
is the last thing they hear.

---

## 8. The two card architectures are not the same

| | NGN card | USD card |
|---|---|---|
| Issuer | Swerv (Verve) — real | Swerv (Mastercard) — real |
| Issued via | `POST /cards` with `amount: 1` | `POST /cards` with `amount: 1` |
| Funding | **local only — no provider call** | `POST /cards/{id}/fund`, settlement classified |
| FX | none, 1:1 | `cards/fx.ts` quote, markup, spread recorded on the row |
| Withdrawal | **local only — returns CONFIRMED immediately** | `POST /cards/{id}/withdraw`, confirmed by webhook, reconciler at 15 min |
| Indeterminate handling | not applicable — nothing can be indeterminate | debit kept, critical event, **no reconciler** |
| Balance authority | contested: local arithmetic until any provider event overwrites it | issuer, via `card.updated` / `card.transaction.card_balance` |
| Reconciles with issuer | **no — ₦2,998 apart** | yes |

---

## 9. Balance sources, and the absence of a single authority

Six code paths write `virtual_cards.balance`:

| # | Location | Form | Provider-backed |
|---|---|---|---|
| 1 | `routes.ts` NGN funding | `balance + amount` | **no** |
| 2 | `routes.ts` USD funding | `balance + amountUsd` | yes, after settlement |
| 3 | `cards/withdrawal.ts` authorise | `balance − amount`, guarded `>= amount` | NGN: no. USD: yes |
| 4 | `cards/withdrawal.ts` release/reverse | `balance + amount` | yes |
| 5 | `swervWebhook.handleCardUpdated` | `balance := issuer figure` | yes, absolute |
| 6 | `swervWebhook.handleCardTransaction` | `balance := card_balance` (absolute since PR #478) | yes, absolute |
| 7 | `storage.createVirtualCard` | `balance := provider balance at issuance` | yes |

Writers 5, 6 and 7 read the issuer. Writers 1 and 3-for-NGN do not, and cannot. There is therefore
**no single financial authority** for an NGN card balance: it is local arithmetic that any provider
event silently overrides. For USD the authority is the issuer and the model is sound.

The UI is not at fault. `toSafeCard` returns the stored `balance` and both clients render it, so the
customer was shown the database, and the database was wrong.

---

## 10. Money currently at risk

| Item | Amount | State |
|---|---|---|
| NGN card funding, net of local withdrawals | **₦2,998** | Debited from wallet 9. Not at the issuer. No longer in the local card balance either — overwritten at T8. Provable only from `card_transactions`. |
| NGN card issuance fee | **₦2,500** | Paid, not refunded. The card holds ₦1 and cannot transact. |
| USD fundings recorded indeterminate | ₦9,000 gross across 5 events | Card ledger and issuer agree; the alerts are stale, not the money. No loss identified. |

No double debit was found anywhere. No money was created. The naira never left PulsePay, so there is
no float loss — the loss is entirely to the customer, whose money was taken in exchange for a
balance on an instrument that could not spend it.

---

## 11. Required remediation, in order

1. **Contain.** Stop NGN card funding and NGN card withdrawal from accepting new requests until the
   money path reaches the issuer. Every further funding adds to the unbacked total.
2. **Restore the customer** through the auditable reversal path — never an unexplained credit.
   ₦2,998 + a decision on the ₦2,500 issuance fee. `cards/reversal.ts` exists for this.
3. **Decide the NGN funding architecture.** Either route it through Swerv's `fund` endpoint with a
   provider-verified unit for NGN, or stop issuing NGN cards. A real card that cannot be funded is
   the worst of the three options and is the current state.
4. **Close the indeterminate state.** A reconciler for `card_funding_indeterminate`, modelled on
   `cards/withdrawalReconciler.ts`, that asks the issuer, settles the record and acknowledges the
   event — or escalates if the issuer has no record.
5. **Add a drift detector.** Compare issuer balance against stored balance against ledger-derived
   balance on a sweep, and raise a `CARD_BALANCE_DRIFT` reconciliation exception rather than
   overwriting either side. This incident would have been detected on 2026-09-07, minutes after the
   first funding, instead of by a customer two days later.
6. **Surface it to administrators** — a read-only card investigation view. No "change balance"
   button.

---

## 12. Evidence

Captured before any analysis, read-only, retained at `/projects/sandbox/forensics/evidence/`:

- `capture-01.json` — all cards, all card transactions, all wallet rows touching cards, the full
  webhook inbox, withdrawals, card-related security events
- `capture-02-ngn.json` — the NGN card's complete timeline, ledger-derived balance, idempotency keys
- `capture-03-swerv.json` — live `GET /cards/{id}` and `GET /cards/{id}/transactions` for both cards
- `capture-04.json` — `card_lifecycle_events`, the customer's position, NGN cards stored vs ledger

Provider evidence is a live sandbox read, not a mock and not documentation.

---

## 13. Readiness

**NOT READY.**

Proven correct: freeze/unfreeze does not alter money; the audit trail is complete; the withdrawal
balance guard is atomic and correctly refuses; idempotency keys are recorded and settle; webhook
signatures are verified and the inbox is durable with `raw_payload`; the USD card ledger reconciles
with the issuer exactly.

Not satisfied: NGN card funding does not reach the issuer; NGN balances do not reconcile; there is no
single balance authority for NGN; no drift detection exists; `card_funding_indeterminate` has no
recovery path; and a customer is currently out of pocket.
