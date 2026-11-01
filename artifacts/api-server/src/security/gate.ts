import { readSecurityRestriction, recordIncidentEvent } from "./restriction.js";
import { refusalFor, type RestrictionKind } from "./policy.js";
import { db } from "../db.js";

/*
 * The pre-flight half of the security restriction (Duress PIN / Emergency Lock).
 *
 * One middleware in front of every customer route, mounted right after the session is installed and
 * before any route, so a route cannot be registered ahead of it. If the signed-in customer is
 * restricted and the request is listed below, it is answered here and never reaches the route.
 *
 * This is the list the customer feels; it is not the only control. Every wallet debit also checks
 * the restriction inside its own transaction (storage.debitWallet, limits.assertSpendWithinLimits and
 * the direct debit sites), so a route missing from this list still cannot move money out.
 *
 * Deliberately NOT listed (they keep working): signing in and out, sessions, balances, history,
 * statements, receiving money and its funding links, support and Fin chat, the security settings and
 * the recovery flow. (Vault withdraw is not listed because it moves money back INTO the wallet; it
 * asks for the PIN, and the PIN gate refuses every PIN-approved action once restricted.)
 */

type Method = "POST" | "PUT" | "PATCH" | "DELETE";
type Applies = "ALL" | "DURESS_ONLY" | "LOCK_ONLY";
interface Rule {
  methods: Method[];
  path: string;
  applies?: Applies;
}

const ANY: Method[] = ["POST", "PUT", "PATCH", "DELETE"];
const POST: Method[] = ["POST"];

export const SECURITY_GATE_RULES: Rule[] = [
  // bills and airtime
  { methods: POST, path: "/api/airtime/topup" },
  { methods: POST, path: "/api/data/topup" },
  { methods: POST, path: "/api/electricity/pay" },
  { methods: POST, path: "/api/cable/pay" },
  { methods: POST, path: "/api/transactions/send" },
  { methods: POST, path: "/api/subscriptions" },
  { methods: POST, path: "/api/subscriptions/:id/resume" },

  // transfers (one-off and scheduled)
  { methods: POST, path: "/api/transfers/internal" },
  { methods: POST, path: "/api/transfers/external" },
  { methods: POST, path: "/api/scheduled-transfers" },
  { methods: POST, path: "/api/scheduled-transfers/:id/resume" },

  // cards
  { methods: POST, path: "/api/cards/create" },
  { methods: POST, path: "/api/cards/:cardId/fund" },
  { methods: POST, path: "/api/cards/:cardId/withdraw" },
  { methods: POST, path: "/api/cards/:cardId/reveal" },
  { methods: POST, path: "/api/cards/:cardId/unfreeze" },
  { methods: POST, path: "/api/cards/:cardId/unarchive" },
  { methods: POST, path: "/api/cards/:cardId/pin/set" },
  { methods: ["PATCH"], path: "/api/cards/:cardId/controls" },
  { methods: ["DELETE"], path: "/api/cards/:cardId" },
  // Under an explicit lock the customer may freeze a card (it already is). Under duress the cards are
  // frozen but shown as active, so a freeze request is answered like everything else.
  { methods: POST, path: "/api/cards/:cardId/freeze", applies: "DURESS_ONLY" },

  // vault, vouchers, money manager, saved-card funding
  { methods: POST, path: "/api/vault/:id/deposit" },
  { methods: POST, path: "/api/vault/:id/auto-fund" },
  { methods: ["PATCH"], path: "/api/vault/auto-fund/:id" },
  { methods: POST, path: "/api/vault/auto-fund/:id/:action" },
  { methods: POST, path: "/api/vouchers/purchase" },
  { methods: POST, path: "/api/vouchers/:id/reveal" },
  { methods: POST, path: "/api/money-manager/salary/events/:id/allocate" },
  { methods: ["PUT"], path: "/api/money-manager/salary" },
  { methods: POST, path: "/api/wallet/fund-card/charge-saved" },
  { methods: POST, path: "/api/fin/actions/:id/confirm" },

  // approving payments another way, and adding ways in
  { methods: POST, path: "/api/auth/biometric/pin/authorize" },
  { methods: POST, path: "/api/auth/biometric/pin/enroll" },
  { methods: POST, path: "/api/auth/biometric/enroll" },
  { methods: POST, path: "/api/auth/webauthn/authorize/verify" },
  { methods: POST, path: "/api/auth/webauthn/register/:any*" },

  // sensitive account changes
  { methods: ["PATCH"], path: "/api/auth/password" },
  { methods: ["PATCH"], path: "/api/auth/profile" },
  { methods: POST, path: "/api/profile/change-requests" },
  { methods: POST, path: "/api/user/pin/set" },
  { methods: POST, path: "/api/pin/reset-request" },
  { methods: POST, path: "/api/pin/reset-verify" },
  { methods: POST, path: "/api/pin/change-codes" },
  { methods: ["DELETE"], path: "/api/auth/account" },
  { methods: ["POST", "PUT", "PATCH"], path: "/api/security/duress-pin" },
  // Removing the duress PIN works under duress (owner's rule): the route itself demands the REAL
  // transaction PIN and the account password, and the duress PIN still gets the cover answer.
  // It also ends the duress incident. Under an explicit Emergency Lock it waits for recovery.
  { methods: ["DELETE"], path: "/api/security/duress-pin", applies: "LOCK_ONLY" },
  // Identity system: enrolling a face (which later vouches for recovery), withdrawing it, or
  // correcting identity details are account changes. Refused while restricted, so someone holding
  // the phone cannot enrol their own face to unlock the account later.
  { methods: POST, path: "/api/identity/facial/enrollment/initiate" },
  { methods: POST, path: "/api/identity/facial/consent/withdraw" },
  { methods: POST, path: "/api/identity/corrections" },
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
  return new RegExp(`^${body}/?$`, "i");
}

const COMPILED = SECURITY_GATE_RULES.map((r) => ({ ...r, re: compile(r.path) }));

/** The rule a request falls under, or null. Exported for the coverage tests. */
export function securityGateRuleFor(method: string, path: string): { applies: Applies } | null {
  const m = String(method || "").toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return null;
  const p = String(path || "").split("?")[0].replace(/\/{2,}/g, "/");
  for (const r of COMPILED) {
    if (r.methods.includes(m as Method) && r.re.test(p)) return { applies: r.applies ?? "ALL" };
  }
  return null;
}

export function gateRefuses(kind: RestrictionKind | null, rule: { applies: Applies } | null): boolean {
  if (!kind || !rule) return false;
  return rule.applies === "ALL"
    || (rule.applies === "DURESS_ONLY" && kind === "DURESS")
    || (rule.applies === "LOCK_ONLY" && kind === "EMERGENCY_LOCK");
}

type Reader = (userId: string) => Promise<RestrictionKind | null>;

export function securityRestrictionGate(read: Reader = (userId) => readSecurityRestriction(db, userId)) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const rule = securityGateRuleFor(req.method, req.originalUrl ?? req.url ?? "");
    const userId: string | undefined = req.session?.userId;
    if (!rule || !userId) return next();
    let kind: RestrictionKind | null;
    try {
      kind = await read(userId);
    } catch (err: any) {
      // Fail closed: if the restriction cannot be read, a money-out request does not go ahead.
      console.error(`[SecurityGate] could not read restriction for ${userId}: ${err?.message ?? err}`);
      const r = refusalFor("DURESS");
      res.status(r.status).json(r.body);
      return;
    }
    if (!gateRefuses(kind, rule)) return next();
    const r = refusalFor(kind!);
    res.status(r.status).json(r.body);
    // Every refused attempt goes on the incident trail for the security review (after replying).
    const path = String(req.originalUrl ?? req.url ?? "").split("?")[0].slice(0, 200);
    recordIncidentEvent(db, {
      userId,
      event: "ATTEMPT_REFUSED",
      actor: { type: "CUSTOMER", id: userId },
      ip: typeof req.ip === "string" ? req.ip : null,
      details: {
        kind,
        method: String(req.method).toUpperCase(),
        path,
        deviceId: typeof req.headers?.["x-device-id"] === "string" ? String(req.headers["x-device-id"]).slice(0, 200) : null,
      },
    }).catch(() => {});
  };
}
