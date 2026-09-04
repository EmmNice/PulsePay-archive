import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db.js";
import { virtualAccounts } from "@workspace/db";
import { logSecurityEvent } from "./securityTelemetry.js";

/**
 * Refuse to move money for an account that has no provisioned funding account.
 *
 * ## The breach this closes
 *
 * Reported: a customer **with no account number** bought a virtual card and paid bills. That
 * was possible because no guard anywhere required a provisioned account before spending. The
 * full inventory of request guards — `requireKycVerified`, `requirePinForDebit`,
 * `enforceKycLimits`, `enforceComplianceLimits`, `enforceFraudControls`, `requireNoLockout`,
 * `checkPermission`, `requireService` — contains nothing about provisioning. `hasVirtualAccount`
 * existed only as a **reported flag in a response payload**, never as a gate.
 *
 * Why that matters beyond tidiness: the account number is the only route by which a customer
 * can fund the wallet from their own bank. An account without one has a balance that can only
 * have arrived from somewhere other than the customer's own money — a legacy migration, a
 * manual credit, a test fixture, or a bug. Letting that balance be spent on cards and airtime
 * converts an accounting artefact into a real loss, and it is unattributable afterwards because
 * there is no inbound record to reconcile against.
 *
 * ## Why it is a spend guard and not a login guard
 *
 * A customer mid-onboarding, or one whose provisioning failed at 9PSB, must still be able to
 * sign in, see their balance, read their history and complete KYC — that is how they get an
 * account number in the first place. Blocking the session would trap them. So this sits only on
 * the routes that move money OUT.
 *
 * ## Why it accepts any provisioned account, not specifically 9PSB
 *
 * The column is `provider`, holding `psb` today and `legacy` for the pre-migration Wema
 * accounts. This guard asks the narrower, more durable question — "is there an account number
 * this customer could have funded from?" — because a provider rename would otherwise silently
 * disable spending for everybody. Retiring the legacy accounts is a separate, deliberate
 * migration, not something a middleware should decide.
 */
export function requireFundingAccount(getUserId: (req: any) => string) {
  return async (req: any, res: any, next: any): Promise<void> => {
    try {
      const userId = getUserId(req);
      if (!userId) {
        res.status(401).json({ message: "Not signed in" });
        return;
      }

      /*
       * `isNotNull` AND a non-empty check: a row can exist with a null account number while
       * provisioning is in flight, and an empty string has been seen from a provider error path.
       * Either would pass a bare existence test.
       */
      const [account] = await db
        .select({ accountNumber: virtualAccounts.accountNumber })
        .from(virtualAccounts)
        .where(
          and(eq(virtualAccounts.userId, userId), isNotNull(virtualAccounts.accountNumber)),
        )
        .limit(1);

      if (account?.accountNumber && String(account.accountNumber).trim()) {
        next();
        return;
      }

      /*
       * Recorded, because this is the signature of the reported breach and an operator needs to
       * see whether it is still being attempted. `medium`: it is a blocked attempt, not a loss.
       */
      await logSecurityEvent("kyc_bypass_attempt", {
        severity: "medium",
        userId,
        ipAddress: req.ip ?? null,
        endpoint: `${req.method} ${req.path}`,
        details: "Blocked a spend attempt from an account with no provisioned account number",
      }).catch(() => {
        // Telemetry must never be the reason a request fails open.
      });

      res.status(403).json({
        code: "NO_FUNDING_ACCOUNT",
        message:
          "Your account number is still being set up. You'll be able to pay and buy once it's ready — check the home screen to finish setting up.",
      });
    } catch (err) {
      /*
       * Fails CLOSED. Every other guard in this codebase that reads the database to make a
       * decision does the same: if we cannot establish that the customer is allowed to spend,
       * the answer is no. Failing open here would restore exactly the hole being closed, and
       * would do it precisely when the database is unhealthy.
       */
      console.error(
        "[requireFundingAccount] check failed, refusing the request:",
        err instanceof Error ? err.message : "unknown error",
      );
      res.status(503).json({
        code: "ACCOUNT_CHECK_UNAVAILABLE",
        message: "We could not confirm your account just now. Please try again in a moment.",
      });
    }
  };
}
