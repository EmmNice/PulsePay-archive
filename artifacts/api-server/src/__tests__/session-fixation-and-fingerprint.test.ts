/**
 * Two ways a request could be mistaken for a different one.
 *
 * ## 1. Session fixation on every path that logs someone in
 *
 * `/api/auth/login`, `/api/auth/verify-otp` and the test-mode verification all did
 *
 *     req.session.userId = user.id;
 *
 * on whatever session id the request arrived with. A session id that existed
 * before the caller proved who they were was promoted to an authenticated one, so
 * anything able to plant a cookie on a victim's browser — a shared or kiosk
 * machine, a subdomain script, a MITM on a non-HTTPS hop — ended up holding a
 * valid session for whoever logged in next.
 *
 * It became more than theoretical when the reactivation flow started writing a
 * pre-auth marker into the session: from that point an unauthenticated caller can
 * legitimately hold a PulsePay session cookie, so "no session exists before login"
 * stopped being true. The reactivation route already regenerated; the three routes
 * that actually log people in did not.
 *
 * ## 2. One junk field defeated replay protection on every bill route
 *
 * The four bill routes run on SERVER-DERIVED idempotency keys — the client sends
 * no Idempotency-Key, so the key is `"auto:" + hash(fingerprint)` and the
 * 120-second window on it is the only thing stopping a double vend.
 *
 * `paymentFingerprint` built that fingerprint from the WHOLE request body minus
 * four credential fields. So adding a field the handler never reads changed the
 * hash, changed the key, and removed the dedupe:
 *
 *     { network, phoneNumber, amount, "_": 1 }
 *     { network, phoneNumber, amount, "_": 2 }
 *
 * Worse on `bill.data`, where `amount` is accepted and then ignored because the
 * price comes from the provider catalogue: two identical purchases of the same plan
 * sent with `amount: "1"` and `amount: "2"` were one payment with two fingerprints.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { fingerprintOf } = await import("../idempotency.js");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const auth = read("localAuth.ts");
const routes = read("routes/routes.ts");
const idempotency = read("idempotency.ts");

describe("every path that authenticates a session issues a new id", () => {
  it("regenerates before assigning userId, on every authenticating path", () => {
    const assignments = [...auth.matchAll(/req\.session\.userId = /g)].map((m) => m.index!);
    /*
     * login, signup verify-otp, test-mode verify, reactivate, biometric login.
     *
     * The count is asserted deliberately rather than derived. It is the thing that
     * makes a NEW authentication path impossible to add without reading this test —
     * which is how biometric quick sign-in (the fifth) came to be checked here at
     * all. If this number needs changing, a path that creates a logged-in session
     * has just been added, and the loop below is what it has to satisfy.
     */
    expect(assignments).toHaveLength(5);

    const regenerations = [...auth.matchAll(/regenerateSession\(req\)/g)].map((m) => m.index!);
    expect(regenerations).toHaveLength(5);

    // Each assignment must be preceded by a regeneration that is nearer to it than
    // the previous assignment is — i.e. one regeneration per authentication.
    for (const at of assignments) {
      const nearest = regenerations.filter((r) => r < at).pop();
      expect(nearest, `no regeneration before assignment at ${at}`).toBeDefined();
      const previousAssignment = assignments.filter((a) => a < at).pop();
      if (previousAssignment !== undefined) {
        expect(nearest!).toBeGreaterThan(previousAssignment);
      }
    }
  });

  it("treats a failed regeneration as a failed login, not a silent pass", () => {
    const failures = [...auth.matchAll(/regenerated !== "ok"/g)];
    expect(failures.length).toBeGreaterThanOrEqual(3);
    // Each guard answers 503 rather than continuing with the old session id.
    const at = auth.indexOf('regenerated !== "ok"');
    expect(auth.slice(at, at + 220)).toContain("res.status(503)");
  });

  it("keeps the helper's timeout semantics, so a hung store cannot hang the request", () => {
    const at = auth.indexOf("function regenerateSession");
    const body = auth.slice(at, auth.indexOf("\n}", at));
    expect(body).toContain("setTimeout");
    expect(body).toContain('resolve("timeout")');
    // A store without regenerate() must not break login outright.
    expect(body).toContain('typeof req.session?.regenerate !== "function"');
  });
});

describe("the payment fingerprint is an allowlist", () => {
  it("no longer exports the allow-everything version", () => {
    expect(idempotency).not.toContain("export function paymentFingerprint");
    expect(routes).not.toContain("paymentFingerprint");
  });

  it("ignores fields nobody named", () => {
    const fp = fingerprintOf({ body: ["network", "phoneNumber", "amount"] });
    const honest = fp({ body: { network: "MTN", phoneNumber: "08031234567", amount: "500" } });
    const padded = fp({
      body: { network: "MTN", phoneNumber: "08031234567", amount: "500", _: 1, junk: "x", pin: "1234" },
    });
    expect(padded).toEqual(honest);
  });

  it("still distinguishes payments that genuinely differ", () => {
    const fp = fingerprintOf({ body: ["network", "phoneNumber", "amount"] });
    const base = { network: "MTN", phoneNumber: "08031234567", amount: "500" };
    expect(fp({ body: base })).not.toEqual(fp({ body: { ...base, amount: "501" } }));
    expect(fp({ body: base })).not.toEqual(fp({ body: { ...base, phoneNumber: "08031234568" } }));
    expect(fp({ body: base })).not.toEqual(fp({ body: { ...base, network: "Glo" } }));
  });

  it("collapses an omitted field and an explicit null", () => {
    const fp = fingerprintOf({ body: ["toUserId", "amount", "note"] });
    expect(fp({ body: { toUserId: "u2", amount: "100" } })).toEqual(
      fp({ body: { toUserId: "u2", amount: "100", note: null } }),
    );
  });

  it("namespaces body and param keys so one cannot impersonate the other", () => {
    const fp = fingerprintOf({ body: ["amount"], params: ["cardId"] });
    expect(fp({ body: { amount: "1" }, params: { cardId: "c1" } })).not.toEqual(
      fp({ body: { amount: "1", cardId: "c1" }, params: { cardId: "c2" } }),
    );
  });

  it("excludes amount from the data-bundle fingerprint, because the server prices it", () => {
    /*
     * `bill.data` accepts `amount` and ignores it — the price comes from
     * resolveDataPlan. Leaving it in the fingerprint meant one purchase could wear
     * as many identities as the caller cared to invent.
     */
    const decl = routes.split("\n").find((l) => l.includes('idempotent("bill.data"'));
    expect(decl).toBeTruthy();
    expect(decl).toContain('"planId"');
    expect(decl).not.toContain('"amount"');
  });

  it("names the payment-defining fields on every route that has an idempotency key", () => {
    const expected: Record<string, string[]> = {
      "bill.airtime": ["network", "phoneNumber", "amount"],
      "bill.data": ["network", "phoneNumber", "planId"],
      "bill.electricity": ["disco", "meterNumber", "type", "amount"],
      "bill.cable": ["provider", "smartcardNumber", "planName", "amount"],
      "card.fund": ["amountNgn", "cardId"],
      "card.withdraw": ["amountUsd", "amountNgn", "amount", "cardId"],
      "vault.deposit": ["amount", "id"],
      "vault.withdraw": ["id"],
    };
    for (const [scope, fields] of Object.entries(expected)) {
      const decl = routes.split("\n").find((l) => l.includes(`idempotent("${scope}"`));
      expect(decl, `no route for ${scope}`).toBeTruthy();
      expect(decl, scope).toContain("fingerprintOf({");
      for (const f of fields) {
        expect(decl, `${scope} is missing ${f}`).toContain(`"${f}"`);
      }
    }
  });

  it("includes the resource for the routes whose identity depends on it", () => {
    for (const scope of ["card.fund", "card.withdraw", "vault.deposit", "vault.withdraw"]) {
      const decl = routes.split("\n").find((l) => l.includes(`idempotent("${scope}"`))!;
      expect(decl, scope).toContain("params:");
    }
  });
});
