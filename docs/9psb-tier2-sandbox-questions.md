# 9PSB — completing a Tier 2 upgrade in the sandbox

**Status:** questions ready to send. 9PSB have said Tier 2 can be verified
automatically in the sandbox; this records what we found looking for the mechanism,
and the exact questions that would settle it.

## Where we are

`POST /api/v1/wallet_upgrade` succeeds and returns an acknowledgement. `POST
/api/v1/upgrade_status` then reports:

```json
{ "status": "SUCCESS", "message": "Status request successful",
  "data": { "message": "Pending", "status": "Successful" } }
```

…and stays that way. Our system handles all three outcomes (Completed / Declined /
Pending) and is verified against each, but the sandbox has never produced a
terminal one, so the approval branch has never executed against a real response.

Note for whoever reads the envelope above: `data.status` says `"Successful"` while
`data.message` says `"Pending"`. `data.status` describes the *status request*, not
the upgrade. We read `data.message`. Confirming that is question 5.

## What we think the mechanism is

`approvalStatus`, in the `wallet_upgrade` request body.

It appears in 9PSB's own Postman collection (`WALLET AS A SERVICE - BUEZ Final` →
`WALLET` → `wallet Upgrade`) as `"approvalStatus": "<string>"`, with no enum, no
example and no description. We have never sent it, for that reason.

It is now wired as configuration — `PSB_UPGRADE_APPROVAL_STATUS` — so the moment
9PSB name a value we can set it and test with no code change. It is refused
outright when the server detects a production environment, because a field that
states the outcome of a KYC review must never be available against live customers.

## Questions

**1. Is `approvalStatus` the field that completes an upgrade in the sandbox?**
If so, what exact string should we send, and is it case-sensitive?

**2. If it is not that field, what does trigger completion in the sandbox?**
Specifically: is there an endpoint we should call, a value in an existing field, a
test BVN/NIN that auto-approves, or is it done from your side on request?

**3. Should `approvalStatus` ever be sent in production?**
We assume **no** — that live upgrades are approved by your review and this field is
a sandbox affordance only. Please confirm, because we have blocked it in production
on that assumption and would rather be told we are wrong now than discover it at
go-live.

**4. Which of the other undocumented fields matter for Tier 2?**
The collection lists these with `"<string>"` placeholders and no vocabulary. We
currently send `channelType: "WAAS"` and omit the rest. Are any of them required
for an upgrade to be *reviewable* rather than merely accepted?
`pep`, `customerSignature`, `utilityBill`, `nearestLandmark`, `placeOfBirth`,
`proofOfAddressVerification`.

**5. Confirm which field carries the upgrade outcome in `upgrade_status`.**
We read `data.message`, treating `data.status` as describing the request. Reading
`data.status` gives `"Successful"` for a pending upgrade, which we previously
mistook for approval. Is `data.message` correct, and is `data.upgradeStatus` ever
populated?

**6. What are the complete `data.message` values?**
We currently accept `Completed` / `Complete` / `Approved` as approval and
`Declined` / `Rejected` / `Failed` as refusal, and treat everything else as still
pending. If you use any other spelling, every upgraded customer silently stays on
Tier 1 — so we would rather have the full list than infer it.

**7. Will `account_upgrade` webhooks fire in the sandbox once an upgrade completes?**
Our webhook handles them. Confirming they fire in sandbox is the difference between
testing that path and only testing the poller.

**8. In production, what is the expected review turnaround?**
We alert internally when an upgrade has been pending 14 days. We would rather set
that threshold from your actual SLA.

## Why this matters more than a test gap

Until an upgrade completes end to end at least once, the approval path has been
verified only against responses we constructed ourselves. That path grants a
balance-cap increase and virtual-card eligibility. It is the last piece of Tier 2
we cannot demonstrate, and it is not something to first execute against a live
customer at go-live.

## Meanwhile — how to see the truth for one customer

`GET /api/admin/diag/psb/upgrade-status/:userId` (super-admin) asks 9PSB now and
returns their envelope verbatim, our reading of it, and what the reconciler will
do. That is the artefact to attach when their answer and their documentation
disagree.
