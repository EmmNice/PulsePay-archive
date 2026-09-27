// The controls around the confirm route, and what Fin's audit trail is allowed to contain.
//
// Two separate concerns, together because both are about the request boundary rather than about what
// an action does once it is executing.
//
// The audit assertions matter more than they look. `logSecurityEvent` stores `details` verbatim — it
// applies no redaction of its own — so the only thing standing between an action payload and a
// permanent row containing a PIN or an account number is `safeDetail`. It is an allowlist, and these
// tests are what stop it quietly becoming a denylist later.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { safeDetail } = await import("../audit.js");

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routes = stripComments(read("routes/routes.ts"));

const confirmHandler = (() => {
  const at = routes.indexOf('"/api/fin/actions/:id/confirm"');
  expect(at, "the confirm route must exist").toBeGreaterThan(-1);
  const next = routes.indexOf("\n  app.", at + 1);
  return routes.slice(at, next === -1 ? undefined : next);
})();

describe("the confirm route is guarded", () => {
  it("requires authentication and its own rate limiter", () => {
    expect(confirmHandler).toContain("isAuthenticated");
    expect(confirmHandler).toContain("finActionLimiter");
  });

  it("applies the account-state guards that other financial routes apply", () => {
    expect(confirmHandler).toContain("checkSuspension");
    expect(confirmHandler).toContain("requireNoLockout");
  });

  it("takes the user from the session, never from the request", () => {
    expect(confirmHandler).toContain("const userId = getUserId(req)");
    expect(confirmHandler).not.toMatch(/req\.body\.(userId|walletId)/);
    expect(confirmHandler).not.toMatch(/req\.(query|params)\.(userId|walletId)/);
  });

  it("scopes every lookup to the caller", () => {
    // Both take userId as their first argument; neither can be called with an id alone.
    expect(confirmHandler).toContain("loadAction(userId, actionId)");
    expect(confirmHandler).toContain("claimForExecution(userId, actionId)");
  });

  it("answers 404 rather than disclosing that somebody else's action exists", () => {
    expect(confirmHandler).toContain("res.status(404)");
    expect(confirmHandler).not.toContain("res.status(403)");
  });

  it("accepts no endpoint, method or URL from the client", () => {
    // The action id is the whole input. A client-supplied endpoint would be a request to proxy an
    // arbitrary call through Fin's confirmation UI.
    expect(confirmHandler).not.toMatch(/req\.body\.(endpoint|method|url|path)/);
  });

  it("checks the allowlist before executing", () => {
    const gate = confirmHandler.indexOf("isSafeFinAction");
    const exec = confirmHandler.indexOf("executeFinAction");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(exec);
  });

  it("verifies the PIN before claiming, so a wrong PIN does not consume the action", () => {
    const pin = confirmHandler.indexOf("checkPinForDebit");
    const claim = confirmHandler.indexOf("claimForExecution");
    expect(pin).toBeGreaterThan(-1);
    expect(pin).toBeLessThan(claim);
  });

  it("uses the product's own PIN gate rather than comparing a PIN itself", () => {
    expect(confirmHandler).toContain("checkPinForDebit");
    expect(confirmHandler).not.toMatch(/bcrypt|compare\(|=== *req\.body\.pin/);
  });

  it("reports failure as failure — a false success is the one unacceptable outcome", () => {
    expect(confirmHandler).toContain("success: false");
    expect(confirmHandler).toContain("markFailed");
    // The success response is only reachable after markExecuted.
    const marked = confirmHandler.indexOf("markExecuted");
    const success = confirmHandler.lastIndexOf("success: true");
    expect(marked).toBeGreaterThan(-1);
    expect(marked).toBeLessThan(success);
  });

  it("records the outcome in the conversation either way", () => {
    expect([...confirmHandler.matchAll(/noteActionOutcome/g)]).toHaveLength(2);
  });

  it("writes an audit event for each outcome", () => {
    expect(confirmHandler).toContain("auditFinActionExecuted");
    expect(confirmHandler).toContain("auditFinActionFailed");
    expect(confirmHandler).toContain("auditFinActionForbidden");
  });

  it("never logs the PIN", () => {
    expect(confirmHandler).not.toMatch(/details:.*pin/i);
    expect(confirmHandler).not.toMatch(/console\.(log|error)\([^)]*req\.body/);
  });
});

describe("Fin's rate limits survive more than one instance", () => {
  it("backs all three limiters with the shared Postgres counter", () => {
    for (const bucket of ["fin-chat", "fin-write", "fin-action"]) {
      expect(routes, bucket).toContain(`sharedRateLimitStore("${bucket}")`);
    }
  });

  it("no longer leaves the chat limiter on the in-process default", () => {
    const chat = routes.slice(routes.indexOf("const aiChatLimiter"), routes.indexOf("const finWriteLimiter"));
    // An in-memory limiter advertises a number it cannot hold: two instances double it, and the way
    // to defeat it is to scale the service up.
    expect(chat).toContain('sharedRateLimitStore("fin-chat")');
    expect(chat).toContain("keyGenerator");
  });

  it("guards every /api/fin write route", () => {
    for (const route of [
      'app.put("/api/fin/budgets/:category"',
      'app.delete("/api/fin/budgets/:category"',
      'app.post("/api/fin/goals"',
      'app.patch("/api/fin/goals/:id"',
      'app.delete("/api/fin/goals/:id"',
      'app.put("/api/fin/memory/:kind"',
      'app.delete("/api/fin/memory/:kind"',
      'app.delete("/api/fin/memory"',
    ]) {
      const at = routes.indexOf(route);
      expect(at, `${route} must exist`).toBeGreaterThan(-1);
      expect(routes.slice(at, at + 160), route).toContain("finWriteLimiter");
    }
  });

  it("keys the buckets by user, not by IP", () => {
    // These routes are all authenticated, the cost is per account, and an IP key would punish
    // everyone behind one mobile carrier NAT.
    expect(routes).toContain("const finLimitKey = (req: any) =>");
    expect(routes).toMatch(/finLimitKey[\s\S]{0,200}session\?\.userId/);
  });
});

describe("the audit trail carries no sensitive data", () => {
  it("drops a credential whatever key it arrives under", () => {
    const detail = safeDetail({
      kind: "create_auto_fund",
      pin: "1234",
      password: "hunter2",
      otp: "998877",
      token: "Bearer abc",
      cvv: "123",
      secret: "s3cr3t",
    } as Record<string, unknown>);
    expect(detail).toContain("kind=create_auto_fund");
    for (const bad of ["1234", "hunter2", "998877", "Bearer", "abc", "123", "s3cr3t"]) {
      expect(detail, bad).not.toContain(bad);
    }
  });

  it("drops an identity or card number", () => {
    const detail = safeDetail({
      kind: "create_subscription",
      bvn: "22123456789",
      nin: "12345678901",
      pan: "4111111111111111",
    } as Record<string, unknown>);
    expect(detail).not.toMatch(/\d{6,}/);
  });

  it("drops any value carrying a long digit run, even under an allowed key", () => {
    // A meter or smartcard number can arrive inside an otherwise innocent field.
    const detail = safeDetail({ category: "electricity 04123456789", recordId: 42 });
    expect(detail).not.toContain("04123456789");
    expect(detail).toContain("recordId=42");
  });

  it("drops an email address", () => {
    expect(safeDetail({ category: "alice@example.com" })).not.toContain("@");
  });

  it("never records a financial amount", () => {
    // The figures belong in the record's own table, which has its own history. Duplicating them
    // here would spread the same data across more tables and add nothing.
    const detail = safeDetail({
      kind: "create_auto_fund",
      amount: 20_000,
      limit: 8_000,
      target: 500_000,
      value: 900_000,
      balance: 50_000,
    } as Record<string, unknown>);
    expect(detail).toBe("kind=create_auto_fund");
  });

  it("ignores a key it has not been taught, rather than logging it", () => {
    // An allowlist, not a denylist: a field added to a payload next quarter does not silently start
    // appearing in the audit log.
    expect(safeDetail({ somethingNew: "surprise", kind: "create_goal" } as Record<string, unknown>)).toBe(
      "kind=create_goal",
    );
  });

  it("keeps what an audit actually needs", () => {
    const detail = safeDetail({
      kind: "update_auto_fund",
      actionId: "fa_abcdef",
      outcome: "executed",
      scheduleId: 12,
      vaultId: 7,
      frequency: "weekly",
      recordType: "auto_fund",
    });
    for (const expected of [
      "kind=update_auto_fund",
      "actionId=fa_abcdef",
      "outcome=executed",
      "scheduleId=12",
      "vaultId=7",
      "frequency=weekly",
      "recordType=auto_fund",
    ]) {
      expect(detail, expected).toContain(expected);
    }
  });

  it("caps a long value rather than storing it whole", () => {
    const detail = safeDetail({ reason: "x".repeat(400) });
    expect(detail.length).toBeLessThan(120);
  });

  it("returns nothing for an empty record, so no empty event is written", () => {
    expect(safeDetail({})).toBe("");
  });
});

describe("the data-access trail is proportionate", () => {
  const moneyChat = (() => {
    const at = routes.indexOf('app.post("/api/ai/money-chat"');
    const next = routes.indexOf("\n  app.", at + 1);
    return routes.slice(at, next === -1 ? undefined : next);
  })();

  it("writes one summary line per turn, not one per query", () => {
    expect([...moneyChat.matchAll(/auditFinDataAccess/g)]).toHaveLength(1);
  });

  it("records categories rather than figures", () => {
    const call = moneyChat.slice(moneyChat.indexOf("auditFinDataAccess"));
    expect(call).toContain("categories:");
    expect(call).not.toMatch(/balance:\s*\w+\.balance/);
  });

  it("does not let an audit failure break the customer's answer", () => {
    expect(moneyChat).toMatch(/void auditFinDataAccess/);
    expect(moneyChat).toMatch(/auditFinDataAccess[\s\S]{0,600}catch\(\(\) => \{\}\)/);
  });

  it("leaves the data-access layer itself free of logging calls", () => {
    // Logging inside each accessor would produce a dozen rows per question, which is a table nobody
    // inspects — the appearance of oversight rather than the substance.
    const dataAccess = stripComments(read("fin/dataAccess.ts"));
    expect(dataAccess).not.toContain("logSecurityEvent");
  });
});
