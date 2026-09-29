# PulsePay — Product & Technical Specification

Reference for engineers working on this repository. Describes implemented behaviour, the invariants the
code enforces, and the work still outstanding before production.

Last reviewed: 2026-09-28 against `main`.

Conventions in this document: file paths are relative to the repo root. Naira amounts are the values
compiled into `artifacts/api-server/src/limits.ts` unless a runtime override is noted. "Sandbox" means a
provider's test environment, which for 9PSB cannot exercise several flows at all (see §15).

---

## 1. System overview

Nigerian naira wallet with value-added services: bank transfers, airtime, data, electricity, cable,
broadband, USD virtual cards, a savings vault, and gift vouchers (PulseGifts). It ships as a React Native
mobile app, a React customer web app, and a separate admin console built from the same web codebase.

PulsePay holds no banking licence. Customer deposits sit with **9PSB** (9 Payment Service Bank), which also
issues each customer's dedicated NUBAN and powers transfers and VAS. USD cards are issued by **Swerv**.
Deposit protection (NDIC) is attributed to 9PSB in customer copy, never to PulsePay.

Stack: pnpm workspace monorepo, TypeScript throughout, Node 22.

| Package | Role | Key tech |
|---|---|---|
| `artifacts/api-server` | HTTP API, schedulers, provider adapters | Express 5, Drizzle ORM, PostgreSQL |
| `artifacts/pulsepay-web` | Customer web + admin console (`APP_TARGET=customer\|admin`) | React 19, Vite, Wouter, TanStack Query, Tailwind |
| `artifacts/pulsepay-mobile` | Primary customer client | React Native 0.81, file-based routing |
| `lib/*` | Shared schema and contracts | `lib/db` (Drizzle schema), API types, KYC Tier 2 model |

The mobile app is what most customers use. The web app exists for customers who prefer a browser, and the
admin console is built from the same web codebase behind a separate build target, so a change to shared
components reaches both — check the admin surfaces when you touch anything in `components/`.

---

## 2. Money invariants

These are enforced in code and covered by tests. Treat them as non-negotiable when changing anything in the
payment path.

- **Double-entry ledger.** Balances are never written directly. All movement goes through the journal.
- **Refund only on a confirmed failure.** An indeterminate outcome (network error, 5xx, timeout, provider
  `pending`) is never refunded inline. It is persisted and re-queried by a reconciler. This prevents a
  customer receiving both the service and a refund.
- **Exactly-once refunds.** Refund credits use the deterministic reference `REFUND-<txId>`, backed by a
  partial unique index (`uniq_bill_refund_ref`). A duplicate refund is a database-level impossibility.
- **Idempotency on provider calls.** A repeated attempt returns the original result. Where the first
  outcome is genuinely unknown the retry is refused with `409 IDEMPOTENCY_INDETERMINATE`.
- **Balance cap enforced atomically.** The crediting UPDATE refuses to exceed the tier cap in the same
  locked statement. No partial credit.
- **Inbound money that cannot be credited is quarantined.** Over-cap, unattributable, or destined for a
  Post-No-Debit account: held in the suspense register for a human decision, never part-credited, never
  dropped.
- **No surface may assert money movement without authoritative data.** Applies to the support assistant,
  notifications, and receipts.

The overspend invariant (two concurrent requests cannot spend the same balance) is proven by
`scripts/ledger-adversarial.cjs` and the `*.db.test.ts` concurrency suites. Those need a real
multi-connection PostgreSQL to run at all, so they are **skipped unless one is configured** — if you are
changing anything in the debit path, make sure you have actually run them rather than assuming the suite
covered it. `pnpm run verify` skips that gate loudly rather than reporting a pass, which is deliberate: a
gate that claims success for work it did not do is worse than no gate.

They have been run, and they pass: 44 assertions in the adversarial harness, 13 in
`ledger-journal-concurrency.db.test.ts`, 4 in `vas-cutover-concurrency.db.test.ts`. What that establishes,
concretely — 30 concurrent full-balance debits settle with exactly one winner and a zero balance; 40
concurrent partial debits let exactly 15 through and the ledger rows sum to the money that left; 10
simultaneous identical webhook redeliveries credit once; NaN, Infinity, negative and sub-kobo amounts are
refused by both the application guard and a database CHECK; and a partial failure mid-transaction rolls
back with no orphan row. To reproduce:

```sh
artifacts/api-server/scripts/run-ledger-adversarial.sh   # starts its own throwaway PostgreSQL
```

The harness refuses to run against a host that looks managed (RDS, Railway, Supabase, Neon) because it
drops and recreates tables. Point it only at something disposable.

---

## 3. Registration, KYC and tiers

### Registration
First/last name, email, phone, password (minimum 8 characters, the only complexity rule). Email and phone
verified by one-time code. Phone verification is mandatory before the account is fully usable.

One-time codes: 10-minute TTL, 5 attempts, single-use, bcrypt-hashed at rest, newest request supersedes
older codes. Sandbox has a fixed-code bypass controlled by `SANDBOX_PHONE_OTP`.

### KYC
Identity is verified by 9PSB. There is no third-party KYC vendor. **Only the provider raises a tier.** The
app never infers a tier from a form submission. The two deliberate exceptions are the Tier 3 admin review
and the Ultimate limits grant.

| Tier | Mechanism | Notes |
|---|---|---|
| 1 | `9PSB /identity/initiate` with BVN + OTP (or FACIAL with a selfie) | Sandbox OTP is `123456`; production OTP goes to the phone on the BVN record |
| 2 | `9PSB wallet_upgrade` (WaaS §6a) | Four accepted ID types (NIN, Driver's Licence, Voter's Card, Passport) but **the NIN is required in every case**: 9PSB rejects a non-NIN document with `responseCode 96 "nin is required"`. Requires the full document bundle (photo, ID front/back, utility bill, address, PEP declaration) |
| 3 | Address + document, always admin-reviewed | No auto-approval |

Name and date of birth must match the identity record; a mismatch fails the check.

Tier 2 document/validation rules are shared between both clients via `lib/kyc-tier2/`.

### Limits

Three caps per tier, enforced in `artifacts/api-server/src/limits.ts` (`TIER_LIMITS`): per-transaction,
daily (rolling 24 hours, not calendar day), and balance cap. Only debits with status `completed` count
toward the daily total.

| Tier | Label | Per transaction | Daily (rolling 24h) | Balance cap |
|---:|---|---:|---:|---:|
| 0 | Basic | ₦3,000 | ₦3,000 | ₦20,000 |
| 1 | Standard | ₦50,000 | ₦50,000 | ₦300,000 |
| 2 | Pro | ₦100,000 | ₦200,000 | ₦500,000 |
| 3 | Premium | ₦2,000,000 | ₦2,000,000 | ₦5,000,000 |
| — | Ultimate (grant on Tier 3) | ₦5,000,000 | ₦5,000,000 | uncapped |
| — | Business (verified) | unlimited | unlimited | unlimited |

Additional controls:

- Velocity caps per tier (payments/hour, amount/hour, payments/day).
- Device-change ceiling: flat ₦20,000 per 24h for 24 hours after first use on a new device.
- Per-transaction and daily limits are operator-configurable at runtime via `card_settings` keys
  `tier_{0..3}_{per_txn|daily}_limit_ngn`, clamped by `REGULATORY_TIER_CEILINGS`. `validateTierLimit()`
  rejects anything above the ceiling with an explicit message. The balance cap is intentionally not
  configurable.

**Tier 3 is capped at ₦2,000,000/day by policy** although 9PSB's tier 3 permits ₦5,000,000. The higher
ceiling is released per-customer through the Ultimate grant after volume is confirmed. Ultimate is a
limits grant applied at Tier 3 by admin review, not a distinct tier; it is revoked on demotion. Making it
a standalone tier is outstanding (§16).

---

## 4. Wallet and virtual accounts

- One NGN wallet per user (`wallets.userId` unique), `numeric(10,2)`. There is no USD wallet; USD value
  lives on cards at the issuer.
- Dedicated NUBAN per customer, provisioned through 9PSB `open_wallet` at Tier 1, verified
  one-account-per-customer by a unique index plus `scripts/verify-account-uniqueness.ts`.
- Customers fund by bank transfer to that NUBAN, or by card through Flutterwave hosted checkout.
- Inbound credits arrive by 9PSB webhook and are reconciled by `InboundFundingReconciliation`.

---

## 5. Bank transfers

Flow: select bank, enter account number, name enquiry confirms the account holder, enter amount, review
fee, authorise with transaction PIN. Minimum ₦100.

- Fees come from the pricing engine (`pricing.ts`, `admin_pricing_tiers`), shown before confirmation and on
  the receipt. Operator-configurable, so no fixed figure is quoted in customer copy.
- Name enquiry: `wallet_enquiry` for 9PSB accounts (bank code `120001`), `other_banks_enquiry` for others.
- Customer-visible states: `completed`, `pending`/`processing`, `failed`, `refunded`, `reversed`.
- No customer-initiated reversal. A reversal is a claim a person investigates.
- Credential-change cool-off: after a password/PIN/email/phone change, outgoing transfers pause for a few
  hours. Inbound, bills and airtime continue.

9PSB sandbox is 9PSB-to-9PSB only, so non-9PSB payouts and the other-bank name path are unverified (§15).

---

## 6. Bills: airtime, data, electricity, cable, broadband

Orchestration is in `src/bills.ts` (`dispatchBill`, `BILL_RECONCILERS`). Per-provider implementations are
`src/psb-bills.ts`, `src/flutterwave-bills.ts`, `src/vtpass-bills.ts`.

**Contract, identical across providers:** the caller debits the wallet first, then calls `deliverBill()`.
A confirmed provider failure refunds atomically and marks the debit `refunded`. An indeterminate outcome is
marked `processing` and left to the reconciler (10-minute sweep). Reference namespaces are disjoint per
provider (`9P<KIND><txId>`, `FW<KIND><txId>`) so a mixed-mode migration window cannot collide.

### Provider chain
`DEFAULTS.bills` in `src/payment/config/ProviderCapabilities.ts` is **`["psb", "flutterwave"]`**. 9PSB is
primary, Flutterwave is the fallback. Overridable with `PROVIDER_BILLS`.

VTpass was removed from the default chain (Sept 2026) to avoid maintaining float with a third bills
provider. `src/vtpass-bills.ts`, its adapter and its reconciler are retained because historical rows carry
VTpass references and must stay reconcilable and attributable. `vtpass` remains in `KNOWN_PROVIDERS`, so
setting `PROVIDER_BILLS=vtpass` re-enables it; nothing routes to it by default and it is absent from all
admin dropdowns.

### Per-service notes
- **Electricity:** disco, prepaid/postpaid, meter validation returns the customer name to confirm, then
  amount. The customer enters the amount (`amount_is_user_entered = true` on disco billers). Prepaid tokens
  are returned after the vend and surfaced as their own field on the transaction and confirmation email. No
  token is shown while a purchase is pending.
- **Cable:** smartcard/IUC validation, then a fixed-price bouquet chosen from the catalogue
  (`amount_is_user_entered = false`). See §6.1, which is the part most likely to confuse a new engineer.
- **Broadband:** account id (the thing topped up) and the customer's contact phone are separate fields.
  9PSB is bypassed. This path was served by VTpass, so with VTpass out of the default chain it needs
  re-verification (§15).
- The customer's real phone is sent (normalised) as `customerPhone` for electricity and cable, never the
  meter or smartcard number. If no usable phone exists, 9PSB returns `unconfigured` before any HTTP call so
  the chain can fall through (`psb-bills.ts:966-980`).
- A convenience fee may apply per biller type (`UtilityFeeSettings` in admin), added on top of retail and
  taken as a single debit with the purchase.
- Airtime and data are routable for existing subscriptions but no longer creatable as new recurring items.

---

## 6.1 Bill catalogue: how cable/TV packages are configured and priced

This is the most commonly misread part of the system. **Two independent settings** control a cable package,
and both must be right before a customer can buy it.

| Setting | Stored in | Answers | If missing |
|---|---|---|---|
| **Retail price** | `bill_catalogue_products.retail_amount` | What the customer pays | Package is hidden from customers and refuses at vend (`RETAIL_PRICE_UNSET`) |
| **Provider mapping** | `bill_catalogue_provider_mappings` | Which provider code vends it | Vend returns `unconfigured`, chain falls through, wallet auto-refunded |

**The provider's price is a cost, never a charge.** Providers disagree on price (measured: DStv Compact is
₦19,000 on 9PSB and ₦7,900 on VTpass), so PulsePay sets its own retail figure and reports the provider's as
cost only. `retail_amount = NULL` means *not for sale*; it never means *fall back to the provider's price*.
`retailPriceOf()` (`src/billCatalogue/resolve.ts:24-28`) also treats `0` and negatives as unpriced.

### Data model (`lib/db/src/schema/schema.ts:5084-5298`)
Four PulsePay-owned tables:

- `bill_catalogue_categories` (`:5084`) — `cable`, `electricity`.
- `bill_catalogue_billers` (`:5110`) — DStv, GOtv, Startimes. `public_id` is wire-critical: the cable route's
  zod enum pins `DSTV | GOTV | Startimes`. Carries `customer_id_label` ("Smartcard / IUC number") and
  `amount_is_user_entered`.
- `bill_catalogue_products` (`:5170`) — the bouquet. `public_id` is the wire `planName` slug.
  `retail_amount numeric(12,2)` nullable is the purchasability switch.
- `bill_catalogue_provider_mappings` (`:5249`) — one active mapping per (provider, target), enforced by two
  partial unique indexes. Holds `provider_biller_id` (9PSB `CW-DSTV`, VTpass `dstv`) and
  `provider_product_code` (9PSB `itemId` e.g. `ng_dstv_compe36`, VTpass `variation_code`), plus `priority`
  (lower wins). Contains no price.

The 9PSB catalogue (`src/billerCatalogue.ts`) is a live read-only provider feed, 6-hour cached, that
supplies cost, product existence and a fallback `itemId`. It never supplies the customer price.

### Admin UI
`artifacts/pulsepay-web/src/components/admin/billCatalogue/BillCatalogue.tsx`, mounted on the
**Bill catalogue** tab (`Admin.tsx`, tab key `bill-catalogue`). Per package an admin can:

- Set or clear the **retail price** (`RetailPriceEditor`). Clearing it shows "Price removed — this package is
  no longer on sale."
- Set the **provider code** per provider, and the biller-level provider id.
- Toggle active, archive, reorder, and adopt a provider package as a PulsePay product (adoption leaves the
  price unset).
- Read **cost and margin**: "Customer pays ₦X · charges us ₦Y · you keep ₦(X−Y)", or a red
  "₦… LOSS — it will refuse to sell". Cost is read-only and never stored.
- See warnings: "No provider mapping", "No 9PSB link", "No Flutterwave backup", and
  "Not on sale. Give it a price and customers can buy it."

The **Biller Pricing** tab is unrelated to cable prices: it holds airtime/data commission percentages and
the utility convenience fee. Cable and electricity discounts are rejected server-side by
`PUT /api/admin/billers/discounts`. Brand logos live on the separate **Brand Logos** tab.

### Admin endpoints (`src/billCatalogue/adminRoutes.ts`)
All gated by `bills.catalogue.read` or `bills.catalogue.manage` permissions and fully audited with
before/after values.

| Method + path | Purpose |
|---|---|
| `GET /api/admin/bill-catalogue/categories` | Category list |
| `GET .../billers?category=cable` | Billers with product and mapping counts |
| `POST` / `PATCH .../billers[/:id]` | Create or edit a biller |
| `GET .../billers/:id/products` | Packages enriched with `providerAmount`, `margin`, `purchasable`, `withdrawn` |
| `POST .../products` | Create a package (auto-adopts a single matching 9PSB mapping) |
| **`PATCH .../products/:id`** | **The retail-price write.** Validated positive, ≤ 10,000,000, nullable |
| `POST .../products/:id/archive` | Archive and deactivate its mappings |
| `POST .../billers/:id/reorder` | Reorder packages |
| **`PUT .../mappings`** | **Upsert a provider mapping.** Supersedes the old row rather than overwriting |
| `DELETE .../mappings/:id` | Soft-deactivate |
| `GET .../preview?category=cable` | Runs the same resolver the customer route uses |
| `GET .../legacy-mappings`, `GET .../search` | Legacy control-key view, search |

A separate pre-catalogue surface still exists and is **super-admin only**:
`GET`/`PUT /api/admin/bills/mapping?provider=psb|flutterwave|vtpass`, writing the
`bills_product_map_9psb` / `bills_product_map_flw` / `bills_product_map_vtpass` control keys. Flutterwave
depends on this one (see the gap below), plus
`GET /api/admin/bills/catalog?provider=flutterwave` for code discovery.

### Purchase-time resolution
`POST /api/cable/pay` never trusts the client's amount. It calls
`resolveVend({ kind: "cable", billerPublicId, productPublicId, quotedAmount })`
(`src/billCatalogue/resolve.ts:197-299`), which refuses in this order:

1. `PRODUCT_DISABLED`
2. `RETAIL_PRICE_UNSET` (`resolve.ts:251`) — logs which package needs a price
3. `PRICE_UNAVAILABLE` — provider catalogue unreachable, returned as HTTP 503
4. `PRODUCT_WITHDRAWN` — package no longer in the provider feed
5. `PRICE_CHANGED` — client quote differs from retail by more than
   `PRICE_DRIFT_TOLERANCE_NGN = 1`; responds with `currentAmount` and logs `cable_price_mismatch`

A refusal is HTTP 409 (503 for `PRICE_UNAVAILABLE`) and **nothing is debited**. On success the wallet is
debited `vend.amount` (retail) plus the convenience fee, then `deliverBill()` runs with the resolved
`providerProductCode` per provider. `bills.ts:138-139` scopes the item id per provider attempt, and only an
`unconfigured` result may fall through to the next provider.

9PSB refuses to guess a bouquet: `resolveBillsItemId()` (`psb-bills.ts:392-432`) returns null for cable
without an explicit mapped `itemId`, logs which package is unmapped, and the caller converts that to
`unconfigured` before any HTTP call. Selecting a bouquet by matching the retail price against the provider
catalogue would be meaningless because the two figures are unrelated.

### Clients
Both clients read `GET /api/bills/catalogue?kind=cable` (authenticated, 5-minute cache). `wire.ts:43`
**drops any package whose amount is null**, and `wirePackage` always sends `itemId: ""`, so no provider code
ever reaches a customer device.

- **Mobile:** `artifacts/pulsepay-mobile/app/cable.tsx` with `hooks/useBillerCatalogue.ts`; validates the
  smartcard, then posts `/api/cable/pay`.
- **Web:** `artifacts/pulsepay-web/src/pages/CableTV.tsx`; same endpoint, same 5-minute cache, same request
  body.

Parity is functional: identical endpoints, identical request shape, both hide unpriced bouquets. Two minor
differences: the mobile `CatalogueBiller`/`CataloguePackage` interfaces do not yet model the newer
`purchasable` / `unavailableReason` / `productsAll` fields, and **neither client consumes `productsAll`**, so
the "why is this unavailable" data the server sends is currently only visible in the admin preview.

### Current state

**Working.** The catalogue model, admin CRUD, audit trail, retail-vs-cost separation, price-drift
protection, server-side price resolution, smartcard validation, 9PSB mapping and vend, and the
refuse-then-refund path. Covered by `src/billCatalogue/__tests__/billCatalogue.db.test.ts`,
`adminSurface.test.ts`, and `src/__tests__/no-client-supplied-prices.test.ts`.

**Not working: no cable package is currently on sale.** On 2026-09-13 an ops script mapped the fourteen
previously unmapped cable bouquets (DStv Confam/Compact/Compact Plus, GOtv Jinja/Smallie/Jolli/Max/Supa/
Supa Plus, four StarTimes items) to 9PSB at priority 100 and VTpass at 200. **No `retail_amount` was
written, so all fourteen remain not purchasable by design.**

Two things to know before you touch those rows. Each pairing was matched against the live 9PSB product feed
by name and cost, so the mapping is only as good as that match — the StarTimes items are the weak ones,
because 9PSB's ids and their quoted amounts disagree with each other. And the rows were written by a script
rather than through the admin console, so they carry no audit entry; they are identifiable by
`created_by = 'ops-script:cable-mapping-2026-09-11'`.

**Needs fixing.**
1. **Set retail prices for the fourteen cable packages.** Until then cable sells nothing. Admin →
   Bill catalogue → cable biller → set a price per bouquet. The screen shows the provider cost, so price
   above it; a price below cost is flagged as a loss and refuses to sell.
2. **Cable has no working Flutterwave failover.** The Flutterwave adapter reads only the
   `bills_product_map_flw` control key and ignores `bill_catalogue_provider_mappings` entirely, so a
   `flutterwave` row in the catalogue table has no effect on delivery even though the admin screen warns
   "No Flutterwave backup". Either seed `bills_product_map_flw` with cable codes or teach
   `flutterwave-bills.ts` to read the catalogue mappings. The latter is the better fix and removes the
   dual-source-of-truth.
3. **GOtv Supa has no VTpass code** (9PSB only, no failover) and **all StarTimes VTpass codes are
   deliberately unmapped** because identity is unconfirmed. 9PSB's StarTimes ids also contradict their
   amounts (`S130-Daily` is the ₦700 pack), which needs confirming with the provider.
4. **Wire `productsAll` into both clients** so a customer sees why a bouquet is unavailable instead of it
   silently vanishing from the list.
- The customer's real phone is sent (normalised) as `customerPhone` for electricity and cable, never the
  meter or smartcard number. If no usable phone exists, 9PSB is skipped so the chain can fall through.
- A convenience fee may apply per biller type, taken as a single debit with the purchase.
- Airtime and data are routable for existing subscriptions but no longer creatable as new recurring items.

---

## 7. USD virtual cards

Issued by Swerv. Eligibility is Tier 2.

- **State:** card `status` (active/frozen/terminated plus pending/provisioning states) and a separate
  `syncStatus` (`CONFIRMED`/`PENDING`/`FAILED`/`UNKNOWN`) expressing confidence that our record matches the
  issuer.
- **Funding and withdrawal:** wallet → card (FX conversion shown before confirming; counts against the
  wallet's daily allowance) and card → wallet. An `ISSUER_INDETERMINATE` response is held and reconciled.
- **Freeze/unfreeze** are self-service. **Termination is irreversible** and a terminated card's balance is
  not spendable, so funds must be moved off first. Freezes from risk review, a reported lost device, or an
  account block are not liftable in-app.
- **Decline reasons** are enumerated with customer-facing guidance. A timeout explicitly states the card was
  not charged.
- **Fees** (creation, maintenance, FX margin, some declines) live in `card_settings` and are shown at the
  point of action.
- **Activation:** the wallet-activation code is delivered by SMS (Termii), email and in-app simultaneously.
- **Tap to pay:** guided manual enrolment into Apple Pay / Google Pay. USD cards only, because the issuer
  confirmed Verve is not contactless-capable. Gated by the `wallet_provisioning_enabled` control
  (`src/controls.ts`, default true) and exposed in the admin Kill Switch panel. Swerv exposes no push
  provisioning API, so this is a guided manual flow rather than an in-app "Add to Wallet" button.

---

## 8. Savings vault

- Create, deposit and withdraw are atomic wallet operations (locked row plus conditional balance update).
  A withdrawal creates a pending payout with a 30-minute cancellable hold, then settles.
- Early-break penalty is 2.5% of principal when breaking a locked vault before its target date, computed
  from one source of truth so preview, charge and settlement cannot diverge. Running to maturity is free.
- Locked vaults auto-pay to the wallet on maturity via an hourly sweep. Flexible vaults are withdrawn
  manually.
- Schedulers start during route registration at boot: payout settlement every ~60s, maturity sweep hourly.
- Vault balances do not count toward KYC limits or the balance cap.
- `vault_savings.interest_rate` is stored (`7.00`) but unused; vaults pay no interest. Gated by
  `vault_enabled` (default on).

---

## 9. PulseGifts (gift vouchers)

Implementation in `artifacts/api-server/src/vouchers/` (`catalogue.ts`, `store.ts`, `settle.ts`,
`float.ts`, `reconcile.ts`, `routes.ts`, `webhookRoute.ts`, `brand.ts`).

Customers buy branded gift vouchers from the wallet, reveal the code in-app, and see the live remaining
balance on open. Spend notifications are delivered. There is a float account, a reconciliation path, and a
provider webhook. Shipped behind a flag, with the provider layer built against the full provider API docs.
Web and mobile both have screens.

---

## 10. Subscriptions and recurring payments

Cable and electricity are creatable as recurring items. Airtime and data are routable for existing
subscriptions but cannot be created as new ones. A dunning ladder handles failed renewals, with push
notifications for renewals and dunning.

---

## 11. Transactions, receipts, notifications

- History lists every wallet movement with amount, date, purpose, reference, and balance before/after.
- Receipts render as shareable PDF/HTML from one shared builder so every surface agrees. Customer-facing
  receipts mask account numbers to the last four digits (admin keeps full numbers), never print the payer's
  wallet number or balance, and carry the prepaid token as its own field.
- A full UUID reference is stored; customers see a short grouped form (`PP-` prefixed on card funding).
  Internal reconciliation references are not printed.
- Notifications are dual-channel in-app plus email for transactions, security events and subscription
  events, with push for renewals and dunning.

---

## 12. Admin console

Built from the web codebase with `APP_TARGET=admin`. Roles: super-admin, finance, compliance, support,
card admin. Sensitive actions write audit entries attributed to the acting officer's staff id.

Staff identities are standalone records (`/api/staff/*`), separate from customer accounts. Names,
departments and roles are assigned by a super-admin on the staff roll; a staff member cannot rename
themselves (`PATCH /api/auth/profile` answers `STAFF_NAME_LOCKED` for admins).

Implemented surfaces: tier-limit configuration, kill switches, bill catalogue and biller pricing, bill and
card reconciliation queues, inbound funding reconciliation, fraud and risk panels, KYC/limit upgrade
queues, customer 360 and account controls, transaction trace, support centre (tickets, live chat, AI centre
with knowledge-base training and match preview, human handoff), email broadcast and campaigns, brand logos,
security event log, staff roll and invitations.

**Bill catalogue** is the surface that decides what customers can buy and at what price. Cable/TV
configuration is documented in full in §6.1, including the retail-price-versus-provider-cost model, the
admin endpoints, and why no cable package is currently on sale. Read that section before touching bill
pricing or provider mappings.

Dual control (`src/fourEyes.ts`) covers sensitive actions with an approver role resolved from one table.
`PATCH /api/admin/users/:userId/balance` is **deliberately exempt for launch** and carries a `PRE-LAUNCH /
RESTORE BEFORE GO-LIVE` note at the route. It is still fully audited. Restoring it is on the go-live
checklist (§16).

Diagnostics (admin-gated, mounted at both `/api/diag/*` and `/api/admin/diag/*` because the admin cookie is
scoped to `/api/admin`): `swerv`, `psb`, `kyc-provider`, `egress-ip`, storage and email self-tests, PSB
payload probes, webhook credential generator.

`egress-ip` reports the server's outbound address from two independent echo services, which is what
provider IP allowlists need. It flags when the observed address looks unstable — see the go-live note in
§16, because allowlisting an address that later moves breaks every provider call at once.

Gap: the business/KYB review console has no web UI. The approve/reject/submit endpoints exist and are
role-gated but can only be driven by direct API calls.

---

## 12.1 Manual balance adjustment: four eyes, with a Super Admin override

Creating or destroying customer money by hand is the highest-risk action in the product — there is no
provider on the other side to disagree with it. It is a reviewed decision, not an act.

```
POST   /api/admin/balance-adjustments             raise (customer, amount, reason, evidence)
GET    /api/admin/balance-adjustments             the review queue
POST   /api/admin/balance-adjustments/:id/approve approve AND apply
POST   /api/admin/balance-adjustments/:id/reject  reject, with a stated reason
```

`PATCH /api/admin/users/:userId/balance` is retired and answers `410` with a pointer here. It is not
deleted, so a caller learns where the workflow went instead of getting a 404 it might read as a routing
fault.

**Authorization** lives in `admin/balanceAdjustment.ts` as pure functions over plain data — no database,
no Express, no clock — so every branch, including the ones that must never fire, is asserted directly
rather than inferred from an HTTP status:

- **Finance Admin or Super Admin only.** Being an admin is not enough; that gap is what made the old
  endpoint dangerous.
- **The requester cannot approve their own request.** One account must not be able to move money on its
  own say-so.
- **Super Admin holds final financial authority.** They may approve their own request, or an expired one,
  and no second approval is required. It is recorded as an override that names the rule bypassed — an
  override indistinguishable from a routine approval is worse than no control, because it reads as
  routine.
- **Test actors rehearse but never execute.** `staff_accounts.is_test_actor` marks a developer or tester.
  They may drive the whole workflow against a customer that is itself a test account
  (`users.is_test_actor`), never against a real customer, and never in production. **These checks sit
  above the Super Admin override**, so a test account carrying `super_admin` is not a way through —
  otherwise the safest-sounding account in a sandbox becomes the most dangerous one. A blocked attempt
  raises `admin_test_actor_blocked`.
- **An already-decided request cannot be decided again by anybody.** That is arithmetic, not policy:
  approving twice would move the money twice.

The marker is on the *actor* rather than the environment because the requirement is about people.
`NODE_ENV` cannot tell a tester on staging apart from the owner on staging.

**Execution.** Approval applies the change in the same step. There is deliberately no
approved-but-unapplied state: a window in which an approval exists and the money has not moved is a
window in which nobody can say whether the customer was paid. The KYC cap, the duplicate-refund guard
and the wallet's atomic locked UPDATE are all re-checked **at approval**, not trusted from request time —
a request can sit in the queue for hours and the balance, the cap and the refund history all move.

**Audit.** `balance_adjustment_requests` records the request, the evidence, the decision, the override
and the id of the ledger entry produced, with database constraints that make the incoherent states
unrepresentable: an `EXECUTED` row must name its decider and its ledger entry, a `REJECTED` row must name
who rejected it, the amount must be a positive magnitude with `direction` carrying the sign, and one
ledger entry can belong to at most one approval. Alongside it the admin audit trail records
`BALANCE_ADJUSTMENT_REQUESTED`, `_APPROVED`, `_REJECTED` and `_SUPER_ADMIN_OVERRIDE`, and an override
also raises an `admin_balance_override` security event — the one event an auditor will come looking for.

---

## 13. Provider integrations

| Provider | Scope | Environment |
|---|---|---|
| 9PSB (WaaS + VAS) | Wallets, NUBAN, name enquiry, transfers, airtime/data/bills, inbound webhook, KYC, corporate onboarding | Sandbox |
| Flutterwave | Card funding (hosted checkout), bills fallback | **Test keys** (`FLWSECK_TEST-…`) |
| Swerv | USD card issuance and management | Sandbox |
| Termii | SMS (OTP, alerts) | — |

`PROVIDER_ENV` unset defaults every provider to sandbox. Capability routing and overrides live in
`src/payment/config/ProviderCapabilities.ts`; per-capability env overrides are `PROVIDER_BILLS`,
`PROVIDER_CARD_FUNDING`, `PROVIDER_DISBURSEMENT`, `PROVIDER_CARD_ISSUING_USD`, etc.

Customer-facing surfaces must never name a provider. Enforced for UI copy by
`no-vendor-names-in-ui.test.ts`; admin surfaces are exempt by design.

---

## 14. Transaction states and reconciliation

- Settled set: `completed`/`complete`/`success`/`successful`/`delivered`/`settled`. A row with no status is
  treated as not settled.
- `pending` plus an indeterminate marker, or a provider timeout, means do not refund. Re-queried on a
  backoff widening from ~2 minutes to a ~6-hour cap.
- Reconcilers: bills (~10 min), card funding, card withdrawal, inbound funding, idempotency, KYC upgrade.
  On the support side `AWAITING_PROVIDER` is the state for "the ball is with the partner".
- Flutterwave error classification is centralised in `isIndeterminateFlwError()` (`src/flutterwave.ts`): a
  4xx is definitive and refunds immediately; only `httpStatus === 0` (transport) or `>= 500` stays pending.
  `getBillStatus()` maps a definitive "Transaction not found" requery to `FAILED` so a vend that never
  registered self-heals instead of hanging.

---

## 15. Known issues

**9PSB Tier 2 does not complete in sandbox.** A correct `wallet_upgrade` is accepted and parks at `Pending`
indefinitely; `wallet_enquiry` still reports tier 1; no `account_upgrade` webhook has ever arrived and
`approvalStatus` is inert. The payload and field reads were verified correct against the provider
collection, so this is a sandbox limitation. It blocks card UAT because cards require Tier 2. The former
sandbox auto-complete workaround and its `identity_status = SIMULATED` marker have been **removed**;
`tier-is-never-simulated.test.ts` asserts the module and the marker cannot return.

**Flutterwave bill vends are rejected.** `POST /v3/billers/{code}/items/{code}/payment` returns
`HTTP 400 "Please enable IP Whitelisting to access this service"`. Reads (`/v3/bill-categories`) succeed on
the same key, and the error reproduces from an address already present in the dashboard allowlist, so the
remaining blocker is account-level activation of the Bills service (and possibly a funded source balance,
which Flutterwave lists as a prerequisite). The app handles this correctly: the 4xx is definitive, the
wallet is refunded immediately, and nothing hangs. 9PSB is doing the work in the meantime.

**Tier drift.** At least one customer is Tier 3 with an Ultimate grant in PulsePay while 9PSB still holds
the wallet at tier 1. Our enforcement is correct; the two records disagree.

**Airtime/data recipient phone — resolved.** The route still validates only `≥10` characters, so
`+2348012345678`, `2348012345678` and `8012345678` all reach the handler as written. They are
canonicalised to `0XXXXXXXXXX` at dispatch in `psb-bills.ts` using `normalizeNgPhone`, the same function
the electricity/cable path uses for `customerPhone`; a value it cannot canonicalise falls through
unchanged, so a genuinely malformed number still fails as a real error rather than a formatting artefact.

**`other_banks_enquiry` does not reliably return a beneficiary name** for non-9PSB banks, and the bank-code
choice (`bankCode` vs `nibssBankCode`) for other banks is unconfirmed. Both can produce silent provider
errors.

**Broadband needs re-verification.** It was served by VTpass, which is no longer in the default chain.

**No cable package is currently on sale.** All fourteen cable bouquets are mapped to providers but none has
a `retail_amount`, so the storefront hides them and `resolveVend` refuses `RETAIL_PRICE_UNSET`. This is the
designed behaviour of an unpriced product, not a bug, but it means cable sells nothing until prices are set.
See §6.1.

**Cable Flutterwave failover — resolved.** The Flutterwave adapter now honours the catalogue mapping.
`resolveVend` reads `bill_catalogue_provider_mappings`, `dispatchBill` narrows the codes to the provider
being attempted as `opts.itemId`, and the adapter takes that in preference to its control key — the same
precedence 9PSB has always had. A bouquet mapped to Flutterwave in the admin catalogue is now vendable
through it. Flutterwave addresses a product with two codes (`BIL099:AT099`) where 9PSB uses one, so a
mapping may carry the full pair or just the item code, in which case the biller code is borrowed from
`bills_product_map_flw`. An item code with no biller known anywhere is refused rather than guessed.
Historical note, since the admin warning was accurate for the wrong reason: the adapter previously read
only the control key, so a mapping saved in the UI had no effect on delivery at all.

*Superseded description:* the Flutterwave adapter resolved products only from the
`bills_product_map_flw` control key and never reads `bill_catalogue_provider_mappings`, so catalogue-level
Flutterwave rows do not affect delivery. The admin screen's "No Flutterwave backup" warning is therefore
accurate for a different reason than it appears.

Verified sandbox meter and smartcard test values are in
`artifacts/api-server/docs/bill-sandbox-test-data.md`.

---

## 14.1 Background jobs: why they are durable, and how to see them

Every recurring job registers through `scheduleJob()` in `artifacts/api-server/src/cron-utils.ts` and its
schedule lives in a database table, not in the process.

This matters more than it sounds. The original jobs were bare `setInterval` calls with no run at boot, so an
hourly job only ever fired if the server stayed up for a full hour — and on a platform that redeploys, it
frequently did not. A KYC upgrade poll on that pattern went two weeks without completing a single pass. Any
job whose interval is longer than the typical uptime between deploys is, in that design, a job that never
runs, and nothing about it looks broken from the outside.

How the current scheduler behaves, and why:

- **Due-ness is computed from the persisted `last_success_at`**, not from how long this process has been
  alive. A restart therefore cannot postpone work; it picks up whatever is overdue.
- **A job is claimed before it runs**, so two replicas cannot execute the same pass concurrently.
- **A TIMEOUT keeps its lease.** The work may still be in flight at the provider and nothing here can cancel
  it, so releasing the claim would risk a second provider call for the same money.
- **A FAILED run releases the lease but does not advance `last_success_at`**, so the job is due again
  immediately rather than waiting a full interval after failing.
- **If the database is unreachable the pass is skipped, never run unclaimed.** Running without a claim is how
  duplicate execution gets in.
- **An outage is not a success.** A reconciler pass only fails when *every* target was unreachable; an
  unrecognised provider status counts as reached, because retrying will not fix it and hiding it as a
  transient error would.

### Jobs that must run at a particular time of day

Two jobs care *when* they run, not merely how often: card maintenance charges a fee and is anchored at
02:00 to stay off peak, and the reconciliation close is anchored at 23:59 because that is what makes it a
report on a whole day. Those pass `dailyAt: { hour, minute }` instead of relying on `intervalMs`.

A plain 24-hour interval is the wrong tool for both. Measured from the last success it drifts by the
duration of every pass, so a nightly close creeps into the afternoon, and after an outage it runs at
whatever time the service happened to recover.

With `dailyAt`, due-ness is "today's anchor has passed and we have not succeeded since it". Three
consequences worth knowing:

- The job is **polled every minute** rather than slept through for 24 hours, so a process that boots at
  02:05 does not wait until 26:05 to notice it missed 02:00. The tick is one indexed UPDATE that matches
  no rows when the job is not due.
- A **missed anchor is caught up**, not waited out. If the service was down at 23:59 it runs on recovery.
- The job receives `ctx.dueAt` — the anchor it is accountable for, **not the current time**. This is
  load-bearing for the close: a recovery run at 00:30 reports on the day that ended. Deriving the window
  from `new Date()` instead would file a report dated today, containing thirty minutes of data, declaring
  no discrepancies. See `reconciliation/period.ts`, and note that the window is bounded at *both* ends —
  it previously filtered on `>= start` alone, which is only equivalent while the job cannot run late.

### Business days are Nigerian days

**Storage is unchanged and stays UTC.** Every timestamp in the database is a UTC instant. What is
timezone-aware is the *business day*: where one day ends and the next begins for reporting purposes.

`dailyAt` takes a required `timezone`, and the business schedules pass `BUSINESS_TIMEZONE`
(`Africa/Lagos`, in `time/businessDay.ts`):

- **Card maintenance — 02:00 WAT.** Off-peak means off-peak where the customers are.
- **Daily reconciliation close — 23:59 WAT.**

There is no default timezone, deliberately. The anchors previously came from `Date.prototype.setHours`,
which means "whatever timezone this process happens to be in" — UTC on Railway. So a schedule written as
23:59 silently closed the Nigerian day at 00:59 the following morning, and an hour of every day was
counted against the day before it. The intent was invisible in the code and would have changed if the
host ever did. An anchor that does not say which clock it means is not a specification, so the type now
requires it and the compiler rejects an anchor without one.

A Nigerian day is `23:00` the previous UTC date to `22:59:59.999` on the date itself. Conversion happens
at the edge — business intent in, UTC instants out — so queries and writes are unaffected. The offset is
read from the zone database per instant rather than hardcoded as `+1`; Lagos has not observed daylight
saving since 1919, but a fixed offset in code is a lie that holds until it doesn't, and the arithmetic is
tested against zones that *do* shift to prove it is general.

### One reconciliation report per business day

`reconciliation_reports.reporting_day` is a `date` carrying the Lagos business day, and a partial unique
index on it (`WHERE reporting_day IS NOT NULL AND superseded_at IS NULL`) makes a duplicate impossible.

Uniqueness is on that column rather than `period_start` because `period_start` is a UTC instant whose
meaning changed at the timezone cutover: the same business day has a different `period_start` before and
after, so a constraint there would not have prevented one business day being reported twice. A `date`
carries no timezone and cannot be misread.

The job upserts on the business day, so re-running a close — which is what catch-up after an outage
*is* — restates the day rather than filing a rival report or failing loudly every minute.

Two carve-outs, both deliberate. Error rows have no `reporting_day`, because three failures in a day are
three facts rather than a conflict. And `superseded_at` retires a report from the rule without deleting
it: this is a compliance record, a duplicate is evidence of how it arose, and a row like that should
never quietly disappear.

`GET /api/admin/diag/jobs` lists every registered job with its interval, last success, last error, run
count, records touched and whether it has ever run. Twenty-three jobs are registered. If you add a job and
it is not in that list, it is not running.

Some timers are deliberately **not** on the scheduler, and converting them would be a bug: the rate-limit
store sweep and the database liveness probe maintain *per-process* state, so every replica must run its
own, and a durable claim would mean one instance tidying its own memory while the others leaked. The
WebSocket heartbeat is per-connection. The remaining plain intervals are short-cycle sweeps that already
run at boot, so a restart costs at most one cycle rather than a whole period.

### Stuck-transfer escalation is recorded on the row

When the transfer reconciler finds a debited transfer the provider will not resolve, it raises a `high`
severity `transfer_stuck_pending` event — **once**, tracked by `bank_transfers.stuck_escalated_at`.

The dedupe used to be an in-memory `Set`, which meant every deploy re-raised every still-pending transfer,
including ones an admin was already working, and two replicas could not coordinate at all. The column
replaces it: `claimTransferStuckEscalation()` moves it off NULL in a conditional UPDATE, so exactly one
caller wins, and the record survives a restart. If the alert itself then fails to send, the claim is
released again — a repeated alert is tolerable, a silently dropped one is not.

---

## 16. Outstanding work

### Blocking go-live
- **Flip providers to live**: set `PROVIDER_ENV=live`, supply live base URLs and credentials, replace the
  Flutterwave test key, complete 9PSB production IP whitelisting.
- **A stable outbound IP address.** 9PSB allowlists us by source address, so the API has to call them from
  an address that does not change. If it moves, every provider call starts failing at once and the cause is
  not obvious from the errors. `GET /api/admin/diag/egress-ip` reports the current address and whether it
  looks stable; confirm it is fixed before asking 9PSB to allowlist anything.
- **Get the Flutterwave Bills service activated** on the merchant account and confirm whether a funded
  source balance is required.
- **Grant the adjustment roles.** Manual balance adjustment is now a four-eyes request/approval workflow
  with a Super Admin override (§12.1). It refuses everybody until somebody holds `finance` or
  `super_admin`, so no adjustment can be made until those roles are granted — `finance` to whoever raises
  and approves, `super_admin` to the owner alone.
- **Resolve 9PSB Tier 2 in a real environment**: who approves a `Pending` upgrade, whether
  `account_upgrade` webhooks are enabled for our client, whether a designated test NIN/BVN auto-approves.
- **Verify the remaining 9PSB flows** that sandbox cannot exercise: non-9PSB payouts, other-bank name
  enquiry, live VAS vends.
- **Reconcile tier drift** with 9PSB.
- **Confirm the NDIC deposit-protection claim** and its limit before relying on it in customer copy.

### Functional gaps
- **Set retail prices for the fourteen mapped cable packages** (§6.1). This is what stands between cable
  being fully wired and cable being sellable. Nothing else is missing on the 9PSB path.
- **Map Flutterwave codes for data and electricity.** Cable and electricity can now be mapped in the
  admin catalogue and the adapter will use them (see §15). Airtime works with no configuration at all.
  **Data still needs the `bills_product_map_flw` control key**, because data sits outside the catalogue
  entirely — `BillCategoryKey` covers cable and electricity only — so there is nowhere else to configure
  it. Until it is mapped, data refunds as `unconfigured` when the chain falls through to Flutterwave.
  Bringing airtime and data into the catalogue would remove the last need for that control key.
- **Confirm the StarTimes product identities with 9PSB** (their ids contradict their amounts) and decide
  whether GOtv Supa stays 9PSB-only.

- **Build the admin KYB web console.** Endpoints exist and are role-gated; there is no UI.
- **Attach customer-uploaded documents to the 9PSB corporate payload**, and verify the RC/CAC number
  against a registry (currently unverified).
- **Ultimate as a standalone tier.** Requested for confirmed-volume small businesses transacting above
  ₦2,000,000/day, with an explicit 2–3 business-day volume review, keeping Tier 3 at ₦2,000,000/day for
  fraud control. This touches the tier model, enforcement, labels and an approval SLA. Implement
  deliberately, with tests, before it changes any production limit.
- **Surface `unavailableReason` on the CUSTOMER bill screens** so an unavailable bouquet explains itself
  instead of disappearing from the list. The server sends `purchasable` / `unavailableReason` /
  `productsAll`; the admin catalogue screen reads them (`BillCatalogue.tsx`), and no customer-facing
  screen does — mobile's `unavailableReason` occurrences are an unrelated local prop on
  `AutoRenewToggle`, not this field. Purely client work; no provider or configuration involved.

---

## 17. Repository map

```
artifacts/api-server/src/
  routes/routes.ts        HTTP surface; vault + subscription schedulers start here
  limits.ts               TIER_LIMITS, regulatory ceilings, daily/velocity enforcement
  bills.ts                provider chain, dispatch, reconciler registry
  billCatalogue/          retail pricing + provider mappings (resolve.ts is the price authority,
                          adminRoutes.ts the admin API, wire.ts the customer shape)
  billerCatalogue.ts      live read-only 9PSB product feed (cost and existence, never price)
  psb-waas.ts psb-vas.ts psb-bills.ts psb-transfers.ts    9PSB
  flutterwave.ts flutterwave-bills.ts                     Flutterwave
  vtpass-bills.ts                                         retained for historical rows only
  payment/                adapters, PaymentConfig, ProviderCapabilities (routing)
  cards/                  issuance, fees, fx, reconciliation
  vault/ subscriptions/ vouchers/                         savings, recurring, PulseGifts
  staff/ fourEyes.ts audit-suite.ts                       admin identity, dual control, audit
  webhooks/               inbound provider callbacks
  kyc/ kycUpgradeReconciler.ts                            tier flow
  controls.ts             kill switches and feature flags
  cron-utils.ts           the durable scheduler every recurring job registers through (§14.1)
  migrate_*.ts            boot migrations

lib/db/src/schema/        Drizzle schema (source of truth for the data model)
lib/kyc-tier2/            Tier 2 document + validation model shared by both clients

artifacts/pulsepay-web/src/
  pages/Admin.tsx         admin console shell and tab routing
  components/admin/       one component per admin surface
  pages/                  customer web screens

artifacts/pulsepay-mobile/
  app/                    customer screens, one file per route
  lib/                    api client, auth, biometrics, receipts

docs/                     this spec, the provider integrations, the go-live checklist
```

Suggested orientation path: read `lib/db/src/schema/`, then follow one flow end to end. For a bill payment
that is mobile screen → `routes.ts` handler → `bills.ts` dispatch → provider adapter → ledger.

Two conventions worth knowing before your first commit:

- **Secrets never go in a tracked file.** `no-committed-credentials.test.ts` scans every tracked file for
  credential-shaped values — JWTs, cloud access keys, private key blocks, provider secret keys, and bare
  UUIDs sitting in a credential position such as `API_KEY=…` or `Bearer …`. It fails the suite rather than
  warning. UUIDs used as plain identifiers are unaffected; the rule keys off the name a value is assigned to,
  not the shape alone, because most UUIDs in this repository are legitimate identifiers. The same test
  asserts each of its own patterns still matches a synthetic example, so a scanner that has quietly stopped
  matching anything is itself a failure.
- **Configuration is read per request, not snapshotted at module load.** A credential captured into a
  module-level constant means a corrected environment variable does nothing until the process restarts, with
  no signal that the old value is still in use. The webhook authentication path was changed to read live for
  exactly this reason, and it reports configuration problems (such as stray whitespace on our own side) into
  the audit trail instead of failing anonymously.

---

## 18. Open questions

Items the code cannot settle:

- Live behaviour of any 9PSB VAS vend, non-9PSB payout, or other-bank name enquiry. Unobservable in sandbox.
- Whether Flutterwave requires a funded source balance for bill vends in test mode, or only in live.
- Production values of runtime flags (`vault_enabled`, `wallet_provisioning_enabled`) and any tier-limit
  override rows.
- Whether full 2FA beyond biometric login and step-up re-auth is intended.
- Whether the NDIC claim via 9PSB holds, and at what limit.
