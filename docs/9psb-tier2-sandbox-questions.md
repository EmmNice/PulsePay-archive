# 9PSB — Tier 2 verification: what they have answered, and what is still open

Six answers received from 9PSB. Recorded here with what each one changed in the
code, because three of them contradicted assumptions we had made.

## Answers received

### 1. "100,000 character limit or 500kb per file"

**Already correct, and the ambiguity is now narrower.** We enforce 100,000 base64
characters per image (`PSB_IMAGE_MAX_BASE64_CHARS`), which is ~73KB of actual image.

The two figures are best read as applying to different transports: 100,000
characters to the base64 fields of `wallet_upgrade` (JSON), and 500KB to the
multipart uploads (`wallet_upgrade_file_upload`,
`walletUpgrade-tier3-multipart`). We take the strict figure on both paths, which
cannot be rejected for size.

Worth knowing: this makes our per-image budget ~73KB, so the client compresses hard
and ID photos are not high quality. If a decline ever cites legibility, the multipart
limit is where the headroom is. Not changed speculatively — being stricter than the
provider cannot fail, being looser can.

### 2. "A webhook is triggered for both APPROVED and DECLINED events"

**Already handled.** `classifyUpgradeStatus` treats `APPROVED`, `COMPLETED` and
`COMPLETE` as approval, and `DECLINED`, `REJECTED` and `FAILED` as refusal. Both of
the event names they name are covered.

Still open: whether these fire on the **sandbox** (see below).

### 3. "Call the wallet upgrade status. Approval on prod takes between 24–48 hours. Retry count is 5 times."

**This one changed three things.** It is the most valuable answer of the six.

- *"Call the wallet upgrade status"* confirms polling `upgrade_status` is the intended
  mechanism, not a workaround. The reconciler is the right shape.
- *24–48 hours* — our stale-upgrade alert was set to **14 days**, chosen when the
  turnaround was unknown. That is seven times their SLA, and it made the alert nearly
  useless: a customer whose webhook was lost would have waited a fortnight, unable to
  retry and invisible to staff, before anyone was told. Now **72 hours** — their 48h
  ceiling plus a day of slack, so a weekend does not trigger it.
- *Retry count 5* — the poller's grace period was 10 minutes, which raced their retry
  sequence and spent billable calls learning something already in flight. Now 30
  minutes.
- Knowing the window is measured in **days** also means quarter-hourly polling was
  wrong: it asked about each pending customer 100–200 times before their review could
  plausibly have finished. Now **hourly**, a fourfold cut in provider calls with no
  practical loss, since this job exists to catch a lost webhook and an hour is well
  inside a two-day window.

### 4. "0 = Male, 1 = Female is the correct mapping"

**Already correct, and pinned by 11 tests.** Worth having in writing: this mapping had
been inverted in production once, and the `0` is falsy, which makes it the kind of
value a truthiness check silently drops.

### 5. "dates are in yyyy-MM-dd format"

**Already correct for the upgrade.** `toPsbIdDate` emits `yyyy-MM-dd` for
`idIssueDate` and `idExpiryDate`.

One thing to flag back to them: `toPsbDateOfBirth` sends **dd/MM/yyyy** to
`open_wallet`, because that is what §3 documents and wallet creation demonstrably
works. So we have two formats in play on two endpoints. Question 3 below.

### 6. "Wallet upgrade data can be edited even after a DECLINE"

**Already supported.** A `FAILED` identity status maps to the `rejected` milestone
state, and `rejected` is interactive in both clients — mobile
(`interactive = state === 'action' || state === 'rejected'`, captioned "Resubmit")
and web (`isClickable = status === "action" || status === "rejected"`). A declined
customer can edit and resubmit.

Only `PENDING` is deliberately non-interactive, to stop a second upgrade being fired
while a review is open.

## Still open

**1. What completes an upgrade on the SANDBOX?**
The 24–48h window is a production answer. On sandbox our upgrades report `Pending`
indefinitely, so the approval branch has never run against a real response. Is
`approvalStatus` — listed in the `wallet_upgrade` body of your Postman collection as
`"<string>"` with no example — the field that settles it? If so, what value?
Wired as `PSB_UPGRADE_APPROVAL_STATUS`, blocked in production, ready for the answer.

**2. Do `account_upgrade` webhooks fire on the sandbox?**
Answer 2 confirms both events exist. Confirming they fire in sandbox is the
difference between testing that path and only testing the poller.

**3. Which date format applies to which endpoint?**
We send `yyyy-MM-dd` to `wallet_upgrade` per answer 5, and `dd/MM/yyyy` to
`open_wallet` per §3. Is `dateOfBirth` on `open_wallet` also meant to be
`yyyy-MM-dd`? Wallet creation currently succeeds, so we have not changed it.

**4. Which field carries the outcome in `upgrade_status`?**
We read `data.message`. `data.status` reads `"Successful"` while an upgrade is still
pending, which we initially mistook for approval. Confirm `data.message` is right, and
whether `data.upgradeStatus` is ever populated.

**5. The complete set of `data.message` values.**
We accept the six spellings in answer 2 above. Any spelling we do not know silently
leaves a verified customer on Tier 1, so we would rather have the full list than infer
it.

## Seeing the truth for one customer

`GET /api/admin/diag/psb/upgrade-status/:userId` (super-admin) asks 9PSB now and
returns their envelope verbatim, the field we read, the field we ignore, our
classification, and what the reconciler will do. That is the artefact to attach when
their answer and their behaviour disagree.
