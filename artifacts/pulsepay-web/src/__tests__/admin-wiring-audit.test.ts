import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(process.cwd(), "../..");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
};

const stripComments = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const serverRoutes = (() => {
  const found = new Map<string, Set<string>>();
  for (const f of walk(path.join(REPO, "artifacts/api-server/src"))) {
    const s = fs.readFileSync(f, "utf8");
    const re = /app\.(get|post|patch|put|delete)\(\s*\n?\s*"(\/api\/admin[^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      if (!found.has(m[2]!)) found.set(m[2]!, new Set());
      found.get(m[2]!)!.add(m[1]!.toUpperCase());
    }
  }
  return found;
})();

const clientPaths = (() => {
  const out = new Set<string>();
  for (const f of walk(path.join(REPO, "artifacts/pulsepay-web/src"))) {
    const s = stripComments(fs.readFileSync(f, "utf8"));
    const re = /[`"']([^`"'\n]*?\/api\/admin[^`"'\n]*)[`"']/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) out.add(m[1]!);
  }
  return [...out];
})();

const segments = (p: string, isServer: boolean): string[] => {
  const at = p.indexOf("/api/admin");
  const clean = p.slice(at).split("?")[0]!.replace(/\/$/, "");
  return clean
    .split("/")
    .filter(Boolean)
    .map((s) => {
      if (isServer && s.startsWith(":")) return "*";
      if (!isServer && s.includes("${")) return "*";
      return s;
    });
};

const clientSegments = clientPaths.map((c) => segments(c, false));

const sameRoute = (server: string[], client: string[]): boolean => {
  if (server.length !== client.length) return false;
  return server.every((sv, i) => {
    const cl = client[i]!;
    if (sv === "*") return true;
    return sv === cl;
  });
};

const REACHED_VIA_VARIABLE_ACTION = new Set([
  "/api/admin/pending-actions/:id/approve",
  "/api/admin/pending-actions/:id/reject",
  "/api/admin/balance-adjustments/:id/approve",
  "/api/admin/balance-adjustments/:id/reject",
  "/api/admin/transfers/:id/approve-refund",
  "/api/admin/transfers/:id/reject-refund",
]);

const isReachable = (route: string): boolean => {
  if (REACHED_VIA_VARIABLE_ACTION.has(route)) return true;
  const sv = segments(route, true);
  return clientSegments.some((cl) => sameRoute(sv, cl));
};

const OPS_ONLY: Record<string, string> = {

  /*
   * The manual balance adjustment workflow, API-first on purpose.
   *
   * The controls — four eyes, the Super Admin override, the test-actor block and the audit trail — are
   * enforced and tested at the authorization, API and database levels. The review screen is a separate
   * build, and shipping the server side first is deliberate: the old direct-mutation route is retired
   * now rather than waiting for a UI, so there is no window where one administrator can still move money
   * on their own say-so.
   */
  // POST/list/approve/reject balance-adjustment routes are wired into Account Controls and Approvals.
  "/api/admin/balance-adjustments/:id":
    "single-request diagnostic; the review queue receives the same fields from the list endpoint",
  "/api/admin/users/:userId/balance":
    "retired tombstone; intentionally unreachable so stale clients receive migration guidance",

  "/api/admin/cashback":
    "finance report read by hand while the cashback screen is built; rates are set in Biller Pricing",
  "/api/admin/cashback/:txId/reverse":
    "finance recovery action, run by hand after an investigation; it is audited and never takes a balance below zero",

  "/api/admin/me/authority": "operator introspection; permissions panel is the next admin build",

  "/api/admin/diag/ai-health": "diagnostic, run by hand",
  "/api/admin/diag/email/self-test": "diagnostic, run by hand",
  "/api/admin/diag/email/outbox": "diagnostic, run by hand",
  "/api/admin/diag/email/outbox/retry": "recovery action, run by hand after an incident",
  "/api/admin/diag/idempotency-keys/:id/release":
    "recovery action, run by hand after reading the provider record — a button invites a double debit",
  "/api/admin/diag/ledger":
    "diagnostic, run by hand during a reconciliation investigation; the 30-minute sweep is what alerts",
  "/api/admin/diag/performance": "diagnostic, run by hand",
  "/api/admin/diag/provider-errors": "diagnostic, run by hand",
  "/api/admin/diag/psb/config": "diagnostic, run by hand",
  "/api/admin/diag/psb/identity-initiate": "provider probe, run by hand",
  "/api/admin/diag/psb/identity-verify-otp": "provider probe, run by hand",
  "/api/admin/diag/psb/simulate-upgrade-webhook": "sandbox-only simulation",
  "/api/admin/diag/psb/upgrade-status/:userId": "diagnostic, run by hand",
  "/api/admin/diag/psb/vas/billers/:categoryId": "provider catalogue probe",
  "/api/admin/diag/psb/vas/categories": "provider catalogue probe",
  "/api/admin/diag/psb/vas/fields/:billerId": "provider catalogue probe",
  "/api/admin/diag/psb/vas/validate": "provider probe, run by hand",
  "/api/admin/diag/rate-limits": "diagnostic, run by hand",
  "/api/admin/diag/readiness": "full go-live report, run by hand; the public route returns only the summary",
  "/api/admin/diag/security-config": "diagnostic, run by hand",
  "/api/admin/diag/storage": "diagnostic, run by hand",
  "/api/admin/diag/storage/self-test": "diagnostic, run by hand",
  "/api/admin/diag/webhook-failures": "diagnostic, run by hand",

  "/api/admin/flags": "suspicious-activity flag queue; API-first, the review console screen is not built yet",
  "/api/admin/flags/:id": "flag detail; API-first, console screen not built yet",
  "/api/admin/flags/:id/claim": "flag review claim; API-first, console screen not built yet",
  "/api/admin/flags/:id/decide": "flag review decision; API-first, console screen not built yet",

  "/api/admin/kyc/docs/backfill": "one-off backfill",
  "/api/admin/webhooks/enable-ip-allowlist": "infrastructure change, deliberately not one click",

  "/api/admin/business/verifications": "KYB console not built yet",
  "/api/admin/business/verifications/:id/decide": "KYB console not built yet",
  "/api/admin/business/verifications/:id/provider-status": "KYB console not built yet",
  "/api/admin/business/verifications/:id/submit-to-provider": "KYB console not built yet",
  "/api/admin/business/:userId/revoke": "KYB console not built yet",
  "/api/admin/disputes": "dispute console not built yet",
  "/api/admin/disputes/:id": "dispute console not built yet",
  "/api/admin/card-disputes": "dispute queue console not built yet — a customer's open disputes surface in Card Support",
  "/api/admin/card-disputes/:id": "dispute console not built yet",
  "/api/admin/accounts/lifecycle": "closure queue not built yet",
  "/api/admin/bills/catalog": "biller mapping screen not built yet",
  "/api/admin/bills/mapping": "biller mapping screen not built yet",
  "/api/admin/vault/list": "savings oversight screen not built yet",
  "/api/admin/vault/summary": "savings oversight screen not built yet",
  "/api/admin/integrations/status": "provider health screen not built yet",
  "/api/admin/referrals/summary": "referral tab shows the list, not the roll-up",
  "/api/admin/support/attachments/:id": "served directly to the browser, not fetched",
  "/api/admin/support/tickets/:reference/priority": "not surfaced in the case view yet",
  "/api/admin/cards/pci-status": "card ops screen not built yet",
  "/api/admin/cards/sync-health": "card ops screen not built yet",
  "/api/admin/cards/:cardId/freeze": "card ops screen not built yet",
  "/api/admin/cards/:cardId/unfreeze": "card ops screen not built yet",
  "/api/admin/cards/:cardId/terminate": "card ops screen not built yet",
  "/api/admin/cards/:cardId/reconcile": "card ops screen not built yet",
  "/api/admin/cards/:cardId/risk": "card ops screen not built yet",
  "/api/admin/cards/:cardId/merchant-tokens/:tokenId": "card ops screen not built yet",
  "/api/admin/users/:userId/device-compromise": "reached from the card ops screen, not built yet",
  "/api/admin/users/:userId/virtual-account/repair": "repair action not surfaced yet",
  "/api/admin/credit-quarantine": "quarantine console not built yet",
  "/api/admin/credit-quarantine/:id/resolve": "quarantine console not built yet",
  "/api/admin/disputes": "dispute console not built yet",
  "/api/admin/pricing-tiers/audit": "pricing tab shows current tiers, not their history",
  "/api/admin/retention-policy": "reference data, read during a compliance request",
  "/api/admin/support/sla": "support metrics screen not built yet",
  "/api/admin/support/live/:id/claim": "temporary alias retained only for older admin clients; the console uses explicit /takeover",
  "/api/admin/support/live/:id/close": "temporary alias retained only for older admin clients; the console uses /resolve",
  "/api/admin/support/live/:id/release": "owner release is an operational recovery capability not exposed in this focused handover UI",
  "/api/admin/fraud/users/:userId/alerts": "per-customer fraud history belongs on the controls desk, not built yet",

  "/api/admin/otp/send": "superseded by /api/staff/auth/otp/send (staff cutover); 410 stub",
  "/api/admin/otp/verify": "superseded by /api/staff/auth/otp/verify (staff cutover); 410 stub",
  "/api/admin/second-factor": "superseded by /api/staff/auth/second-factor (staff cutover); 410 stub",
  "/api/admin/webauthn/login/options": "superseded by /api/staff/auth/webauthn/login/options; 410 stub",
  "/api/admin/webauthn/login/verify": "superseded by /api/staff/auth/webauthn/login/verify; 410 stub",
  "/api/admin/webauthn/register/options": "superseded by /api/staff/webauthn/register/options; 410 stub",
  "/api/admin/webauthn/register/verify": "superseded by /api/staff/webauthn/register/verify; 410 stub",
  "/api/admin/webauthn/credentials": "superseded by /api/staff/webauthn/credentials; 410 stub",
  "/api/admin/webauthn/credentials/:id": "superseded by /api/staff/webauthn/credentials/:id; 410 stub",
  "/api/admin/invites/verify/:token": "superseded by /api/staff/invites/verify/:token; 410 stub",
  "/api/admin/invites/accept": "superseded by /api/staff/invites/accept; 410 stub",
  "/api/admin/invites": "superseded by /api/staff/invites (console uses the staff invite flow); 410 stub",
  "/api/admin/invites/:id": "superseded by /api/staff/invites/:id; 410 stub",
  "/api/admin/staff/:userId": "superseded by PATCH /api/staff/accounts/:id (staff management screen); 410 stub",
  "/api/admin/staff/:userId/status": "superseded by PATCH /api/staff/accounts/:id/status; 410 stub",
  "/api/admin/me/name-change-request": "retired with the staff cutover — the profile card is read-only and a super admin edits names on Admin Members",

  "/api/admin/members": "superseded — the admin members tab filters /api/admin/users",
  "/api/admin/users/:userId/card-transactions": "superseded — Card Support reads transactions via card-support/search",

  "/api/admin/verify-lock": "break-glass, deliberately not one click",
  "/api/admin/force-reset": "break-glass recovery, deliberately not one click",
  "/api/admin/users/:userId/wallet-name/push":
    "break-glass repair, deliberately not one click — approving a change request already writes the " +
    "account name, its QR settlement record and every saved beneficiary. This exists only for a " +
    "rename approved before the approval path did that, and for verifying the chain end to end " +
    "before launch, when the bank does not rename in the sandbox and the live check cannot pass.",
};

const couldCall = (server: string[], client: string[]): boolean =>
  server.length === client.length &&
  server.every((sv, i) => sv === client[i] || sv === "*" || client[i] === "*");

describe("no admin button calls an endpoint that does not exist", () => {
  it("every admin path in the web app matches a registered route", () => {
    const serverSegs = [...serverRoutes.keys()].map((p) => segments(p, true));
    const dead = clientPaths.filter((c) => {
      const cl = segments(c, false);
      if (cl.length < 3) return false;
      return !serverSegs.some((sv) => couldCall(sv, cl));
    });
    expect(dead, `dead admin calls: ${dead.join(", ")}`).toEqual([]);
  });
});

describe("no finished admin endpoint is unreachable by accident", () => {
  const orphans = [...serverRoutes.keys()].filter((r) => !isReachable(r));

  it("every orphan is either wired or explicitly accounted for", () => {
    const unaccounted = orphans.filter((r) => !(r in OPS_ONLY));
    expect(
      unaccounted,
      `These admin endpoints have no caller and no reason recorded:\n  ${unaccounted.join("\n  ")}\n` +
        `Either wire them into the console or add them to OPS_ONLY with a reason.`,
    ).toEqual([]);
  });

  it("the allowlist does not outlive its entries", () => {
    const stale = Object.keys(OPS_ONLY).filter((r) => !orphans.includes(r));
    expect(stale, `OPS_ONLY entries no longer orphaned or removed: ${stale.join(", ")}`).toEqual([]);
  });

  it("every allowlist entry gives a reason", () => {
    for (const [route, reason] of Object.entries(OPS_ONLY)) {
      expect(reason.length, `${route} has an empty reason`).toBeGreaterThan(8);
    }
  });
});

describe("the money and risk endpoints that were orphaned are now wired", () => {
  const ADMIN = fs.readFileSync(path.join(REPO, "artifacts/pulsepay-web/src/pages/Admin.tsx"), "utf8");

  it("the fraud queue is reachable, because a blocked customer has to be visible", () => {
    expect(isReachable("/api/admin/fraud/alerts")).toBe(true);
    expect(isReachable("/api/admin/fraud/summary")).toBe(true);
    expect(isReachable("/api/admin/fraud/alerts/:id/review")).toBe(true);
  });

  it("the fraud tab shows the outstanding count without being opened first", () => {
    expect(ADMIN).toContain("fraudSummary?.totals?.awaitingReview");
    expect(ADMIN).toContain('label: "Fraud"');
  });

  it("the financial position is reachable, so the customer float is visible somewhere", () => {
    expect(isReachable("/api/admin/financial-position")).toBe(true);
    expect(ADMIN).toContain('data-testid="financial-position"');
  });

  it("keeps customer funds and platform income in separate columns", () => {
    expect(ADMIN).toContain("Customer funds — held, not earned");
    expect(ADMIN).toContain("Platform income — ours");
  });

  it("renders each figure's provenance rather than dropping it", () => {
    expect(ADMIN).toMatch(/\.note[\s\S]{0,80}\.source/);
  });
});

describe("the fraud review vocabulary matches the server exactly", () => {
  const ROUTES = fs.readFileSync(path.join(REPO, "artifacts/api-server/src/routes/routes.ts"), "utf8");
  const QUEUE = fs.readFileSync(
    path.join(REPO, "artifacts/pulsepay-web/src/components/admin/FraudQueue.tsx"),
    "utf8",
  );

  const listFrom = (source: string, name: string): string[] => {
    const m = source.match(new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`));
    expect(m, `${name} not found`).toBeTruthy();
    return [...m![1]!.matchAll(/"([A-Z_]+)"/g)].map((x) => x[1]!).sort();
  };

  it("offers exactly the outcomes the endpoint accepts", () => {
    expect(listFrom(QUEUE, "FRAUD_OUTCOMES")).toEqual(listFrom(ROUTES, "VALID_OUTCOMES"));
  });

  it("offers exactly the account actions the endpoint accepts", () => {
    expect(listFrom(QUEUE, "FRAUD_ACTIONS")).toEqual(listFrom(ROUTES, "VALID_ACTIONS"));
  });
});

describe("the sidebar's role flags come from the staff session", () => {
  const ADMIN = fs.readFileSync(
    path.join(REPO, "artifacts/pulsepay-web/src/pages/Admin.tsx"),
    "utf8",
  );
  const BRIDGE = fs.readFileSync(
    path.join(REPO, "artifacts/api-server/src/staff/staffAdminBridge.ts"),
    "utf8",
  );

  it("does not derive them from the customer user object", () => {
    for (const flag of ["isSuperAdmin", "isCardAdmin", "isComplianceAdmin", "isSupportAdmin"]) {
      expect(
        ADMIN,
        `${flag} is being read from the customer /api/auth/user payload, which is 401 on the admin origin`,
      ).not.toMatch(new RegExp(`const ${flag}\\s*=\\s*user\\?\\.`));
    }
  });

  it("derives them from the roles the staff session returned", () => {
    expect(ADMIN).toMatch(/const staffRoles = staffIdentity\.roles/);
    expect(ADMIN).toMatch(/const isSuperAdmin = staffRoles\.includes\("super_admin"\)/);
    expect(ADMIN).toMatch(/const isCardAdmin = staffRoles\.includes\("technical"\)/);
    expect(ADMIN).toMatch(/const isComplianceAdmin = staffRoles\.includes\("compliance"\)/);
    expect(ADMIN).toMatch(/const isSupportAdmin = staffRoles\.includes\("support"\)/);
  });

  it("maps each role to the same name the server maps it to", () => {
    const serverMapping = BRIDGE.match(/flagsFromStaffRoles[\s\S]*?\n}/)?.[0] ?? "";
    expect(serverMapping).toBeTruthy();

    for (const [flag, role] of [
      ["isSuperAdmin", "super_admin"],
      ["isCardAdmin", "technical"],
      ["isComplianceAdmin", "compliance"],
      ["isSupportAdmin", "support"],
    ] as const) {
      expect(
        serverMapping,
        `the server no longer maps ${flag} to "${role}" — the sidebar and the route gates have drifted`,
      ).toMatch(new RegExp(`${flag}:\\s*roles\\.includes\\("${role}"\\)`));
    }
  });

  it("attributes admin actions to the staff account, not to a customer id", () => {
    expect(ADMIN).toMatch(/const adminUserId = staffIdentity\.accountId \|\| ""/);
    expect(ADMIN).not.toMatch(/const adminUserId = user\?\.id/);
  });

  it("keeps a loading guard, so the nav cannot paint before the roles arrive", () => {
    expect(ADMIN).toMatch(/adminSessionState === "checking"/);
  });
});
