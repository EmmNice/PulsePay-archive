---
name: Monnify & Allawee dev mode
description: Both external service clients degrade gracefully when API keys are absent; how to go live.
---

# Monnify & Allawee Dev Mode

**Rule:** Neither client throws on startup when keys are missing — they log a warning and return mock/approved responses so the app stays functional in development.

**Why:** The Replit environment doesn't have MONNIFY_API_KEY / MONNIFY_SECRET_KEY / MONNIFY_CONTRACT_CODE / ALLAWEE_API_KEY set. Hard-failing would break every new developer session.

**How to apply:**
- `server/monnify.ts` — checks for env vars at import time; all methods return mock success responses (BVN auto-approved, virtual accounts created with fake numbers) when in dev mode.
- `server/allawee.ts` — checks for ALLAWEE_API_KEY; returns mock card objects in dev mode.
- To go live: set the env vars via Replit Secrets. The clients auto-switch to live API calls.
- Required secrets: `MONNIFY_API_KEY`, `MONNIFY_SECRET_KEY`, `MONNIFY_CONTRACT_CODE`, `ALLAWEE_API_KEY`
