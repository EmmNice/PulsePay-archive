import { db } from "./db";
import { users } from "@shared/models/auth";
import { eq } from "drizzle-orm";
import { sendEmail } from "./email";
import { storage } from "./storage";
import { logSecurityEvent, getClientIp } from "./securityTelemetry";

/**
 * Format a numeric amount as Nigerian Naira string.
 * e.g. formatAmount(1500) => "₦1,500.00"
 */
export function formatAmount(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Fetch user email+name and send an email notification (non-blocking, never throws).
 */
export async function notifyUser(userId: string, subject: string, html: string): Promise<void> {
  try {
    const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
    if (u?.email) sendEmail({ to: u.email, subject, html }).catch(() => {});
  } catch (_) {}
}

/**
 * Fetch user email and firstName for inline email construction in route handlers.
 */
export async function getUserEmailInfo(userId: string): Promise<{ email: string | null; firstName: string | null }> {
  const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
  return { email: u?.email ?? null, firstName: u?.firstName ?? null };
}

/**
 * Standard error response handler for wallet/transaction routes.
 * Maps "Insufficient balance" errors to 400, everything else to 500.
 */
export function handleWalletError(res: any, err: any, fallbackMessage: string): void {
  const status = err.message?.startsWith("Insufficient") ? 400 : 500;
  res.status(status).json({ message: err.message || fallbackMessage });
}

/**
 * Factory for role-based admin middleware.
 * Reduces the 5 near-identical admin role middlewares into a single reusable function.
 *
 * @param roleName - Human-readable role name for error messages (e.g. "Finance Admin")
 * @param roleCheck - Function that checks whether the user has the required role
 */
export function createRoleMiddleware(
  roleName: string,
  roleCheck: (user: any) => boolean,
) {
  const SUPER_ADMIN_ID = process.env.ADMIN_USER_ID || "61070832";

  return async (req: any, res: any, next: any) => {
    const userId = req.localUser?.id || req.session?.userId || req.user?.claims?.sub;
    if (!userId) return res.status(401).json({ message: "Unauthorized" });
    if (userId === SUPER_ADMIN_ID) return next();
    const userRecord = await storage.getUserById(userId);
    if (userRecord && roleCheck(userRecord)) return next();
    logSecurityEvent("admin_forbidden", {
      userId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      details: `Insufficient role: ${roleName} required`,
    });
    return res.status(403).json({ message: `${roleName} access required for this action.` });
  };
}
