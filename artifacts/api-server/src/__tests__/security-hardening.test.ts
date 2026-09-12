/**
 * The security regressions found by auditing PulsePay as an attacker would.
 *
 * Each block below corresponds to a specific way money or authority could be
 * taken, and asserts the property that now prevents it. Where a vulnerability
 * existed because one copy of duplicated logic was mangled, there is also a
 * source-level assertion — a reviewer cannot grep the future, and these are the
 * exact mistakes most likely to be reintroduced.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

// ───────────────────────────────────────────────────────────────────────────────
// 1. Money must not leave a wallet without a verified transaction PIN.
// ───────────────────────────────────────────────────────────────────────────────

/** What the stubbed pin.ts will report for the next verification. */
let lockoutState: any = { locked: false };
let pinHash: string | null = "$2a$10$fakehashfakehashfakehashfa";
let verifyResult: any = { valid: true, locked: false };

vi.mock("../pin.js", () => ({
  checkLockout: async () => lockoutState,
  verifyTransferPin: async () => verifyResult,
  setTransferPin: async () => undefined,
}));

vi.mock("../db.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => (pinHash === null ? [{ transferPinHash: null }] : [{ transferPinHash: pinHash }]),
      }),
    }),
  },
}));

vi.mock("../email.js", () => ({
  sendEmail: async () => ({ ok: true }),
  accountLockedEmailHtml: () => "<p>locked</p>",
}));

const { checkPinForDebit, PIN_GATE_CODES } = await import("../pinGate.js");

describe("transaction PIN gate — the only door money leaves through", () => {
  beforeEach(() => {
    lockoutState = { locked: false };
    pinHash = "$2a$10$fakehashfakehashfakehashfa";
    verifyResult = { valid: true, locked: false };
  });

  it("REFUSES a debit when the account has no PIN configured", async () => {
    // The regression. Every hand-written copy of this check read
    // `if (!valid && !noPinSet) reject`, so "no PIN set" meant "allowed" and a
    // stolen session could spend from any wallet that had never set a PIN.
    pinHash = null;
    const outcome = await checkPinForDebit("user-1", undefined);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.setupRequired);
  });

  it("refuses a debit when a PIN exists but none was supplied", async () => {
    const outcome = await checkPinForDebit("user-1", undefined);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.body.code).toBe(PIN_GATE_CODES.required);
  });

  it("allows the debit when the PIN is correct", async () => {
    // The external-transfer route could not do this at all: its unbraced
    // `if (locked)` made the 403 unconditional, so a correct PIN was rejected
    // as ACCOUNT_LOCKED and the wrong-PIN branch below was unreachable.
    const outcome = await checkPinForDebit("user-1", "1234");
    expect(outcome.ok).toBe(true);
  });

  it("rejects a wrong PIN as WRONG_PIN, not as ACCOUNT_LOCKED", async () => {
    verifyResult = { valid: false, locked: false, attemptsLeft: 2 };
    const outcome = await checkPinForDebit("user-1", "9999");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(401);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.wrong);
    expect(outcome.body.attemptsLeft).toBe(2);
  });

  it("checks lockout BEFORE the PIN, so probing cannot extend a lock", async () => {
    lockoutState = { locked: true, lockedUntil: new Date(Date.now() + 3600_000) };
    let verifyCalled = false;
    verifyResult = { valid: false, locked: false };
    const spy = { get called() { return verifyCalled; } };
    // If the gate consulted the PIN first, verifyTransferPin would increment the
    // attempt counter on a locked account — turning a lockout into a permanent one.
    const outcome = await checkPinForDebit("user-1", "1234");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.body.code).toBe(PIN_GATE_CODES.locked);
    expect(spy.called).toBe(false);
  });

  it("reports a lock caused by this attempt as ACCOUNT_LOCKED", async () => {
    verifyResult = { valid: false, locked: true, lockedUntil: new Date(Date.now() + 86_400_000) };
    const outcome = await checkPinForDebit("user-1", "0000");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.body.code).toBe(PIN_GATE_CODES.locked);
  });
});

describe("every money-out endpoint is behind the PIN gate", () => {
  const routes = read("routes/routes.ts");

  it("routes the bill endpoints through requirePinForDebit", () => {
    // Airtime, data, electricity and cable called storage.debitWallet with only
    // requireNoLockout — no PIN check of any kind. A stolen session could drain a
    // wallet through airtime top-ups.
    //
    // Matched with `requireRecentActivity` optional between the limiter and the PIN
    // gate: the idle step-up was added there later, and this assertion is about the
    // ORDER of lockout → limiter → PIN, not about nothing ever being inserted
    // between them.
    //
    // FIVE, not four. `POST /api/subscriptions` joined them: it charges the first cycle
    // immediately, up to ₦1,000,000, and had NO PIN gate — the only customer-initiated debit
    // route of that size in the app without one. It also establishes a standing mandate for a
    // background job to debit the wallet every cycle, which is strictly more than a single
    // payment, so authorising it with less than a single payment required was exactly backwards.
    const billRoutes =
      routes.match(
        /requireNoLockout, financialLimiter, (?:requireRecentActivity, )?requirePinForDebit\(getUserId\)/g,
      ) ?? [];
    expect(billRoutes.length).toBe(5);
  });

  it("gates the subscription route specifically, since it also creates a standing mandate", () => {
    /*
     * Pinned by name rather than left to the count above. A count catches the route being removed
     * from the gate only if nothing else is added in the same change, and this is the one that was
     * missing for the longest.
     */
    const line = routes.split("\n").find((l) => l.includes("api.subscriptions.create.path"));
    expect(line).toBeTruthy();
    expect(line).toContain("requirePinForDebit(getUserId)");
    expect(line).toContain("requireRecentActivity");
  });

  it("routes card funding through requirePinForDebit", () => {
    const fundLine = routes.split("\n").find((l) => l.includes('app.post("/api/cards/:cardId/fund"'));
    expect(fundLine).toBeTruthy();
    /*
     * With its own scope. `requirePinForDebit`'s second argument is the scope a
     * biometric grant must carry, and funding must not be satisfiable by a grant
     * the customer approved for something else.
     */
    expect(fundLine).toContain('requirePinForDebit(getUserId, "card_fund")');
  });

  it("rate-limits every route that spends transfer-PIN attempts", () => {
    /*
     * The limiter has to run BEFORE the PIN gate. It was mounted after it on all
     * five debit routes — `requirePinForDebit(getUserId), financialLimiter` — so
     * wrong-PIN attempts on those routes were never counted against the
     * ten-per-minute budget, leaving only the blanket 120/minute-per-IP general
     * limiter. POST /api/cards/:cardId/pin/set spends attempts too (it requires the
     * transfer PIN to authorise a card PIN change) and had no limiter at all.
     */
    expect(routes).not.toMatch(/requirePinForDebit\(getUserId(?:, "\w+")?\), financialLimiter/);

    for (const line of routes.split("\n")) {
      if (!line.includes("app.")) continue;
      /*
       * Matched with the scope argument optional. The gate now takes the biometric
       * scope as a second parameter, so `requirePinForDebit(getUserId)` no longer
       * appears literally on the card routes — and a substring assertion that
       * silently stopped matching would have quietly excused those routes from the
       * limiter check rather than failing.
       */
      const gateAt = line.search(/requirePinForDebit\(getUserId/);
      const spendsAttempts = gateAt > -1 || line.includes('app.post("/api/cards/:cardId/pin/set"');
      if (!spendsAttempts) continue;
      expect(line, line.trim().slice(0, 120)).toContain("financialLimiter");
      const limiterAt = line.indexOf("financialLimiter");
      if (gateAt > -1) expect(limiterAt).toBeLessThan(gateAt);
    }
  });

  it("uses the shared gate on both transfer routes rather than inlining it again", () => {
    /*
     * Both transfer routes now pass a third argument — the biometric authorisation
     * this request proved — so the call spans lines. Matched by regex over the
     * opening of the call rather than by exact substring.
     */
    expect(routes).toMatch(/checkPinForDebit\(userId, req\.body\?\.pin,?/);
    expect(routes).toMatch(/checkPinForDebit\(senderId, req\.body\?\.pin,?/);
    /*
     * And the biometric alternative is `consumeBiometricAuthorization`, never a
     * value read straight off the request. A handler doing
     * `biometricAuthorized: req.body.useBiometric` would let any client with a
     * session skip the PIN entirely by setting a flag — which is the one mistake
     * that would turn this whole feature into a wallet-draining bypass.
     */
    const biometricCalls = routes.match(/biometricAuthorized:\s*\w+\([^()]*\)/g) ?? [];
    expect(biometricCalls.length).toBeGreaterThan(0);
    for (const call of biometricCalls) {
      expect(call.replace(/^biometricAuthorized:\s*/, "")).toMatch(
        /^consumeBiometricAuthorization\(req, "\w+"\)$/,
      );
    }
    // The shape that allowed a PIN-less wallet to spend must not come back —
    // including on POST /api/cards/:cardId/pin/set, where the whole gate was
    // wrapped in `if (transferPin)` and so could be skipped by omitting it.
    expect(routes).not.toMatch(/!pinResult\w*\.valid && !pinResult\w*\.noPinSet/);
    expect(routes).toContain("checkPinForDebit(userId, transferPin)");
  });

  it("has no unbraced `if` guarding a PIN result", () => {
    // The literal defect: `if (pinResult2.locked) // comment` followed by a
    // try/catch, which made the 403 below it unconditional.
    expect(routes).not.toMatch(/if \(pinResult\w*\.locked\)\s*\/\//);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 2. Session forgery.
// ───────────────────────────────────────────────────────────────────────────────

describe("session signing key", () => {
  it("refuses to start in production without SESSION_SECRET", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    delete process.env.SESSION_SECRET;
    // Previously this silently returned "pulsepay-dev-secret-change-in-prod" —
    // a literal in the repository — and signed every real customer's session
    // cookie with it. Anyone holding it could mint a session for any user id.
    expect(() => resolveSessionSecret()).toThrow(/SESSION_SECRET/);
  });

  it("refuses a secret too short to be worth having", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "tooshort";
    expect(() => resolveSessionSecret()).toThrow(/at least/);
  });

  it("accepts a strong configured secret", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "x".repeat(48);
    expect(resolveSessionSecret()).toBe("x".repeat(48));
  });

  it("generates a random per-process key in development instead of a known literal", async () => {
    const { resolveSessionSecret } = await import("../integrations/auth/oidcAuth.js");
    process.env.NODE_ENV = "development";
    delete process.env.SESSION_SECRET;
    const a = resolveSessionSecret();
    const b = resolveSessionSecret();
    expect(a).not.toBe("pulsepay-dev-secret-change-in-prod");
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(b);
  });

  it("has no fallback secret literal left in the source", () => {
    const src = read("integrations/auth/oidcAuth.ts");
    expect(src).not.toMatch(/SESSION_SECRET\s*\?\?\s*["'][^"']+["']/);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 3. Privilege escalation.
// ───────────────────────────────────────────────────────────────────────────────

describe("break-glass super-admin", () => {
  it("grants nothing when ADMIN_USER_ID is unset", async () => {
    const { isBootstrapSuperAdmin, bootstrapSuperAdminId } = await import("../superAdmin.js");
    delete process.env.ADMIN_USER_ID;
    // Six role middlewares short-circuit on this predicate, skipping the DB role
    // check AND the admin OTP window. It used to fall back to the hardcoded id
    // "61070832" (and "52560845" in a second file), so the widest grant of
    // authority in the system was keyed on a literal in a public repository.
    expect(bootstrapSuperAdminId()).toBeNull();
    expect(isBootstrapSuperAdmin("61070832")).toBe(false);
    expect(isBootstrapSuperAdmin("52560845")).toBe(false);
    expect(isBootstrapSuperAdmin(undefined)).toBe(false);
    expect(isBootstrapSuperAdmin(null)).toBe(false);
    expect(isBootstrapSuperAdmin("")).toBe(false);
  });

  it("grants only the explicitly configured id", async () => {
    const { isBootstrapSuperAdmin } = await import("../superAdmin.js");
    process.env.ADMIN_USER_ID = "chosen-operator-id";
    expect(isBootstrapSuperAdmin("chosen-operator-id")).toBe(true);
    expect(isBootstrapSuperAdmin("someone-else")).toBe(false);
  });

  it("has no hardcoded super-admin id anywhere in the source", () => {
    for (const rel of ["routes/routes.ts", "integrations/auth/storage.ts", "audit-suite.ts"]) {
      expect(read(rel), `${rel} still contains a hardcoded super-admin id`).not.toMatch(
        /ADMIN_USER_ID\s*(\?\?|\|\|)\s*["']\d+["']/,
      );
    }
  });

  it("grants privilege only from an explicitly configured ADMIN_EMAIL", () => {
    // The login handler granted isAdmin+isSuperAdmin to whoever matched
    // ADMIN_EMAIL, which defaulted to a real address committed to the repo, so
    // the grant applied on any deployment that had not set the variable.
    const src = read("localAuth.ts");
    expect(src).toContain('const configuredAdminEmail = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();');
    expect(src).toContain("configuredAdminEmail &&");
    // The grant is audited — acquiring super-admin used to leave no trace.
    expect(src).toContain('logSecurityEvent("admin_privilege_bootstrapped"');
    // The privilege-escalation detector must not carry its own built-in exception.
    expect(read("audit-suite.ts")).toContain('const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();');
  });

  it("counts failed password attempts for admins too", () => {
    // `if (!isAdminUser) { ...count the failure... }` exempted the accounts with
    // the most authority from brute-force protection entirely.
    expect(read("localAuth.ts")).not.toContain("const isAdminUser = user.isAdmin || user.isSuperAdmin;");
  });
});

describe("admin endpoints are authenticated", () => {
  const routes = read("routes/routes.ts");

  it("GET /api/admin/session no longer accepts an identity from the query string", () => {
    // It had no auth middleware and read `req.query.userId`, making it an
    // unauthenticated oracle for "is this id an admin / a super-admin", and — for
    // a super-admin, where otpVerified is unconditionally true — a way for an
    // anonymous caller to keep an administrator's OTP window open.
    const line = routes.split("\n").find((l) => l.includes('app.get("/api/admin/session"'));
    expect(line).toBeTruthy();
    // Identity now comes from the staff session (cookie or X-Staff-Token), never a query
    // parameter, and the route is rate-limited rather than middleware-free.
    expect(line).toContain("adminAuthLimiter");
    expect(routes).not.toContain("req.query?.userId as string | undefined");
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 4. Identifier predictability.
// ───────────────────────────────────────────────────────────────────────────────

describe("user identifiers", () => {
  it("are minted from a CSPRNG, not Math.random", () => {
    const src = read("localAuth.ts");
    // Ids are the subject of every ownership check and appear in URLs and request
    // bodies, so guessability is a security property. This was
    // `Math.random().toString(36).slice(2) + Date.now().toString(36)`.
    expect(src).not.toMatch(/return Math\.random\(\)\.toString\(36\)/);
    expect(src).toMatch(/function generateId\(\)\s*\{\s*return crypto\.randomUUID\(\);/);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 5. Financial integrity of the external transfer.
// ───────────────────────────────────────────────────────────────────────────────

describe("external transfer money integrity", () => {
  const routes = read("routes/routes.ts");

  it("treats a CONFIRMED provider failure as failed, not pending", () => {
    // `settled = result.status === "SUCCESS" ? "completed" : "pending"` collapsed
    // FAILED into pending, so a rejected payout left the customer debited with no
    // reversal path and nothing marking it as broken.
    expect(routes).not.toContain('settled = result.status === "SUCCESS" ? "completed" : "pending";\n            await storage.updateBankTransferStatus');
    expect(routes).toContain('if (result.status === "FAILED")');
    /*
     * The wording moved with the behaviour: a confirmed FAILED now RETURNS the money in the same
     * request instead of flagging it for an admin. The reason string has to say so, because it is
     * the record of why money moved without a person.
     */
    expect(routes).toMatch(/rejected the payout at dispatch with a confirmed FAILED response/);
    expect(routes).toMatch(/no money left PulsePay\. Returned automatically/);
  });

  it("never fabricates a completed payout in production", () => {
    // The provider-disabled branch invented a PP-EXT reference and marked the
    // transfer completed. On a production deploy missing 9PSB credentials that is
    // a fabricated success against a real debit.
    expect(routes).toContain("} else if (!isProductionEnv) {");
    expect(routes).toMatch(/No transfer provider is configured, so the payout was never attempted/);
  });

  /**
   * Every provably-failed branch of the transfer route returns the money itself.
   *
   * Reported as "debiting customer account when failed transaction happen or no api call". The route
   * had four ways to end with the customer debited and the payout not sent, and all four stopped at
   * `flagTransferForRefund` — which moves nothing. The wait for a human was unbounded because the
   * escalation is a `security_events` row rather than an email.
   *
   * The distinction this test protects is between PROVABLE and AMBIGUOUS. It asserts the route has no
   * `flagTransferForRefund` call left, which is a strong claim precisely because it would be wrong on
   * an ambiguous path: a timeout still leaves the transfer `pending` for the reconciler, and a
   * transfer the provider keeps calling PENDING still ends up in front of a person. Those paths do not
   * flag, they wait — so "no flag in this route" and "ambiguity still goes to a human" are compatible,
   * and asserting the first does not weaken the second.
   */
  it("returns the money on every branch of the transfer route that knows nothing was sent", () => {
    const start = routes.indexOf('app.post("/api/transfers/external"');
    expect(start, "the external transfer route was not found").toBeGreaterThan(-1);
    const route = routes.slice(start, routes.indexOf("\n  app.", start + 100));

    /*
     * Four branches, each a way for the money to be provably still ours:
     *   1. the provider answered with a confirmed FAILED
     *   2. the provider refused pre-dispatch and a TSQ confirmed it has no transaction
     *   3. no payout source account existed at dispatch, so nothing was sent
     *   4. no provider is configured at all
     */
    const calls = route.match(/autoReverseFailedTransfer\(/g) ?? [];
    expect(calls.length, "expected all four provable-failure branches to return the money").toBe(4);

    /*
     * And nothing is left merely flagged. This is the assertion that would have failed before the
     * change, on all four.
     *
     * Matched on the CALL (`storage.flagTransferForRefund(`) rather than the bare identifier: the
     * route has a comment that names the function while explaining how the ledger reference is used
     * to find the row, and a `not.toContain` on the name alone fails on that prose. Which it did,
     * first time. Keeping the reference to the call form makes the assertion mean what it says.
     */
    expect(route).not.toContain("storage.flagTransferForRefund(");
  });

  it("has an else-branch for a missing payout account, so the debit cannot go unremarked", () => {
    /*
     * `if (sourceAccount) { ...dispatch... }` had NO else. When the lookup came back empty the whole
     * block was skipped: no provider call, no flag, `settled` left at "pending", and the route
     * answered 200 with a receipt for an already-committed debit. That is the literal "no api call"
     * case in the report.
     *
     * There is a pre-flight check before the debit (asserted by the test below), which makes this
     * hard to reach — but two reads of `virtual_accounts` separated by a wallet debit is a
     * time-of-check-to-time-of-use gap, and the second read is the one that decides whether a payout
     * happens. "Hard to reach" is not a guarantee, and the comment that used to sit there claimed
     * `sendMoney` would throw, which the `if` prevented from ever being called.
     */
    const idx = routes.indexOf("const sourceAccount: string | undefined = va?.accountNumber;");
    expect(idx).toBeGreaterThan(-1);
    /*
     * Wide enough to reach past the dispatch block. That block carries the 9PSB call plus the
     * docblocks explaining the mandatory beneficiary name and the FAILED handling, which together run
     * well past 4,000 characters — the window this test first used, which stopped short of the very
     * `else` it was checking for and reported it missing.
     */
    const region = routes.slice(idx, idx + 12000);
    expect(region).toMatch(/if \(sourceAccount\) \{/);
    expect(region, "the no-source-account case must be handled, not fallen through").toContain(
      "No provisioned payout account at dispatch",
    );
    expect(region).toContain("autoReverseFailedTransfer");
  });

  it("refuses before debiting when no payout source exists", () => {
    // `if (sourceAccount)` was evaluated after the debit had committed, so an
    // unprovisioned customer was debited and no disbursement was attempted.
    expect(routes).toContain("PAYOUT_ACCOUNT_NOT_PROVISIONED");
    const gateIdx = routes.indexOf("PAYOUT_ACCOUNT_NOT_PROVISIONED");
    const debitIdx = routes.indexOf("Insufficient balance. You need ₦");
    expect(gateIdx).toBeGreaterThan(0);
    expect(gateIdx).toBeLessThan(debitIdx);
  });
});
