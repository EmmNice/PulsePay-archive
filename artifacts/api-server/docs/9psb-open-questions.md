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

**16. If a §9b notification is lost, is there a supported way to reconcile?**

The webhook is now the only thing that can move a customer off Pending; we have no
scheduled `upgrade_status` sweep. If a delivery is permanently lost, that customer stays
Pending indefinitely. Two things would settle how we handle it:

- What is your **retry policy** for §9b specifically (count and intervals)?
- Is polling `upgrade_status` acceptable as a **reconciliation** sweep for accounts still
  Pending after some period, and if so at what frequency and rate limit?

**17. Is the 100,000-character base64 limit per image, or for the whole request?**

You wrote: *"if you are using Base64 to pass the image, the character length should not
exceed 100,000 characters."* We have implemented it as **per image**, which is the
literal reading, and both our apps now compress each document to fit.

If you meant 100,000 characters for the entire `wallet_upgrade` request, the real budget
is about 16,600 characters per image across the six image fields, and we need to
recompress much more aggressively. Please confirm which.

Related: is there a **minimum** resolution or file size you require for a document to be
reviewable? We would rather not compress below what your reviewers can read.

## Contract details we are currently inferring

**4. ~~The exact `idType` value for NIN.~~ ANSWERED — closed.**

9PSB supplied the §6a table: Mandatory, String, "should be 1, 2, 3 or 4", `1` National
ID (NIN) … `4` International Passport, NIN recommended. Matches what we send. No
change needed.

**5. Gender mapping — your collection contradicts itself.**

We send `0 = Male, 1 = Female`. The `open_wallet` example in your own Postman
collection pairs an apparently male name with `gender: 1`. Which is correct? A wrong
mapping is a KYC data mismatch that would surface as an unexplained decline.

**6. `idIssueDate` / `idExpiryDate` wire format.**

The collection types both as `<dateTime>` with no example value. What is the exact
expected format, with a literal example? We currently send `yyyy-MM-dd` (e.g.
`2019-04-15`), which the sandbox accepted at submission — but acceptance at submission
is not proof it parses correctly at review time.

Also please confirm `idExpiryDate` is genuinely optional when `idType` is NIN, as §6a
implies ("Mandatory, Optional for NIN").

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

**10. Typical Tier 2 review turnaround in production?** We want to tell customers "this
usually takes X" rather than leaving them on an open-ended Pending.

**11. ~~On a decline — is there a machine-readable reason code, or only free text?~~
PARTLY ANSWERED.**

Free text in `message`. We store it and show it to the customer. Still open: **can the
customer correct and resubmit**, is there a limit or cooldown, and do we resubmit via
`wallet_upgrade` again or a different endpoint? A declined customer is still a dead end in
our UI because we do not know whether a retry is permitted.

And can the customer correct and resubmit? If so, is there a limit or cooldown, and do
we resubmit via `wallet_upgrade` again or a different endpoint? Right now a declined
customer is a dead end in our UI because we do not know whether a retry is permitted.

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
