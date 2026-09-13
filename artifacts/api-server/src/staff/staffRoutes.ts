/**
 * The staff console API — its own auth, onboarding, management and passkeys, under `/api/staff`.
 *
 * This router is the second half of the standalone staff identity. It never calls the customer
 * auth stack (`isAuthenticated`, `getUserId`, `req.user`) and never touches the `users` table: a
 * staff member signs in here with their corporate email and staff password, completes a staff
 * second factor, and receives a staff session — all keyed on `staff_accounts.id`.
 *
 * Route families:
 *   /api/staff/auth/*      login → second-factor → session (email OTP or passkey), logout, session
 *   /api/staff/invites/*   super-admin issues invites; invitees verify + accept (set password)
 *   /api/staff/accounts/*  super-admin lists staff, changes status and roles (escalation-guarded)
 *   /api/staff/webauthn/*  passkey enrolment for the signed-in staff member
 *   /api/staff/me          the caller's own identity + authority
 */
import crypto from "crypto";

import bcrypt from "bcryptjs";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Express, Request, Response } from "express";
import rateLimit from "express-rate-limit";

import { staffAccounts as staffAccountsTable, staffInvites } from "@workspace/db";

import { db } from "../db";
import { isProduction } from "../env";
import { emailDeliverable, sendEmail } from "../email/send";
import { getClientIp } from "../securityTelemetry";
import {
  ASSIGNABLE_DEPARTMENTS,
  readDepartment,
  readFullName,
} from "../admin/staffId";
import {
  clearStaffOtp,
  countOtherActiveSuperAdmins,
  createStaffAccount,
  getStaffAccountByEmail,
  getStaffAccountById,
  incrementStaffOtpAttempts,
  lockStaffNameOnFirstSignIn,
  normaliseEmail,
  readStaffOtp,
  recordStaffLogin,
  setStaffOtp,
  setStaffPassword,
  setStaffRoles,
  setStaffProfile,
  verifyPassword,
  setStaffStatus,
  staffConsoleAccess,
  toStaffIdentity,
} from "./staffAccounts";
import {
  assertNotLastSuperAdmin,
  assertStaffRoleChangeAllowed,
  describeStaffAuthority,
  isStaffRole,
  isSuperAdminRole,
  normaliseRoles,
  StaffPrivilegeError,
  STAFF_ROLES,
  type StaffRole,
} from "./staffPermissions";
import { createStaffWebauthnService, staffSecondFactorPolicy, STAFF_CHALLENGE_TTL_MS } from "./staffWebauthn";
import { staffWebauthnDbStore } from "./staffAccounts";
import { recordStaffAudit } from "./staffAudit";
import { resolveStaffAuthSubject, requireStaffPermission, staffGate } from "./staffGate";
import {
  issueStaffChallengeToken,
  issueStaffToken,
} from "./staff-token";
import { setStaffSessionCookie, clearStaffSessionCookie } from "./staff-session";

const webauthn = createStaffWebauthnService({ store: staffWebauthnDbStore });

/** Passkey enforcement. Off by default so the first staff member can complete OTP and enrol. */
function staffPasskeyEnforced(): boolean {
  return (process.env.STAFF_WEBAUTHN_REQUIRED ?? "").trim().toLowerCase() === "true";
}

async function secondFactorForStaff(staffAccountId: string): Promise<"passkey" | "otp" | "enrolment_required"> {
  return staffSecondFactorPolicy({
    hasPasskey: await webauthn.hasPasskey(staffAccountId),
    enforcementOn: staffPasskeyEnforced(),
  });
}

const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_LOCK_MS = 60 * 1000;

function consoleBaseUrl(): string {
  return (process.env.STAFF_CONSOLE_URL || "https://staff.pulsepay.com.ng").replace(/\/+$/, "");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function internalError(res: Response, e: any): void {
  console.error(`[StaffRoutes] ${e?.message ?? e}`);
  if (!res.headersSent) res.status(500).json({ message: "Something went wrong." });
}

/** Validate a roles array from a request body into clean, known roles (at least one). */
function readRoles(raw: unknown): { roles: StaffRole[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "At least one role is required." };
  const roles: StaffRole[] = [];
  for (const r of raw) {
    if (!isStaffRole(r)) return { error: `Unknown role: ${String(r)}` };
    if (!roles.includes(r)) roles.push(r);
  }
  return { roles };
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please wait and try again." },
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please wait and try again." },
});

export function registerStaffRoutes(app: Express): void {
  /* ── Auth: password → second factor → session ─────────────────────────────── */

  app.post("/api/staff/auth/login", authLimiter, async (req: Request, res: Response) => {
    try {
      const email = normaliseEmail(req.body?.email);
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!email || !password) {
        res.status(400).json({ message: "Email and password are required." });
        return;
      }

      const account = await getStaffAccountByEmail(email);
      // Generic failure for a missing account or wrong password — no enumeration of who is staff.
      const bcryptOk = account?.passwordHash ? await bcrypt.compare(password, account.passwordHash) : false;
      if (!account || !bcryptOk) {
        res.status(401).json({ code: "STAFF_LOGIN_FAILED", message: "Invalid email or password." });
        return;
      }

      // Password proven — now the account must actually be allowed in.
      const access = staffConsoleAccess(account);
      if (!access.ok) {
        res.status(403).json({ code: access.code, message: access.message });
        return;
      }

      const challengeToken = issueStaffChallengeToken(account.id);
      if (!challengeToken) {
        res.status(503).json({ code: "STAFF_UNAVAILABLE", message: "The staff console is unavailable." });
        return;
      }
      const secondFactor = await secondFactorForStaff(account.id);
      await recordStaffAudit({
        actorStaffId: account.staffId,
        action: "STAFF_LOGIN_PASSWORD_OK",
        ipAddress: getClientIp(req),
        metadata: { secondFactor },
      });
      res.json({ staffAccountId: account.id, staffId: account.staffId, secondFactor, challengeToken });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/second-factor", otpLimiter, async (req: Request, res: Response) => {
    try {
      const id = resolveStaffAuthSubject(req);
      if (!id) {
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      res.json({ factor: await secondFactorForStaff(id) });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/otp/send", otpLimiter, async (req: Request, res: Response) => {
    try {
      const id = resolveStaffAuthSubject(req);
      if (!id) {
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const account = await getStaffAccountById(id);
      if (!account || !staffConsoleAccess(account).ok) {
        res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Not permitted." });
        return;
      }

      // A passkey holder may not fall back to OTP; enforcement-on with no passkey must enrol.
      const factor = await secondFactorForStaff(id);
      if (factor !== "otp") {
        res.status(403).json({
          code: factor === "passkey" ? "STAFF_WEBAUTHN_REQUIRED" : "STAFF_WEBAUTHN_ENROLMENT_REQUIRED",
          message:
            factor === "passkey"
              ? "Sign in with your security key or device passkey."
              : "A passkey is required. Ask a super administrator to enrol you.",
        });
        return;
      }

      // One code per 60s.
      const existing = await readStaffOtp(id);
      if (existing && existing.expiresAt.getTime() - Date.now() > OTP_TTL_MS - OTP_RESEND_LOCK_MS) {
        res.status(429).json({ message: "A code was just sent. Please wait before requesting another." });
        return;
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      const codeHash = await bcrypt.hash(code, 10);
      await setStaffOtp(id, codeHash, new Date(Date.now() + OTP_TTL_MS));

      const html = `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
          <h1 style="font-size:20px">PulsePay Staff — sign-in code</h1>
          <p>Your one-time code is:</p>
          <div style="font-size:32px;font-weight:800;letter-spacing:8px">${code}</div>
          <p style="color:#888;font-size:12px">Expires in 5 minutes. Do not share it with anyone.</p>
        </div>`;

      if (emailDeliverable()) {
        await sendEmail({ to: account.email, subject: `PulsePay Staff code — ${code}`, html });
        res.json({ sent: true });
        return;
      }
      if (isProduction) {
        res.status(503).json({ message: "Could not send your code. Contact your administrator." });
        return;
      }
      // Non-production only: the code is returned where a developer can use it.
      res.json({ sent: true, dev_code: code });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/otp/verify", otpLimiter, async (req: Request, res: Response) => {
    try {
      const id = resolveStaffAuthSubject(req);
      if (!id) {
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const account = await getStaffAccountById(id);
      if (!account || !staffConsoleAccess(account).ok) {
        res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Not permitted." });
        return;
      }
      if ((await secondFactorForStaff(id)) !== "otp") {
        res.status(403).json({ code: "STAFF_WEBAUTHN_REQUIRED", message: "Use your passkey to sign in." });
        return;
      }

      const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
      if (!code) {
        res.status(400).json({ message: "Enter the code from your email." });
        return;
      }

      const stored = await readStaffOtp(id);
      if (!stored) {
        res.status(400).json({ message: "No code found. Request a new one." });
        return;
      }
      if (stored.expiresAt < new Date()) {
        await clearStaffOtp(id);
        res.status(400).json({ message: "That code has expired. Request a new one." });
        return;
      }

      const attempts = await incrementStaffOtpAttempts(id);
      if (attempts > 5) {
        await clearStaffOtp(id);
        res.status(429).json({ message: "Too many attempts. Request a new code." });
        return;
      }

      if (!(await bcrypt.compare(code, stored.hash))) {
        res.status(400).json({ message: `Invalid code. ${Math.max(0, 5 - attempts)} attempts remaining.` });
        return;
      }

      await clearStaffOtp(id);
      await recordStaffLogin(id);
      await lockStaffNameOnFirstSignIn(id);
      if (!setStaffSessionCookie(res, req, id)) {
        res.status(503).json({ code: "STAFF_UNAVAILABLE", message: "The staff console is unavailable." });
        return;
      }
      const staffToken = issueStaffToken(id);
      await recordStaffAudit({
        actorStaffId: account.staffId,
        action: "STAFF_SIGNIN_OTP",
        ipAddress: getClientIp(req),
      });
      res.json({ verified: true, staffToken });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/webauthn/login/options", otpLimiter, async (req: Request, res: Response) => {
    try {
      const id = resolveStaffAuthSubject(req);
      if (!id) {
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const account = await getStaffAccountById(id);
      if (!account || !staffConsoleAccess(account).ok) {
        res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Not permitted." });
        return;
      }
      const options = await webauthn.beginAuthentication(id);
      if (!options) {
        res.status(409).json({ code: "STAFF_WEBAUTHN_NOT_ENROLLED", message: "No passkey is registered for this account." });
        return;
      }
      res.json({ options, expiresInMs: STAFF_CHALLENGE_TTL_MS });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/webauthn/login/verify", otpLimiter, async (req: Request, res: Response) => {
    try {
      const id = resolveStaffAuthSubject(req);
      if (!id) {
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const account = await getStaffAccountById(id);
      if (!account || !staffConsoleAccess(account).ok) {
        res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Not permitted." });
        return;
      }
      const result = await webauthn.completeAuthentication(id, req.body?.response);
      if (!result.ok) {
        await recordStaffAudit({
          actorStaffId: account.staffId,
          action: "STAFF_WEBAUTHN_AUTH_FAIL",
          ipAddress: getClientIp(req),
          metadata: { reason: result.reason },
        });
        res.status(401).json({ code: "STAFF_WEBAUTHN_FAILED", message: "That passkey could not be verified." });
        return;
      }
      await recordStaffLogin(id);
      await lockStaffNameOnFirstSignIn(id);
      if (!setStaffSessionCookie(res, req, id)) {
        res.status(503).json({ code: "STAFF_UNAVAILABLE", message: "The staff console is unavailable." });
        return;
      }
      const staffToken = issueStaffToken(id);
      await recordStaffAudit({ actorStaffId: account.staffId, action: "STAFF_SIGNIN_PASSKEY", ipAddress: getClientIp(req) });
      res.json({ verified: true, staffToken, factor: "passkey" });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/auth/logout", (req: Request, res: Response) => {
    clearStaffSessionCookie(res);
    res.json({ ok: true });
  });

  /*
   * Change your own staff password. Behind the gate (a live staff session), and requires the
   * CURRENT password as a step-up — holding a session is not enough to change the credential, so a
   * walked-up unlocked laptop cannot re-key the account. This is how a staff member replaces a
   * bootstrap/invite password with one of their own, without env vars and without anyone else
   * seeing it.
   */
  app.post("/api/staff/auth/change-password", staffGate, async (req: Request, res: Response) => {
    try {
      const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
      const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
      if (!newPassword || newPassword.length < 8) {
        res.status(400).json({ message: "Your new password must be at least 8 characters." });
        return;
      }
      if (newPassword === currentPassword) {
        res.status(400).json({ message: "Choose a password different from your current one." });
        return;
      }
      const account = await getStaffAccountById(req.staff!.id);
      if (!account) {
        res.status(404).json({ message: "Account not found." });
        return;
      }
      if (!(await verifyPassword(currentPassword, account.passwordHash))) {
        res.status(400).json({ code: "STAFF_BAD_PASSWORD", message: "Your current password is incorrect." });
        return;
      }
      // Already ACTIVE — do not change status, only the credential.
      await setStaffPassword(req.staff!.id, newPassword, { activate: false });
      await recordStaffAudit({
        actorStaffId: req.staff!.staffId,
        action: "STAFF_PASSWORD_CHANGE",
        targetType: "staff_account",
        targetId: req.staff!.id,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.get("/api/staff/auth/session", staffGate, (req: Request, res: Response) => {
    res.json({ staff: req.staff, authority: describeStaffAuthority(normaliseRoles(req.staff?.roles)) });
  });

  app.get("/api/staff/me", staffGate, (req: Request, res: Response) => {
    res.json({ staff: req.staff, authority: describeStaffAuthority(normaliseRoles(req.staff?.roles)) });
  });

  /* ── Passkey enrolment for the signed-in staff member ─────────────────────── */

  app.post("/api/staff/webauthn/register/options", staffGate, async (req: Request, res: Response) => {
    try {
      const options = await webauthn.beginRegistration(req.staff!.id, req.staff!.email);
      res.json({ options, expiresInMs: STAFF_CHALLENGE_TTL_MS });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/webauthn/register/verify", staffGate, async (req: Request, res: Response) => {
    try {
      const result = await webauthn.completeRegistration(req.staff!.id, req.body?.response, req.body?.deviceLabel);
      if (!result.ok) {
        res.status(400).json({ code: "STAFF_WEBAUTHN_REGISTRATION_FAILED", reason: result.reason });
        return;
      }
      await recordStaffAudit({
        actorStaffId: req.staff!.staffId,
        action: "STAFF_WEBAUTHN_REGISTER",
        targetType: "staff_account",
        targetId: req.staff!.id,
        metadata: { deviceLabel: result.deviceLabel },
        ipAddress: getClientIp(req),
      });
      res.json({ success: true, deviceLabel: result.deviceLabel });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.get("/api/staff/webauthn/credentials", staffGate, async (req: Request, res: Response) => {
    try {
      const [credentials, factor] = await Promise.all([
        webauthn.listCredentials(req.staff!.id),
        secondFactorForStaff(req.staff!.id),
      ]);
      res.json({ credentials, secondFactor: factor, enforcementOn: staffPasskeyEnforced() });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.delete("/api/staff/webauthn/credentials/:id", staffGate, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ message: "Invalid credential id." });
        return;
      }
      // Removing the last passkey while enforcement is on would lock this member out.
      if (staffPasskeyEnforced()) {
        const existing = await webauthn.listCredentials(req.staff!.id);
        if (existing.length <= 1) {
          res.status(409).json({
            code: "STAFF_WEBAUTHN_LAST_CREDENTIAL",
            message: "This is your only passkey and a passkey is required. Enrol another device first.",
          });
          return;
        }
      }
      const result = await webauthn.revokeCredential(req.staff!.id, id);
      if (!result.ok) {
        res.status(404).json({ message: "Not found." });
        return;
      }
      await recordStaffAudit({
        actorStaffId: req.staff!.staffId,
        action: "STAFF_WEBAUTHN_REVOKE",
        targetType: "staff_account",
        targetId: req.staff!.id,
        metadata: { credentialRowId: id, remaining: result.remaining },
        ipAddress: getClientIp(req),
      });
      res.json({ success: true, remaining: result.remaining });
    } catch (e) {
      internalError(res, e);
    }
  });

  /* ── Onboarding: super-admin issues invites ───────────────────────────────── */

  app.post(
    "/api/staff/invites",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (req: Request, res: Response) => {
      try {
        const email = normaliseEmail(req.body?.email);
        if (!email || !email.includes("@")) {
          res.status(400).json({ message: "A valid corporate email is required." });
          return;
        }
        const name = readFullName(req.body?.fullName);
        if ("error" in name) {
          res.status(400).json({ message: name.error });
          return;
        }
        const dept = readDepartment(req.body?.department);
        if ("error" in dept) {
          res.status(400).json({ message: dept.error });
          return;
        }
        const roleResult = readRoles(req.body?.roles);
        if ("error" in roleResult) {
          res.status(400).json({ message: roleResult.error });
          return;
        }

        // Only a super-admin can invite another super-admin.
        if (roleResult.roles.includes("super_admin") && !isSuperAdminRole(normaliseRoles(req.staff?.roles))) {
          res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Only a super administrator can invite a super administrator." });
          return;
        }

        // Refuse if an account already exists for this address.
        if (await getStaffAccountByEmail(email)) {
          res.status(409).json({ code: "STAFF_EMAIL_TAKEN", message: "A staff account already exists for that email." });
          return;
        }

        const token = crypto.randomBytes(32).toString("base64url");
        const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
        const [invite] = await db
          .insert(staffInvites)
          .values({
            email,
            tokenHash: sha256(token),
            roles: roleResult.roles,
            department: dept.department,
            fullName: name.fullName,
            invitedByStaffId: req.staff!.staffId,
            expiresAt,
          })
          .returning();

        const link = `${consoleBaseUrl()}/accept-invite?token=${token}`;
        if (emailDeliverable()) {
          await sendEmail({
            to: email,
            subject: "You've been invited to the PulsePay staff console",
            html: `
              <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px">
                <h1 style="font-size:20px">PulsePay Staff invitation</h1>
                <p>${name.fullName}, you've been invited as <b>${roleResult.roles.join(", ")}</b> (${dept.department}).</p>
                <p><a href="${link}">Accept your invitation and set a password</a></p>
                <p style="color:#888;font-size:12px">This link expires in 48 hours.</p>
              </div>`,
          });
        }

        await recordStaffAudit({
          actorStaffId: req.staff!.staffId,
          action: "STAFF_INVITE_CREATE",
          targetType: "staff_invite",
          targetId: String(invite.id),
          metadata: { email, roles: roleResult.roles, department: dept.department },
          ipAddress: getClientIp(req),
        });

        res.status(201).json({
          id: invite.id,
          email: invite.email,
          roles: invite.roles,
          department: invite.department,
          expiresAt: invite.expiresAt,
          // In non-production, hand back the link so a developer can complete the flow without email.
          ...(isProduction ? {} : { devAcceptLink: link }),
        });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  app.get(
    "/api/staff/invites",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (_req: Request, res: Response) => {
      try {
        const rows = await db
          .select({
            id: staffInvites.id,
            email: staffInvites.email,
            roles: staffInvites.roles,
            department: staffInvites.department,
            fullName: staffInvites.fullName,
            invitedByStaffId: staffInvites.invitedByStaffId,
            expiresAt: staffInvites.expiresAt,
            acceptedAt: staffInvites.acceptedAt,
            createdAt: staffInvites.createdAt,
          })
          .from(staffInvites)
          .orderBy(desc(staffInvites.createdAt));
        res.json({ invites: rows });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  app.delete(
    "/api/staff/invites/:id",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (req: Request, res: Response) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          res.status(400).json({ message: "Invalid invite id." });
          return;
        }
        const deleted = await db
          .delete(staffInvites)
          .where(and(eq(staffInvites.id, id), isNull(staffInvites.acceptedAt)))
          .returning({ id: staffInvites.id });
        if (deleted.length === 0) {
          res.status(404).json({ message: "No pending invite with that id." });
          return;
        }
        await recordStaffAudit({
          actorStaffId: req.staff!.staffId,
          action: "STAFF_INVITE_REVOKE",
          targetType: "staff_invite",
          targetId: String(id),
          ipAddress: getClientIp(req),
        });
        res.json({ ok: true });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  /* ── Invite acceptance (public — proves control of the mailbox + sets a password) ── */

  app.get("/api/staff/invites/verify/:token", async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token ?? "");
      const [invite] = await db.select().from(staffInvites).where(eq(staffInvites.tokenHash, sha256(token)));
      if (!invite || invite.acceptedAt || invite.expiresAt < new Date()) {
        res.status(404).json({ code: "STAFF_INVITE_INVALID", message: "This invitation is invalid or has expired." });
        return;
      }
      res.json({ email: invite.email, fullName: invite.fullName, department: invite.department, roles: invite.roles });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.post("/api/staff/invites/accept", authLimiter, async (req: Request, res: Response) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!token || password.length < 8) {
        res.status(400).json({ message: "A valid invite token and a password of at least 8 characters are required." });
        return;
      }

      const [invite] = await db.select().from(staffInvites).where(eq(staffInvites.tokenHash, sha256(token)));
      if (!invite || invite.acceptedAt || invite.expiresAt < new Date()) {
        res.status(404).json({ code: "STAFF_INVITE_INVALID", message: "This invitation is invalid or has expired." });
        return;
      }

      // Guard the race: claim the invite first, and only proceed if THIS request claimed it.
      const claimed = await db
        .update(staffInvites)
        .set({ acceptedAt: new Date() })
        .where(and(eq(staffInvites.id, invite.id), isNull(staffInvites.acceptedAt)))
        .returning({ id: staffInvites.id });
      if (claimed.length === 0) {
        res.status(409).json({ code: "STAFF_INVITE_INVALID", message: "This invitation has already been used." });
        return;
      }

      if (await getStaffAccountByEmail(invite.email)) {
        res.status(409).json({ code: "STAFF_EMAIL_TAKEN", message: "A staff account already exists for that email." });
        return;
      }

      const account = await createStaffAccount({
        email: invite.email,
        fullName: invite.fullName,
        department: invite.department,
        roles: normaliseRoles(invite.roles),
        password,
        status: "ACTIVE",
        createdByStaffId: invite.invitedByStaffId,
      });

      await recordStaffAudit({
        actorStaffId: account.staffId,
        action: "STAFF_INVITE_ACCEPTED",
        targetType: "staff_account",
        targetId: account.id,
        metadata: { invitedBy: invite.invitedByStaffId, roles: account.roles },
        ipAddress: getClientIp(req),
      });

      res.status(201).json({ ok: true, staffId: account.staffId, email: account.email });
    } catch (e) {
      internalError(res, e);
    }
  });

  /* ── Staff management ─────────────────────────────────────────────────────── */

  app.get(
    "/api/staff/accounts",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (_req: Request, res: Response) => {
      try {
        const rows = await db.select().from(staffAccountsTable).orderBy(desc(staffAccountsTable.createdAt));
        // Also hand the console the closed vocab it renders in its pickers, so a client list can
        // never drift from what the server will accept.
        res.json({
          accounts: rows.map(toStaffIdentity),
          departments: ASSIGNABLE_DEPARTMENTS,
          roles: STAFF_ROLES,
        });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  app.patch(
    "/api/staff/accounts/:id/status",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (req: Request, res: Response) => {
      try {
        const targetId = String(req.params.id);
        const status = req.body?.status;
        if (status !== "ACTIVE" && status !== "SUSPENDED") {
          res.status(400).json({ message: "status must be ACTIVE or SUSPENDED." });
          return;
        }
        if (targetId === req.staff!.id) {
          res.status(400).json({ code: "STAFF_SELF_ACTION", message: "You cannot change your own status." });
          return;
        }
        const target = await getStaffAccountById(targetId);
        if (!target) {
          res.status(404).json({ message: "No staff account with that id." });
          return;
        }

        if (status === "SUSPENDED") {
          try {
            assertNotLastSuperAdmin({
              targetRoles: normaliseRoles(target.roles),
              losingSuperAdmin: true,
              remainingSuperAdmins: await countOtherActiveSuperAdmins(targetId),
              action: "suspend",
            });
          } catch (err) {
            if (err instanceof StaffPrivilegeError) {
              res.status(409).json({ code: err.code, message: err.message });
              return;
            }
            throw err;
          }
        }

        await setStaffStatus(targetId, status, { reason: req.body?.reason ?? null, byStaffId: req.staff!.staffId });
        await recordStaffAudit({
          actorStaffId: req.staff!.staffId,
          action: status === "SUSPENDED" ? "STAFF_SUSPEND" : "STAFF_REACTIVATE",
          targetType: "staff_account",
          targetId,
          metadata: { reason: req.body?.reason ?? null },
          ipAddress: getClientIp(req),
        });
        res.json({ ok: true });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  app.patch(
    "/api/staff/accounts/:id/roles",
    staffGate,
    requireStaffPermission("roles.manage"),
    async (req: Request, res: Response) => {
      try {
        const targetId = String(req.params.id);
        const roleResult = readRoles(req.body?.roles);
        if ("error" in roleResult) {
          res.status(400).json({ message: roleResult.error });
          return;
        }
        const target = await getStaffAccountById(targetId);
        if (!target) {
          res.status(404).json({ message: "No staff account with that id." });
          return;
        }

        const actorRoles = normaliseRoles(req.staff?.roles);
        const targetRoles = normaliseRoles(target.roles);
        try {
          assertStaffRoleChangeAllowed({
            actorId: req.staff!.id,
            actorRoles,
            targetId,
            targetRoles,
            nextRoles: roleResult.roles,
          });
          const losingSuper = targetRoles.includes("super_admin") && !roleResult.roles.includes("super_admin");
          assertNotLastSuperAdmin({
            targetRoles,
            losingSuperAdmin: losingSuper,
            remainingSuperAdmins: await countOtherActiveSuperAdmins(targetId),
            action: "demote",
          });
        } catch (err) {
          if (err instanceof StaffPrivilegeError) {
            res.status(409).json({ code: err.code, message: err.message });
            return;
          }
          throw err;
        }

        await setStaffRoles(targetId, roleResult.roles);
        await recordStaffAudit({
          actorStaffId: req.staff!.staffId,
          action: "STAFF_ROLES_CHANGE",
          targetType: "staff_account",
          targetId,
          metadata: { from: targetRoles, to: roleResult.roles },
          ipAddress: getClientIp(req),
        });
        res.json({ ok: true });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  /* Edit the staffing name and/or department (NOT privilege — roles have their own route). */
  app.patch(
    "/api/staff/accounts/:id",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (req: Request, res: Response) => {
      try {
        const targetId = String(req.params.id);
        const target = await getStaffAccountById(targetId);
        if (!target) {
          res.status(404).json({ message: "No staff account with that id." });
          return;
        }
        const patch: { fullName?: string; department?: string } = {};
        if (req.body?.fullName !== undefined) {
          const name = readFullName(req.body.fullName);
          if ("error" in name) {
            res.status(400).json({ message: name.error });
            return;
          }
          patch.fullName = name.fullName;
        }
        if (req.body?.department !== undefined) {
          const dept = readDepartment(req.body.department);
          if ("error" in dept) {
            res.status(400).json({ message: dept.error });
            return;
          }
          patch.department = dept.department;
        }
        if (patch.fullName === undefined && patch.department === undefined) {
          res.status(400).json({ message: "Nothing to update." });
          return;
        }
        await setStaffProfile(targetId, patch);
        await recordStaffAudit({
          actorStaffId: req.staff!.staffId,
          action: "STAFF_PROFILE_UPDATE",
          targetType: "staff_account",
          targetId,
          metadata: patch,
          ipAddress: getClientIp(req),
        });
        res.json({ ok: true });
      } catch (e) {
        internalError(res, e);
      }
    },
  );

  // Reference the imported department list so a future validator can surface it; also documents
  // that the closed department list is shared with the admin staffing model.
  void ASSIGNABLE_DEPARTMENTS;
}
