/**
 * A read unlock is not a money authorisation, and cannot become one.
 *
 * `verifyPinForRead` exists because the 24-hour money-out lock was refusing a customer sight of their
 * own cards — a read-only privacy screen — while the device biometric opened that same screen
 * regardless. Reported as: *"saying I can't enter my pin is wrong because I am not doing
 * transactions … been lock out means you are restricted from transactions."*
 *
 * The relaxation is one line of SQL, and these tests exist to keep it one line. What follows is the
 * boundary: the read path may ignore the money lock and NOTHING else, and no money path may reach it.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf8");
/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const PIN = codeOnly(read("pin.ts"));
const ROUTES = codeOnly(read("routes/routes.ts"));
const GATE = codeOnly(read("pinGate.ts"));

describe("the two purposes share one concurrency-critical statement", () => {
  it("has exactly one claiming UPDATE, not a copy per purpose", () => {
    /*
     * The claim-before-compare UPDATE is what makes a four-digit PIN safe: bcrypt takes ~0.3s, and a
     * read-then-write let simultaneous guesses all write the counter back as 1. Duplicating the
     * statement for a second purpose is how one copy silently loses that property, so there must be
     * only one.
     */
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
    // The guard is injected, and only for `money`.
    expect(PIN).toMatch(/purpose === "money"\s*\?\s*sql`AND \(account_locked_until IS NULL OR account_locked_until <= now\(\)\)`/);
    expect(PIN).toMatch(/:\s*sql``/);
  });

  it("keeps every other protection in the shared statement", () => {
    const stmt = PIN.slice(PIN.indexOf("UPDATE users"), PIN.indexOf("RETURNING transfer_pin_hash"));
    // A frozen account shows nobody anything, whatever the purpose.
    expect(stmt, "manual lock must apply to both purposes").toContain("is_manually_locked = false");
    // The attempt budget still ceilings both purposes, so a read cannot be an unmetered oracle.
    expect(stmt).toContain("pin_attempts < ");
    // And the rolling window still applies.
    expect(stmt).toContain("pin_last_failed_at");
  });
});

describe("a read unlock never relaxes the money lock", () => {
  it("does not clear account_locked_until on success", () => {
    /*
     * The success branch resets the attempt counter. If it also cleared the lock, a correct PIN on the
     * VIEW screen would hand back money-out early — which would make the read path a bypass rather
     * than a separate question.
     */
    const success = PIN.slice(PIN.indexOf("if (match)"), PIN.indexOf("if (attempts >="));
    expect(success).toContain("pinAttempts: 0");
    expect(success, "a read unlock must not lift the money lock").not.toContain("accountLockedUntil");
  });

  it("still locks after the budget is spent", () => {
    // Four wrong reads lock, exactly as four wrong money attempts do.
    expect(PIN).toMatch(/if \(attempts >= MAX_PIN_ATTEMPTS\) return await lockAccount\(userId\)/);
  });
});

describe("no money path can reach the read verifier", () => {
  it("the debit gate uses the money verifier only", () => {
    /*
     * `pinGate.ts` is what every money-out route goes through. If `verifyPinForRead` ever appeared
     * here, the 24-hour pause would stop applying to payments — the exact opposite of the change.
     */
    expect(GATE, "the money-out gate must never use the read verifier").not.toContain("verifyPinForRead");
    expect(GATE).toContain("verifyTransferPin");
  });

  it("only the card-view scope selects the read verifier", () => {
    const uses = [...ROUTES.matchAll(/verifyPinForRead\(/g)];
    expect(uses.length, "the read verifier should have exactly one call site").toBe(1);
    // And it is selected by an explicit scope, with money as the fallback.
    expect(ROUTES).toMatch(/scope === "card-view"\s*\?\s*await verifyPinForRead/);
  });

  it("defaults to the money check when no scope is supplied", () => {
    /*
     * Fail-safe direction: a caller that forgets the field gets the STRICTER behaviour. If the default
     * were `read`, every future caller of this endpoint would silently opt out of the lock.
     */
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
