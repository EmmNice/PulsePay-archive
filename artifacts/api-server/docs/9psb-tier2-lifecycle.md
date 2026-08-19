# Tier 2 upgrade lifecycle — what is proven, and what is not

Reference: `docs/9psb-waas.postman.json` (9PSB's published collection, committed
verbatim). Sandbox host `http://102.216.128.75:9090`.

## The rule

**A customer does not reach Tier 2 until 9PSB reports the upgrade Completed.**

Tier 2 grants higher transfer limits (₦50,000 → ₦100,000 per transfer, ₦300,000 →
₦500,000 balance cap) and virtual-card eligibility. Granting it on submission means
granting it on an unreviewed KYC upgrade.

## The lifecycle

| Stage | Provider says | We do |
|---|---|---|
| Submit | `POST wallet_upgrade` → HTTP 200, `status: SUCCESS`, `data.message: "Your request is now under review"` | adapter → `PENDING`; route → 202 `PENDING_REVIEW`; `identityStatus = PENDING`; **tier unchanged** |
| While reviewing | `POST upgrade_status` → `data.message: "Pending"` | webhook logs it and changes nothing |
| Approved | webhook + `upgrade_status` → `data.message: "Completed"` | `kycTier = GREATEST(tier, 2)`, `ninVerified = true`, `identityStatus = VERIFIED`, compliance risk re-derived |
| Declined | `data.message: "Declined"` | `identityStatus = FAILED`, `kycRejectionReason` set, **tier unchanged** |

## Three defects this exercise found

All three granted Tier 2 without provider approval, and none was visible offline.

1. **`PsbAdapter` mapped submission to SUCCESS.** 9PSB reports an accepted
   submission with top-level `status: SUCCESS`, and the route grants `kycTier: 2` on
   SUCCESS. Now a tier is granted only on an explicit completion signal.

2. **`PsbInboundWebhook.confirm()` read the wrong field.** It took `data.status`
   from `upgrade_status`, which reads `"Successful"` — describing the *status
   request* — while `data.message` still read `"Pending"`. `"SUCCESSFUL"` was in the
   approved list, so a webhook arriving during review granted Tier 2. It now reads
   `data.message`, and `SUCCESS`/`SUCCESSFUL` are no longer approval spellings.

3. **Both UIs could not express Pending or Declined.** The Tier 2 row was derived
   from `ninVerified` alone, so an upgrade under review looked like one never
   started — a tappable step inviting a duplicate submission — and a decline showed
   nothing. Now derived from `tier2MilestoneState()` in `@workspace/kyc-tier2`,
   shared by both clients; pending is deliberately non-interactive.

## Proven

**Against the real sandbox** (`scripts/psb-tier2-diff.ts`, `PSB_LIVE=1`):
- `authenticate` → HTTP 200 with a token
- `wallet_upgrade` with the full §6a bundle → HTTP 200, `"Wallet Upgrade request Submitted!"`
- `upgrade_status` → `"Pending"`, independently confirming the request landed
- field diff: 27 documented, 24 sent, **0 invented** (`idExpiryDate` is Optional for
  NIN, `approvalStatus` is provider-side, `proofOfAddressVerification` is Tier 3)
- 9PSB **decodes** the images: a malformed base64 JPEG was rejected with
  `responseCode 96`, `"Error Occurred. Bogus Huffman table definition"`

**What that round-trip did NOT prove: image size.** It used a 772-byte JPEG fixture —
about 1,030 base64 characters. 9PSB have since stated a limit of **100,000 base64
characters per image**, and our clients were allowing 1,600,000 *bytes* per image
(~2,133,336 characters, 21x over). A test asset three orders of magnitude smaller than
a real photo exercised the field plumbing and nothing about the size limit, so a
successful submission here was never evidence that a real customer's documents would be
accepted. See "The image size limit" below.

**Against a real PostgreSQL** (`scripts/run-tier2-lifecycle.sh`, 7 tests):
- Pending → tier unchanged
- envelope-only "Successful" → tier unchanged (regression guard for defect 2)
- Completed → tier 2, `ninVerified`, `VERIFIED`
- Declined → `FAILED` + reason, tier unchanged
- a late Tier 2 approval cannot demote a Tier 3 customer (`GREATEST`)
- a replayed approval is idempotent
- transfer limits and card eligibility change only after approval

Real code paths throughout: webhook parsing, Basic Auth, confirmation, promotion,
and every database write.

## NOT proven — and why it cannot be, before go-live

**9PSB does not approve upgrades in the sandbox. They begin reviewing when we go
live.** This is a property of the environment, not a queue we are waiting on: the
real submitted upgrade on account `11000901xx` reports `Pending` and will report
`Pending` indefinitely. There is no request to make and no delay to wait out.

**Confirmed by 9PSB in writing**, in answer to our question "is NIN verification /
Tier 2 supported in the sandbox?" — *"No. You can pass dummy NIN numbers."* They also
confirmed there are no special sandbox test NIN values. So an 11-digit dummy NIN is
the correct thing to submit here, submission is the whole of what the sandbox can
exercise, and a `Pending` that never moves is the expected outcome rather than a
symptom. Do not re-investigate this as a bug.

Three things follow, and they matter more than the missing test.

### 1. The approval branch's first real execution will be in production

The branch is verified against 9PSB's **confirmed** response shapes, with only the
provider's answer to `upgrade_status` stubbed. 9PSB have since supplied their §9b
bodies verbatim, which closed the two questions that mattered most.

#### Confirmed by 9PSB — the §9b notification bodies

Approval:

```json
{ "accountNumber": "1100068645",
  "status": "Completed",
  "message": "Account upgraded to tierX" }
```

Decline:

```json
{ "accountNumber": "1100068645",
  "status": "Declined",
  "message": "Reason for the decline...." }
```

What this settles:

- **The webhook does fire on both outcomes.** Polling is not required. (Note the
  consequence in §3 below if a delivery is ever lost.)
- **The approval wording is `Completed` and the decline wording is `Declined`** —
  both already in our accepted lists, matched on the whole uppercased string. Nothing
  had to change.
- **`accountNumber` is top-level camelCase**, which is what `PsbInboundWebhook.parse`
  reads. Note this differs from the reversal payload, which uses lowercase
  `accountnumber` — both are handled.
- **The decline reason is free text**, not a reason code. It is stored verbatim in
  `kycRejectionReason` and shown to the customer.
- **The granted tier is stated in the message, not in a field.** `"Account upgraded to
  tierX"`. This one did require a change: the grant was hardcoded to Tier 2, so an
  approved Tier 3 review would have been recorded as Tier 2, capping a customer who
  passed the harder check — on the same endpoint 9PSB's own sample calls with
  `"tier": "3"`. `parsePsbUpgradedTier` now reads it, falling back to Tier 2 when no
  tier is named. Falling back *down* is the safe direction.

The acknowledgement they require is what we already return, byte for byte, including
the lowercase `status`:

```json
{ "success": true, "status": "success", "code": "00", "message": "Acknowledged" }
```

#### What is still unverified at approval time

- **Whether their wording ever varies from `Completed`.** The match is on the whole
  string, so `"Approved Successfully"` would not match, and `applyAccountUpgrade` would
  then change nothing — right for the individual record, bad for the business: every
  approved customer stays on Tier 1 while their own screen reads "still reviewing", so
  nobody reports it.

  **Alerted, not merely logged.** An unrecognised status records a
  `kyc_upgrade_status_unrecognised` security event at `high` severity — persisted,
  visible in the admin security feed, emailed on first occurrence, carrying the verbatim
  wording and the affected user id. The fix is then a one-line addition.

  Alerting needs `ADMIN_EMAIL` **and** a working email provider (`emailDeliverable()`);
  the `security_events` row is written either way.
- **Whether their `upgrade_status` API is consistent with their own notification.**
  `confirm()` re-checks server-to-server and treats the API as authoritative, because a
  signature proves the caller and not the content. If their API lags their notification,
  the conservative reading would discard a real approval — see §2.
- **The `idIssueDate` / `idExpiryDate` wire format, and the gender mapping.** Accepted
  at submission, neither confirmed against a completed review.

### 2. A lost or contradicted notification has no safety net

Nothing polls `upgrade_status` on a schedule. It is called only reactively, from
`PsbInboundWebhook.confirm()`, when a webhook arrives. There are crons for card
maintenance, card sync and reconciliation — none for KYC.

So the webhook is the only mechanism that can move a customer off Pending, which makes
two situations worth handling explicitly:

**The webhook and the status API disagree.** If the body reports `Completed` but
`upgrade_status` still reports `Pending`, no tier is granted — the control holds — and
the delivery is recorded as **failed** with a `kyc_upgrade_status_disagreement` alert
naming the customer, rather than being marked processed and forgotten. Marking it
failed also releases the idempotency key (`markLog` suffixes `event_ref` with
`released:<ts>:`), so 9PSB's own retry promotes the customer normally once their API
catches up. That is the recovery path, and it exists only because the disagreement is
recorded as a failure. Both behaviours are covered in
`tier2-lifecycle.integration.test.ts`.

**A delivery is lost entirely.** There is no recovery for this today. If it becomes a
real problem in production, a scheduled `upgrade_status` sweep over customers sitting at
`identityStatus = PENDING` is the fix.

### 3. In the sandbox, nobody reaches Tier 2 through the provider path

So every Tier-2-gated feature is unreachable end-to-end in the sandbox by design.
`POST /api/cards/create` requires `kycTier >= 2` and returns 403 below it, which means
USD virtual cards cannot be exercised at all by completing the real KYC flow here.

The sanctioned way to test those features before go-live is the **admin override**,
not a code change or a test-mode flag:

```
PATCH /api/admin/users/:userId/kyc     { "kycTier": 2 }
```

Admin-authenticated, `kycTier` validated 0–3, and recorded in the audit log as
`ADMIN_KYC_OVERRIDE` with the tier — so a granted tier with no identity check behind
it is always attributable.

It is enough to unblock testing: transfer limits read `TIER_LIMITS[kycTier]`, card
creation reads `kycTier`, and the KYC screen's Tier 2 milestone reads
`tier2MilestoneState`, which treats `kycTier >= 2` as verified. All three follow the
override.

What it does **not** do is write `ninVerified` or `identityStatus`, so those columns
stay stale on an overridden account. Nothing user-facing depends on them for Tier 2,
but do not read an overridden account as evidence about the webhook path, and do not
use one to sanity-check compliance reporting.

## The image size limit

9PSB: *"if you are using Base64 to pass the image, the character length should not
exceed 100,000 characters."*

That is ~75 KB of image per field, and **both clients were violating it by more than an
order of magnitude.** The per-image ceiling was a locally-invented 1,600,000 decoded
bytes, reasoned from our own 12 MB JSON body limit rather than from anything the
provider had said. Web encoded once at 1600px / quality 0.72 (200–500 KB, 3–7x over);
mobile asked the picker for quality 0.5 with no resize at all, which for a 12 MP capture
is far worse. Every Tier 2 submission carrying real photographs would have been rejected.

The limit now lives once, in the provider's own unit, in `@workspace/kyc-tier2`:

| | |
|---|---|
| `PSB_IMAGE_MAX_BASE64_CHARS` | `100_000` — 9PSB's number |
| `TIER2_IMAGE_MAX_BYTES` | derived: `75_000` |
| `TIER2_TOTAL_MAX_BYTES` | derived from the per-image rule and the field count |

Enforced in three places, deliberately:

1. **Both clients compress to fit.** A single fixed JPEG quality cannot bound output
   size — quality controls how much detail is discarded, and the resulting byte count
   depends on the image. So both step down `TIER2_COMPRESSION_LADDER` (1400px @ 0.7 →
   440px @ 0.4), re-encoding from the *original* each time so quality loss never
   compounds, and stop at the first rung that measures within the limit. Most documents
   clear the first rung. If even the smallest overflows, the customer is told to crop
   more tightly rather than being allowed to submit something doomed.
2. **The api-server refuses before sending.** `PsbAdapter.upgradeWalletTier` names each
   oversized field and its character count, for the same reason every other §6a rule is
   checked there: the provider answers an oversized bundle with a generic error that does
   not say which of five images was the problem.
3. **The shared constant is imported, not restated.** api-server now depends on
   `@workspace/kyc-tier2`, so the clients and the server cannot disagree about the number.

Mobile needed `expo-image-manipulator` to do this at all — `expo-image-picker` can set
quality but cannot resize. Added at `~14.0.8`, the version Expo pins for SDK 54.

**One ambiguity, worth closing with 9PSB:** "the image" reads as per-image, which is how
this is implemented. If they meant 100,000 characters for the whole request, the real
budget is ~16,600 characters per image across six images and every number above needs
revisiting.

## What 9PSB answered, and what is still open

A round of written questions to 9PSB closed most of the contract questions. Recorded
here because several of them had been guessed at in code comments before.

| Question | 9PSB's answer | Effect |
|---|---|---|
| Is NIN verification / Tier 2 supported in sandbox? | No — dummy NINs are fine | Confirms the section above. Sandbox proves submission only. |
| Specific sandbox test NIN values? | No, use the number provided | No change; the diff script already uses it. |
| Are `identity/initiate` / `identity/verify-otp` officially supported? | Answered by describing their behaviour: staging OTP is always `123456`; in production the OTP goes to the phone tied to the NIN/BVN | Settles it — they are real. Two stale comments claiming the endpoint was "invented"/"UNSUPPORTED" corrected in `kyc.ts` and `PsbAdapter.ts`. Both UIs already tell the customer the code went to their BVN-registered number, and `sandboxOtpForClient()` already returns `123456`. |
| What causes response code `02` ("Fee debit failed")? | Asked us for the request payload | Payload prepared in `docs/9psb-response-code-02-fee-debit.md`. Still open. |
| Exact `idType` value for NIN | Screenshot of §6a: Mandatory, type String, "should be 1, 2, 3 or 4" — `1` National ID (NIN), `2` Driver's License, `3` Voter's Card, `4` International Passport, "NIN is Recommended" | **CLOSED.** Matches what we already send. No behaviour change. |
| Exact approval and decline wording? | `"Completed"` / `"Declined"`, with bodies supplied verbatim | **CLOSED.** Both already accepted. |
| Does the §9b webhook fire on approval/decline? | Yes — both bodies supplied | **CLOSED.** No polling needed. |
| What ack do you require? | `{"success":true,"status":"success","code":"00","message":"Acknowledged"}` | **CLOSED.** Byte-for-byte what we already return. |
| Is there a decline reason code? | Free text in `message` | **CLOSED.** Stored in `kycRejectionReason`, shown to the customer. |
| Reversal webhook shape | Full sample supplied | **CLOSED.** Already handled — nested `transaction.externalreference`, lowercase `accountnumber`, `RVSL` narration prefix. |
| Base64 image limit | 100,000 characters | **FIXED A REAL DEFECT.** We were allowing 21x that. See "The image size limit" above. Per-image vs whole-payload reading still to confirm. |

### Closed: the `idType` value for NIN

9PSB supplied the §6a table. It confirms, exactly as built:

- the field is **Mandatory** and typed **String** — so `"1"`, not `1`
- the mapping is `1` NIN, `2` Driver's License, `3` Voter's Card, `4` International Passport
- **NIN is recommended**, which is our `DEFAULT_KYC_ID_TYPE`

No behaviour change was required. Two things were tightened off the back of it:

The codes had been written out in **three** places — `kyc-id-types.ts` (which declares
itself the single source of truth), a private `ID_TYPES` map inside `PsbAdapter`, and
the test cases. `PsbAdapter` now imports the shared table, and the conditional-expiry
rule reads `requiresExpiry` from it instead of re-testing `idType !== "1"`. Divergence
is now impossible by construction rather than merely detectable.

The test that guarded the old duplication read the adapter's source and checked its
private map listed the same four codes. That test could only ever detect divergence
after the fact, and it broke the moment the duplication was removed — which is how the
refactor was caught. It now asserts the structural property instead (the adapter
imports the shared table and declares no private map), while
`psb-tier-upgrade.test.ts` derives its cases from `KYC_ID_TYPES` and drives the real
adapter with each one, additionally asserting the code reaches the provider as a
String.

## Go-live verification checklist

Approval becomes verifiable the moment 9PSB starts reviewing. These are the things to
capture on the first real upgrade, because they are the ones the sandbox could not
answer:

1. **Does a real upgrade actually reach the customer's record?** On the first live
   approval, check `webhook_logs` for the `account_upgrade` row and confirm the customer
   moved: `kycTier` at the reported tier, `ninVerified = true`,
   `identityStatus = VERIFIED`, limits raised, card creation permitted.
2. **Does their wording match `Completed` exactly?** 9PSB have confirmed it does. Watch
   for a `kyc_upgrade_status_unrecognised` alert anyway — that event firing means their
   wording has drifted and **every approval since it started is stuck on the old tier**.
   The fix is one line. Do not broaden the match to a substring: `"Declined"` and
   `"Not Approved"` must keep failing closed.
3. **Does a real submission with real photographs get accepted?** This is the item the
   sandbox actively misled us about — it passed with a 772-byte fixture while both
   clients allowed images 21x over 9PSB's limit. Submit one upgrade with genuine phone
   photos and confirm it is accepted. If it is rejected on size, the per-image vs
   whole-payload reading of the 100,000-character limit is the thing to re-confirm.
4. **Watch for `kyc_upgrade_status_disagreement`.** It means their notification and their
   `upgrade_status` API disagreed. One or two suggests a read-after-write lag their retry
   resolves; a steady stream means the status API should not be authoritative and
   `confirm()` needs rethinking.
5. **`idIssueDate` / `idExpiryDate` wire format.** ~~The collection types these as
   `<dateTime>` with no example; we send `yyyy-MM-dd` via `toPsbIdDate`. Sandbox
   acceptance at submission is not proof it parses at review time. A rejection
   mentioning dates points at `toPsbIdDate` — one function, one place to change.~~
   **CONFIRMED:** `yyyy-MM-dd` is the correct format. `idExpiryDate` is optional for NIN.
6. **~~Confirm the gender mapping with 9PSB~~ (`0 = Male, 1 = Female`).** **CONFIRMED.**
   9PSB confirmed 0=Male, 1=Female. The collection's `open_wallet` example that
   pairs a male name with `gender: 1` was misleading sample data. Our mapping is correct.

## Resubmission after decline

Confirmed by 9PSB: a declined Tier 2 upgrade **can be corrected and resubmitted**.

- The same `wallet_upgrade` endpoint is used for resubmission
- There is no cooldown period between a decline and a resubmission
- The full document bundle can be edited before resubmitting
- There is no limit on the number of resubmission attempts

The backend route (`POST /api/kyc/nin`) does not block resubmission when
`identityStatus` is `FAILED` - it only checks `kycTier < 1` (must be Tier 1) and
`kycTier >= 2` (already upgraded). A declined user remains at Tier 1 with
`identityStatus = FAILED`, so the guards pass and resubmission proceeds normally.

Both clients display the rejection reason (`kycRejectionReason`) in a banner when
the user enters the Tier 2 wizard after a decline, so they know what to correct.

## Where this stands

The contract is now **confirmed** rather than inferred: 9PSB have supplied the approval
and decline bodies, the acknowledgement they expect, the reversal payload, the `idType`
table and the image limit. Our handling matches all of it, and the two places it did not
— the hardcoded Tier 2 grant and the 21x-oversized image ceiling — are fixed and tested.

What remains unverified is only what a provider-side review can answer: that they do send
`Completed` for a real approval, and that a bundle of real photographs is accepted. Both
become observable on the first live upgrade, and both now fail loudly rather than
silently if they go wrong.
