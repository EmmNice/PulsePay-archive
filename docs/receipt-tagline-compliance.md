# Receipt footer — the claims in it

**Added:** 2026-09-10, at the owner's request.
**Revised:** 2026-09-22 — "NDIC insured" removed, then the whole line rewritten as a platform
statement. **The open compliance item below is now closed by deletion.**

The line every PulsePay receipt closes with today:

> **PulsePay • Digital Payment Layer**
> We build smart payment interfaces and transaction infrastructure to make everyday money transfers
> instant, seamless, and reliable. Powered by licensed banking partners.

Defined once per client — `RECEIPT_PLATFORM_LINE` / `RECEIPT_PLATFORM_NOTE` in
`pulsepay-mobile/lib/receipt.ts` and in `pulsepay-web/src/lib/brand.ts` — and used by every receipt
surface: the on-screen document, the shared image, and both exported PDFs.

---

## What it used to say, and why each change was a narrowing

> Instant payments. Borderless commerce. Uncompromising security. PulsePay makes everyday banking
> fast, effortless, and dependable. Powered by a licensed financial institution. NDIC insured.

**"NDIC insured" — removed 2026-09-22.** Deposit insurance attaches to the licensed institution, not
to PulsePay, and a receipt is precisely the document where a customer relies on such a line. It was
the one claim on the page they could not verify for themselves. The analysis that was open against it
is preserved below, because it remains the right analysis if anybody proposes re-adding it.

**"everyday banking" — removed 2026-09-22.** The last overstatement in the line, and subtler than the
first: PulsePay builds the payment layer and a licensed partner holds the money, so describing
ourselves as making the customer's *banking* fast invites a reader to assume a bank's protections
attach to us. The replacement says what we actually build and attributes the regulated part.

**Still true of the new wording:** no scheme is named, so there is no deposit-protection claim to
correct later; and no provider is named, which `no-vendor-names-in-ui.test.ts` requires of rendered
copy regardless. Both absences are asserted in `pulsepay-mobile/lib/__tests__/receipt.test.ts`.

**On "seamless".** Supplied in the requested copy and kept. It does not reverse the decision recorded
in `pulsepay-web/src/lib/brand.ts` to drop "Seamless Life." as the brand *tagline*: that is the three
words under the wordmark, and they are untouched. This is body copy about what a transfer feels like.
The distinction is recorded in both places so neither gets "corrected" to match the other.

---

## The NDIC analysis, retained

Kept because it is the argument against re-adding the claim, not a record of a resolved ticket.

**"NDIC insured" would need confirmation.** This is a regulated deposit-protection claim, and a receipt
is precisely the document where a customer would rely on it. Two things should be confirmed with
9PSB in writing and recorded here:

1. **That customer balances held in the 9PSB PSB deposit account fall within NDIC cover.** Deposit
   insurance attaches to deposits at insured institutions; whether a pooled or per-customer
   arrangement passes through to the end customer is a question about the account structure, not
   about PulsePay's code.
2. **The cover limit, and whether it applies per customer or per account.** If cover is capped, a
   flat "NDIC insured" on a receipt may overstate protection for a customer holding more than the
   cap.

## Why this is written down rather than argued about

This codebase spent the week of 2026-09-08 removing statements that were confidently wrong about
money: a fee row that read **"Free"** while ₦50 was charged, a card funding email that announced a
naira top-up in dollars, a client that enforced a ₦10 transfer floor while the server enforced ₦100.
Every one of them was a true-looking sentence that a customer acted on.

A footer that overstates deposit protection is the same class of defect with a larger consequence,
and it is the one claim on the receipt that a customer cannot verify for themselves. So it is
recorded as an open compliance item rather than treated as settled — not blocked, because the claim
is the owner's to make and 9PSB's licence is real, but not assumed either.

## If the answer comes back narrower

If NDIC cover turns out to be capped, conditional, or not to pass through to end customers, the
honest wordings are all short and none of them cost anything:

- "Funds held with a licensed Payment Service Bank."
- "Powered by a licensed financial institution. Deposits insured up to ₦X by the NDIC."
- Drop the sentence and keep the first three clauses, which make no regulatory claim at all.

Changing it is a one-line edit to `RECEIPT_PLATFORM_NOTE`, and every receipt surface follows — which
is the reason it is a named constant rather than a literal inside each template.

## Deliberately not carrying this line

- **The PDF statement footer** (`api-server/src/statements.ts`) — a statement is not a receipt, and
  that footer is one pdfkit line drawn with `lineBreak: false` inside a measured width. Its own
  comment records that overflowing it makes pdfkit silently add a page.
- **The shared email footer** (`api-server/src/email.ts`) — `emailWrapper` renders it for *every*
  email, including card-declined and suspicious-activity alerts. A positioning statement under a
  fraud warning is the wrong voice in the one place tone carries weight.

Extending it to the emailed receipts specifically is reasonable and needs a receipt-only footer slot
in `emailWrapper`, not a change to the shared footer.
