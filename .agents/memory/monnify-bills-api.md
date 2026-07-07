---
name: Monnify Bills Payment API contract
description: Exact endpoints/payloads for Monnify VAS bills (airtime, data, electricity, cable) + gotchas
---

# Monnify Bills Payment API

Base URL: `https://sandbox.monnify.com` (test) / `https://api.monnify.com` (live) — reuse
`getToken()` + `monnifyRequest()` in server/monnify.ts (Bearer token auth).

**Activation gotcha:** Bills Payment is NOT enabled on a Monnify merchant by default — the merchant
must email integration-support@monnify.com to activate it. If vend/discovery 403/errors, this is why.

## Flow: discover → validate → vend → requery
1. GET `/api/v1/vas/bills-payment/biller-categories` → responseBody.content[].{code,name} (e.g. ELECTRICITY, DATA, CABLE_TV)
2. GET `/api/v1/vas/bills-payment/billers?categoryCode=CABLE_TV` → billers with {code,name}
3. GET `/api/v1/vas/bills-payment/biller-products?biller_code=AIRTEL` → products with {code (productCode), name, ...}
4. POST `/api/v1/vas/bills-payment/validate-customer` body `{productCode, customerId}` →
   responseBody.{customerName, priceType (OPEN|FIXED), price?, vendInstruction:{requireValidationRef, validationReference?}}
5. POST `/api/v1/vas/bills-payment/vend` body `{productCode, customerId, amount, reference (YOUR unique ref, REQUIRED), validationReference?(only if requireValidationRef), emailAddress?, phoneNumber?}` →
   responseBody.{vendReference, transactionReference, vendStatus (SUCCESS|IN_PROGRESS|FAILED), payableAmount, commission, ...}
6. GET `/api/v1/vas/bills-payment/requery?reference=<yourRefOrTxRef>` → responseBody.vendStatus (terminal check)

Envelope on all: `{requestSuccessful, responseMessage, responseCode ("0"=ok, "99"=error), responseBody}`.

## Critical gotchas
- Vend field is `amount` (NOT `vendAmount`) and `reference` is REQUIRED + must be unique per tx (idempotency).
- `productCode`/`billerCode` are Monnify's dynamic catalog codes (e.g. airtime "11"/"245", biller "AIRTEL") —
  they are NOT our internal network ids. Must map network/disco/package → Monnify productCode via a
  config the admin can edit (or runtime discovery), never hardcode blindly.
- Only send `validationReference` when validate-customer returned requireValidationRef:true (airtime/open = false; electricity meter = true).
- On IN_PROGRESS: poll requery to a terminal state; on FAILED/timeout → auto-refund the wallet.
