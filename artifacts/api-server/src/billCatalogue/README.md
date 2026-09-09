# The PulsePay bill catalogue

PulsePay owns the **storefront**. The provider owns the **price** and the **vend**.

That sentence is the whole architecture, and every decision below follows from it.

| PulsePay decides | The provider decides |
| --- | --- |
| Which billers appear | The live price |
| Which packages we offer | The vend code that actually buys it |
| Display names, descriptions | Whether it is still sold at all |
| Categories, ordering, featured | Final validation and fulfilment |
| Active / inactive visibility | |
| Which provider vends each product | |

There is **no price column anywhere** in these tables, and `migrate_bill_catalogue.test.ts` asserts
that against the DDL. If a pricing or markup feature is built later it has to be a separate,
deliberate decision — the test is what forces that conversation instead of a column appearing quietly.

## Resolution order

```
PulsePay catalogue  →  provider catalogue  →  an honest refusal
```

For **display** (`resolveStorefront`):

1. We have an **active** biller row → our presentation wins, it is shown.
2. We have an **inactive or archived** row → hidden, whatever the provider offers.
3. We have **no row** → the provider's biller passes through unchanged.

and within a shown biller:

4. We have products configured → **only** those, in our order and naming.
5. We have none configured → the provider's packages pass through unchanged.

### Why 3 and 5 are pass-through

This is the decision most worth arguing with, so it is stated rather than buried.

"Strict mode" — show nothing that is not configured — is tidier and would have been wrong to switch
on by default. It would have emptied the cable screen on the deploy that introduced this table, for
every customer, until an operator had typed in forty bouquets. Pass-through means the feature shipped
as a no-op and an operator takes over one biller at a time, which is also how they find out whether
their configuration is right.

Hiding a specific product is a first-class action: configure it, then disable it. What is
deliberately **not** possible is hiding something by silence.

## Three kinds of unavailable

Collapsing these is the failure this layer exists to prevent.

| Question | Whose | Where answered |
| --- | --- | --- |
| **display** — can we show the storefront? | ours | our database |
| **price** — can we quote a figure? | theirs | a live provider read |
| **vend** — can we take the money? | both | mapping + price + provider health |

A screen listing bouquets with "price unavailable, try again" is honest and useful. A screen showing
nothing because a price lookup failed is the defect. A screen showing a **guessed** price is worse
than both, and there is no code path that produces one.

## The price gate

`resolveVend` takes `quotedAmount` — what the customer was shown — and **never charges it**. The only
figure that can be debited is one read from the provider inside that call.

If the live price has moved by more than `PRICE_DRIFT_TOLERANCE_NGN` (₦1), the vend is **refused**
with `PRICE_CHANGED` and the new figure, so the client can re-confirm.

This is a behaviour change. The old cable route logged `cable_price_mismatch` telemetry and charged
the catalogue price, reasoning that a stale client build should not block a purchase. It should when
the difference is real: the customer pressed Confirm against a number, and debiting a different one
without asking again is not theirs to consent to. A rounding-sized difference still passes.

## Provider mapping is separate from presentation

```
PulsePay product                  Provider mapping
  publicId:    gotv-jolli           provider:              psb
  displayName: GOtv Jolli           providerBillerId:      CW-GOTV
  sortOrder:   2                    providerProductCode:   CB204
  isActive:    true                 priority:              100
```

A provider re-coding a bouquet is a one-row fix. A mapping targets **either** a biller or a product,
enforced by a CHECK — electricity has no package to address, so its mapping is biller-level; cable
needs both, and the product row inherits the biller id from its biller-level companion so an operator
does not repeat it on forty bouquets.

Exactly **one active mapping per (provider, target)**, enforced by a partial unique index. Two would
make "which code do we vend with?" undecidable at the moment of a debit — the `KAEDCO`-resolving-to-
`AEDC` collision expressed as a constraint instead of a regex.

## Wire-critical values

Never change these for presentation. `displayName` exists for that.

- **Biller `publicId`** — `DSTV`, `GOTV`, `Startimes` are pinned by the zod enum on
  `POST /api/cable/pay`; the eight disco ids are pinned by `DISCO_ID_TUPLE`, which also builds both
  apps' tiles. Renaming one is a payment failure and a broken tile.
- **Product `publicId`** — the `planName` slug. Historic ledger rows carry it, `resolveCataloguePrice`
  matches on it, and both clients build React keys and testIDs from it. The admin API normalises input
  through `slugifyPlanName`, so "Compact Plus" becomes `compact-plus`.

## Backwards compatibility with the old mappings

`PUT /api/admin/bills/mapping` and the `bills_product_map_9psb` / `bills_product_map_vtpass` blobs
**keep working and stay authoritative for anything this catalogue has not mapped**.

`legacyBridge.ts` reads them; it never copies them. Copying would make two writable sources of truth
for the same fact, and an operator who edited the old endpoint afterwards would see their change
accepted, take effect nowhere, and have no way to tell — close to the shape of the VTpass electricity
incident, where a configuration surface existed and governed nothing.

`GET /api/admin/bill-catalogue/legacy-mappings` shows what a product currently resolves through, so an
operator can see what they are about to replace before they replace it.

## Admin workflow

Adopting a biller, in the order that keeps it buyable throughout:

1. **Look.** `GET /api/admin/bill-catalogue/billers?category=cable` — `productCount` vs `mappedCount`
   tells you whether a biller is half-configured. `providerAvailable: false` means the provider is
   unreachable right now, not that it sells nothing.
2. **Adopt packages.** `GET .../billers/:id/products` returns `providerPackages` with
   `configured: false` on the ones you have not taken over, and their real slugs and codes — so you
   adopt rather than retype. A configured product with `withdrawn: true` is one the provider has
   stopped selling.
3. **Create** with `POST .../products`. The slug is normalised for you; the response returns
   `normalisedPublicId` so you can see what it became.
4. **Map** with `PUT .../mappings` (upsert — there can only be one active mapping per pair). Put the
   provider biller id on a biller-level mapping once, and the vend code on each product.
5. **Order** with `POST .../billers/:id/reorder` — positions come from the array index, so the request
   cannot describe two products at position 3.
6. **Preview** with `GET .../preview?category=cable`. This calls the *same* `resolveStorefront` the
   customer route calls, not a re-render of your admin rows — a preview built from admin data would
   confirm what you just typed and prove nothing about what a customer sees.
7. **Enable** last. A biller switched on with 3 of 40 packages mapped puts 37 unbuyable rows on screen.

Disable to hide (reversible, keeps ordering and mappings). Archive to tidy up (also suppresses
pass-through, refused while live products remain). **Nothing is ever hard-deleted** — a ledger row
from last year names a product by its public id, and a mapping is how a historic transaction's
provider code was resolved.

## Authorization and audit

- Reads: `bills.catalogue.read` — operations, technical, auditor.
- Writes: `bills.catalogue.manage` — operations, super_admin.

Deliberately separate from `providers.*`: curating a bouquet list is merchandising and belongs to
operations, whereas re-pointing a provider integration does not. Bundling them would mean anyone who
could rename "DStv Padi" could also change which vendor takes the money.

Every write records **before and after** through the existing `auditLog`. The `/api/admin` audit
middleware already records the request, which answers "what did they send" and not "what did that
replace" — and after an incident the second question is the one that matters. One audit trail with two
levels of detail; a second audit table would be one more place to look and one more chance to look in
the wrong one.

## Files

| File | Job |
| --- | --- |
| `types.ts` | Shapes, refusal reasons, customer-facing copy for each |
| `repository.ts` | Every read and write of the four tables |
| `resolve.ts` | `resolveStorefront` (display) and `resolveVend` (purchase) |
| `wire.ts` | The storefront in the shape the existing clients already parse |
| `legacyBridge.ts` | Reads the old `bank_controls` maps as a fallback |
| `adminRoutes.ts` | The admin HTTP surface |
| `../migrate_bill_catalogue.ts` | Idempotent DDL + the first-run seed |

## Gotcha for anyone editing the schema

`lib/db` is a **composite** TypeScript project and `api-server` has a project reference to it, so
api-server type-checks against `lib/db/dist/*.d.ts` — not the source. After changing `schema.ts` you
must run:

```bash
cd lib/db && npx tsc --build
```

Otherwise api-server reports `Module '@workspace/db' has no exported member 'X'` for a table that is
plainly declared.
