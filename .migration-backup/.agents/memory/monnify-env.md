---
name: Monnify base URL
description: URL auto-selects production vs sandbox based on whether keys are present
---

Logic: if MONNIFY_API_KEY + MONNIFY_SECRET_KEY + MONNIFY_CONTRACT_CODE all set → use https://api.monnify.com
Otherwise → https://sandbox.monnify.com
Can always be overridden with MONNIFY_BASE_URL env var.

**Why:** Prevents accidentally hitting sandbox when live keys are configured.
