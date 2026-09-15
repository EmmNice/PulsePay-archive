# 9PSB Tier 2 — what actually happens, measured 2026-09-13

Probed live against `http://102.216.128.75:9090` with our own sandbox credentials, on accounts we
own. Every response below is quoted verbatim. This exists because 9PSB have said Tier 2 can complete
in their sandbox, and we needed to know whether the failure is theirs, a missing test procedure, or
ours before anyone reached for a simulated grant.

## Verdict

**For the NIN path, our integration is correct and 9PSB's sandbox does not complete the upgrade.**
A complete submission is accepted, parks at `Pending`, and the tier never moves. Nothing on our side
is preventing it.

**We do, separately, have one real bug: the non-NIN document types cannot work as implemented.**

## 1. How we submit

`POST /waas/api/v1/wallet_upgrade` (§6a), JSON, bearer token from `/waas/api/v1/authenticate`.
`PsbAdapter.upgradeWalletTier` validates fourteen mandatory fields before sending: `userPhoto`,
`idNumber`, `idIssueDate`, `idCardFront`, `idCardBack`, `houseNumber`, `streetName`, `state`, `city`,
`localGovernment`, `pep`, `customerSignature`, `utilityBill`, `nearestLandmark`, plus `idExpiryDate`
for every type except NIN. Base64 images are checked against 9PSB's 100,000-character ceiling.

That validation is right. Submitting a MINIMAL payload proves their validator agrees:

```json
{"responseCode":"96","message":"Request Failed",
 "data":{"message":"Some required parameters are missing or invalid!","status":"Failed",
 "errors":{"streetName":"streetName is required","userPhoto":"userPhoto is required",
 "city":"city is required","utilityBill":"utilityBill is required","pep":"pep is required",
 "state":"state is required","idCardFront":"idCardFront is required"}}}
```

Note `customerSignature` is absent from their list, so it may be optional in practice despite §6a.

## 2. The exact response to a COMPLETE submission

HTTP 200:

```json
{"status":"SUCCESS","message":"Wallet Upgrade request Submitted!",
 "data":{"message":"Your request is now under review","status":"Successful"}}
```

## 3. Does 9PSB change the tier? No.

Five seconds later, and on every subsequent poll:

```json
upgrade_status  → {"status":"SUCCESS","message":"Status request successful",
                   "data":{"message":"Pending","status":"Successful"}}
wallet_enquiry  → "tier": "1"
```

An account that submitted on **25 August** still reports `Pending` on **13 September**. It is a review
queue nobody works, not a delay.

**Their two status endpoints contradict each other.** While `upgrade_status` reports `Pending`,
`get_request_status` for the same account reports:

```json
{"status":"FAILED","message":"Request Not Sent Successfully",
 "data":{"message":"No Request Exists with this AccountNumber","status":"FAILED"}}
```

Worth asking which is authoritative.

## 4. The account_upgrade webhook

Implemented and handled (`PsbInboundWebhook` → `handleInboundWebhook`, which re-checks
`upgrade_status` and refuses to grant a tier on the webhook body alone). Basic auth credentials are
configured.

**Nothing has ever arrived.** `webhook_logs` holds 13 rows in total: 6 `transfer`, 1
`charge.completed`, 6 blank. Zero `account_upgrade`, ever, for any account. The 113 rows in
`card_webhook_events` are from the card issuer, not 9PSB.

Since no 9PSB webhook of any kind has been logged, our URL may simply not be registered on their
side. That cannot be verified from here and has to be confirmed with them.

> ### ⚠ CORRECTION, 2026-09-15 — this measurement was not sound evidence
>
> The conclusion above was drawn from a table that **could not have recorded the failure it was
> being used to rule out.**
>
> `handleInboundWebhook` wrote its pre-authentication receipt row only when the payload carried
> one of a fixed list of INFLOW reference fields (`nipsessionid`,
> `transaction.externalreference`, `data.tx_ref`, `data.reference`, `orderref`). A §9b
> account-upgrade body — `{accountNumber, status, message}` — carries none of them, so `earlyRef`
> resolved to the literal `"none"`, the insert was skipped, and `markReceipt()` was a no-op for
> the entire request.
>
> The consequence: an upgrade notification **rejected at the door** — wrong Basic credential, or
> a body shape we could not classify — left **no row in `webhook_logs` at all**. Only a
> `security_events` row of type `webhook_signature_fail` and a `console.warn`. So "zero
> `account_upgrade` rows" was consistent with *both* "9PSB never called us" *and* "9PSB called us
> and we rejected every attempt", and the measurement could not distinguish them. We nonetheless
> reported the first to 9PSB as fact, here and in `9psb-reply-2026-09-14.md` §3 and
> `9psb-tier2-wallet-numbers.md`.
>
> Three further defects on our side were found at the same time, each of which would also have
> produced "notifications are failing" from 9PSB's side or a silent loss on ours:
>
> 1. `/api/webhooks/*` shared the **120 request/minute per-IP** `generalApiLimiter` with all other
>    `/api/` traffic. 9PSB deliver from at most three egress addresses and retry each event up to
>    ten times, so a batch of approvals is answered `429` — before the handler runs, so with no
>    receipt row and no security event either.
> 2. Any drift in their payload shape (a `data` envelope, `account_number`, `upgrade_status`) fell
>    through classification, carried no amount, and was therefore acked `200` with our success
>    envelope and dropped in silence.
> 3. When the `?event=account-upgrade` hint was present — which is the URL they were given — an
>    unreadable body became the idempotency key `upgrade:unknown:`, **the same string for every
>    customer**, so the first one took the mutex and every later one was deduped away as a replay
>    of it.
>
> All four are fixed and pinned by `src/__tests__/psb-upgrade-webhook-http.test.ts`, which drives
> a real HTTP socket through the real middleware chain. A receipt row is now written for every
> delivery whatever its shape, so this table can answer the question in future.
>
> **The original claim may well still be true.** It is simply no longer supported by this
> measurement, and re-measuring needs a fresh window now that rejections are recorded.

## 5. approvalStatus

Eleven values tested on 1 September (`APPROVED`, `Approved`, `approved`, `COMPLETED`, `SUCCESSFUL`,
`APPROVE`, `ACCEPTED`, `1`, `true`, `Y`, `YES`). All returned "Your request is now under review" and
left the status `Pending`; a control omitting the field behaved identically. The field is inert.

We read their response correctly: the status is at `data.message`, which is what
`kycUpgradeReconciler` reads.

## 6. Test data

Sandbox wallets come pre-seeded with test BVNs, and `wallet_enquiry` returns the BVN 9PSB holds
(e.g. `22112233445` for `1100090592`), so a submission can always be made with the BVN they already
have. **There is no published sandbox test NIN**, and whether a designated NIN/BVN pair auto-approves
is the open question to put to them.

## 7. The bug that IS ours: non-NIN documents

`kyc-id-types.ts` states that the NIN is optional because 9PSB's reference payload sends `"nin": ""`,
and `POST /api/kyc/nin` therefore sends `nin: ""` for a driver's licence, voter's card or passport.

**Measured: 9PSB rejects that outright.**

```
idType 2, nin ""   → HTTP 202 {"status":"FAILED","responseCode":"96","message":"nin is required"}
idType 2, nin set  → HTTP 200 {"status":"SUCCESS","message":"Wallet Upgrade request Submitted!"}
```

So the four ID types describe **which document is photographed**, and the NIN is required
**regardless**. Two consequences:

- Any customer choosing driver's licence, voter's card or passport today gets a hard provider
  rejection. The fix is to always populate `nin`.
- A customer who genuinely has no NIN cannot reach Tier 2 at all, so the picker must not imply
  otherwise.

## 8. Tier drift between us and 9PSB — flagged separately, and it matters

Comparing our `users.kyc_tier` against 9PSB's `wallet_enquiry` tier for every provisioned account:

| Account | Our tier | 9PSB tier | upgrade_status | Note |
|---|---|---|---|---|
| 1100095030 | 2 | **1** | Pending | `identity_status = SIMULATED` |
| 1100091427 | 2 | **1** | Pending | `identity_status = SIMULATED` |
| 1100090640 | **3** | **1** | Pending | real customer, holds an Ultimate grant |
| 9098115792 | 3 | (enquiry failed) | No record | not resolvable by `wallet_enquiry` |
| 1003224691 | 3 | (enquiry failed) | No record | not resolvable by `wallet_enquiry` |

Every other account agrees at tier 1.

The third row is the one to look at. We treat that customer as Tier 3 Premium with a ₦5,000,000
Ultimate grant while 9PSB still holds their wallet at tier 1. Our limits and the provider's limits
disagree about the same wallet, and the provider's are the ones enforced on the wallet itself.
