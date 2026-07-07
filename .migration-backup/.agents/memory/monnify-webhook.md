---
name: Monnify webhook payload
description: Correct field paths for Monnify SUCCESSFUL_TRANSACTION webhook for reserved accounts
---

- accountReference: `eventData.product.reference` (NOT `eventData.accountReference`)
- amountPaid: `eventData.amountPaid` or `eventData.settledAmount`
- customerName: `eventData.customer.name` or `eventData.paymentSourceInformation[0].accountName`
- productType: `eventData.product.type === "RESERVED_ACCOUNT"` identifies reserved account credits
- HMAC signature: header `monnify-signature`, HMAC-SHA512 of raw body with MONNIFY_SECRET_KEY
- rawBody is available via req.rawBody (captured in express.json verify callback in index.ts)

**Why:** Monnify wraps reserved account metadata under eventData.product, not at the top level.
