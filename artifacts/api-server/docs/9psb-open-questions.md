# Open questions for 9PSB

Grouped by consequence. Questions 1–3 can each cause a production incident on day one
and are answerable now, before go-live.

## Blocking — these decide whether Tier 2 works in production at all

**1. What exact string does a Tier 2 approval return, and a decline?**

We match `data.message` from `upgrade_status` against an exact list. We have observed
`"Pending"` in the sandbox; your integration guide mentions `Completed` and
`Declined`; the v3 PDF used `APPROVED`. We currently accept `Completed`, `Complete`,
`Approved` for success and `Declined`, `Rejected`, `Failed` for failure.

Please confirm the **complete list of values** `data.message` can hold for a Tier 2
upgrade. If an approval reads anything else — `"Approved Successfully"`, for example —
our system will safely change nothing, which means every approved customer stays on
Tier 1 with Tier 1 limits and no card, having passed verification. We would rather
have the list than discover it from a customer complaint.

**2. Does the §9b webhook fire when a Tier 2 upgrade is approved or declined?**

Please confirm yes/no, and send the **exact JSON body** for both outcomes. We have
never seen one, because the sandbox does not review upgrades.

**3. If it does not fire for upgrades, how should we detect approval?**

Is polling `upgrade_status` the supported approach? If so, what frequency is
acceptable and is there a rate limit? We currently have no scheduled polling — we rely
entirely on the webhook — so if the webhook is not guaranteed for upgrades, we need to
build polling before go-live.

## Contract details we are currently inferring

**4. The exact `idType` value for NIN.**

Your answer referred to an attached screenshot, which did not reach us. Please send the
literal value as text. We currently send `"1"`, based on §6a:
`1` National ID (NIN), `2` Driver's Licence, `3` Voter's Card, `4` International
Passport. Please confirm that mapping too.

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

**11. On a decline — is there a machine-readable reason code, or only free text?**

And can the customer correct and resubmit? If so, is there a limit or cooldown, and do
we resubmit via `wallet_upgrade` again or a different endpoint? Right now a declined
customer is a dead end in our UI because we do not know whether a retry is permitted.

**12. What happens if `wallet_upgrade` is submitted twice for the same wallet while one
upgrade is still pending?** Error, replace the previous request, or two queued reviews?
We prevent it in our own UI, but we would like to know the provider behaviour rather
than assume.

**13. Webhook retry policy.** How many retries, at what intervals, and what exact
response status and body do you require to treat a delivery as successful? We
acknowledge with HTTP 200 immediately and process asynchronously.

## Roadmap

**14. Corporate / business account onboarding.** You mentioned you would contact us
about registration. Could we get the requirements and flow now, so the customer-facing
screens can be built in parallel rather than after the call?

**15. Tier 3.** What does `proofOfAddressVerification` require, and will Tier 3 be
available to us at go-live?
