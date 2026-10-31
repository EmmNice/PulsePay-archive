import crypto from "crypto";

import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import type { Express, NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";

/*
 * Step-up confirmation for sensitive staff console actions.
 *
 * Signing in to the console is not enough to change a price, move money, lock a customer, change a
 * staff member's roles or reveal contact details. Each of those requests is refused with 428
 * STEP_UP_REQUIRED until the staff member confirms who they are, then and there:
 *
 *   1. they type their Staff ID (PPxxxx). It must be the Staff ID of the signed-in account, so a
 *      session left open on someone else's desk cannot be used by a colleague who knows their own ID;
 *   2. they prove possession: their passkey if they have one enrolled, otherwise a 6-digit code
 *      emailed to their staff address.
 *
 * The Staff ID alone is NOT a secret. It is printed on every audit line and shown in the console,
 * so on its own it would be a speed bump, not a control. Step 2 is what makes this real.
 *
 * A successful confirmation yields a one-time grant bound to the staff account AND to the exact
 * request (method + path). It lives five minutes, is used once, and is handed back only if the
 * action failed (4xx/5xx), so a typo in a form does not force a second confirmation.
 *
 * Grants and email codes are stored in Postgres, not memory: the API runs on more than one ECS task
 * and the retry can land on a different one.
 */

export const STEP_UP_HEADER = "x-staff-step-up";
export const STEP_UP_GRANT_TTL_MS = 5 * 60 * 1000;
export const STEP_UP_CODE_TTL_MS = 5 * 60 * 1000;
export const STEP_UP_CODE_RESEND_MS = 45 * 1000;
export const STEP_UP_MAX_CODE_ATTEMPTS = 5;

export type StepUpAction =
  | "pricing.change"
  | "catalogue.change"
  | "controls.change"
  | "money.adjust"
  | "account.change"
  | "card.change"
  | "staff.change"
  | "pii.reveal"
  | "broadcast.send"
  | "content.change";

export const STEP_UP_ACTION_LABELS: Record<StepUpAction, string> = {
  "pricing.change": "Change prices, fees or discounts",
  "catalogue.change": "Change the bills catalogue",
  "controls.change": "Change platform controls or limits",
  "money.adjust": "Move, refund, reverse or adjust money",
  "account.change": "Change a customer's account, KYC or compliance status",
  "card.change": "Freeze, unfreeze or terminate a card",
  "staff.change": "Change staff accounts, roles or invites",
  "pii.reveal": "Reveal a customer's full contact details",
  "broadcast.send": "Send a notification or email to customers",
  "content.change": "Publish or change home-screen content",
};

type Method = "POST" | "PUT" | "PATCH" | "DELETE";
interface Rule {
  methods: Method[];
  path: string;
  action: StepUpAction;
}

const ALL: Method[] = ["POST", "PUT", "PATCH", "DELETE"];

/*
 * Every sensitive mutation in the console. Anything not listed here is deliberately left out:
 * support chat replies, ticket notes, previews, test sends, diagnostics and sign-in itself are
 * day-to-day work, and asking for a passkey on every chat message would train staff to approve
 * prompts without reading them.
 */
export const STEP_UP_RULES: Rule[] = [
  // prices, fees, discounts
  { methods: ALL, path: "/api/admin/pricing-tiers", action: "pricing.change" },
  { methods: ALL, path: "/api/admin/pricing-tiers/:id", action: "pricing.change" },
  { methods: ALL, path: "/api/admin/billers/discounts", action: "pricing.change" },
  { methods: ALL, path: "/api/admin/fees/:any*", action: "pricing.change" },
  { methods: ALL, path: "/api/admin/pricing/:any*", action: "pricing.change" },

  // bills catalogue
  { methods: ALL, path: "/api/admin/bill-catalogue/:any*", action: "catalogue.change" },
  { methods: ALL, path: "/api/admin/bills/mapping", action: "catalogue.change" },
  { methods: ["PATCH"], path: "/api/admin/billers/brands/:billerId", action: "catalogue.change" },

  // platform controls and limits
  { methods: ALL, path: "/api/admin/controls/:key", action: "controls.change" },
  { methods: ALL, path: "/api/admin/card-settings/:key", action: "controls.change" },
  { methods: ALL, path: "/api/admin/float-threshold", action: "controls.change" },
  { methods: ALL, path: "/api/admin/velocity", action: "controls.change" },
  { methods: ALL, path: "/api/admin/webhooks/enable-ip-allowlist", action: "controls.change" },
  { methods: ALL, path: "/api/admin/diag/psb/webhook-credential", action: "controls.change" },
  { methods: ALL, path: "/api/admin/diag/psb/simulate-upgrade-webhook", action: "controls.change" },

  // money
  { methods: ALL, path: "/api/admin/users/:userId/balance", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/users/:id/adjust-tokens", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/balance-adjustments", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/balance-adjustments/:id/approve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/balance-adjustments/:id/reject", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/transactions/:txId/refund", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/transactions/:txId/status", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/transfers/:id/approve-refund", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/transfers/:id/reject-refund", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/transfers/:id/resolve-refunded-elsewhere", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/card-transactions/:id/reverse", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/card-transactions/:id/refund-to-card", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/cashback/:txId/reverse", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/card-issuances/:issuanceId/refund", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/card-issuances/:issuanceId/link-card", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/cards/:cardId/propose-reversal", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/cards/reversals/:id/approve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/cards/reversals/:id/reject", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/bills/:id/resolve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/credit-quarantine/:id/resolve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/referrals/approve-batch", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/referrals/:id/approve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/referrals/:id/reject", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/pending-actions/:id/approve", action: "money.adjust" },
  { methods: ALL, path: "/api/admin/pending-actions/:id/reject", action: "money.adjust" },

  // customer account, KYC, compliance, fraud
  { methods: ALL, path: "/api/admin/users/:userId/pnd", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/suspend", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/unblock", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/unlock-login", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/clear-device", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/device-compromise", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/trigger-pin-reset", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/freeze-cards", action: "card.change" },
  { methods: ALL, path: "/api/admin/users/:userId/unfreeze-cards", action: "card.change" },
  { methods: ALL, path: "/api/admin/users/:userId/permissions", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:id/unlock-name-edit", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/kyc", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/virtual-account/repair", action: "account.change" },
  { methods: ALL, path: "/api/admin/users/:userId/wallet-name/push", action: "account.change" },
  { methods: ALL, path: "/api/admin/force-reset", action: "account.change" },
  { methods: ALL, path: "/api/admin/kyc/review", action: "account.change" },
  { methods: ALL, path: "/api/admin/compliance/users/:id/override", action: "account.change" },
  { methods: ALL, path: "/api/admin/fraud/alerts/:id/review", action: "account.change" },
  { methods: ALL, path: "/api/admin/risk/high-spenders/review", action: "account.change" },
  { methods: ALL, path: "/api/admin/business/:userId/revoke", action: "account.change" },
  { methods: ALL, path: "/api/admin/business/verifications/:id/decide", action: "account.change" },
  { methods: ALL, path: "/api/admin/limit-upgrade-requests/:id/review", action: "account.change" },
  { methods: ALL, path: "/api/admin/profile-change-requests/:id/review", action: "account.change" },
  { methods: ALL, path: "/api/admin/name-change-requests/:id/review", action: "account.change" },

  // cards
  { methods: ALL, path: "/api/admin/cards/:cardId/freeze", action: "card.change" },
  { methods: ALL, path: "/api/admin/cards/:cardId/unfreeze", action: "card.change" },
  { methods: ALL, path: "/api/admin/cards/:cardId/terminate", action: "card.change" },
  { methods: ALL, path: "/api/admin/cards/:cardId/merchant-tokens/:tokenId", action: "card.change" },

  // staff
  { methods: ["POST", "DELETE"], path: "/api/staff/invites", action: "staff.change" },
  { methods: ["POST", "DELETE"], path: "/api/staff/invites/:id", action: "staff.change" },
  { methods: ["PATCH", "PUT", "DELETE"], path: "/api/staff/accounts/:id", action: "staff.change" },
  { methods: ALL, path: "/api/staff/accounts/:id/status", action: "staff.change" },
  { methods: ALL, path: "/api/staff/accounts/:id/roles", action: "staff.change" },
  { methods: ALL, path: "/api/admin/temporary-invites", action: "staff.change" },
  { methods: ALL, path: "/api/admin/temporary-invites/:id", action: "staff.change" },

  // customer data
  { methods: ALL, path: "/api/admin/users/:userId/reveal-contact", action: "pii.reveal" },

  // messages to customers
  { methods: ["POST"], path: "/api/admin/notifications/send", action: "broadcast.send" },
  { methods: ["DELETE"], path: "/api/admin/notifications/:id", action: "broadcast.send" },
  { methods: ["POST"], path: "/api/admin/email-broadcasts", action: "broadcast.send" },
  { methods: ["POST"], path: "/api/admin/email/campaigns", action: "broadcast.send" },

  // home-screen content
  { methods: ALL, path: "/api/admin/banners", action: "content.change" },
  { methods: ALL, path: "/api/admin/banners/:id", action: "content.change" },
  { methods: ALL, path: "/api/admin/banners/:id/activate", action: "content.change" },
  { methods: ALL, path: "/api/admin/banners/deactivate/all", action: "content.change" },
  { methods: ALL, path: "/api/admin/content/:any*", action: "content.change" },
];

function compile(path: string): RegExp {
  const body = path
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":") && seg.endsWith("*")) return "[^?]+";
      if (seg.startsWith(":")) return "[^/]+";
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return new RegExp(`^${body}/?$`);
}

const COMPILED = STEP_UP_RULES.map((r) => ({ ...r, re: compile(r.path) }));

export function stepUpActionFor(method: string, path: string): StepUpAction | null {
  const m = String(method || "").toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return null;
  const p = String(path || "").split("?")[0];
  for (const r of COMPILED) {
    if (r.methods.includes(m as Method) && r.re.test(p)) return r.action;
  }
  return null;
}

/** "POST /api/admin/users/abc/pnd" — what a grant is bound to. */
export function stepUpTarget(method: string, path: string): string {
  return `${String(method || "").toUpperCase()} ${String(path || "").split("?")[0].replace(/\/+$/, "")}`;
}

export function parseStepUpTarget(target: unknown): { method: string; path: string } | null {
  if (typeof target !== "string") return null;
  const m = /^(POST|PUT|PATCH|DELETE) (\/api\/[A-Za-z0-9._~%:@!$&'()*+,;=\/-]{1,400})$/.exec(target.trim());
  if (!m) return null;
  return { method: m[1], path: m[2] };
}

/** Staff IDs are compared without case or spaces: "pp 2058" is PP2058. */
export function staffIdMatches(typed: unknown, actual: string | null | undefined): boolean {
  if (typeof typed !== "string" || !actual) return false;
  const a = typed.replace(/\s+/g, "").toUpperCase();
  const b = actual.replace(/\s+/g, "").toUpperCase();
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// ── storage ──────────────────────────────────────────────────────────────────

export interface StepUpCodeRow {
  codeHash: string;
  target: string;
  attempts: number;
  expiresAt: Date;
  createdAt: Date;
}

export interface StepUpStore {
  saveGrant(g: { tokenHash: string; staffAccountId: string; target: string; action: string; factor: string; expiresAt: Date }): Promise<void>;
  /** Atomically marks the grant used. True only for the first caller, before expiry. */
  consumeGrant(tokenHash: string, staffAccountId: string, target: string, now: Date): Promise<boolean>;
  releaseGrant(tokenHash: string): Promise<void>;
  saveCode(staffAccountId: string, row: StepUpCodeRow): Promise<void>;
  readCode(staffAccountId: string): Promise<StepUpCodeRow | null>;
  bumpCodeAttempts(staffAccountId: string): Promise<number>;
  clearCode(staffAccountId: string): Promise<void>;
}

export function memoryStepUpStore(): StepUpStore & { grants: Map<string, any>; codes: Map<string, StepUpCodeRow> } {
  const grants = new Map<string, any>();
  const codes = new Map<string, StepUpCodeRow>();
  return {
    grants,
    codes,
    async saveGrant(g) {
      grants.set(g.tokenHash, { ...g, usedAt: null });
    },
    async consumeGrant(tokenHash, staffAccountId, target, now) {
      const g = grants.get(tokenHash);
      if (!g || g.usedAt || g.staffAccountId !== staffAccountId || g.target !== target || g.expiresAt <= now) return false;
      g.usedAt = now;
      return true;
    },
    async releaseGrant(tokenHash) {
      const g = grants.get(tokenHash);
      if (g) g.usedAt = null;
    },
    async saveCode(id, row) {
      codes.set(id, { ...row });
    },
    async readCode(id) {
      return codes.get(id) ?? null;
    },
    async bumpCodeAttempts(id) {
      const c = codes.get(id);
      if (!c) return Number.MAX_SAFE_INTEGER;
      c.attempts += 1;
      return c.attempts;
    },
    async clearCode(id) {
      codes.delete(id);
    },
  };
}

export function stepUpTableCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS staff_step_up_grants (
       token_hash text PRIMARY KEY,
       staff_account_id text NOT NULL,
       target text NOT NULL,
       action text NOT NULL,
       factor text NOT NULL,
       expires_at timestamptz NOT NULL,
       used_at timestamptz,
       created_at timestamptz NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS staff_step_up_grants_expiry_idx ON staff_step_up_grants (expires_at);`,
    `CREATE TABLE IF NOT EXISTS staff_step_up_codes (
       staff_account_id text PRIMARY KEY,
       code_hash text NOT NULL,
       target text NOT NULL,
       attempts integer NOT NULL DEFAULT 0,
       expires_at timestamptz NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     );`,
  ];
}

function rowsOf(r: any): any[] {
  return (r?.rows ?? r ?? []) as any[];
}

export function dbStepUpStore(db: { execute: (q: any) => Promise<any> }): StepUpStore {
  return {
    async saveGrant(g) {
      await db.execute(sql`INSERT INTO staff_step_up_grants (token_hash, staff_account_id, target, action, factor, expires_at)
        VALUES (${g.tokenHash}, ${g.staffAccountId}, ${g.target}, ${g.action}, ${g.factor}, ${g.expiresAt.toISOString()})`);
      // Housekeeping: grants are worthless after five minutes.
      db.execute(sql`DELETE FROM staff_step_up_grants WHERE expires_at < now() - interval '1 day'`).catch(() => {});
    },
    async consumeGrant(tokenHash, staffAccountId, target, now) {
      const r = await db.execute(sql`UPDATE staff_step_up_grants SET used_at = ${now.toISOString()}
        WHERE token_hash = ${tokenHash} AND staff_account_id = ${staffAccountId} AND target = ${target}
          AND used_at IS NULL AND expires_at > ${now.toISOString()}
        RETURNING token_hash`);
      return rowsOf(r).length === 1;
    },
    async releaseGrant(tokenHash) {
      await db.execute(sql`UPDATE staff_step_up_grants SET used_at = NULL WHERE token_hash = ${tokenHash}`);
    },
    async saveCode(id, row) {
      await db.execute(sql`INSERT INTO staff_step_up_codes (staff_account_id, code_hash, target, attempts, expires_at, created_at)
        VALUES (${id}, ${row.codeHash}, ${row.target}, ${row.attempts}, ${row.expiresAt.toISOString()}, ${row.createdAt.toISOString()})
        ON CONFLICT (staff_account_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, target = EXCLUDED.target,
          attempts = EXCLUDED.attempts, expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at`);
    },
    async readCode(id) {
      const r = rowsOf(await db.execute(sql`SELECT code_hash, target, attempts, expires_at, created_at FROM staff_step_up_codes WHERE staff_account_id = ${id}`));
      if (!r[0]) return null;
      return {
        codeHash: String(r[0].code_hash),
        target: String(r[0].target),
        attempts: Number(r[0].attempts),
        expiresAt: new Date(r[0].expires_at),
        createdAt: new Date(r[0].created_at),
      };
    },
    async bumpCodeAttempts(id) {
      const r = rowsOf(await db.execute(sql`UPDATE staff_step_up_codes SET attempts = attempts + 1 WHERE staff_account_id = ${id} RETURNING attempts`));
      return r[0] ? Number(r[0].attempts) : Number.MAX_SAFE_INTEGER;
    },
    async clearCode(id) {
      await db.execute(sql`DELETE FROM staff_step_up_codes WHERE staff_account_id = ${id}`);
    },
  };
}

// ── service ──────────────────────────────────────────────────────────────────

export interface StepUpStaff {
  id: string;
  staffId: string;
  email: string;
  fullName?: string;
}

export interface StepUpDeps {
  store: StepUpStore;
  hasPasskey(staffAccountId: string): Promise<boolean>;
  beginPasskey(staffAccountId: string): Promise<unknown | null>;
  completePasskey(staffAccountId: string, response: unknown): Promise<{ ok: boolean; reason?: string }>;
  /** Returns false if the code could not be delivered. */
  sendCode(staff: StepUpStaff, code: string, actionLabel: string): Promise<boolean>;
  /** Outside production with no email transport, the code is returned to the caller for testing. */
  exposeDevCode: () => boolean;
  audit(entry: { staffId: string; action: string; metadata: Record<string, unknown>; ip?: string | null }): Promise<void>;
  now?: () => Date;
}

export type StepUpOptionsResult =
  | { ok: true; factor: "passkey"; action: StepUpAction; actionLabel: string; options: unknown }
  | { ok: true; factor: "email"; action: StepUpAction; actionLabel: string; sentTo: string; devCode?: string }
  | { ok: false; status: number; code: string; message: string };

export type StepUpVerifyResult =
  | { ok: true; token: string; expiresInMs: number; action: StepUpAction; factor: "passkey" | "email" }
  | { ok: false; status: number; code: string; message: string };

export function maskEmail(email: string): string {
  const [user, domain] = String(email).split("@");
  if (!domain) return "your staff email";
  return `${user.slice(0, 2)}${"•".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

export function createStepUpService(deps: StepUpDeps) {
  const now = deps.now ?? (() => new Date());

  function resolveTarget(rawTarget: unknown): { target: string; action: StepUpAction } | null {
    const parsed = parseStepUpTarget(rawTarget);
    if (!parsed) return null;
    const action = stepUpActionFor(parsed.method, parsed.path);
    if (!action) return null;
    return { target: stepUpTarget(parsed.method, parsed.path), action };
  }

  return {
    async options(staff: StepUpStaff, rawTarget: unknown, typedStaffId: unknown, ip?: string | null): Promise<StepUpOptionsResult> {
      const t = resolveTarget(rawTarget);
      if (!t) return { ok: false, status: 400, code: "STEP_UP_UNKNOWN_ACTION", message: "That action does not need confirmation." };
      const actionLabel = STEP_UP_ACTION_LABELS[t.action];

      // Checked here as well as at verify, so a wrong Staff ID is caught before a code is emailed.
      if (!staffIdMatches(typedStaffId, staff.staffId)) {
        await deps.audit({ staffId: staff.staffId, action: "STAFF_STEP_UP_FAIL", metadata: { target: t.target, action: t.action, reason: "staff_id_mismatch" }, ip }).catch(() => {});
        return { ok: false, status: 403, code: "STEP_UP_STAFF_ID_MISMATCH", message: "That is not the Staff ID of the account signed in here." };
      }

      if (await deps.hasPasskey(staff.id)) {
        const options = await deps.beginPasskey(staff.id);
        if (options) return { ok: true, factor: "passkey", action: t.action, actionLabel, options };
      }

      const existing = await deps.store.readCode(staff.id);
      const at = now();
      if (existing && existing.target === t.target && existing.expiresAt > at
          && at.getTime() - existing.createdAt.getTime() < STEP_UP_CODE_RESEND_MS) {
        // A code for this same action was sent seconds ago; do not spam the inbox.
        return { ok: true, factor: "email", action: t.action, actionLabel, sentTo: maskEmail(staff.email) };
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      await deps.store.saveCode(staff.id, {
        codeHash: await bcrypt.hash(code, 10),
        target: t.target,
        attempts: 0,
        expiresAt: new Date(at.getTime() + STEP_UP_CODE_TTL_MS),
        createdAt: at,
      });
      const delivered = await deps.sendCode(staff, code, actionLabel).catch(() => false);
      if (!delivered && !deps.exposeDevCode()) {
        await deps.store.clearCode(staff.id);
        return { ok: false, status: 503, code: "STEP_UP_DELIVERY_FAILED", message: "We could not email your confirmation code. Try again, or enrol a passkey." };
      }
      return {
        ok: true,
        factor: "email",
        action: t.action,
        actionLabel,
        sentTo: maskEmail(staff.email),
        ...(!delivered && deps.exposeDevCode() ? { devCode: code } : {}),
      };
    },

    async verify(
      staff: StepUpStaff,
      body: { target?: unknown; staffId?: unknown; passkeyResponse?: unknown; code?: unknown },
      ip?: string | null,
    ): Promise<StepUpVerifyResult> {
      const t = resolveTarget(body.target);
      if (!t) return { ok: false, status: 400, code: "STEP_UP_UNKNOWN_ACTION", message: "That action does not need confirmation." };

      const fail = async (status: number, code: string, message: string, reason: string): Promise<StepUpVerifyResult> => {
        await deps.audit({ staffId: staff.staffId, action: "STAFF_STEP_UP_FAIL", metadata: { target: t.target, action: t.action, reason }, ip }).catch(() => {});
        return { ok: false, status, code, message };
      };

      if (!staffIdMatches(body.staffId, staff.staffId)) {
        return fail(403, "STEP_UP_STAFF_ID_MISMATCH", "That is not the Staff ID of the account signed in here.", "staff_id_mismatch");
      }

      let factor: "passkey" | "email";
      if (await deps.hasPasskey(staff.id)) {
        factor = "passkey";
        if (!body.passkeyResponse) return fail(400, "STEP_UP_PASSKEY_REQUIRED", "Confirm with your passkey.", "passkey_missing");
        const r = await deps.completePasskey(staff.id, body.passkeyResponse);
        if (!r.ok) return fail(401, "STEP_UP_PASSKEY_FAILED", "That passkey could not be verified.", `passkey_${r.reason ?? "failed"}`);
      } else {
        factor = "email";
        const code = typeof body.code === "string" ? body.code.replace(/\s+/g, "") : "";
        if (!/^\d{6}$/.test(code)) return fail(400, "STEP_UP_CODE_REQUIRED", "Enter the 6-digit code from your email.", "code_missing");
        const stored = await deps.store.readCode(staff.id);
        if (!stored || stored.target !== t.target) return fail(400, "STEP_UP_NO_CODE", "No code is waiting for this action. Request a new one.", "no_code");
        if (stored.expiresAt <= now()) {
          await deps.store.clearCode(staff.id);
          return fail(400, "STEP_UP_CODE_EXPIRED", "That code has expired. Request a new one.", "code_expired");
        }
        const attempts = await deps.store.bumpCodeAttempts(staff.id);
        if (attempts > STEP_UP_MAX_CODE_ATTEMPTS) {
          await deps.store.clearCode(staff.id);
          return fail(429, "STEP_UP_TOO_MANY_ATTEMPTS", "Too many wrong codes. Request a new one.", "too_many_attempts");
        }
        if (!(await bcrypt.compare(code, stored.codeHash))) {
          return fail(400, "STEP_UP_CODE_WRONG", `Wrong code. ${Math.max(0, STEP_UP_MAX_CODE_ATTEMPTS - attempts)} attempts left.`, "code_wrong");
        }
        await deps.store.clearCode(staff.id);
      }

      const token = crypto.randomBytes(32).toString("base64url");
      await deps.store.saveGrant({
        tokenHash: sha256(token),
        staffAccountId: staff.id,
        target: t.target,
        action: t.action,
        factor,
        expiresAt: new Date(now().getTime() + STEP_UP_GRANT_TTL_MS),
      });
      await deps.audit({ staffId: staff.staffId, action: "STAFF_STEP_UP_OK", metadata: { target: t.target, action: t.action, factor }, ip }).catch(() => {});
      return { ok: true, token, expiresInMs: STEP_UP_GRANT_TTL_MS, action: t.action, factor };
    },

    async consume(staffAccountId: string, method: string, path: string, token: string): Promise<{ ok: boolean; release: () => Promise<void> }> {
      const tokenHash = sha256(token);
      const ok = await deps.store.consumeGrant(tokenHash, staffAccountId, stepUpTarget(method, path), now());
      return { ok, release: () => deps.store.releaseGrant(tokenHash) };
    },
  };
}

export type StepUpService = ReturnType<typeof createStepUpService>;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      stepUp?: { action: StepUpAction };
    }
  }
}

/**
 * Mounted before every console route. For a request that matches a rule it authenticates the
 * staff member (same check the route itself makes) and then demands a valid grant.
 */
export function createStepUpGate(opts: {
  service: StepUpService;
  authenticate: (req: Request, res: Response) => Promise<{ id: string } | null>;
}) {
  return async function stepUpGate(req: Request, res: Response, next: NextFunction): Promise<void> {
    const path = req.path || req.url;
    const action = stepUpActionFor(req.method, path);
    if (!action) return next();
    try {
      const staff = await opts.authenticate(req, res);
      if (!staff) return; // authenticate already answered 401/403
      const target = stepUpTarget(req.method, path);
      const raw = req.headers[STEP_UP_HEADER];
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token) {
        res.status(428).json({
          code: "STEP_UP_REQUIRED",
          action,
          actionLabel: STEP_UP_ACTION_LABELS[action],
          target,
          message: "Confirm your Staff ID to continue.",
        });
        return;
      }
      const grant = await opts.service.consume(staff.id, req.method, path, token);
      if (!grant.ok) {
        res.status(428).json({
          code: "STEP_UP_REQUIRED",
          action,
          actionLabel: STEP_UP_ACTION_LABELS[action],
          target,
          message: "That confirmation has expired or was already used. Confirm again.",
        });
        return;
      }
      req.stepUp = { action };
      res.on("finish", () => {
        if (res.statusCode >= 400) grant.release().catch(() => {});
      });
      next();
    } catch (err: any) {
      console.error(`[StepUp] gate failed for ${req.method} ${path}: ${err?.message ?? err}`);
      // Fail closed: a sensitive action never proceeds because the check could not run.
      if (!res.headersSent) res.status(503).json({ code: "STEP_UP_UNAVAILABLE", message: "Confirmation is temporarily unavailable. Try again." });
    }
  };
}

const stepUpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many confirmation attempts. Please wait and try again." },
});

export function registerStepUpRoutes(
  app: Express,
  opts: {
    service: StepUpService;
    authenticate: (req: Request, res: Response) => Promise<StepUpStaff | null>;
    clientIp: (req: Request) => string | null;
  },
): void {
  app.post("/api/staff/step-up/options", stepUpLimiter, async (req: Request, res: Response) => {
    try {
      const staff = await opts.authenticate(req, res);
      if (!staff) return;
      const r = await opts.service.options(staff, req.body?.target, req.body?.staffId, opts.clientIp(req));
      if (!r.ok) {
        res.status(r.status).json({ code: r.code, message: r.message });
        return;
      }
      res.json(r);
    } catch (e: any) {
      console.error(`[StepUp] options failed: ${e?.message ?? e}`);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong." });
    }
  });

  app.post("/api/staff/step-up/verify", stepUpLimiter, async (req: Request, res: Response) => {
    try {
      const staff = await opts.authenticate(req, res);
      if (!staff) return;
      const r = await opts.service.verify(staff, req.body ?? {}, opts.clientIp(req));
      if (!r.ok) {
        res.status(r.status).json({ code: r.code, message: r.message });
        return;
      }
      res.json(r);
    } catch (e: any) {
      console.error(`[StepUp] verify failed: ${e?.message ?? e}`);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong." });
    }
  });
}
