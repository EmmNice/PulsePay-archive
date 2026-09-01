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

import { isProduction, looksLikeSandboxUrl } from "./env";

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

/** Set once, so a misconfigured deploy is reported a single time. */
let productionMisuseReported = false;

/**
 * Record that a self-approval flag was set somewhere it must not be, once per process.
 *
 * A console warning in a log stream is not a discovery mechanism — that lesson is
 * already recorded in `kyc_upgrade_status_unrecognised`. Somebody needs to know that KYC
 * settings capable of self-certifying a tier have reached this environment.
 */
function reportProductionMisuse(value: string, why: string): void {
  if (productionMisuseReported) return;
  productionMisuseReported = true;
  void import("./securityTelemetry")
    .then(({ logSecurityEvent }) =>
      logSecurityEvent("kyc_upgrade_self_approval_blocked", {
        endpoint: "config:PSB_UPGRADE_APPROVAL_STATUS",
        details:
          `PSB_UPGRADE_APPROVAL_STATUS was set to "${value}" and was IGNORED. ${why} ` +
          `This field is 9PSB's nominal mechanism for declaring an upgrade outcome without a ` +
          `review; sending it against live 9PSB would let PulsePay self-certify Tier 2, raising ` +
          `balance caps and unlocking virtual cards with no identity check. Its presence means ` +
          `sandbox configuration has reached this environment — audit what else came with it.`,
      }),
    )
    // Never let a telemetry failure change what the caller returns: the refusal has
    // already happened, and it is the refusal that matters.
    .catch(() => {});
}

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

  /*
   * ── The gate that was missing ──────────────────────────────────────────────
   *
   * `isProduction` alone was the wrong question, and wrong in the dangerous direction.
   *
   * `NODE_ENV=development` pointed at LIVE 9PSB passed that check and would have sent a
   * self-declared KYC outcome for real customers. The check meant to protect real people
   * never asked whether real people were involved. Meanwhile this very deployment runs
   * `NODE_ENV=production` against 9PSB's SANDBOX (http://102.216.128.75:9090), so the
   * check also refused it where it was harmless.
   *
   * What matters is which 9PSB is on the other end. A non-sandbox host is treated as
   * live and refused outright, whatever NODE_ENV claims.
   */
  const baseUrl = String(process.env.PSB_BASE_URL ?? "").trim();
  if (!baseUrl || !looksLikeSandboxUrl(baseUrl)) {
    console.error(
      `[PsbUpgradeApproval] PSB_UPGRADE_APPROVAL_STATUS is set but PSB_BASE_URL ` +
        `("${baseUrl || "unset"}") is not a recognised sandbox host, so it has been IGNORED. ` +
        `This field lets the caller state the outcome of a KYC upgrade and must never be sent ` +
        `to live 9PSB.`,
    );
    reportProductionMisuse(
      value,
      `PSB_BASE_URL was "${baseUrl || "unset"}", which is not a recognised sandbox host.`,
    );
    return undefined;
  }

  if (isProduction) {
    /*
     * Still refused when the deployment calls itself production, even though the host
     * check above has already established we are pointed at a sandbox.
     *
     * Kept as a second, independent condition on purpose. The two checks fail in
     * different directions — one asks "who is on the other end", the other asks "what
     * does this deployment think it is" — and for a switch that can self-certify a KYC
     * tier, requiring both to agree is the right cost.
     */
    console.error(
      "[PsbUpgradeApproval] PSB_UPGRADE_APPROVAL_STATUS is set in PRODUCTION and has " +
        "been IGNORED. This field lets the caller state the outcome of a KYC upgrade " +
        "and must never be sent against live customers. Remove it from the production " +
        "environment.",
    );
    reportProductionMisuse(value, "The deployment reports itself as production.");
    return undefined;
  }

  /*
   * ── Measured 1 September 2026: THIS FIELD DOES NOTHING ─────────────────────
   *
   * Tested against 9PSB's sandbox on the account that had been stuck since 25 August,
   * with eleven values: APPROVED, Approved, approved, COMPLETED, SUCCESSFUL, APPROVE,
   * ACCEPTED, 1, true, Y, YES. Every one returned "Your request is now under review" and
   * left `upgrade_status` reporting "Pending". A control submission with the field
   * omitted behaved identically, so the field is not the variable.
   *
   * It is left wired because 9PSB may implement it, and because the guards above are
   * worth keeping either way. But it is NOT the answer to "why does Tier 2 never
   * complete in the sandbox", and nothing should be built on the assumption that setting
   * it will help. The working answer is src/kyc/tier2Sandbox.ts.
   */
  console.log(
    `[PsbUpgradeApproval] Sending approvalStatus="${value}" with wallet_upgrade ` +
      `(non-production only). NOTE: measured to have no effect on 9PSB's sandbox — see ` +
      `the note in this file before relying on it.`,
  );
  return value;
}

/** Whether the sandbox self-approval path is active. Reported by the diag route. */
export function upgradeApprovalStatusConfigured(): boolean {
  return upgradeApprovalStatus() !== undefined;
}
