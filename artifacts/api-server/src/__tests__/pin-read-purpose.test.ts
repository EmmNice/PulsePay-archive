import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf8");
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const PIN = codeOnly(read("pin.ts"));
const ROUTES = codeOnly(read("routes/routes.ts"));
const GATE = codeOnly(read("pinGate.ts"));

describe("the two purposes share one concurrency-critical statement", () => {
  it("has exactly one claiming UPDATE, not a copy per purpose", () => {
    const claims = [...PIN.matchAll(/UPDATE users\s+SET pin_attempts = CASE/g)];
    expect(claims.length, "the claiming UPDATE was duplicated").toBe(1);
  });

  it("still claims the attempt before comparing, for both purposes", () => {
    const claimAt = PIN.indexOf("UPDATE users");
    const compareAt = PIN.indexOf("bcrypt.compare");
    expect(claimAt).toBeGreaterThan(-1);
    expect(compareAt, "bcrypt must run after the attempt is claimed").toBeGreaterThan(claimAt);
  });

  it("differs from the money path by the money-lock guard alone", () => {
    expect(PIN).toMatch(/purpose === "money"\s*\?\s*sql`AND \(account_locked_until IS NULL OR account_locked_until <= now\(\)\)`/);
    expect(PIN).toMatch(/:\s*sql``/);
  });

  it("keeps every other protection in the shared statement", () => {
    const stmt = PIN.slice(PIN.indexOf("UPDATE users"), PIN.indexOf("RETURNING transfer_pin_hash"));
    expect(stmt, "manual lock must apply to both purposes").toContain("is_manually_locked = false");
    expect(stmt).toContain("pin_attempts < ");
    expect(stmt).toContain("pin_last_failed_at");
  });
});

describe("a read unlock never relaxes the money lock", () => {
  it("does not clear account_locked_until on success", () => {
    const success = PIN.slice(PIN.indexOf("if (match)"), PIN.indexOf("if (attempts >="));
    expect(success).toContain("pinAttempts: 0");
    expect(success, "a read unlock must not lift the money lock").not.toContain("accountLockedUntil");
  });

  it("still locks after the budget is spent", () => {
    expect(PIN).toMatch(/if \(attempts >= MAX_PIN_ATTEMPTS\) return await lockAccount\(userId\)/);
  });
});

describe("no money path can reach the read verifier", () => {
  it("the debit gate uses the money verifier only", () => {
    expect(GATE, "the money-out gate must never use the read verifier").not.toContain("verifyPinForRead");
    expect(GATE).toContain("verifyTransferPin");
  });

  it("only the card-view scope selects the read verifier", () => {
    const uses = [...ROUTES.matchAll(/verifyPinForRead\(/g)];
    expect(uses.length, "the read verifier should have exactly one call site").toBe(1);
    expect(ROUTES).toMatch(/scope === "card-view"\s*\?\s*await verifyPinForRead/);
  });

  it("defaults to the money check when no scope is supplied", () => {
    const branch = ROUTES.slice(ROUTES.indexOf('scope === "card-view"'));
    expect(branch.slice(0, 200)).toContain("verifyTransferPin(userId, pin)");
  });

  it("the card gate is what asks for the read scope", () => {
    const gateUi = codeOnly(
      fs.readFileSync(
        path.resolve(SRC, "../../pulsepay-mobile/components/SectionPinGate.tsx"),
        "utf8",
      ),
    );
    expect(gateUi).toContain("'/api/pin/verify'");
    expect(gateUi).toMatch(/scope: 'card-view'/);
  });
});
