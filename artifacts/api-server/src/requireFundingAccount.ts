import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db.js";
import { virtualAccounts } from "@workspace/db";
import { logSecurityEvent } from "./securityTelemetry.js";

export function requireFundingAccount(getUserId: (req: any) => string) {
  return async (req: any, res: any, next: any): Promise<void> => {
    try {
      const userId = getUserId(req);
      if (!userId) {
        res.status(401).json({ message: "Not signed in" });
        return;
      }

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

      await logSecurityEvent("kyc_bypass_attempt", {
        severity: "medium",
        userId,
        ipAddress: req.ip ?? null,
        endpoint: `${req.method} ${req.path}`,
        details: "Blocked a spend attempt from an account with no provisioned account number",
      }).catch(() => {
      });

      res.status(403).json({
        code: "NO_FUNDING_ACCOUNT",
        message:
          "Your account number is still being set up. You'll be able to pay and buy once it's ready — check the home screen to finish setting up.",
      });
    } catch (err) {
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
