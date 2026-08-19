# Open questions for 9PSB

Grouped by consequence. Answered items are struck through and kept, so it stays clear
what has been settled and what has not.

## Blocking

**1. ~~What exact string does a Tier 2 approval return, and a decline?~~ ANSWERED.**

`"Completed"` and `"Declined"`, with the full §9b bodies supplied. Both already in our
accepted lists. Their approval message also states the granted tier in prose
(`"Account upgraded to tierX"`), which we now parse — that fixed a real defect, since the
grant had been hardcoded to Tier 2 and would have capped an approved Tier 3.

**2. ~~Does the §9b webhook fire when a Tier 2 upgrade is approved or declined?~~
ANSWERED.**

Yes, for both. No polling required.

**3. ~~If it does not fire for upgrades, how should we detect approval?~~ MOOT** — it
fires. One residual question, below.

**16. ~~If a §9b notification is lost, is there a supported way to reconcile?~~
PARTLY ANSWERED.**

Webhook retry count is **5**. The interval schedule is not specified. This is enough
to cover transient delivery failures, so the "permanently lost" scenario documented
below is less likely than originally feared.

The webhook is now the only thing that can move a customer off Pending; we have no
scheduled `upgrade_status` sweep. If all 5 retries are exhausted and the delivery is
permanently lost, that customer stays Pending indefinitely. Still open:

- Is polling `upgrade_status` acceptable as a **reconciliation** sweep for accounts still
  Pending after some period, and if so at what frequency and rate limit?

**17. ~~Is the 100,000-character base64 limit per image, or for the whole request?~~
CLARIFIED.**

9PSB confirmed: **500KB per file OR 100,000 base64 characters, whichever is smaller.**
We are at 100,000 base64 chars which equates to approximately 75KB of decoded image
data, well under the 500KB file-size limit. So the effective ceiling remains 100,000
base64 characters per image as currently implemented.

Related: is there a **minimum** resolution or file size you require for a document to be
reviewable? We would rather not compress below what your reviewers can read.

## Contract details we are currently inferring

**4. ~~The exact `idType` value for NIN.~~ ANSWERED — closed.**

9PSB supplied the §6a table: Mandatory, String, "should be 1, 2, 3 or 4", `1` National
ID (NIN) … `4` International Passport, NIN recommended. Matches what we send. No
change needed.

**5. ~~Gender mapping — your collection contradicts itself.~~ ANSWERED/CLOSED.**

Confirmed: `0 = Male, 1 = Female`. The `open_wallet` example in the Postman
collection that pairs a male name with `gender: 1` was misleading sample data.
Our mapping is correct as-is. No change needed.

**6. ~~`idIssueDate` / `idExpiryDate` wire format.~~ ANSWERED/CLOSED.**

Confirmed: `yyyy-MM-dd` (e.g. `2019-04-15`) is correct. Also confirmed that
`idExpiryDate` is genuinely optional when `idType` is NIN, as §6a states
("Mandatory, Optional for NIN"). No change needed.

**7. Is `/waas` the correct root for every endpoint?**

In the collection, `wallet_upgrade_file_upload`, the Tier 3 multipart upgrade, and
`corporates/submit`, `corporates/update`, `corporates/status` are missing the `/waas`
prefix that every other endpoint has. We add it and the requests work. Please confirm
that is right, so we are not relying on an accident.

## Operational

**8. Response code 02 — "Fee debit failed, please try again".**

Request payload supplied separately. Two things we need: is `02` a fee/funding
condition or a payload rejection? And how should the sandbox be funded or configured so
identity verification can be exercised without it? We currently treat `02` as a
retryable transient — if it is actually a funding condition, retrying will never
succeed and we need to change that.

**9. What is the identity-verification fee per lookup, and which balance is it debited
from?** We need this for reconciliation and to make sure the account backing it cannot
run dry silently.

**10. ~~Typical Tier 2 review turnaround in production?~~ ANSWERED.**

24-48 hours is the typical approval window on production. We show "usually completes
within 24-48 hours" in the pending UI.

**11. ~~On a decline — is there a machine-readable reason code, or only free text?~~
ANSWERED/CLOSED.**

Free text in `message`. We store it and show it to the customer.

**Resubmission after decline:** YES. The `wallet_upgrade` data can be edited and
resubmitted even after a DECLINE. There is no cooldown period. Resubmission uses the
same `wallet_upgrade` endpoint. Our UI now allows tapping the rejected milestone to
re-enter the Tier2Wizard and resubmit corrected documents.

**12. What happens if `wallet_upgrade` is submitted twice for the same wallet while one
upgrade is still pending?** Error, replace the previous request, or two queued reviews?
We prevent it in our own UI, but we would like to know the provider behaviour rather
than assume.

**13. ~~Webhook acknowledgement shape.~~ ANSWERED.**

`{"success":true,"status":"success","code":"00","message":"Acknowledged"}` — byte for
byte what we already return, including the lowercase `status`. We acknowledge with HTTP
200 immediately and process asynchronously.

The **retry count and intervals** part of this is still open and now matters more, so it
has moved to question 16.

## Roadmap

**14. Corporate / business account onboarding.** You mentioned you would contact us
about registration. Could we get the requirements and flow now, so the customer-facing
screens can be built in parallel rather than after the call?

**15. Tier 3.** What does `proofOfAddressVerification` require, and will Tier 3 be
available to us at go-live?
