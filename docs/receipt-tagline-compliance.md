# Receipt tagline — the regulatory claim in it

**Added:** 2026-09-10, at the owner's request.
**Status:** printed as requested. One item needs a compliance confirmation before launch.

The line every PulsePay receipt now closes with:

> Instant payments. Borderless commerce. Uncompromising security. PulsePay makes everyday banking
> fast, effortless, and dependable. Powered by a licensed financial institution. NDIC insured.

Defined once, in `pulsepay-mobile/lib/receipt.ts` as `RECEIPT_TAGLINE`, and used by both receipt
surfaces (`FullReceipt.tsx` and the shareable HTML/PDF receipt).

---

## The two claims, separated

**"Powered by a licensed financial institution" — accurate.** Customer funds are held with 9PSB, a
licensed Payment Service Bank, and PulsePay operates on their rails rather than holding a licence of
its own. The wording is careful in the right way: it says *powered by*, not *is*.

**"NDIC insured" — needs confirmation.** This is a regulated deposit-protection claim, and a receipt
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

Changing it is a one-line edit to `RECEIPT_TAGLINE`, and both receipt surfaces follow — which is the
reason it is a single named constant rather than two hand-typed strings.

## Deliberately not carrying this line

- **The PDF statement footer** (`api-server/src/statements.ts`) — a statement is not a receipt, and
  that footer is one pdfkit line drawn with `lineBreak: false` inside a measured width. Its own
  comment records that overflowing it makes pdfkit silently add a page.
- **The shared email footer** (`api-server/src/email.ts`) — `emailWrapper` renders it for *every*
  email, including card-declined and suspicious-activity alerts. "Instant payments. Borderless
  commerce." under a fraud warning is the wrong voice in the one place tone carries weight.

Extending it to the emailed receipts specifically is reasonable and needs a receipt-only footer slot
in `emailWrapper`, not a change to the shared footer.
