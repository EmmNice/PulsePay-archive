/**
 * Nothing in the admin console is dead, and nothing complete is unreachable.
 *
 * Reported as "make sure everything on admin panel is connected and working". That is two
 * questions, and they fail in opposite directions:
 *
 *   1. A button calling an endpoint that does not exist. Visibly broken — an operator presses
 *      it and gets an error.
 *   2. A finished, correct endpoint that no screen calls. INVISIBLY broken, and much worse:
 *      the capability exists, somebody built it, tests cover it, and nobody can use it. The
 *      fraud queue was exactly this — `fraud/engine.ts` could refuse a customer's payment and
 *      there was no screen on which that decision appeared.
 *
 * This file checks both directions across every `/api/admin` route in the server, so the
 * audit is a property of the repository rather than something somebody did once. A new route
 * must either be reachable from the console or be listed below with a reason.
 */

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
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Every `/api/admin` route the server registers, with its methods. */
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

/** Every string in the web app's code (not comments) that mentions an admin path. */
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

/**
 * Path → segments, with dynamic parts collapsed to `*`.
 *
 * Segment-wise rather than a substring search, because a substring match cannot tell
 * `/api/admin/revenue` from `/api/admin/revenue/analytics` — and that distinction is the
 * difference between a wired endpoint and an orphaned one.
 */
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

/**
 * Does this client path call this server route?
 *
 * Strict in one specific way: a template hole in the client (`${id}`) may only stand in for a
 * `:param` on the server, never for a literal segment. The loose version — letting a hole match
 * anything — reported `/api/admin/disputes` and `/api/admin/credit-quarantine` as wired, because
 * some unrelated three-segment `/api/admin/${x}` string matched them. Both are in fact orphaned,
 * so the audit was quietly passing on endpoints nothing calls, which is the one failure this
 * file exists to prevent.
 */
const sameRoute = (server: string[], client: string[]): boolean => {
  if (server.length !== client.length) return false;
  return server.every((sv, i) => {
    const cl = client[i]!;
    if (sv === "*") return true; // a :param accepts a literal or a hole
    return sv === cl; // a literal segment demands the same literal
  });
};

/**
 * Routes the console reaches by building the action into the URL.
 *
 * `POST /pending-actions/${id}/${decision}` covers both `/approve` and `/reject`; the strict
 * matcher above cannot see that, and loosening it to accommodate these would reintroduce the
 * false positives it was tightened to remove. Listed explicitly instead, because four named
 * exceptions are easier to trust than a rule that admits them by accident.
 */
const REACHED_VIA_VARIABLE_ACTION = new Set([
  "/api/admin/pending-actions/:id/approve",
  "/api/admin/pending-actions/:id/reject",
  "/api/admin/transfers/:id/approve-refund",
  "/api/admin/transfers/:id/reject-refund",
]);

const isReachable = (route: string): boolean => {
  if (REACHED_VIA_VARIABLE_ACTION.has(route)) return true;
  const sv = segments(route, true);
  return clientSegments.some((cl) => sameRoute(sv, cl));
};

/**
 * Endpoints deliberately not in the console, each with the reason.
 *
 * This is an allowlist, not a suppression list. Every entry is a claim that an operator does
 * not need a screen for it — and a claim somebody can disagree with in review, which is the
 * point of writing it down instead of letting the endpoint quietly rot.
 */
const OPS_ONLY: Record<string, string> = {
  /*
   * ── Biller brands: REMOVED FROM THIS LIST, and worth recording why ─────────
   *
   * The three `billers/brands` endpoints sat here with the note "no screen yet —
   * biller logo review table is the next admin build". They are now wired, by
   * `components/admin/BrandsPanel.tsx`, so keeping them would fail the staleness
   * check below — which is exactly what that check is for.
   *
   * The screen went in alongside the card-merchant tables because they are the same
   * operator task, and because the merchant resolver sets a `review_needed` flag
   * that nothing could act on until a page existed to show it.
   */

  /*
   * Self-introspection for the permission model: "what does MY account actually hold?"
   *
   * Recorded here rather than wired, deliberately and temporarily. The endpoint exists so an
   * operator can answer "why was I refused?" in one request instead of by reading route
   * middleware, and so the console can eventually render only the controls the caller's
   * permissions allow. That second use IS the intended consumer — a permissions panel is the
   * natural follow-up build, and when it lands this entry must be deleted or the staleness
   * check below will fail, which is the point of that check.
   *
   * It discloses only the caller's own roles and permissions, so an unwired endpoint carries no
   * disclosure risk in the meantime.
   */
  "/api/admin/me/authority": "operator introspection; permissions panel is the next admin build",

  // ── Diagnostics: run by hand during an incident, against a specific hypothesis. A screen
  // for each would be a wall of buttons nobody reads. `diag/*` is a deliberate family.
  "/api/admin/diag/ai-health": "diagnostic, run by hand",
  "/api/admin/diag/email/self-test": "diagnostic, run by hand",
  "/api/admin/diag/email/outbox": "diagnostic, run by hand",
  /*
   * Deliberately NOT given a button.
   *
   * It re-sends every abandoned email at once, and those messages describe events that
   * may be days old by then — a customer receiving Tuesday's debit alert on Friday, with
   * no indication it is late, reasonably reads it as a second debit. It is the right
   * action after a sending-domain or API-key incident and the wrong one to be one click
   * away from, so it is driven by hand after reading the queue's `recentFailures`.
   */
  "/api/admin/diag/email/outbox/retry": "recovery action, run by hand after an incident",
  /*
   * Deliberately NOT given a button, for the same reason as the outbox retry above.
   *
   * Releasing a parked idempotency key permits a retry of a payment whose provider outcome
   * was never established — so it can produce a second debit. `reconcileBoundIdempotencyKeys`
   * already releases every key whose bound transaction has settled, automatically and within
   * minutes; this endpoint exists only for what that sweep reports and cannot action: a
   * binding that does not parse, or one naming a transaction that no longer exists.
   *
   * Those are rare and each one needs the operator to have read the provider's own record
   * first. A button invites clearing a block without doing that, which is how a customer gets
   * charged twice. Driven by hand after reading `indeterminatePayments.needsAHuman` on
   * `diag/webhook-failures`, and audited as `admin_idempotency_key_released`.
   */
  "/api/admin/diag/idempotency-keys/:id/release":
    "recovery action, run by hand after reading the provider record — a button invites a double debit",
  /*
   * The journal's live state and its open reconciliation findings.
   *
   * Recorded here rather than wired, and this entry is expected to be DELETED rather than to
   * live here indefinitely — a reconciliation panel is the natural consumer and the staleness
   * check below will demand it once one exists.
   *
   * Unwired is the right answer for now because the sweep is the thing an operator relies on:
   * `sweepLedgerVerification` runs every thirty minutes and raises a `ledger_verification_failed`
   * security event into the queue the console ALREADY renders, so a discrepancy reaches a person
   * without anybody opening this. The endpoint is for the investigation that follows — the full
   * verification payload, per-kind findings, and how long each incident has been outstanding.
   *
   * Read-only and super-admin, because the payload is a list of exactly the discrepancies
   * somebody could exploit.
   */
  "/api/admin/diag/ledger":
    "diagnostic, run by hand during a reconciliation investigation; the 30-minute sweep is what alerts",
  /*
   * The VTpass prepaid float reconciliation.
   *
   * Unwired for the same reason as the ledger diagnostic above: the hourly sweep raises a
   * `vas_prepaid_reconciliation_failed` security event into the queue the console already renders, so
   * a finding reaches a person without anybody opening this. The endpoint is for the investigation
   * that follows — per-vend classification, provider references, and the unexplained delta against
   * VTpass's own balance.
   *
   * `?refresh=1` calls VTpass, which is another reason not to put it behind a button an operator can
   * hold down.
   */
  "/api/admin/diag/vas-prepaid":
    "diagnostic, run by hand during a VAS float investigation; the hourly sweep is what alerts",
  /*
   * Recording money paid into the VTpass prepaid float, and reading back what is already recorded.
   *
   * Unwired for now and expected to be WIRED rather than to live here: an operator reconciling a bank
   * statement against the float is a screen, not a curl command, and the staleness check below will
   * demand this entry be deleted once it exists. It is listed rather than built because the float's
   * own reconciliation had to exist first — there was no point in a data-entry screen for a figure
   * nothing could check.
   *
   * Finance admin, idempotent on the provider's reference, and it cannot move customer money: the
   * journal pair is two platform accounts.
   */
  "/api/admin/vas/topups": "finance data entry; reconciliation screen is the next admin build",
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
  "/api/admin/diag/security-config": "diagnostic, run by hand",
  "/api/admin/diag/storage": "diagnostic, run by hand",
  "/api/admin/diag/storage/self-test": "diagnostic, run by hand",
  "/api/admin/diag/webhook-failures": "diagnostic, run by hand",

  // ── One-off and infrastructure operations. Putting a button on these invites somebody to
  // press it to see what happens.
  "/api/admin/kyc/docs/backfill": "one-off backfill",
  "/api/admin/webhooks/enable-ip-allowlist": "infrastructure change, deliberately not one click",

  // ── Built ahead of their console screens. Listed so the gap is recorded rather than
  // forgotten; each is a real TODO, not a decision that no screen is needed.
  "/api/admin/business/verifications": "KYB console not built yet",
  "/api/admin/business/verifications/:id/decide": "KYB console not built yet",
  "/api/admin/business/verifications/:id/provider-status": "KYB console not built yet",
  "/api/admin/business/verifications/:id/submit-to-provider": "KYB console not built yet",
  "/api/admin/business/:userId/revoke": "KYB console not built yet",
  "/api/admin/disputes": "dispute console not built yet",
  "/api/admin/disputes/:id": "dispute console not built yet",
  /*
   * The dispute LIST endpoint. Recorded here rather than wired, and the distinction matters:
   * a customer's open disputes DO reach an operator — `CardSupportPanel` shows them from the
   * `card-support/search` response, beside the transactions they relate to, which is where somebody
   * investigating a charge actually needs them. What does not exist is a console for working the
   * dispute queue as a queue, which is the screen this endpoint was written for.
   */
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
  // link-customer is NO LONGER LISTED: `SupportCenter` now offers it on any case that arrived from
  // the public form, which is the whole reason the endpoint existed. Leaving the entry would fail
  // the staleness check below.
  "/api/admin/support/tickets/:reference/priority": "not surfaced in the case view yet",
  "/api/admin/cards/pci-status": "card ops screen not built yet",
  "/api/admin/cards/sync-health": "card ops screen not built yet",
  "/api/admin/cards/:cardId/freeze": "card ops screen not built yet",
  "/api/admin/cards/:cardId/unfreeze": "card ops screen not built yet",
  "/api/admin/cards/:cardId/terminate": "card ops screen not built yet",
  "/api/admin/cards/:cardId/reconcile": "card ops screen not built yet",
  "/api/admin/cards/:cardId/risk": "card ops screen not built yet",
  "/api/admin/cards/:cardId/merchant-tokens/:tokenId": "card ops screen not built yet",
  // refund-to-card is NO LONGER LISTED, and that is the point of the staleness check below:
  // `components/admin/CardSupportPanel.tsx` now renders it beside the wallet reversal, so the
  // capability an operator could not reach is reachable. Leaving the entry here would fail.
  "/api/admin/users/:userId/device-compromise": "reached from the card ops screen, not built yet",
  "/api/admin/users/:userId/virtual-account/repair": "repair action not surfaced yet",
  "/api/admin/credit-quarantine": "quarantine console not built yet",
  "/api/admin/credit-quarantine/:id/resolve": "quarantine console not built yet",
  "/api/admin/disputes": "dispute console not built yet",
  "/api/admin/pricing-tiers/audit": "pricing tab shows current tiers, not their history",
  "/api/admin/retention-policy": "reference data, read during a compliance request",
  // resolution-outcomes is now wired into SupportCenter's resolve/decline pickers.
  "/api/admin/support/sla": "support metrics screen not built yet",
  "/api/admin/fraud/users/:userId/alerts": "per-customer fraud history belongs on the controls desk, not built yet",

  // ── Superseded by the standalone staff identity cutover. These are the OLD customer-based admin
  //    auth/2FA endpoints; the console now signs in through /api/staff/auth/* and enrols passkeys
  //    through /api/staff/webauthn/*. They are intercepted with 410 Gone in routes.ts and retained
  //    only so an old link fails loudly rather than 404-ing; no console screen calls them.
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

  // ── Superseded. The console reaches the same data by a better route.
  "/api/admin/members": "superseded — the admin members tab filters /api/admin/users",
  /*
   * `card-transactions` is superseded by `card-support/search`, which returns a customer's cards AND
   * their card transactions together for every identifier an agent can actually search on — email,
   * phone, card last 4, provider reference, transaction id, issuer card id, customer id. It requires
   * the internal user id, which is the one thing a customer cannot read out, so reaching it meant
   * looking the id up on another screen first. Kept rather than deleted because it is the narrower,
   * cheaper read.
   *
   * `/users/:userId/cards` is NO LONGER here: the Account Controls desk now reads it to show a
   * customer's card freeze state and to drive the freeze/unfreeze-all control, so it has a caller.
   */
  "/api/admin/users/:userId/card-transactions": "superseded — Card Support reads transactions via card-support/search",

  // ── Break-glass. A button for these is a button somebody presses to see what happens.
  "/api/admin/verify-lock": "break-glass, deliberately not one click",
  "/api/admin/force-reset": "break-glass recovery, deliberately not one click",
};

/**
 * Could this client path reach this route at all? Lenient, on purpose.
 *
 * The two directions of this audit ask opposite questions and need opposite strictness:
 *
 *   "is this call dead?"      → assume the best. A hole may hold anything, because
 *                               `/transfers/${id}/${decision}-refund` really does reach
 *                               `approve-refund`. Being strict here produces false alarms about
 *                               working buttons, and a test that cries wolf gets deleted.
 *
 *   "is this route orphaned?" → demand evidence. A hole may only fill a `:param`, because
 *                               otherwise one generic `/api/admin/${x}` string vouches for
 *                               every three-segment endpoint in the server — which is exactly
 *                               how `/api/admin/revenue` and the fraud queue went unnoticed.
 */
const couldCall = (server: string[], client: string[]): boolean =>
  server.length === client.length &&
  server.every((sv, i) => sv === client[i] || sv === "*" || client[i] === "*");

describe("no admin button calls an endpoint that does not exist", () => {
  it("every admin path in the web app matches a registered route", () => {
    /*
     * The visibly-broken direction. A mismatch here is an operator pressing a button and
     * getting an error, which is the thing most worth never shipping.
     */
    const serverSegs = [...serverRoutes.keys()].map((p) => segments(p, true));
    const dead = clientPaths.filter((c) => {
      const cl = segments(c, false);
      // Bare `/api/admin` prefixes used to build other URLs are not calls.
      if (cl.length < 3) return false;
      return !serverSegs.some((sv) => couldCall(sv, cl));
    });
    expect(dead, `dead admin calls: ${dead.join(", ")}`).toEqual([]);
  });
});

describe("no finished admin endpoint is unreachable by accident", () => {
  const orphans = [...serverRoutes.keys()].filter((r) => !isReachable(r));

  it("every orphan is either wired or explicitly accounted for", () => {
    /*
     * The invisibly-broken direction, and the one that produced the fraud queue: three
     * complete, compliance-gated, tested endpoints that nothing called, so a customer could
     * be declined for suspected fraud with no screen showing it.
     *
     * A new route failing this test is not an inconvenience — it is the test doing its job.
     * Wire it, or add it to OPS_ONLY with a reason somebody can argue with.
     */
    const unaccounted = orphans.filter((r) => !(r in OPS_ONLY));
    expect(
      unaccounted,
      `These admin endpoints have no caller and no reason recorded:\n  ${unaccounted.join("\n  ")}\n` +
        `Either wire them into the console or add them to OPS_ONLY with a reason.`,
    ).toEqual([]);
  });

  it("the allowlist does not outlive its entries", () => {
    // An entry for a route that is now wired, or no longer exists, is stale documentation —
    // and stale documentation about what is deliberately missing is worse than none.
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
    // A badge that only appears once you are already looking at the screen tells you nothing.
    expect(ADMIN).toContain("fraudSummary?.totals?.awaitingReview");
    expect(ADMIN).toContain('label: "Fraud"');
  });

  it("the financial position is reachable, so the customer float is visible somewhere", () => {
    /*
     * The single most important number in a wallet business is how much of other people's
     * money is being held, and the console did not show it anywhere.
     */
    expect(isReachable("/api/admin/financial-position")).toBe(true);
    expect(ADMIN).toContain('data-testid="financial-position"');
  });

  it("keeps customer funds and platform income in separate columns", () => {
    // Adding them together is how a wallet business convinces itself it is profitable by
    // holding float. The endpoint refuses to total them; the UI must not either.
    expect(ADMIN).toContain("Customer funds — held, not earned");
    expect(ADMIN).toContain("Platform income — ours");
  });

  it("renders each figure's provenance rather than dropping it", () => {
    // Every SourcedAmount carries the SQL that produced it and a note about what it is not.
    // A money screen whose numbers cannot be traced is one people stop believing.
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
    // The endpoint 400s on anything else, so a mismatch is a dropdown option that always
    // fails — and it would fail at the moment somebody is trying to clear a blocked customer.
    expect(listFrom(QUEUE, "FRAUD_OUTCOMES")).toEqual(listFrom(ROUTES, "VALID_OUTCOMES"));
  });

  it("offers exactly the account actions the endpoint accepts", () => {
    expect(listFrom(QUEUE, "FRAUD_ACTIONS")).toEqual(listFrom(ROUTES, "VALID_ACTIONS"));
  });
});


/*
 * ─────────────────────────────────────────────────────────────────────────────
 * THE SIDEBAR'S ROLE SOURCE
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported as "why is something deleted from admin panel like cards and the rest even catalogue".
 * Nothing was deleted. Every role-gated tab had disappeared at once.
 *
 * The four booleans that gate the sidebar were read from `useAuth()`, i.e. from
 * `GET /api/auth/user` — a CUSTOMER endpoint, behind the customer session gate, serving a `users`
 * row. The staff-identity cutover then moved admin login to `/api/staff/auth/*` and stopped admin
 * routes reading the `users` table, which was correct, but left this one line pointing at the old
 * source. `/api/auth/user` answered 401, `useAuth()` maps 401 to "nobody" without surfacing an
 * error, all four flags went false, and a super admin lost Cards, Bill catalogue, Kill switches,
 * Fraud, Risk, Compliance, Email and Staff members — with a badge reading "Administrator".
 *
 * It failed in the worst available direction: silently, for every staff account, with the server
 * still authorising those routes perfectly. Nothing was broken enough to throw.
 *
 * So the source is asserted here. This is the third defect in three days whose whole character was
 * a confident wrong answer on screen rather than an error, and a scan is the only thing that
 * notices a value quietly coming from the wrong place.
 */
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
    /*
     * The real invariant. If the server ever renames a role, or the client guesses a plausible name
     * that does not exist — `roles.includes("cards")` for the card admin, say — the nav silently
     * hides a tab from exactly the people whose job it is, and the server would have allowed them.
     */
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
    // `adminUserId` was `user?.id`, so it was "" — nothing could match `claimed_by_admin_id` and the
    // "Mine" badge never appeared on a handoff the reader had claimed themselves.
    expect(ADMIN).toMatch(/const adminUserId = staffIdentity\.accountId \|\| ""/);
    expect(ADMIN).not.toMatch(/const adminUserId = user\?\.id/);
  });

  it("keeps a loading guard, so the nav cannot paint before the roles arrive", () => {
    // Without this the sidebar would render once with no roles and visibly reshuffle a moment later,
    // which looks exactly like the bug being fixed.
    expect(ADMIN).toMatch(/adminSessionState === "checking"/);
  });
});
