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

Two things follow, and both matter more than the missing test.

### 1. The approval branch's first real execution will be in production

It is verified against 9PSB's **documented and observed response shapes**, with only
the provider's answer to `upgrade_status` stubbed. What stays unverified is the
provider's own behaviour at approval time:

- the exact wording 9PSB uses on a real approval — we accept `Completed`, `Complete`
  and `Approved`, matched on the whole string. A status that merely *contains* one of
  those (`"Approved Successfully"`) does not match. `applyAccountUpgrade` then changes
  nothing, which is right for the individual record and bad for the business: every
  approved customer stays on Tier 1 with Tier 1 limits and no card, while their own
  screen reads "still reviewing", so nobody reports it.

  **This is now alerted rather than logged.** An unrecognised status records a
  `kyc_upgrade_status_unrecognised` security event at `high` severity — persisted to
  `security_events`, visible in the admin security feed, and emailed on the first
  occurrence, carrying the verbatim provider wording and the affected user id. The
  fix is then a one-line addition to the accepted list. Covered by
  `tier2-lifecycle.integration.test.ts`.

  Alerting needs `ADMIN_EMAIL` **and** a working email provider (`emailDeliverable()`);
  the `security_events` row is written either way.
- whether the §9b webhook fires on approval at all, and its real body shape
- the `idIssueDate` / `idExpiryDate` wire format, and the gender mapping — both
  accepted at submission, neither confirmed against a review

Each is a numbered item in the checklist below.

### 2. In the sandbox, nobody reaches Tier 2 through the provider path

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

1. **Does the §9b webhook actually fire on approval?** Check `webhook_logs` for an
   `account_upgrade` row. If nothing arrives, `upgrade_status` polling is the fallback
   and needs scheduling — nothing polls today.
2. **The verbatim approval wording.** Read `data.message` from `upgrade_status`, or the
   security alert if it was not recognised. Add it to the accepted list in
   `applyAccountUpgrade` if it differs. Do not broaden the match to a substring —
   `"Declined"` and `"Not Approved"` must keep failing closed.
3. **The real webhook body shape**, recorded verbatim next to the captured sandbox
   responses in `PsbInboundWebhook`, so the next change has ground truth.
4. **Confirm the customer actually moved**: `kycTier = 2`, `ninVerified = true`,
   `identityStatus = VERIFIED`, limits raised, card creation permitted.
5. **`idIssueDate` / `idExpiryDate` wire format.** The collection types these as
   `<dateTime>` with no example; we send `yyyy-MM-dd` via `toPsbIdDate`. Sandbox
   acceptance at submission is not proof it parses at review time. A rejection
   mentioning dates points at `toPsbIdDate` — one function, one place to change.
6. **Confirm the gender mapping with 9PSB** (`0 = Male, 1 = Female`). The collection's
   `open_wallet` example pairs a male name with `gender: 1`, contradicting us. It was
   left alone deliberately — it is sample data, and a previous fix already corrected
   this mapping once — but it is unconfirmed, and a wrong mapping is a KYC mismatch
   that presents as an unexplained decline.

Watch the first batch of real upgrades for `kyc_upgrade_status_unrecognised` in the
admin security feed. One such event means every approval since it started is stuck.

Until item 2 is answered by the provider, the Tier 2 integration is
**submission-proven and approval-simulated**: correct against every outcome 9PSB
documents, unverified against the one it has not yet sent us.
