import crypto from "crypto";

import bcrypt from "bcryptjs";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Express, Request, Response } from "express";
import rateLimit from "express-rate-limit";

import { staffAccounts as staffAccountsTable, staffInvites } from "@workspace/db";

import { db } from "../db";
import { isProduction } from "../env";
import { emailDeliverable, sendEmail } from "../email/send";
import { staffInviteEmailHtml } from "../email";
import { getClientIp, logSecurityEvent } from "../securityTelemetry";
import { sharedRateLimitStore } from "../rateLimitStore";
import { adminIpAllowlist } from "../adminIpAllowlist";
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

// Failed sign-ins per staff email. The IP limiter alone allows unlimited guessing from many addresses.
const accountLoginLimiter = rateLimit({
  store: sharedRateLimitStore("staff-login-account"),
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => normaliseEmail(req.body?.email) || "no-email",
  message: { message: "Too many attempts for this account. Please wait 15 minutes and try again." },
});

export function registerStaffRoutes(app: Express): void {
  // Same allowlist as /api/admin, so sign-in, invites and role changes are covered too.
  app.use(
    "/api/staff",
    adminIpAllowlist({
      onRefused: ({ ip, path }) => {
        logSecurityEvent("admin_ip_refused", {
          ipAddress: ip,
          endpoint: path,
          details: `Staff request refused: ${ip} is not in ADMIN_ALLOWED_IPS`,
        }).catch(() => {});
      },
    }),
  );


  app.post("/api/staff/auth/login", authLimiter, accountLoginLimiter, async (req: Request, res: Response) => {
    try {
      const email = normaliseEmail(req.body?.email);
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!email || !password) {
        res.status(400).json({ message: "Email and password are required." });
        return;
      }

      const account = await getStaffAccountByEmail(email);
      const bcryptOk = account?.passwordHash ? await bcrypt.compare(password, account.passwordHash) : false;
      if (!account || !bcryptOk) {
        res.status(401).json({ code: "STAFF_LOGIN_FAILED", message: "Invalid email or password." });
        return;
      }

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

  app.get("/api/staff/me", staffGate, async (req: Request, res: Response) => {
    let photoUrl: string | null = null;
    try {
      const r: any = await db.execute(sql`SELECT photo_url FROM staff_accounts WHERE id = ${req.staff!.id}`);
      photoUrl = (r?.rows ?? r)?.[0]?.photo_url ?? null;
    } catch {
      photoUrl = null;
    }
    res.json({
      staff: req.staff ? { ...req.staff, photoUrl } : null,
      authority: describeStaffAuthority(normaliseRoles(req.staff?.roles)),
    });
  });

  /*
   * The staff member's own profile photo, shown to customers when they answer a support chat.
   * A small JPEG/PNG/WebP data URL (the console resizes it before upload). Copied onto any chat
   * they are on right now, so the customer sees it without waiting for a new chat.
   */
  const STAFF_PHOTO_MAX_CHARS = 350_000;
  app.put("/api/staff/me/photo", staffGate, async (req: Request, res: Response) => {
    try {
      const dataUrl = String(req.body?.dataUrl ?? "");
      if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
        res.status(400).json({ message: "Choose a PNG, JPEG or WebP image." });
        return;
      }
      if (dataUrl.length > STAFF_PHOTO_MAX_CHARS) {
        res.status(413).json({ message: "That image is too large. Please choose a smaller one." });
        return;
      }
      await db.execute(sql`UPDATE staff_accounts SET photo_url = ${dataUrl}, updated_at = now() WHERE id = ${req.staff!.id}`);
      await db.execute(sql`UPDATE support_chat_sessions SET agent_photo_url = ${dataUrl}
        WHERE agent_staff_id = ${req.staff!.id} AND status = 'HUMAN_ACTIVE'`).catch(() => {});
      await recordStaffAudit({
        actorStaffId: req.staff!.staffId,
        action: "STAFF_PHOTO_UPDATE",
        targetType: "staff_account",
        targetId: req.staff!.id,
        ipAddress: getClientIp(req),
      });
      res.json({ ok: true, photoUrl: dataUrl });
    } catch (e) {
      internalError(res, e);
    }
  });

  app.delete("/api/staff/me/photo", staffGate, async (req: Request, res: Response) => {
    try {
      await db.execute(sql`UPDATE staff_accounts SET photo_url = NULL, updated_at = now() WHERE id = ${req.staff!.id}`);
      await db.execute(sql`UPDATE support_chat_sessions SET agent_photo_url = NULL
        WHERE agent_staff_id = ${req.staff!.id} AND status = 'HUMAN_ACTIVE'`).catch(() => {});
      res.json({ ok: true, photoUrl: null });
    } catch (e) {
      internalError(res, e);
    }
  });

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

        if (roleResult.roles.includes("super_admin") && !isSuperAdminRole(normaliseRoles(req.staff?.roles))) {
          res.status(403).json({ code: "STAFF_FORBIDDEN", message: "Only a super administrator can invite a super administrator." });
          return;
        }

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
            html: staffInviteEmailHtml({
              fullName: name.fullName,
              roles: roleResult.roles,
              department: dept.department,
              inviteLink: link,
            }),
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

  app.get(
    "/api/staff/accounts",
    staffGate,
    requireStaffPermission("admins.manage"),
    async (_req: Request, res: Response) => {
      try {
        const rows = await db.select().from(staffAccountsTable).orderBy(desc(staffAccountsTable.createdAt));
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

  void ASSIGNABLE_DEPARTMENTS;
}
