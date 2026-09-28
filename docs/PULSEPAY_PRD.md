# PulsePay — Product & Technical Specification

Reference for engineers working on this repository. Describes implemented behaviour, the invariants the
code enforces, and the work still outstanding before production.

Last reviewed: 2026-09-24 against `main`.

Conventions in this document: file paths are relative to the repo root. Naira amounts are the values
compiled into `artifacts/api-server/src/limits.ts` unless a runtime override is noted. "Sandbox" means a
provider's test environment, which for 9PSB cannot exercise several flows at all (see §16).

---

## 1. System overview

Nigerian naira wallet with value-added services: bank transfers, airtime, data, electricity, cable,
broadband, USD virtual cards, a savings vault, and gift vouchers (PulseGifts). Delivered as an Expo/React
Native mobile app, a React customer web app, and a separate admin console built from the same web codebase.

PulsePay holds no banking licence. Customer deposits sit with **9PSB** (9 Payment Service Bank), which also
issues each customer's dedicated NUBAN and powers transfers and VAS. USD cards are issued by **Swerv**.
Deposit protection (NDIC) is attributed to 9PSB in customer copy, never to PulsePay.

Stack: pnpm workspace monorepo, TypeScript throughout, Node 22.

| Package | Role | Key tech |
|---|---|---|
| `artifacts/api-server` | HTTP API, schedulers, provider adapters | Express 5, Drizzle ORM, PostgreSQL (RDS), esbuild bundle |
| `artifacts/pulsepay-web` | Customer web + admin console (`APP_TARGET=customer\|admin`) | React 19, Vite, Wouter, TanStack Query, Tailwind |
| `artifacts/pulsepay-mobile` | Primary customer client | Expo SDK 54, React Native 0.81, Expo Router, Hermes |
| `lib/*` | Shared schema and contracts | `lib/db` (Drizzle schema), API types, KYC Tier 2 model |

Backend deploys to Railway. `/api/health` reports the running commit. Mobile ships via EAS with OTA updates
for JS-only changes.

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
`scripts/ledger-adversarial.cjs` and the `*.db.test.ts` concurrency suites, which require a real
multi-connection PostgreSQL. See §15.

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
a standalone tier is outstanding (§17).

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

9PSB sandbox is 9PSB-to-9PSB only, so non-9PSB payouts and the other-bank name path are unverified (§16).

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
  re-verification (§16).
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
written, so all fourteen remain not purchasable by design.** Provenance, including how each pairing was
verified, is in `artifacts/api-server/docs/cable-provider-mappings-2026-09-13.md`. Those rows were written
outside the console and therefore have no audit entry; they carry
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
checklist (§17).

Diagnostics (admin-gated, mounted at both `/api/diag/*` and `/api/admin/diag/*` because the admin cookie is
scoped to `/api/admin`): `swerv`, `psb`, `kyc-provider`, `egress-ip`, storage and email self-tests, PSB
payload probes, webhook credential generator.

`egress-ip` reports the server's outbound address from two independent echo services, which is what
provider IP allowlists need. It flags when the observed address is unstable (Railway hands out dynamic
egress IPs, see §17).

Gap: the business/KYB review console has no web UI. The approve/reject/submit endpoints exist and are
role-gated but can only be driven by direct API calls.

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

## 15. Build, test and CI

`pnpm run verify` (`scripts/verify.sh`) is the single gate and runs, in order:

1. Lockfile matches every `package.json` (`--frozen-lockfile --lockfile-only`; Railway builds frozen).
2. Typecheck, libraries first (project references).
3. Production dependency audit at critical severity.
4. Tests, one workspace package at a time (`--workspace-concurrency=1`; parallel runs made the PG-backed
   suites flake).
5. Ledger and float invariants under real concurrency. **Skipped unless `LEDGER_TEST_DATABASE_URL` is set**,
   and it skips loudly.
6. Web production builds for both targets, API bundle-boot check, Metro + Hermes mobile compile.

Current counts: api-server ~10,574 tests, web ~1,551, mobile ~3,659.

**GitHub Actions has never executed on this repository.** Every run dies at `startup_failure`
before any job is scheduled, caused by an account-level $0 Actions budget with stop-usage
enabled — not by anything in this repo. `scripts/verify.sh` explains it and is therefore the
only gate. Run `pnpm run verify` before pushing.

A large number of tests read source files and assert on structure. When editing those, strip comments with
the line-anchored form `/^[ \t]*\/\*[\s\S]*?\*\//gm`; an unanchored pattern matches the `/*` inside strings
such as `accept="image/*"` and silently deletes the rest of the file.

---

## 16. Known issues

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

**Airtime/data recipient phone is not normalised** before being sent to 9PSB. The correct field is used and
it is validated as ≥10 characters, but `+234…`/`234…`/10-digit input is not canonicalised, which risks
silent provider rejection.

**`other_banks_enquiry` does not reliably return a beneficiary name** for non-9PSB banks, and the bank-code
choice (`bankCode` vs `nibssBankCode`) for other banks is unconfirmed. Both can produce silent provider
errors.

**Broadband needs re-verification.** It was served by VTpass, which is no longer in the default chain.

**No cable package is currently on sale.** All fourteen cable bouquets are mapped to providers but none has
a `retail_amount`, so the storefront hides them and `resolveVend` refuses `RETAIL_PRICE_UNSET`. This is the
designed behaviour of an unpriced product, not a bug, but it means cable sells nothing until prices are set.
See §6.1.

**Cable has no Flutterwave failover.** The Flutterwave adapter resolves products only from the
`bills_product_map_flw` control key and never reads `bill_catalogue_provider_mappings`, so catalogue-level
Flutterwave rows do not affect delivery. The admin screen's "No Flutterwave backup" warning is therefore
accurate for a different reason than it appears.

Verified sandbox meter/smartcard test values are in `docs/bill-sandbox-test-data.md`.

---

## 17. Outstanding work

### Blocking go-live
- **Rotate every credential handled during development**: provider keys, database password, Railway API
  token, EAS/mobile build token.
- **Flip providers to live**: set `PROVIDER_ENV=live`, supply live base URLs and credentials, replace the
  Flutterwave test key, complete 9PSB production IP whitelisting.
- **Static egress IP.** Provider allowlists need a stable source address. The Railway project is on the
  Hobby plan, where egress IPs are dynamic; Static Outbound IPs is a Pro-plan feature that yields a small
  fixed set (currently three) to allowlist. Whitelisting a Hobby-plan address will break on redeploy. Use
  `GET /api/admin/diag/egress-ip` to read the current address and whether it looks stable.
- **Get the Flutterwave Bills service activated** on the merchant account and confirm whether a funded
  source balance is required.
- **Restore dual control on `PATCH /api/admin/users/:userId/balance`** and re-apply
  `isFinanceAdminMiddleware`. Tracked in `docs/go-live-checklist.md`; the route carries a `PRE-LAUNCH` note.
- **Resolve 9PSB Tier 2 in a real environment**: who approves a `Pending` upgrade, whether
  `account_upgrade` webhooks are enabled for our client, whether a designated test NIN/BVN auto-approves.
- **Verify the remaining 9PSB flows** that sandbox cannot exercise: non-9PSB payouts, other-bank name
  enquiry, live VAS vends.
- **Reconcile tier drift** with 9PSB.
- **Confirm the NDIC deposit-protection claim** and its limit before relying on it in customer copy.

### Functional gaps
- **Set retail prices for the fourteen mapped cable packages** (§6.1). This is what stands between cable
  being fully wired and cable being sellable. Nothing else is missing on the 9PSB path.
- **Seed the Flutterwave product map** for data, electricity and cable (`bills_product_map_flw`). Airtime
  already works with no configuration. Until then those three refund as `unconfigured` when the chain falls
  through to Flutterwave. Preferred fix: teach `flutterwave-bills.ts` to read
  `bill_catalogue_provider_mappings` so there is one source of truth for provider codes instead of two.
- **Confirm the StarTimes product identities with 9PSB** (their ids contradict their amounts) and decide
  whether GOtv Supa stays 9PSB-only.
- **Normalise the airtime/data recipient phone** to canonical 11-digit form before dispatch.
- **Build the admin KYB web console.** Endpoints exist and are role-gated; there is no UI.
- **Attach customer-uploaded documents to the 9PSB corporate payload**, and verify the RC/CAC number
  against a registry (currently unverified).
- **Ultimate as a standalone tier.** Requested for confirmed-volume small businesses transacting above
  ₦2,000,000/day, with an explicit 2–3 business-day volume review, keeping Tier 3 at ₦2,000,000/day for
  fraud control. This touches the tier model, enforcement, labels and an approval SLA. Implement
  deliberately, with tests, before it changes any production limit.
- **Surface `unavailableReason` in both clients** so an unavailable bouquet explains itself instead of
  disappearing from the list. The server already sends `productsAll`; neither client reads it.

### Operational
- **Wire up the ledger concurrency gate.** Set `LEDGER_TEST_DATABASE_URL` to a throwaway PostgreSQL so
  `verify` stops skipping the overspend and float-uniqueness proofs, or run
  `artifacts/api-server/scripts/run-ledger-adversarial.sh`, which starts its own container.
- **Unblock GitHub Actions**, or keep treating `verify.sh` as the only gate.
- **Mobile release builds:** the EAS free tier is exhausted monthly. A paid plan or a maintained local
  build path is needed for reliable releases.

---

## 18. Repository map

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
  migrate_*.ts            boot migrations

lib/db/src/schema/        Drizzle schema (source of truth for the data model)
lib/kyc-tier2/            Tier 2 document + validation model shared by both clients

artifacts/pulsepay-web/src/
  pages/Admin.tsx         admin console shell and tab routing
  components/admin/       one component per admin surface
  pages/                  customer web screens

artifacts/pulsepay-mobile/
  app/                    Expo Router screens
  lib/                    api client, auth, biometrics, receipts

docs/                     provider specs, integration audits, incident write-ups, go-live checklist
scripts/verify.sh         the gate
```

Suggested orientation path: read `lib/db/src/schema/`, then follow one flow end to end. For a bill payment
that is mobile screen → `routes.ts` handler → `bills.ts` dispatch → provider adapter → ledger.

---

## 19. Open questions

Items the code cannot settle:

- Live behaviour of any 9PSB VAS vend, non-9PSB payout, or other-bank name enquiry. Unobservable in sandbox.
- Whether Flutterwave requires a funded source balance for bill vends in test mode, or only in live.
- Production values of runtime flags (`vault_enabled`, `wallet_provisioning_enabled`) and any tier-limit
  override rows.
- Whether full 2FA beyond biometric login and step-up re-auth is intended.
- Whether the NDIC claim via 9PSB holds, and at what limit.
