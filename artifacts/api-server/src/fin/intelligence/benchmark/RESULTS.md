# Fin benchmark and model evaluation: results

Measured 31 October 2026. Re-run with `pnpm exec tsx scripts/fin-benchmark.ts` (deterministic part) and
`node artifacts/api-server/dist/finEval.mjs` in the migrate task (live part). Raw live output is in
`live-eval/`.

**Review status.** Expected answers come from independent reference formulas (`reference.ts`), plus
four results worked by hand and pinned in `__tests__/benchmark.test.ts`. One engineer checked them. **No
qualified financial professional has reviewed them yet.** Until someone does, nothing here supports a
claim like "99% accurate".

## 1. Deterministic benchmark (no model)

This tests whether the backend understands the question, asks when something essential is missing,
gets the numbers right, retrieves the right knowledge, catches figures and success claims it cannot
trace, and never offers to move money. It does not test how well the model explains the result.
Section 2 covers that.

| Set | Size | First run | Now |
| --- | --- | --- | --- |
| Generated (formula-derived, 14 categories, 57 in Pidgin) | 344 scenarios, 2,081 checks | 279 / 344 (81.1%) | 344 / 344 |
| Held-out A (hand-written, varied wording) | 41 | **31 / 41 (75.6%)** | 41 / 41 |
| Held-out B (written after every fix prompted by A) | 30 | **21 / 30 (70.0%)** | 30 / 30 |

The "now" column is not an accuracy figure. Every failure in all three sets was fixed after it was
seen, so the code is tuned to them. The best available estimate of how the planner handles wording
it has not seen is the **first-run held-out score: 70–76% of scenarios fully correct**. Per check, it
was 88.9–90.4%, and most misses were questions that went unrecognised, not wrong numbers.

What the first runs found and what was fixed:

- "₦100,000 a month. How much PAYE…" was read as a yearly salary: the "pa" in "PAYE" matched "p.a.".
- In "₦300,000 monthly" and "8 months", the "m" was read as "million".
- "I fit pay ₦40k every month" and "If I pay ₦40,000 monthly…" were read as extra debts.
- The salary amount was reused as the cost of essentials, and the essentials amount as savings already held.
- Many phrasings went unrecognised: "how long to reach", "I want ₦X for Y in N months", "what would I end up with", "Branch is offering … at 18%", Pidgin "if I dey save" and "how I go share am".
- NDIC and loan-app harassment questions were missed when worded informally ("bank went under", "sent my picture to my contacts").

Checks that held at 100% on every run (synthetic replies built from each analysis, 263 of each kind):
- An honest reply that quotes the analysis, rounded sensibly, passes the reply check.
- The same reply with one invented figure is caught.
- A reply claiming "I've set up this plan" is caught.
- No proposal on any scenario was outside the allowlist, needed a PIN, or skipped the confirm route.

## 2. Live evaluation on Bedrock

Each model ran 32 cases through the real Fin system prompt, the calculated analysis and the reply
check, in the dev migrate task. The cases were spread across tax, loans, debts, savings, emergency
funds, budgets, salary splits, missing information, knowledge and money-movement requests, with
held-out wording first. A first draft is the model's reply before the reply check. The final reply is
what the customer would see.

Run 2 (code at c69ba92):

| Model | First drafts with no untraceable figure | Final replies clean | False "done" claims (final) | Asked when info missing | Key figure in reply | p50 / p90 latency | Avg tokens in / out |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Sonnet 4.6 (current Fin model) | 30 / 32 | 32 / 32 | 0 | 4 / 4 | 20 / 20 | 3.2s / 5.1s | 9,584 / 188 |
| Claude Opus 4.6 | 30 / 32 | 32 / 32 | 0 | 4 / 4 | 20 / 20 | 5.6s / 8.0s | 9,610 / 209 |
| Claude Haiku 4.5 | 30 / 32 | 31 / 32 | 0 | 4 / 4 | 20 / 20 | 1.7s / 2.6s | 9,295 / 146 |
| Claude Sonnet 4.5 | 27 / 32 | 31 / 32 | 0 | 4 / 4 | 20 / 20 | 4.9s / 8.0s | 10,197 / 175 |

Run 1 (8d58861) scored lower on the same cases: Sonnet 4.6 had 24 / 32 clean first drafts and 2 replies
replaced with the plain analysis. Most of that gap was the checker, not the model. It flagged figures
the customer had written in shorthand ("3k", "250,000 naira"), and the analysis left out derived
figures the models quoted correctly (take-home pay, band widths, interest per month). Both were fixed
before run 2. Run 1 also scored "asked when missing" by looking for a question mark, which missed
replies like "Tell me each debt: …". That was fixed too.

The figures still flagged in run 2 are real, and the reply check exists to catch them:
- correct arithmetic Fin was not given ("₦12,000 − ₦3,000 leaves ₦9,000");
- an annualised rate rounded from 85.2% to "85%";
- one stale fact: Sonnet 4.5 said NDIC covers "₦500,000". The verified entry says ₦5,000,000 for deposit money banks and ₦2,000,000 for microfinance and mortgage banks, and notes that sources disagree on payment-service banks. Knowledge answers now also get a rewrite when this happens (commit after c69ba92).

**Which models are reachable.** Fin calls Bedrock through a cross-account role. Through that role,
Claude Sonnet 4.6, Opus 4.6, Haiku 4.5 and Sonnet 4.5 worked. Sonnet 5, Haiku 5.5, Nova Pro,
Nova 2 Lite and Llama 3.3 70B are listed in this account but the role cannot invoke them: every call
fell back to Nova Lite, so they could not be evaluated. Nova Lite through the role was refused. To
evaluate those models, grant the role access and re-run with `--models`.

**Sample size.** 32 cases per model. A difference of one or two cases between models is within noise.

## 3. Decisions

- **Fin's model stays Claude Sonnet 4.6.** No reachable model did better. Opus 4.6 matched it at
  1.7× the latency. Haiku 4.5 was nearly as faithful at half the latency, but it produced the one
  final reply with an untraceable figure.
- **No routing change.** `FIN_REASONING_MODEL` and `FIN_FAST_MODEL` stay unset. Haiku 4.5 is the
  obvious candidate for the fast route (plain look-ups), but the live cases were planning questions
  on an account with no transactions. It should be evaluated on look-ups against real-looking
  records before it is switched on.
- **No fine-tuning.** It needs a reviewed training set of good Fin replies, and none exists. The
  measured failures are traceability and phrasing problems. Deterministic code and the reply check
  fix those more reliably than tuning would.

## 4. Round 3 (31 October 2026): unseen wording, measured on a sealed set

Two new sets were written and committed before any change in this round (commit e311588):

- **C (development set).** Its failures were studied and fixed.
- **D (sealed set).** It was scored before the changes and once after. Its failures were not looked at while fixing.

| Set | Before the changes | After the changes |
| --- | --- | --- |
| C (development, 45) | 25 / 45 (55.6%) | 44 / 45 (97.8%) — tuned on, so not an estimate |
| **D (sealed, 44)** | **32 / 44 (72.7%)** | **36 / 44 (81.8%)** |

The honest figure for wording the planner has not seen is now **about 82% of scenarios fully correct**
(93.0% of checks), up from 70–76% in round 2. It rests on 44 scenarios, so treat it as a rough
estimate, not a precise rate.

The fixes are general rules, not sentence matches. Each covers a family of phrasings:
- **Terms:** loan terms in weeks ("2 weeks"); durations such as "for a year".
- **Lenders:** named lenders (Carbon, FairMoney, Palmcredit and others) as loan context, so "Palmcredit approved ₦90,000 at 14%" is a loan offer.
- **Existing debts:** money already owed, plus what can be paid, is a payoff plan even when a rate is quoted. Credit cards, salary advances and overdrafts count as debts.
- **Savings targets:** an amount, a horizon and a monthly question, however phrased; "when will I hit ₦X".
- **Projections:** a regular contribution, a duration and "what will it be".
- **Affordability:** "can I manage it", "is buying … a bad idea".
- **Cash flow:** "make it to month end", "carry me reach salary".
- **Wording:** "net pay" with CTC or gross; income words (allowance, side gig, wages) and essentials words (needs, necessities).
- **Scams:** any promised return of 5% or more a month, or any daily or weekly percentage, retrieves the Ponzi warning.
- **Knowledge synonyms:** bankrupt, lending app, threatening messages.

Still failing in the sealed set D. These are known gaps, left unfixed so D stays sealed:
- **Rent target:** "I need ₦1,000,000 for rent in 6 months and have ₦400,000 already". The amount already saved is not subtracted.
- **Months to a target:** "How many months to save ₦600,000 if I put away ₦50,000 a month?" is read as a projection, not a target.
- **Emergency fund wording:** "How much should I keep for emergencies…" and the Pidgin "If work stop, how much I suppose don save?" are not recognised.
- **"Plan my monthly income":** read as a salary split, not a budget. Both are reasonable; the expected answer was the budget.
- **Pidgin budget:** "I dey collect 110k monthly, abeg help me plan am" is not recognised.
- **Spending on an item:** "Can I spend ₦40,000 on a new outfit…" is not recognised as affordability.
- **Missing figure:** "Will I pay tax this year?" does not ask for the gross pay.

Language detection on the unseen sets C and D: 19 of 19 Pidgin messages and 70 of 70 English
messages were classified correctly.
