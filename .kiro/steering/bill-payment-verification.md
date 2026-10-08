---
inclusion: always
---

# Bill-payment verification

For PulsePay airtime, data, electricity, cable, or other provider bill-payment work:

- The active production bill chain is **9PSB primary → Flutterwave fallback** (`PROVIDER_BILLS=psb,flutterwave`). VTpass is retired from customer routing. Do not enable, restore, recommend, or probe VTpass for customer delivery unless the repository owner explicitly reverses this decision; retained VTpass code exists for historical compatibility/reconciliation only.
- Treat older commits, deployment notes, and runtime values that mention `vtpass,psb` as superseded evidence, not current provider policy.

- Do not declare a fix successful from mocks, inferred response-code meanings, static analysis, readiness flags, or deployment health alone.
- Reconstruct and compare the last known working provider configuration and request contract before changing production behavior.
- Verify the exact deployed provider host/environment, credentials presence, debit/float account, request payload, and provider response without exposing secrets or customer PII.
- Use read-only real-provider checks first. Perform a monetary probe only with explicit authorization, an organization-controlled destination/test identifier, the smallest approved amount, and one globally unique reference.
- Never retry an uncertain, timed-out, pending, or unknown vend. Preserve its exact reference and reconcile it with the provider to avoid double delivery.
- Confirm each supported bill type against the real configured provider before reporting end-to-end success. If a type cannot be verified, state it explicitly as unverified.
- Treat sandbox verification and production-provider verification as different claims; name which environment was actually tested.
- Keep customer-facing errors free of provider internals, while retaining a scrubbed exact provider verdict in authorized diagnostics/evidence.
