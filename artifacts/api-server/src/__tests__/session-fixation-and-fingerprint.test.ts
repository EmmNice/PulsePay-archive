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
    expect(assignments).toHaveLength(5);

    const regenerations = [...auth.matchAll(/regenerateSession\(req\)/g)].map((m) => m.index!);
    expect(regenerations).toHaveLength(5);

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
    const at = auth.indexOf('regenerated !== "ok"');
    expect(auth.slice(at, at + 220)).toContain("res.status(503)");
  });

  it("keeps the helper's timeout semantics, so a hung store cannot hang the request", () => {
    const at = auth.indexOf("function regenerateSession");
    const body = auth.slice(at, auth.indexOf("\n}", at));
    expect(body).toContain("setTimeout");
    expect(body).toContain('resolve("timeout")');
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
