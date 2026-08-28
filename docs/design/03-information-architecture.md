# PulsePay Information Architecture

Phase 3 of the production UI/UX transformation. Source of truth:
`artifacts/pulsepay-web/src/lib/navigation.ts`.

---

## 1. The problem

Phase 1 found **12 flat destinations**: four bottom tabs (Home, History,
Transfer, Cards) plus an eight-item "More" bottom sheet that dumped Airtime,
Data, Electricity, Cable TV, Pulse Vault, Subscriptions, Fund Wallet and Support
into one undifferentiated icon grid.

Every service was effectively top-level. Nothing communicated hierarchy, so the
customer had to *remember* where things lived instead of predicting it. Four
important areas had no home at all: Money, transaction details, Security and
Notifications.

## 2. The structure

Five primary destinations. Related services group behind them.

| Tab | Route | Owns |
|---|---|---|
| Home | `/dashboard` | Balance, primary actions, recent activity, alerts |
| Money | `/money` | Cash flow, spending, full transaction history |
| Pay | `/payments` | Every way to move or spend money |
| Cards | `/cards` | Virtual card management |
| More | `/more` | Identity, security, settings, support, legal |

**Pay** groups into *Move money* (send, add), *Bills and top-ups* (airtime,
data, electricity, cable), *Saving and scheduled* (Vault, subscriptions).

**More** groups into *Account*, *Security*, *Preferences*, *Help and legal*.

Deep pages map back to their owning tab through `activeTabFor()`, so the tab bar
always shows where the customer is even several levels in.

## 3. New destinations

| Route | What it does |
|---|---|
| `/money` | Money in / out / net and spending by category, from real transactions |
| `/payments` | Pay hub, with available balance in context |
| `/more` | Account hub, replacing the profile bottom sheet |
| `/security-center` | Security posture and active device sessions |
| `/notifications` | Full notifications experience, categorised |

The profile and "More" bottom sheets were replaced by real pages so they can be
deep-linked, navigated back out of, and read by a screen reader in document
order.

`/security` remains the **public marketing** page about how PulsePay protects
customers. The authenticated area is `/security-center`. These are deliberately
separate routes.

## 4. Nothing moved

Every pre-existing route still resolves at its original path. The five hubs are
additions layered over them, so bookmarks, push-notification deep links and
email links keep working. No redirects were needed.

Verified: all 22 nav destinations resolve to a registered route, and all page
title keys correspond to real routes. Zero dead links.

## 5. Honest surfaces

`/money`, `/security-center` and `/notifications` are built only from data the
backend actually returns. Specifically:

- **Money** derives every figure from `/api/transactions`. It excludes unsettled
  rows and internal wallet-to-card / wallet-to-Vault moves, and **discloses both
  exclusions on screen** so a customer can reconcile the totals against their
  own statement.
- **Security centre** shows sessions from `/api/sessions`, whether a transfer
  PIN is set, and the KYC tier. Biometrics, trusted-device pinning and
  per-device push approval are **absent rather than shown as inert toggles** — a
  security screen that displays a protection the customer does not have is worse
  than one that omits it.
- **Notifications** renders exactly what `/api/notifications` returns.
  Unrecognised types fall into Account rather than being dropped. Only types
  that can be routed confidently are clickable.

## 6. Supporting modules

**`lib/transactions.ts`** — canonical transaction taxonomy. The `transactions`
table is the unified feed (transfers, bills, cards, Vault, fees all land in it
via `debitWallet` / `creditWallet`), but `type` accumulated inconsistent values
over time, so every screen re-derived direction and labels itself. The keys in
this module are the values the backend actually writes, collected from the real
call sites. It also provides `summariseMoney`, `spendByCategory` and
`groupByDay`, which Phases 5–9 consume.

**`lib/navigation.ts`** — tabs, groups, page titles and tab ownership in one
place so they cannot drift apart.

## 7. Defects fixed

### Internal transfers were double-counted (money correctness)

An internal PulsePay-to-PulsePay transfer is written as a double entry, but
**both** rows carried `fromWalletId = sender` **and** `toWalletId = recipient`.
`getTransactions` filtered on `from = w OR to = w`, so both rows were returned to
both parties:

- the sender saw a phantom "Transfer received" credit for money they had just sent
- the recipient saw a phantom debit
- money-in and money-out both counted the transfer, netting cash flow to zero
- each party saw the other party's running-balance snapshot

Fixed in `storage.walletStatementScope()`, which routes each leg to the wallet
that owns it. The predicate is expressed in terms of `type` rather than
`direction` so it is also correct for rows written before `direction` was
populated — no backfill required. Every other transaction sets only one of
from/to, so this is a no-op for them.

Verified with a PGlite integration test covering both parties, an unrelated
wallet, the aggregate totals and the pagination path, plus a **negative control**
asserting the old predicate really did leak the phantom row.

### `GET /api/sessions` leaked session tokens

The endpoint returned the full `active_sessions` row, including `sessionToken`,
which is the Express session id — a live, replayable credential for every one of
the customer's devices. A single XSS would have escalated to account takeover
across all of them.

Now returns an explicit safe column list and resolves `isCurrent` server-side.
Revocation was already by row id, so the client never needed the token.

### Notifications were marked read on open

Opening the notifications panel marked *every* notification read immediately,
destroying the unread signal before it could be used. The new page marks a
notification read when the customer acts on it, or when they explicitly choose
"Mark all as read".

## 8. Ratchet

`Layout.tsx` went from **58 design-system violations to 0**.

| Rule | Phase 2 | Phase 3 |
|---|---|---|
| Hardcoded palette colours | 1659 | 1607 |
| Decorative gradients | 42 | 39 |
| Glassmorphism | 23 | 20 |
| Total | 1763 | 1705 |

Checks run: `pnpm run typecheck` (10 projects, 0 errors), web and api production
builds, `design-lint`, dead-link verification, and confirmation that the new UI
strings and all five tab labels are present in the shipped JS bundle.

## 9. Follow-up

The internal-transfer regression test currently has no home: `vitest` is a
devDependency of `api-server` and two unit tests exist under
`src/payment/__tests__/`, but there is no `test` script and no CI wiring, and the
test needs a live Postgres (PGlite over TCP). Wiring a DB-integration test target
is worth doing as its own task.
