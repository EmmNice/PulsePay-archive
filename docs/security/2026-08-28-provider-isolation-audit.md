# Provider-isolation audit — legacy Monnify/Wema removal

**Date:** 2026-08-28
**Severity:** critical — financial-data isolation
**Trigger:** a customer migrated to 9PSB was shown a Wema Bank account number from the
retired Monnify integration, and **two different customers were shown the same number**.

## Current authoritative payment architecture

| Capability | Provider | Where it is decided |
|---|---|---|
| Virtual / customer bank accounts | **9PSB** | `PaymentService.createVirtualAccount` → `getProvider("psb")`; account rows carry `virtual_accounts.provider = 'psb'` |
| Inbound bank credit (funding a NUBAN) | **9PSB** | `webhooks/registry.ts` → `PsbInboundWebhook` |
| Payment / card funding | **Flutterwave** | `PaymentService.initializeCardPayment` / `verifyCardPayment` |
| Bills (airtime, data, electricity, cable) | **9PSB VAS**, Flutterwave fallback | `ProviderCapabilities` `bills` capability |
| Disbursement / outbound transfers | **9PSB** | `PaymentService.disburseFunds`, `psb-transfers.ts` |
| Virtual cards | **the issuer** | `PaymentService` card methods, `cards/provider-routing.ts` |

Monnify/Wema is **not** an active provider or fallback for any capability.

---

## Root cause

`virtual_accounts` had **no provider column**. Provider identity was inferred by
regexing `bank_name`:

```ts
/9\s*psb|9\s*payment\s*service/i.test(account.bankName ?? "")
```

That is a *display* field standing in for an *identity* field, and it failed three ways:

1. it is provider-supplied and environment-decorated (`"Wema Bank (Dev)"`);
2. several provisioning paths defaulted it to `?? "9PSB"`, which would stamp the approved
   provider's name onto a record the approved provider never opened — and the row would
   then pass the check forever;
3. it fails **open** for any provider name nobody thought to list.

Compounding it: `account_number` had **no unique constraint** (only `account_reference`
did), and Monnify issued **collection accounts** — one number shared across many
customers, the payer identified by a transaction reference. A leftover row is therefore
not merely stale, it is *not addressable to one person at all*.

---

## What was fixed

### Data model — provider is now explicit
- `virtual_accounts.provider text NOT NULL DEFAULT 'legacy'`. The default is `'legacy'`,
  not `'psb'`: an insert that forgets to state its provider produces a row that will not
  be served. Fails closed.
- `VIRTUAL_ACCOUNT_PROVIDER_PSB` / `_LEGACY` exported from the schema so the string is
  written in one place.
- Partial unique index `virtual_accounts_active_account_number_idx` on `(account_number)
  WHERE is_active` — two live customers can no longer share a NUBAN. Partial so retired
  rows may keep a number that has since been reissued.
- `migrate_virtual_account_provider.ts` backfills using an **allowlist**, most reliable
  evidence first: `contract_code` present (Monnify-only concept) → legacy;
  multi-element `all_accounts` (Monnify collection-account shape) → legacy; bank name or
  code positively identifying 9PSB → psb; **everything else → legacy**.
  Runs before `drizzle-kit push` so push cannot fill the column with the default and
  make every real account vanish.

### Reads — scoped at the source
- `storage.getVirtualAccount` now filters `is_active` **and** `provider`. Around a dozen
  call sites read it and only one had a provider check of its own; scoping it here means
  call sites added later cannot bypass it.
- `storage.resolveAccountOwner` (attribution) filters the same way and returns `null` on
  ambiguity.
- `storage.getVirtualAccountByNumber` deliberately does **not** filter — it answers "is
  this number one of ours?" for the external-transfer guard, which must fail *closed*.
  The two questions fail in opposite directions and are now separate methods.
- `statements.ts` scopes its account query, so an official PDF can no longer be headed
  with a retired provider's bank and account number.

### Fallbacks removed
- **`handleInboundWebhook.ts`** — removed a fallback matching an inbound account number
  against `users.wallet_account_reference` (the renamed `monnify_account_reference`). A
  provider reference compared against a NUBAN, on a non-unique column, read as
  `const [u] = …`. It undid the ambiguity guard directly above it and could credit real
  money to the wrong wallet. **No replacement** — unattributable credits go to manual
  reconciliation.
- **`userIdForAccount`** (same file) — second unguarded first-row read, used to name the
  customer on a security-event record. Now routed through `resolveAccountOwner`.
- **`POST /api/virtual-account/create`** — returned a legacy row verbatim and therefore
  permanently prevented the customer from opening a real 9PSB wallet. Now falls through
  to provisioning.
- **`POST /api/admin/users/:id/virtual-account/repair`** — same early return, so the
  repair tool refused precisely the rows it exists for.
- **`provisionPsbWallet`** — treated any existing row as provisioned *and* relabelled it
  `bankName ?? "9PSB"` on the way out.
- **`buildOnboardingStatus`** — `provisioned` was `!!user.walletAccountReference`, the
  retired provider's column renamed, so every customer of that era reported "you have an
  account" while holding a dead one and was never offered a real one.

### Clients
- **Mobile query cache was never cleared on sign-out** — a confirmed cross-customer
  leak. The `QueryClient` was constructed inline in `app/_layout.tsx`, unreachable from
  the auth layer. Moved to `lib/queryClient.ts`; `clearQueryCacheForAuthChange()` now
  runs on logout **and** on both sign-in paths, and cancels in-flight queries so a
  request started before logout cannot refill the cache.
- **`add-money.tsx`** declared a second query on the `['virtual-account']` key with a
  different fetcher, and its `catch` silently issued `POST /api/virtual-account/create` —
  so opening a screen could open a bank account. Now uses the shared hook.
- **`FundWallet.tsx` / `AddFunds.tsx`** no longer parse and render the `allAccounts` JSON
  blob, which was the last client surface where a legacy row reached a customer.
  `AddFunds` also invented `bankCode: "primary"`.
- **`Account.tsx`** removed `(user as any).accountNumber` — a field the API never sends.
- **`mobile/lib/types.ts`** removed the phantom `Wallet.accountNumber` /
  `Wallet.virtualAccount` declarations that let the wrong read typecheck.
- Dead lazy import of the unrouted `AddFunds` page removed from `CustomerApp.tsx`.

**Verified:** the shipped Android Hermes bundle contains no occurrence of `Wema`,
`wema`, `Monnify`, `monnify`, or the affected account number.

---

## Environment and secrets

No `MONNIFY_*`, `WEMA_*` or `PAYSTACK_*` variable is read anywhere in the codebase.
No secret values were read or reproduced during this audit.

`KNOWN_PROVIDERS` in `ProviderCapabilities.ts` is a closed set — `psb`, `the issuer`,
`flutterwave`, `mock` — and unknown names are dropped with a warning, so a legacy
provider cannot be configured back in. `PaymentProviderFactory` registers only those
three real adapters; no legacy adapter file exists.

---

## Classification of every remaining reference

### MUST KEEP — required, executable

| Location | Why |
|---|---|
| `migrate_provider_rename.ts:37-40` | The **only** executable legacy identifiers left. Renames `monnify_transaction_reference`, `monnify_reference`, `monnify_status`, `monnify_account_reference` to provider-neutral names. Must be able to find the old names on any database that has not yet been migrated; deleting this would strand those databases. Deliberately string-concatenated (`"monnify" + "_status"`) to survive codemod sweeps. |
| `virtual_accounts.all_accounts` column | Monnify-era column, still populated by 9PSB provisioning as a single-element array. Retained: historical rows are financial records. No longer rendered by any client. |
| `virtual_accounts.contract_code` column | Monnify-only concept. Retained as **evidence** — a non-null value is proof of a legacy row and is the first signal the backfill uses. |
| `users.wallet_account_reference` column | The renamed Monnify reference. Retained for reconciliation and audit history. **No longer used to attribute money or to decide `provisioned`.** |
| Legacy `virtual_accounts` rows in production | Financial records: what a customer was shown and where money may have been sent. Needed for reconciliation, disputes and regulatory enquiry. Labelled `provider='legacy'`, unreachable by the application. Retire with `scripts/audit-virtual-accounts.ts --deactivate`. |

### SAFE REFERENCE — documentation, history, tests

| Location | Why |
|---|---|
| Explanatory comments in `onboarding.ts`, `storage.ts`, `statements.ts`, `routes.ts`, `handleInboundWebhook.ts`, `schema.ts`, `auth.ts`, `dtos.ts`, `PaymentService.ts`, `IPaymentProvider.ts`, `PsbAdapter.ts`, `transfers.ts`, `bills.ts`, `security.ts`, `audit-suite.ts`, `migrate_virtual_account_provider.ts`, `audit-virtual-accounts.ts` | Record why the code is shaped as it is. Removing them invites the defect back. No executable effect (verified by a comment-stripped sweep). |
| `FundWallet.tsx:173-186`, `AddFunds.tsx:39,268-270` | Tombstones quoting the removed Wema-preferring filter and the removed `allAccounts` rendering. |
| `legacy-provider-isolation.test.ts`, `provider-isolation-clients.test.ts`, `migrate-virtual-account-provider.test.ts`, `virtual-account-bank-name.test.ts`, `shared-virtual-account.test.ts`, `statement-fidelity.test.ts` | Regression tests. They must reference the legacy names to assert their absence. |
| `payment/__tests__/fixtures.ts:83` — `{ name: "Wema Bank", code: "035" }` | A bank-list fixture. Wema is a real Nigerian bank a customer may legitimately transfer **to**; this is a destination, not our provider. |
| `provider-agnostic-architecture.test.ts:301` | Guard regex that fails the build on `=== "monnify"`-style literal provider comparisons. Protective. |
| `docs/design/02-design-system.md`, `docs/technical-tasks/db-integration-test-ci.md` | Historical incident records. |
| `attached_assets/*.txt` | Prompt/conversation transcripts. Not code, not built. |

### MUST REMOVE — none outstanding

Everything in this class has been removed in this change: the webhook
`wallet_account_reference` fallback, the second unguarded `userIdForAccount` read, the
three legacy-row early returns, the `bankName`-regex provider inference, the client
`allAccounts` rendering, the mobile duplicate query with its provisioning side effect,
the web `(user as any).accountNumber` read, and the phantom mobile types.

### NEEDS REVIEW — non-blocking, not legacy-provider defects

| Item | Note |
|---|---|
| `pages/AddFunds.tsx` is unrouted | `/add-funds` renders `FundWallet`. Its dead lazy import is removed and its `allAccounts` parsing is fixed defensively, but the file duplicates a live screen and is a deletion candidate. A test reads it as source. |
| `PROVIDER_BANK_CREDIT`, `PROVIDER_DISBURSEMENT`, `PROVIDER_CARD_FUNDING` | Declared in `ProviderCapabilities.ts` and logged at startup, but **no money path reads them** — `PaymentService` names providers literally. Misleading: an operator could believe disbursement had been re-pointed when it had not. Not a legacy-provider risk (the hardcoding is what keeps a legacy provider unreachable), but the config should either be wired up or deleted. |
| `scripts/psb-tier2-diff.ts:162-171` | Hardcoded live-shaped test data (account number, BVN, NIN, name) as `??` defaults in a non-test directory. Gated on `PSB_LIVE === "1"`. |
| `routes.ts:12153` bare `ALLOW_TEST_MODE` read | Explicitly allowlisted, super-admin only, fabricates nothing; `test-mode-gate.test.ts` knows about the exemption. Reviewed and intentionally unchanged. |

---

## Operator actions

1. **Deploy.** The migration labels every account on boot and prints the split. Watch for
   `ACTIVE legacy-provider account(s) remain`.
2. **`pnpm --filter @workspace/api-server run accounts:audit`** — report only. Lists
   shared numbers, legacy rows, and customers holding more than one.
3. **`... accounts:audit --deactivate`** once reconciled. Never deletes. Refuses to touch
   a shared number where no row is a 9PSB account — every holder has equal claim and a
   human must decide with the ledger.
4. **Affected customers** are offered a real account on their home screen, or can be
   repaired by support via
   `POST /api/admin/users/:userId/virtual-account/repair`.
5. **If the unique index warns at boot**, active duplicates still exist. Attribution is
   already refusing those numbers, so money is being held rather than misdirected — but
   resolve them and restart to get the constraint in place.

## Ask 9PSB to confirm

Does `open_wallet` return a **dedicated NUBAN per customer**, or can it return a shared
collection account? The Monnify collection-account model is what produced this defect,
and the answer determines whether the new unique index is sufficient.
