# One account number, one customer — enforced by PostgreSQL

Follow-on to `2026-08-28-provider-isolation-audit.md`. That change explained *why* two
customers were shown account `9098115792` and stopped the application from serving or
attributing it. This one makes the invariant a property of the **database**, and gives
money that cannot be attributed somewhere to go.

## Why the previous fix was not sufficient

Everything in the isolation audit was an application-level control: provider-scoped
reads, `resolveAccountOwner` refusing ambiguous numbers, provisioning refusing legacy
rows. All correct, and all bypassable — a new code path, a script, a manual insert, or a
race between two concurrent provisionings would put a duplicate row in the table and no
check would have run.

It also shipped the unique index inside a migration that was allowed to **warn and
continue** when duplicates blocked its creation. On any database that actually had the
defect, the constraint therefore never came into existence. A constraint that "usually
gets created" is not an enforcement layer.

## What now enforces it

| Layer | Object | Refuses |
|---|---|---|
| Database | `virtual_accounts_active_account_number_idx` | a second **active** row on one NUBAN |
| Database | `virtual_accounts_active_user_idx` | a second **active** account for one customer |
| Database | `uniq_transactions_credit_marker` (pre-existing) | crediting one provider reference twice |
| Database | `inbound_credit_quarantine_provider_ref_idx` | a second quarantine row for one stuck credit |

Both `virtual_accounts` indexes are **partial on `is_active`**. A total constraint would
be the wrong rule: a retired row is a financial record — it is what a customer was shown
and where money may have been sent — so it must be allowed to duplicate a number that has
since been reissued. Nothing is ever deleted.

The second index exists because the first cannot catch the mirror-image defect. Every
provisioning retry, the adopt-by-BVN path and the admin repair tool legitimately carry a
*different* number, so without it one customer accumulates live rows and which one they
are shown depends on the query plan.

## The migration stages itself

`migrate_account_uniqueness.ts`, run at boot after the provider migration:

1. **Audit** every active duplicate, by NUBAN and by customer, before touching anything.
2. **Resolve** only what is provably safe — rows where `provider <> 'psb'`, and only ones
   blocking a constraint. Retiring those changes no behaviour: they are already excluded
   from every read path and never used to attribute money. They are deactivated, never
   deleted.
3. **Enforce** — create both indexes.
4. **Verify** by asking `pg_indexes`, and raise `account_uniqueness_unenforced`
   (**critical**, emails the administrator) if either is still absent.

Two rules it will not break:

- It **never** resolves a conflict between two current-provider rows. Money has probably
  already moved against that number and a migration cannot know who should keep it.
- It **never** aborts the boot. The application guards hold money rather than misdirecting
  it, so refusing to start would cost availability without buying safety. The critical
  alert and a non-zero `accounts:verify-uniqueness` are the loud parts.

Where two legacy rows share a number, **both** are retired. A collection account shared
by design is not addressable to one person, so leaving either live would leave a number
nobody can be said to own.

## Provisioning on a collision

`storage.createVirtualAccount` now inserts inside a transaction and classifies the
refusal by SQLSTATE `23505` plus the index name (`virtualAccountIntegrity.ts`). There is
deliberately **no** `SELECT … WHERE account_number = …` before the insert: a
read-then-write cannot be safe, and having one would suggest the check was doing the work.

| Constraint broken | Meaning | Action |
|---|---|---|
| active account number | the provider issued a NUBAN already live here | refuse, alert **critical**, create nothing |
| active user | a concurrent attempt for the same person won | return **their** account |
| account reference | same race, other index | return **their** account |
| unrecognised | cannot be placed | treat as the dangerous case |

On a collision, four things must not happen, and each is tested individually because each
is a plausible "fix" that would give one customer a claim on another's money: attach the
number to the second customer, overwrite the first row, deactivate the first row to make
room, or substitute a different number. The customer is left without an account — which
support can repair — rather than with somebody else's.

`virtual_account_number_collision` is **critical**. `recordProviderFailure` is also called
so it appears on the provider-health board; its scrubber strips digit runs of 11+, so the
NUBAN is readable only in the security event. That split is intentional.

## Unattributable money is held, not dropped

Before: an inbound credit whose NUBAN matched no active account, or matched several, was
marked `failed` with the reason `unattributable` and the handler returned. The amount had
been confirmed by the provider, so it had genuinely left the sender's account — and then
existed nowhere on this platform. No list, no alert, nothing to answer "where is my
deposit?" with.

Now it goes to `inbound_credit_quarantine`: confirmed amount, destination number, sender
details, and the specific reason (`no_active_account`, `ambiguous_account`,
`no_beneficiary` — `describeAccountOwner` supplies the distinction). One row per stuck
credit, for ever, including after resolution, so a redelivery arriving after an operator
has credited the money cannot open a second row for somebody to pay twice.

`inbound_credit_quarantined` is **critical**, raised on the **first** quarantine only.
Marking a webhook failed releases its idempotency ref on purpose so provider retries stay
a recovery path, which means the same stuck credit arrives repeatedly; paging every time
would train whoever is on call to ignore it.

Operator surface: `GET /api/admin/credit-quarantine` (admin, read-only, returns the
outstanding total in integer kobo) and `POST /api/admin/credit-quarantine/:id/resolve`
(super-admin; requires a ≥10-character note, and `creditedUserId` when the status is
`resolved`). **Resolving moves no money.** `creditWallet` remains the only path into a
wallet; a second credit path is how money gets paid twice.

## Three webhook idempotency holes closed

1. **The mutex catch had no condition.** A database that was merely unreachable read as
   "already processed" — the event was acked, the provider stopped retrying, the deposit
   was lost; or `reclaimAbandonedMutex` "succeeded" and processing continued with **no
   mutex held**, the one condition under which two concurrent deliveries can both credit.
   Now only `23505` means "taken"; anything else answers **500** so the provider retries.
2. **A credited deposit could retry for ever.** Losing the race to the credit-marker index
   threw, was recorded as a generic exception, and released the ref — so the provider
   retried into the same race indefinitely. `isDuplicateCreditMarker` now settles it as
   `processed`.
3. **`webhook_replay_attempt` was never raised.** Now recorded on a genuine redelivery, at
   severity **low** rather than its `high` default: at high it would email on every
   provider retry and teach the reader to filter those emails.

## Verifying it

```
pnpm --filter @workspace/api-server run accounts:verify-uniqueness   # exits 1 on any problem
pnpm --filter @workspace/api-server run accounts:audit               # lists conflicting rows
pnpm --filter @workspace/api-server run verify:migrations            # needs a scratch DB
```

`accounts:verify-uniqueness` is read-only and safe against production. It checks the index
**definitions**, not just their names — a non-unique index of the same name would pass a
presence test while enforcing nothing — and exits 1 when it cannot reach the database,
because "I could not check" is not "it is fine".

Regression tests: `account-number-uniqueness.test.ts` (12 named cases, including a real
concurrency race where both inserts are in flight together) and
`inbound-credit-quarantine.test.ts` (8 cases driving the actual webhook handler). Both run
against a real PostgreSQL (PGlite) and several deliberately `INSERT` straight into the
table, bypassing the application, because that is the only way to prove the database is
the thing refusing.

## Still open

- **9PSB has not confirmed** whether `open_wallet` returns a dedicated NUBAN per customer
  or can return a shared collection account. See `docs/9psb-open-questions.md`.
- **Nothing has run against production data.** The migration has been exercised against a
  test database seeded with duplicates, not a real one.
- **Two live 9PSB rows on one number** cannot be auto-resolved and will leave the
  constraint absent until a human adjudicates. Watch for
  `account_uniqueness_unenforced` after the first deploy.
