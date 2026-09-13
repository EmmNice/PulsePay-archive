# Cable provider mappings — what was written, and how each pairing was verified

On **2026-09-13** the fourteen cable packages that had no provider mapping were given one. This file
is the provenance record for those rows, because they were written by an operations script rather
than through the admin console and therefore have **no `BILL_CATALOGUE_MAPPING_UPSERT` audit entry**.
Every row carries `created_by = updated_by = 'ops-script:cable-mapping-2026-09-11'` (the literal
string, so it is greppable in the table; the probes themselves ran on 2026-09-13).

No `retail_amount` was written. All fourteen products remain **NOT PURCHASABLE** by design.

## What is a mapping, and what it is not

A mapping answers one question: *which provider product code vends this PulsePay package.* It says
nothing about price. `resolveVend` refuses `RETAIL_PRICE_UNSET` before it ever looks at a mapping, so
adding these rows made nothing sellable and changed nothing a customer can see — the customer-facing
`packages` array in `GET /api/bills/catalogue` filters on `amount !== null`.

The reason a product-level row is required at all: since the amount charged is PulsePay's retail
price, the amount can no longer identify a bouquet at the provider. Each provider must be handed its
own code, or the fallback provider gets asked for a code the primary uses.

## The confirmed pairings

`psb` is priority 100 (primary), `vtpass` priority 200 (fallback).

| PulsePay `public_id` | 9PSB (100) | VTpass (200) |
|---|---|---|
| `dstv-confam-n11-000` | `ng_dstv_nnj2e36` | `dstv-confam` |
| `dstv-compact-n19-000` | `ng_dstv_compe36` | `dstv79` |
| `dstv-compact-plus-n30-000` | `ng_dstv_comple36` | `dstv7` |
| `gotv-jinja-bouquet-3-300` | `GOTVNJ1` | `gotv-jinja` |
| `gotv-smallie-4-175-quarterly` | `GOLITE` | `gotv-lite-3months` |
| `gotv-jolli-bouquet-4-850` | `GOTVNJ2` | `gotv-jolli` |
| `gotv-max-7-200` | `GOTVMAX` | `gotv-max` |
| `gotv-supa-9-600` | `GOTVSUPA` | *none published* |
| `gotv-smallie-12-300-yearly` | `GOLTANL` | `gotv-lite-1year` |
| `gotv-supa-plus-15-700` | `GOTVSUPAPLUS` | `gotv-supa-plus` |
| `dttnovaweekly-n700` | `DTT_Nova_Weekly` | deliberately unmapped |
| `dthnovaweekly-n700` | `DTH_Nova_Weekly` | deliberately unmapped |
| `shs-payment-n700-daily` | `S130-Daily` | deliberately unmapped |
| `shs-payment-n1300-1daily` | `S350-Daily` | deliberately unmapped |

## How the 9PSB codes were established — two independent methods agreeing

**Method 1 — exact name and amount.** 9PSB publishes each item's name and amount on
`/vas/api/v1/billspayment/fields/{billerId}`. For all fourteen, their `itemName` and `amount` match
our `display_name` and the naira figure embedded in it byte for byte. Our catalogue was originally
imported from theirs, which is why.

**Method 2 — the slug gate, arrived at differently.** `resolveVend` refuses `PRODUCT_WITHDRAWN`
unless the aggregated catalogue contains a package whose `planName` equals
`slugifyPlanName(our public_id)`. That catalogue is built from 9PSB only. Resolving all eighteen
cable products through that path yields, for each one, exactly the `itemId` recorded above — an
exact match for all eighteen, no reliance on the contained-segment fallback.

Two derivations from different data, in agreement. Neither used price to establish identity.

## How the VTpass codes were established — and why fewer of them exist

VTpass codes were matched on **name only**, from `/api/service-variations`. Its sandbox prices are
stale and were explicitly not used: it publishes GOtv Max at ₦3,600 against a real ₦7,200, and DStv
Compact at ₦7,900 against ₦19,000. A price match would have been evidence of nothing.

`gotv-lite*` is GOtv's pre-rename branding for Smallie, paired on **duration** — monthly, 3 months,
1 year — and confirmed by the operator. The already-live `gotv-smallie-1-575-monthly` row used the
same equivalence before this change.

Two gaps, left as gaps:

- **GOtv Supa** — VTpass publishes seven GOtv variations and none is Supa. 9PSB-only, no failover.
- **All StarTimes** — VTpass has no DTT/DTH concept. `nova-weekly` (₦300) and `nova-dish-weekly`
  (₦650) *look* like the terrestrial and dish pairs, but VTpass never uses those labels, so the
  identity is unconfirmed and nothing was written. StarTimes is 9PSB-only until someone confirms it.
  A wrong bouquet here is not refundable: the decoder keeps it.

## Open question for 9PSB

Their StarTimes item ids contradict their own amounts: **`S130-Daily` is the ₦700 package** and
**`S350-Daily` is the ₦1,300 package**. Matching was done on name and amount and the digits in the id
ignored. Confirm before these go on sale.

## Fail-closed pre-flight

The script aborted as a whole unless every one of these held for every planned row: the product
exists, is active, is not archived, still has `retail_amount IS NULL` (so a live priced row could not
be touched), has an active biller-level companion row for that provider to inherit
`provider_biller_id` from, and **the code is present in that provider's currently published
catalogue**. A single failure wrote nothing.

The write itself mirrored `PUT /api/admin/bill-catalogue/mappings`: one transaction, and any existing
active row for the same `(provider, product)` deactivated rather than deleted, because a superseded
row is how a historic transaction's provider code stays resolvable. The two unique indexes are
partial (`WHERE is_active = true`) and so cannot serve as an `ON CONFLICT` arbiter — supersession is
the only correct shape.

Result: 23 rows inserted, 0 superseded, `retail_amount` untouched, 4 of 18 cable packages purchasable
before and after.

## Before go-live

Every provider figure behind this work came from **sandbox**. Codes usually carry over to production
but that is an assumption, not a fact. Re-run the verification against live with `PROVIDER_ENV=live`
and an explicit `VTPASS_BASE_URL` before the first real vend, and set retail prices against live
costs. A provider price is a COST; it is never charged to a customer.
