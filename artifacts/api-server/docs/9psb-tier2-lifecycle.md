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

## NOT proven

**9PSB has not approved the upgrade.** The real submitted upgrade
(account `11000901xx`) still reports `Pending` — checked repeatedly over ~30 minutes.
A review is a human or batch action on the provider's side and cannot be triggered
from here.

So the approval branch is verified against **9PSB's documented and observed response
shapes**, with only the provider's answer to `upgrade_status` stubbed. What remains
unverified is the provider's own behaviour at approval time:

- the exact wording 9PSB uses on a real approval — we accept `Completed`, `Complete`
  and `Approved`; if they send something else, `applyAccountUpgrade` logs
  "Unrecognised upgrade status" and changes nothing, which is the safe direction but
  would leave the customer on Tier 1
- whether the §9b webhook actually fires on approval, and its real body shape
- the ID-date wire format: the collection types `idIssueDate`/`idExpiryDate` as
  `<dateTime>` with no example. We send `yyyy-MM-dd` via `toPsbIdDate` — one place to
  change. The sandbox accepted it, but acceptance at submission is not proof it
  parses correctly at review time.
- the gender mapping (`0 = Male, 1 = Female`). The collection's `open_wallet` example
  pairs a male name with `gender: 1`, contradicting us. Sample data, and a previous
  fix already corrected this mapping once, so it was left alone. **Confirm with 9PSB.**

### To close it out

1. Ask 9PSB to approve the pending upgrade on `11000901xx` (or tell us how a sandbox
   review is completed).
2. Re-run `node -e` against `upgrade_status` until `data.message` changes, and record
   the exact wording.
3. Capture the real §9b webhook body when it fires.
4. If the wording is not one we accept, add it to `applyAccountUpgrade`.

Until step 2 returns something other than `Pending`, the Tier 2 integration is
**submission-proven and approval-simulated**, not end-to-end complete.
