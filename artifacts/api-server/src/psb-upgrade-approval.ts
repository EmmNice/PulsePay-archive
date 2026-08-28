/**
 * ─────────────────────────────────────────────────────────────────────────────
 * `approvalStatus` on 9PSB's `wallet_upgrade` — sandbox only, never production.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why this exists
 *
 * 9PSB's own Postman collection lists `approvalStatus` in the `wallet_upgrade`
 * request body. We declare it in `WalletUpgradeParams` and have never populated it,
 * because the collection gives it as a bare `"<string>"` with no vocabulary and no
 * example — see docs/9psb-waas-doc-vs-code.md §3.
 *
 * 9PSB have since said Tier 2 CAN be completed automatically in the sandbox. This
 * field is the most plausible mechanism: in sandbox it would let the caller state the
 * outcome instead of waiting for a human review that, in sandbox, never happens.
 * That is a guess about their implementation, which is exactly why the value is
 * configuration rather than a constant — the moment 9PSB name it, it can be set and
 * tested without a code change or a deploy.
 *
 * ## Why it is hard-blocked in production
 *
 * Because the thing it does, if the guess is right, is let PulsePay declare the
 * outcome of its own KYC review.
 *
 * Tier 2 raises a customer's balance cap and unlocks a virtual card. A field that
 * self-certifies that upgrade is not a testing convenience in production, it is a
 * bypass of the identity check the tier represents — and it would be a bypass with no
 * trace, because the resulting upgrade would look exactly like a legitimate one.
 * There is no environment variable an operator could set that makes that acceptable,
 * so `isProduction` refuses it outright rather than trusting the value to be sensible.
 *
 * A production deployment that HAS the variable set is a misconfiguration worth
 * shouting about, not silently ignoring: it means somebody copied sandbox settings
 * into a live environment, and whatever else came with them is now also live.
 */

import { isProduction } from "./env";

/*
 * `logSecurityEvent` is imported LAZILY, inside the production branch below.
 *
 * A top-level import here reaches `./securityTelemetry` → `./db`, which builds a
 * connection pool at module load and throws without `DATABASE_URL`. Because
 * `PsbAdapter` imports this module, that turned the payment adapter into something
 * that cannot be loaded without a database — and it immediately broke two existing
 * suites (`PaymentService.test.ts`, `cards/currency-provider-routing.test.ts`) that
 * legitimately test provider routing with no database at all.
 *
 * Deferring the import keeps this module free of I/O dependencies, which is what lets
 * it be read from a pure unit test and keeps the adapter's import graph honest. The
 * telemetry write is fire-and-forget on a path that runs at most once per process.
 */

/** Set once, so a misconfigured production deploy is reported a single time. */
let productionMisuseReported = false;

/**
 * The `approvalStatus` to send with a wallet upgrade, or `undefined` to omit it.
 *
 * Omitting is the default and the current shipped behaviour. Nothing changes for any
 * environment that does not set `PSB_UPGRADE_APPROVAL_STATUS`.
 */
export function upgradeApprovalStatus(): string | undefined {
  const raw = process.env.PSB_UPGRADE_APPROVAL_STATUS;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return undefined;

  if (isProduction) {
    /*
     * Refused, and reported as a security event rather than only logged.
     *
     * A console warning in a production log stream is not a discovery mechanism —
     * that lesson is already recorded in `kyc_upgrade_status_unrecognised`. Somebody
     * needs to know that live KYC settings contain a sandbox self-approval flag.
     */
    console.error(
      "[PsbUpgradeApproval] PSB_UPGRADE_APPROVAL_STATUS is set in PRODUCTION and has " +
        "been IGNORED. This field lets the caller state the outcome of a KYC upgrade " +
        "and must never be sent against live customers. Remove it from the production " +
        "environment.",
    );
    if (!productionMisuseReported) {
      productionMisuseReported = true;
      void import("./securityTelemetry")
        .then(({ logSecurityEvent }) =>
          logSecurityEvent("kyc_upgrade_self_approval_blocked", {
            endpoint: "config:PSB_UPGRADE_APPROVAL_STATUS",
            details:
              `PSB_UPGRADE_APPROVAL_STATUS was set to "${value}" in a production ` +
              `environment and was ignored. This field is 9PSB's sandbox mechanism for ` +
              `declaring an upgrade outcome without a review; sending it in production ` +
              `would let PulsePay self-certify Tier 2, raising balance caps and unlocking ` +
              `virtual cards without an identity check. Its presence means sandbox ` +
              `configuration has reached a live environment — audit what else came with it.`,
          }),
        )
        // Never let a telemetry failure change what this function returns: the refusal
        // has already happened, and it is the refusal that matters.
        .catch(() => {});
    }
    return undefined;
  }

  console.log(
    `[PsbUpgradeApproval] Sending approvalStatus="${value}" with wallet_upgrade ` +
      `(non-production only).`,
  );
  return value;
}

/** Whether the sandbox self-approval path is active. Reported by the diag route. */
export function upgradeApprovalStatusConfigured(): boolean {
  return upgradeApprovalStatus() !== undefined;
}
