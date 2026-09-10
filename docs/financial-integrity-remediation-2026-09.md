# Financial-integrity remediation — September 2026

**Period:** 2026-09-09 → 2026-09-10
**Scope:** virtual-card money integrity (NGN + USD), the wallet ledger, transfer
references, FX pricing, and the customer-facing card experience.
**Prime directive observed throughout:** no balance was patched, no money was moved
without explicit owner approval, no financial record was deleted, and no
"production ready" claim is made beyond what the evidence supports.

This document is the closing report for the engagement that began with the
handover in PR #476 and the incident record
`docs/incident-2026-09-09-ngn-card-unbacked-balance.md`. It states what was
changed, what money moved, what was verified and how, and — most importantly —
what remains open and needs the owner.

---

## 1. How findings are classified

Every finding below carries one of four states. The distinction is deliberate:
a green test suite is not the same claim as "exercised against production," and
neither is the same as "a person still has to decide."

| Tier | Meaning |
|---|---|
| **V — Fixed & production-verified** | Corrected, and confirmed against real production data or a customer-initiated end-to-end run. |
| **T — Fixed & test-verified** | Corrected; the full suite (and mutation tests on every new financial assertion) passes, but the path has not yet been exercised in production. |
| **D — Detected & instrumented** | Not a code defect to fix but a condition to surveil; a detector now records it. It will self-record on its first production sweep. |
| **O — Open; needs the owner** | Blocked on a money decision, an external dependency, or a credential action only the owner can take. |

---

## 2. What actually moved (all owner-approved)

Real customer money was corrected only after explicit approval, and each figure
was derived twice from independent ledgers that had to agree before execution.

| Correction | Amount | Mechanism | Evidence |
|---|---|---|---|
| Transfer refunds (3 unsettled) | **₦2,250** | deferred-replay credit, `null` provider path | wallet ledger |
| NGN card reversal | **₦2,998** | `cards/ledgerReversal.ts`, ledgers agreed | wallet txn 161 |
| USD card ledger recovery | **$1.00** | replay of the dropped creation credit | `ref_gSw6EwyGpCxcBJY3T1vh` |

After these, **both virtual cards reconcile exactly three ways** (issuer =
stored = ledger). No other balance was touched.

---

## 3. Shipped work (merged to `main`)

29 pull requests, #477–#497 (no #485). Grouped by theme; every one carries its
own reasoning in the commit body.

### Virtual-card money integrity
- **#478** card balance follows the issuer, so a funding is not double-counted
- **#481** forensic record: the NGN card balance was never held by the issuer
- **#482** containment gate for NGN card money movement (default off)
- **#483** card balance-drift detector + funding reconciliation queue
- **#484** fund/withdraw naira cards **at the issuer**, not in local arithmetic
- **#486** scope the reversal recomputation to one card *(a defect in my own first fix, caught by running it against production)*
- **#487** arm the stale-balance guard on pre-existing cards *(ditto)*
- **#488** fix the funding dedupe + make drift honour a reversal *(ditto)*
- **#489** guard the `QueryResult`-as-array bug class repo-wide

### FX, rounding, references
- **#491** refuse to convert without an operator rate, instead of inventing one
- **#492** round money symmetrically at the provider boundary, both directions
- **#493** random customer-facing transfer reference; every refund linked to its transfer
- **#494** name the currency card money is in, instead of assuming dollars

### Wallet ledger
- **#496** detect when a wallet's stored balance disagrees with its own ledger
- **#497** cap the per-biller convenience fee at the subscription mandate headroom

### Customer experience
- **#477** transfers carry the beneficiary's name; a refusal is not a receipt
- **#490** wait for a freeze to settle instead of explaining the half-state
- **#495** keep the card-section PIN unlocked while the customer stays inside it

*(Earlier PRs #467–#476 predate this remediation and are the handover baseline.)*

---

## 4. Migrations added

All registered **non-fatally** at boot: they hold findings *about* money, not
money, so a DDL failure degrades a detector to logging rather than failing the
boot.

| Migration | Creates |
|---|---|
| `migrate_card_reconciliation.ts` | `card_balance_drift`, `card_funding_reconciliation`, `card_ledger_reversals` |
| `migrate_wallet_drift.ts` | `wallet_balance_drift` |
| `migrate_transfer_reference.ts` | `bank_transfers.public_reference` + uniqueness |

Each migration's literal DDL is mirrored by the drizzle model, and a test fails
if the two diverge (`walletDriftDdlMirrorsModel.test.ts` and equivalents).

---

## 5. Detectors now watching (tier D)

Two sweeps run on a 30-minute cadence, off the request path, **detect-only** —
they read, compare, record and alarm once per incident, and never write a
balance or move money. This restraint is the point: the faults being recovered
from were automated processes that moved money on no evidence.

- **Card balance drift** (`cards/driftSweep.ts`): issuer vs stored vs ledger, per
  provider-backed card. Catches the class of the ₦3,000→₦1 incident within
  minutes of the first funding.
- **Wallet balance drift** (`wallet/driftSweep.ts`): stored balance vs the
  running-balance snapshot chain, per wallet. Catches the class of the wallet-1
  ₦5,000 gap, localised to the exact pair of straddling rows.

---

## 6. Verification

- **Full gate green:** 353 api-server + 57 web + 133 mobile test files; **8,412
  api-server tests** passing.
- **Mutation-tested:** every new financial assertion was checked by reverting the
  fix one mutation at a time and confirming a test fails. Across this engagement,
  no surviving mutants remain on the new financial code.
- **Customer-initiated end-to-end (tier V):** NGN ₦1,000 funding → PROCESSING →
  alert → recon row → webhook → settled; USD $1.31 at ₦1,522.50/$ → settled. Final
  reconciliation NGN 1001=1001=1001, USD 3.65=3.65=3.65.
- **Three of my own errors were found by running code against production data, not
  by the suite** (#486, #487, #488). That is recorded deliberately: it is why a
  green suite is reported as tier T, not tier V.

---

## 7. Corrections to my own earlier claims

Honesty about the record:

1. **FX is operator-configured.** An earlier note said it was not; it is, in
   `card_settings` (`fx_base_rate`, `fx_markup_rate`, and the withdrawal pair). I
   had queried the wrong table (`bank_controls`).
2. **The real FX round-trip is −9.43%, not −2.96%.** Funding at ₦1,522.50/$ and
   withdrawal at ₦1,379.00/$ is a gross spread of 10.41%. It is a **business
   pricing decision**, not exploitable, and not a defect — but the earlier figure
   was wrong.

---

## 8. Open items — these need the owner (tier O)

Nothing below is a code change I can safely make alone.

1. **Rotate the Railway and Expo tokens** shared at the start of the engagement.
   They remain un-rotated. I cannot hold new secrets safely; please rotate on your
   side. **(Highest priority — credential hygiene.)**
2. **Wallet-1 ₦5,000 gap.** The detector (#496) will open a
   `wallet_balance_drift` row localising it to the two straddling transaction ids
   on its first production sweep. Whether to credit the customer, and from which
   account, is a money decision for you — the detector preserves the evidence and
   patches nothing.
3. **~~The unexplained ₦5,000 "System Adjustment" (wallet txn 115).~~ RESOLVED
   2026-09-10.** The owner confirmed this was their own test self-credit, not an
   anomaly. It is distinct from the wallet-1 drift gap in item 2 (a ₦5,000
   *decrease* between two rows, not a credit). No action needed.
4. **9PSB inbound webhook — code conforms; the block is provider-side.** On
   2026-09-10 9PSB confirmed the inbound-webhook contract in writing, and the
   handler (`webhooks/PsbInboundWebhook.ts` + `handleInboundWebhook.ts`) already
   matches it: the exact ack body `{success:true, status:"success", code:"00",
   message:"Acknowledged"}` (lowercase `status`), both the SHORT and LONG
   `event=transfer` shapes, the reversal event (RVSL narration), the meter-token
   event, and account-upgrade — with the authoritative reference taken from
   `nipsessionid` (SHORT) / `transaction.externalreference` (LONG). Their verbatim
   samples are now pinned as regression fixtures in
   `__tests__/psb-documented-payloads.test.ts` so the handler cannot drift from
   the confirmed contract. What remains is **not code**: 9PSB must register the
   callback URL against the sandbox WAAS client; their sandbox appears to fire
   webhooks only for genuine third-party NIP inflows, not the self-credits used in
   testing; and `wallet_transactions` is production-only (the empty sandbox
   `message: []` is expected, not a defect). Full inbound end-to-end verification
   is therefore provider-gated.
5. **9PSB sandbox disbursement float is empty** (`responseCode 51`), so an
   outbound transfer cannot succeed end-to-end in sandbox. Separate from the
   inbound item above; also needs the provider, not code.
6. **Vault early-break penalty (2.5%) stays deploy-configured, deliberately.**
   Making it a live control would reintroduce cross-client mis-selling drift (the
   rate is mirrored into the mobile bundle and AI prompts, which cannot read a
   server control live). If you want it tunable without a deploy, that is a larger
   change spanning the mobile app, to be scoped separately.

---

## 9. The honest readiness statement

The two virtual cards reconcile three ways; the money-movement paths for both
currencies now reach the issuer and are covered by tests, mutation tests, and
customer-initiated end-to-end runs; drift on both cards and wallets is now
detected rather than discoverable only by a customer. That is a materially
different system from the one described in the 2026-09-09 incident.

It is **not** a blanket "production ready." The card and wallet money paths are
in good standing; the transfer path cannot be fully verified end-to-end while the
9PSB sandbox float is empty; and the open items in §8 — the tokens especially —
are real. Going live remains a deliberate decision, and the provider-environment
work (#473) makes it a key swap that cannot happen by accident.
