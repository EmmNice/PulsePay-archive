# PulsePay — Product Requirements Document

**Status:** Living document, describing the platform as it is actually implemented in this repository.
**Audience:** Engineers and stakeholders who need to understand PulsePay's scope, behaviour and readiness.
**Scope note:** This document was produced by auditing the codebase (backend routes and services, the two
web build targets, the mobile app, the database schema, provider integrations and the existing `docs/`).
Every feature is labelled with its implementation status. Where the code could not settle a question, it is
marked **Needs clarification** rather than guessed.

Status labels used throughout:

- **Implemented** — present, wired end to end, and covered by tests or verified behaviour.
- **Partial** — present but incomplete, gated, or missing a surface (e.g. an admin UI).
- **Not implemented** — referenced or planned, but absent.
- **Needs verification** — implemented in code but not confirmable without a live provider/production run.

A recurring, important distinction: **sandbox vs live**. Several provider flows are correct in code but
cannot be exercised in 9PSB's sandbox, so they are marked *Needs verification* rather than *Implemented*.

---

## 1. What PulsePay is and its purpose

PulsePay is a **regulated Nigerian digital wallet** (naira) with value-added services: bank transfers,
airtime, data, electricity, cable TV, broadband, USD virtual cards, and a savings vault. It is a mobile app
(iOS and Android) plus a customer web app and a separate admin console.

PulsePay does **not** hold a banking licence itself. Customer funds sit in a deposit account at **9PSB
(9 Payment Service Bank)**, a licensed Payment Service Bank, which also provides each customer's dedicated
account number and powers transfers and VAS. USD virtual cards are issued by a card programme provider
(Swerv). This arrangement is a load-bearing business constraint, not an implementation detail: customer-facing
copy attributes deposit protection (NDIC) to 9PSB, not to PulsePay.

**Business rule:** customer-facing surfaces must never name the banks/processors/providers behind PulsePay;
to the customer, PulsePay is the bank. (Enforced in the support assistant's prompt and reflected across UI copy.)

---

## 2. User registration and KYC — **Implemented**

**Registration.** Sign up with first/last name, email, phone and a password of **at least 8 characters**
(the only enforced complexity rule). Email and phone are then verified with one-time codes.

**One-time codes.** TTL **10 minutes**, **5 attempts** per code, single-use, bcrypt-hashed at rest; the newest
request supersedes older codes. Phone verification is **mandatory** — the account is not fully usable until it
is done. (Sandbox has a fixed-code bypass for testing.)

**KYC / identity** is provider-verified through 9PSB; there is **no third-party KYC vendor** in the codebase.
The controlling rule (stated in code): *only the provider may raise a KYC tier* — the app never infers a tier
from a form submission (the Tier 3 admin-review step and the Ultimate grant are the deliberate exceptions).

- **BVN (Tier 1):** `9PSB /identity/initiate` with OTP (or FACIAL when a selfie is supplied). Sandbox OTP is
  always `123456`; production OTP goes to the phone tied to the BVN. **Implemented.**
- **NIN + identity document (Tier 2):** `9PSB wallet_upgrade` (WaaS §6a). Four accepted ID types — National ID
  (NIN), Driver's Licence, Voter's Card, International Passport — but **the NIN is required in every case**
  (measured: 9PSB rejects a non-NIN document with `responseCode 96 "nin is required"`). Requires a full
  document bundle (photo, ID front/back, utility bill, address, PEP declaration, etc.). **Implemented in code;
  see §20 for the sandbox blocker.**
- **Address + document (Tier 3):** always reviewed by an admin (no auto-approval). **Implemented.**
- **Business/KYB:** separate flow, see §13 and §22.

**KYC statuses observed:** `kycStatus` (e.g. `PENDING_REVIEW`, `APPROVED`), `identity_status`
(`VERIFIED`, and `SIMULATED` for sandbox-granted Tier 2 — see §20). Name/date-of-birth must match the identity
record; a mismatch fails the check.

---

## 3. Account tiers and limits — **Implemented** (enforced in `api-server/src/limits.ts`)

Three caps per tier: **per-transaction**, **daily** (rolling 24 hours, not calendar day), and **balance cap**
(the most the wallet may ever hold). Only debits with status `completed` count toward the daily total.

| Tier | Name | Per transaction | Daily (rolling 24h) | Max balance |
|-----:|------|----------------:|--------------------:|------------:|
| 0 | Basic | ₦3,000 | ₦3,000 | ₦20,000 |
| 1 | Standard | ₦50,000 | ₦50,000 | ₦300,000 |
| 2 | Pro | ₦100,000 | ₦200,000 | ₦500,000 |
| 3 | Premium | ₦2,000,000 | ₦2,000,000 | ₦5,000,000 |
| — | **Ultimate** (grant on Tier 3) | ₦5,000,000 | ₦5,000,000 | No limit |
| — | **Business** (verified) | Unlimited | Unlimited | Unlimited |

Additional enforced controls:

- **Velocity caps** per tier (payments per hour, amount per hour, payments per day).
- **Device-change ceiling:** a flat **₦20,000/24h** for 24 hours after an account is used on a new device.
- **Configurability:** per-transaction and daily limits are operator-configurable at runtime via
  `card_settings` keys (`tier_{0..3}_{per_txn|daily}_limit_ngn`), **clamped to regulatory ceilings**
  (Tier 3 ceiling is ₦5,000,000). The **balance cap is deliberately not configurable**. Verified against
  production: no override rows exist, so the table above is what is in force.

**Ultimate today is a per-customer limits *grant* on top of Tier 3, applied by admin review** — not a distinct
tier. It raises daily to ₦5,000,000 and uncaps the balance, applies only at Tier 3, and is revoked on demotion.
A requested change to make Ultimate a standalone tier for confirmed-volume small businesses is documented in
§21 as outstanding work (it is a fraud-sensitive limits change and is intentionally not yet implemented).

**Business rule / rationale (from code + owner):** Tier 3 is deliberately ₦2,000,000/day even though 9PSB's
tier 3 permits ₦5,000,000, to reduce fraud; the ₦5,000,000 ceiling is reserved for customers whose volume has
been confirmed, via the Ultimate grant.

---

## 4. NGN wallet and virtual accounts — **Implemented**

- **One naira wallet per user** (`wallets.userId` unique), balance `numeric(10,2)`, currency `NGN`. There is
  **no USD wallet** — USD value lives on cards at the issuer.
- **Balance cap enforced atomically on inbound credit**: the crediting SQL update refuses to exceed the tier
  cap in the same locked statement (no partial credit).
- **Dedicated virtual account (NUBAN) per customer**, provisioned via 9PSB `open_wallet` and confirmed as
  one-account-per-customer. Created as part of reaching Tier 1. The customer funds by bank transfer to this
  account.
- **Inbound-credit safety (quarantine register):** money that would breach the balance cap, cannot be
  attributed to an owner, or arrives for a Post-No-Debit account is **held for a human decision, never
  part-credited and never silently dropped.**

**Needs clarification:** the exact signup call site that first inserts the wallet row (the one-per-user
constraint and creation-at-Tier-1 are confirmed; the precise insertion point was not pinned).

---

## 5. Bank transfers — **Implemented** (live external payout **Needs verification**)

Flow: pick bank → enter account number → **name enquiry** returns the account holder's name to confirm →
enter amount → review fee → authorise with **transaction PIN**. Minimum transfer **₦100**.

- **Fees** are computed by the pricing engine (`pricing.ts`, `admin_pricing_tiers` / brackets), shown before
  confirmation and on the receipt; they are operator-configurable, so no fixed figure is quoted to customers.
- **Name enquiry:** 9PSB `wallet_enquiry` for 9PSB accounts (bank code `120001`), `other_banks_enquiry` for
  other banks. The other-bank name path is **not reliably returning a name** (see §20).
- **States a customer sees:** `completed`, `pending`/`processing` (outcome unknown; auto-re-checked), `failed`,
  `refunded`, `reversed`.
- **No customer-initiated reversal.** A reversal is a claim a person investigates; the app cannot pull back a
  sent transfer.
- **Credential-change cool-off:** after a password/PIN/email/phone change, outgoing transfers pause for a few
  hours (inbound, bills and airtime still work).
- Sandbox is 9PSB-to-9PSB only, so **payouts to other banks cannot be verified until production IP
  whitelisting.**

---

## 6. Airtime and data — **Implemented** (live vend **Needs verification** in 9PSB sandbox)

- **Airtime:** choose network, phone number, amount; delivered in seconds on the happy path.
- **Data:** choose network then plan (plans sourced from the provider catalogue), enter number, pay.
- **Provider chain:** 9PSB → VTpass → Flutterwave (last resort).
- **Refund rule:** a **confirmed** failure auto-refunds the wallet; an **unconfirmed/indeterminate** outcome is
  deliberately **not** refunded (it is re-queried until resolved) — the system never tells a customer a slow
  purchase failed.
- **Convenience fee** may apply, configured per biller type; taken as a single debit with the purchase.
- **Recurring:** airtime/data are routable for existing subscriptions but are **no longer creatable** as new
  recurring items (only cable and electricity are creatable — see §11).

**Known gap (see §20):** the airtime/data recipient phone is the correct field but is **not normalised** before
being sent to 9PSB (validated only as ≥10 chars), a latent silent-rejection risk for non-canonical input.

---

## 7. Electricity — **Implemented** (live vend **Needs verification**)

Choose disco → prepaid/postpaid → meter number → **meter validation** returns the customer name to confirm →
amount → pay. For prepaid, the **token** is returned after the vend and shown on the transaction and in the
confirmation email; there is no token while a purchase is pending (the app shows none rather than inventing one).

- The account holder's **real phone is sent (normalised) as `customerPhone`, never the meter number** (a fixed
  defect). If there is no usable phone, 9PSB is skipped so the chain can fall through.
- 9PSB's sandbox has **no test meter data** (every meter returns `Invalid Account number`), so electricity
  currently completes via **VTpass** in sandbox. **Needs verification** against live 9PSB.

---

## 8. Cable / DStv — **Implemented** (live vend **Needs verification**)

Choose provider → smartcard/IUC → **validation** → select package → pay. The bouquet is chosen from an explicit
per-provider mapping; the system **refuses to infer a package from the price**.

- Same phone-handling fix as electricity (customer phone, never the smartcard).
- **Bill catalogue pricing rule:** a package is purchasable only once it has a **retail price** set; an unpriced
  product is deliberately **not purchasable** (protects against charging a guessed amount). At least one product
  (GOtv Smallie) is currently unpriced and therefore not purchasable (see §20).

---

## 9. Broadband services — **Implemented** (live vend **Needs verification**)

Smile/Spectranet-style broadband via VTpass. The broadband **account id** (the thing topped up) and the
customer's **contact phone** are correctly kept as separate fields so confirmation reaches a person. 9PSB is
bypassed for broadband.

---

## 10. USD virtual cards and card management — **Implemented** (issuer live behaviour **Needs verification**)

Issued by the card programme provider (Swerv). **Eligibility: Tier 2 (full KYC).**

- **Statuses:** card `status` (active/frozen/terminated + pending/provisioning states) and a separate
  `syncStatus` (`CONFIRMED`/`PENDING`/`FAILED`/`UNKNOWN`) expressing confidence that our record matches the
  issuer. `UNKNOWN` is the card-side "we do not know yet".
- **Funding/withdrawal:** move money wallet → card (a dollar conversion applies, shown before confirming; card
  funding counts against the wallet's daily allowance) and card → wallet. An **indeterminate** issuer response
  (`ISSUER_INDETERMINATE`) is held and reconciled rather than guessed.
- **Freeze / unfreeze / terminate:** freeze/unfreeze are self-service; **termination is permanent and
  irreversible**, and a terminated card's balance is not spendable (move funds off first). Some freezes (risk
  review, reported lost/compromised device, account block) are not liftable from the app and require support.
- **Decline reasons** are enumerated with customer-facing guidance (insufficient card balance, wrong details,
  expired, unsupported merchant, over limit, timeout — timeout explicitly means "not charged").
- **Fees** (creation, maintenance, FX margin, some declines) are configured in `card_settings` and shown at the
  point of action; no fixed figures are quoted.

---

## 11. Savings / Vault — **Implemented**

- **Create / deposit / withdraw** are atomic wallet operations (locked row + conditional balance update). A
  withdrawal creates a **pending payout with a 30-minute cancellable hold**, then settles.
- **Early-break penalty: 2.5%** of principal when breaking a locked vault before its target date, computed from
  a single source of truth so the preview, the charge and the settlement cannot diverge. Running a lock to
  maturity costs nothing.
- **Locked vs flexible:** locked vaults **auto-pay to the wallet on maturity** via an hourly sweep (no hold);
  flexible vaults are withdrawn manually.
- **Schedulers run in production** (started during route registration at boot): payout settlement every ~60s,
  maturity sweep hourly.
- Vault balance is **not** counted toward KYC limits or the balance cap.
- **Notes:** a `vault_savings.interest_rate` column is stored (`7.00`) but **unused** — vaults pay no interest;
  an unused `depositToVault` storage method exists (no callers). Gated by a `vault_enabled` flag (default on).

---

## 12. Transactions, receipts and notifications — **Implemented**

- **History** lists every wallet movement with amount, date, purpose, a reference, and balance before/after.
- **Receipts:** shareable PDF/HTML, rendered offline from one shared builder so every surface agrees. Recent
  privacy hardening: bill receipts no longer print the payer's wallet number, transfer account numbers are
  **masked to the last four digits** on customer-facing receipts (admin keeps full numbers), and the prepaid
  electricity token is its own field rather than concatenated into the description.
- **References:** a full UUID is stored; a short, grouped form is shown to customers. Internal reconciliation
  references are hidden from receipts.
- **Notifications:** dual-channel in-app + email for transactions, security events and subscription events;
  push for renewals/dunning.

---

## 13. Admin panel — **Implemented** (with gaps)

Separate admin build target (`APP_TARGET=admin`). Role-gated: super-admin, compliance-admin, support-admin,
with audit logging on sensitive actions.

- **Implemented:** tier-limit configuration; support AI centre (knowledge base training + match preview),
  human-handoff queue (claim/resolve), account lookup, and a password-confirmed contact reveal that writes a
  security event; transaction trace; fraud/compliance controls.
- **Partial:** the **business/KYB review console has no web UI** — the approve/reject/submit-to-provider
  endpoints exist and are role-gated, but can currently only be driven by direct API calls.

---

## 14. Provider integrations and primary/fallback routing — **Implemented** (routing) / **Needs verification** (live)

- **9PSB (WaaS + VAS):** wallets, dedicated NUBAN, name enquiry, transfers/payouts, airtime, data, bills,
  inbound-credit webhook, KYC (BVN/NIN), corporate onboarding.
- **VTpass:** bills fallback and the electricity/cable price catalogue.
- **Swerv:** USD card issuance and management.
- **Flutterwave:** card funding and last-resort bill fallback.
- **Bill routing chain:** `9PSB → VTpass → Flutterwave`. A `pending`/validation failure at one provider is
  reported `unconfigured` so the chain can try the next, **without ever double-vending**.
- **Environment:** `PROVIDER_ENV` unset defaults every provider to **sandbox**; `VTPASS_BASE_URL` unset defaults
  to the VTpass sandbox. Going live is a deliberate configuration change (see §21).

---

## 15. Transaction states — pending / timeout / failed / success — **Implemented**

- **Authoritative "money moved" set:** `completed/complete/success/successful/delivered/settled`. A row with no
  status is treated as **not** settled.
- **Indeterminate handling:** `pending` + an indeterminate marker (or a provider timeout) means **"do not
  refund yet"**. These are re-queried on a **backoff that widens from ~2 minutes to a ~6-hour cap**.
- **Reconcilers** resolve uncertainty on a schedule: bills (~10-minute sweep), card funding/withdrawal, inbound
  funding, idempotency, and KYC-upgrade. On the ticket side, `AWAITING_PROVIDER` is the honest "the ball is with
  the partner" state.
- **Idempotency:** a repeated attempt returns the original result; where the first outcome is genuinely unknown,
  the retry is refused (`409 IDEMPOTENCY_INDETERMINATE`) rather than risking a second charge.

---

## 16. Refunds, reversals, reconciliation and financial safety — **Implemented**

- **Automatic refund** on a **confirmed** failure (bill or transfer), returning the full debit including any
  fee, guarded by a duplicate-refund unique index so the same failure cannot be refunded twice.
- **No automatic refund on an indeterminate outcome** — the design's core safety rule, so a customer never gets
  both the service and their money back.
- **Money-in-flight binding** after a debit prevents a retry from charging twice.
- **Quarantine/suspense register** for inbound money a human must decide on.
- The assistant and support surfaces are prohibited from claiming money was sent/received/refunded/reversed
  unless authoritative system data supports it.

---

## 17. Authentication, PIN, biometrics and security — **Implemented**

- **Password:** minimum 8 characters; reset via emailed code (10-minute TTL).
- **Login lockout:** **5 failed attempts → 24-hour** sign-in lock (self-clearing).
- **Transaction PIN:** required for money-out; **4 wrong attempts → 24-hour** money-out pause (sign-in, balance
  and history still available). Set/change/reset are identity-confirmed; a change triggers the transfer cool-off.
- **Biometrics:** biometric login supported on mobile.
- **Device binding / step-up:** new-device use imposes the ₦20,000/24h ceiling; some actions re-confirm identity
  even when signed in.
- **PND (Post-No-Debit):** outgoing payments held during a review (with a specific customer message).
- **Security events** are logged and surfaced; customers are told PulsePay never asks for PIN/OTP/password.

**Needs verification:** whether full 2FA (beyond biometric login and step-up re-auth) is offered — not confirmed
in this audit.

---

## 18. Features that are completed — **Implemented**

Registration & OTP; BVN (Tier 1) and the tier/limit engine with velocity and device-change controls; NGN wallet
+ dedicated NUBAN; inbound-credit quarantine; bank transfers with name enquiry, PIN and fee preview; airtime,
data, electricity, cable and broadband purchase flows with the provider fallback chain and confirmed-vs-
indeterminate refund handling; bill catalogue with retail pricing; USD virtual cards (create/fund/withdraw/
freeze/unfreeze/terminate) gated at Tier 2; savings vault with early-break penalty, maturity sweep and payout
settlement; subscriptions/recurring cable & electricity with a dunning ladder; shareable receipts with privacy
masking; transaction history and notifications; support AI with a database-backed knowledge base and human
handoff; role-based admin with audit logging and configurable tier limits.

---

## 19. Features that are partially implemented — **Partial**

- **Business / CAC (KYB):** customer application (mobile) + API + admin decision endpoints + 9PSB corporate
  payload builder exist, but: **no admin web console**, **customer-uploaded documents are not auto-attached to
  the 9PSB corporate payload**, and **the RC/CAC number is not verified** against any registry. No web
  customer-facing business flow.
- **Ultimate as a standalone tier:** currently a Tier-3 limits grant, not a distinct tier (see §21).
- **Subscriptions:** cable/electricity are creatable; airtime/data are routable but not creatable as new
  recurring items.

---

## 20. Known bugs / issues

- **Tier 2 does not complete in 9PSB's sandbox.** A correct `wallet_upgrade` is accepted and parks at `Pending`
  indefinitely; `wallet_enquiry` still reports tier 1. No `account_upgrade` webhook has ever arrived, and the
  `approvalStatus` field is inert. **This is a 9PSB sandbox limitation, not an integration fault** — the payload
  and field-reads are correct. It blocks card UAT (cards need Tier 2).
- **A sandbox Tier-2 auto-complete workaround exists** (double-gated: refuses against a live host, and off unless
  explicitly enabled), which marks affected accounts `identity_status = SIMULATED`. Two such accounts exist in
  production data and should be cleaned up before go-live.
- **Tier drift:** at least one real customer is Tier 3 (with an Ultimate grant) in PulsePay while 9PSB still
  holds the wallet at tier 1. Our limits are enforced correctly, but the two records disagree.
- **Airtime/data phone not normalised** before 9PSB — correct field, but not canonicalised to 11 digits; a
  silent-rejection risk for `+234…`/`234…`/10-digit input.
- **`other_banks_enquiry` name path** does not reliably return a beneficiary name for non-9PSB banks, and the
  **bank-code choice** (`bankCode` vs `nibssBankCode`) for other banks is unconfirmed — both can cause silent
  provider errors. So **Tier 2 is not the only unverified 9PSB flow.**
- **Provider environment defaults to sandbox** (`PROVIDER_ENV` unset, `VTPASS_BASE_URL` unset). Live traffic
  would run against sandbox until these are set.
- **GOtv Smallie** has no retail price and is therefore not purchasable.
- **Documented reference data:** verified sandbox test meter/smartcard values live in
  `docs/bill-sandbox-test-data.md`.

---

## 21. Outstanding work required before production

- **Rotate credentials** that have been handled during development (provider tokens, database password, any
  mobile-build access token).
- **Flip to live providers:** set `PROVIDER_ENV=live`, set explicit live base URLs (notably `VTPASS_BASE_URL`),
  complete 9PSB **production IP whitelisting**, and provide live credentials.
- **Resolve 9PSB Tier 2** in a real environment (who approves a `Pending` upgrade, whether `account_upgrade`
  webhooks are enabled for our client, whether a designated test NIN/BVN auto-approves) — and verify the other
  open 9PSB flows (other-bank name enquiry, non-9PSB payouts, live VAS vend).
- **Ultimate as a standalone tier (requested):** make Ultimate a distinct tier positioned for confirmed-volume
  small businesses transacting above ₦2,000,000/day, with an explicit **2–3 business-day review/approval**
  (volume confirmation), keeping Tier 3 at ₦2,000,000/day for fraud control. This is a fraud-sensitive limits
  and workflow change touching the tier model, enforcement, labels and the approval SLA, and should be
  implemented deliberately with tests before it changes any production limit.
- **Build the admin KYB web console** and **wire customer-uploaded documents into the 9PSB corporate payload**;
  confirm CAC alignment with 9PSB corporate onboarding in a real environment.
- **Normalise the airtime/data phone** before sending to 9PSB.
- **Clean up the SIMULATED Tier-2 accounts** and reconcile any tier drift with 9PSB.
- **Confirm the NDIC deposit-protection claim** (attributed to 9PSB) and its limit before relying on it in
  customer copy.
- **Mobile builds:** the EAS free build tier is exhausted monthly; a paid plan or a maintained local build path
  is required for reliable release builds.

---

## 22. Important business rules and constraints already established in the codebase

- **Only the provider raises a KYC tier.** The app never grants a tier from a form; the exceptions are the Tier 3
  admin review and the Ultimate limits grant.
- **Never assert money movement without authoritative data.** No surface may claim money was sent, received,
  refunded, reversed, credited or restored unless the system record supports it.
- **Confirmed vs indeterminate refunds:** auto-refund only on a confirmed failure; never refund an unknown
  outcome (re-query instead).
- **Unpriced products are not purchasable**, and a bill package's identity is never inferred from its price.
- **Never expose provider identities to customers** — PulsePay is the bank to the customer.
- **One wallet per user; dedicated NUBAN per customer**; inbound money over the cap or unattributable is
  quarantined, never part-credited.
- **The NIN is required for every Tier 2 upgrade**, whichever ID document is chosen.
- **Tier 3 is ₦2,000,000/day by policy** (below 9PSB's ₦5,000,000 ceiling) to reduce fraud; the higher ceiling is
  reserved for confirmed-volume customers via Ultimate.
- **Card termination is irreversible**; move funds off first.
- **Receipts are shareable artifacts**, so they mask account numbers and never disclose the wallet balance.

---

## Appendix A — Repository map (for a new engineer)

- **Backend API:** `artifacts/api-server/` — `src/routes/routes.ts` (HTTP surface and the vault/subscription
  schedulers), `src/limits.ts` (tiers), `src/psb-waas.ts` + `src/psb-vas.ts` + `src/psb-bills.ts` (9PSB),
  `src/vtpass-bills.ts`, `src/bills.ts` (routing), `src/vault/`, `src/subscriptions/`, `src/support/` (assistant
  + KB + handoff), `src/business/` (KYB), `src/webhooks/`.
- **Database schema:** `lib/db/src/schema/` (Drizzle), with boot migrations in `artifacts/api-server/src/migrate_*.ts`.
- **Web (customer + admin, one codebase, two build targets):** `artifacts/pulsepay-web/` — build with
  `APP_TARGET=customer` or `APP_TARGET=admin`.
- **Mobile:** `artifacts/pulsepay-mobile/` (Expo/React Native).
- **Shared packages:** `lib/` (e.g. `lib/kyc-tier2/` holds the Tier 2 document/validation model shared by both
  clients).
- **Deeper references:** the `docs/` folder contains provider specs, integration audits, incident write-ups and
  the verified sandbox test data.

## Appendix B — What could not be determined from the codebase (Needs clarification)

- Live/production success of any 9PSB VAS vend, external (non-9PSB) payout, and the other-bank name enquiry —
  all unobservable in sandbox.
- The production value of runtime service flags (e.g. `vault_enabled`) and configured tier-limit overrides.
- The exact wallet-row creation call site at signup.
- Whether full 2FA (beyond biometric login and step-up re-auth) is offered.
- Whether the NDIC deposit-protection claim (via 9PSB) holds, and at what limit.
