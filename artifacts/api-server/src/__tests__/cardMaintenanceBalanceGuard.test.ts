import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ROUTES = strip(readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8"));
const TELEMETRY = readFileSync(join(__dirname, "..", "securityTelemetry.ts"), "utf8");

const TERMINATE_BRANCH = (() => {
  const at = ROUTES.indexOf('} else if (stage === "terminate")');
  expect(at, "the terminate branch could not be located").toBeGreaterThan(-1);
  return ROUTES.slice(at, at + 2600);
})();

describe("the branch under test was found", () => {
  it("still calls TERMINATE, so these assertions are about live code", () => {
    expect(TERMINATE_BRANCH).toMatch(/action: "TERMINATE"/);
  });
});

describe("a card holding money is not terminated", () => {
  it("reads the card balance before deciding", () => {
    expect(TERMINATE_BRANCH).toMatch(/const heldBalance = Number\.parseFloat/);
  });

  it("bails out when there is any balance at all", () => {
    expect(TERMINATE_BRANCH).toMatch(/heldBalance > 0/);
    expect(TERMINATE_BRANCH).toMatch(/continue;/);
  });

  it("treats an unparseable balance as money, not as zero", () => {
    expect(TERMINATE_BRANCH).toMatch(/!Number\.isFinite\(heldBalance\) \|\| heldBalance > 0/);
  });

  it("checks the balance BEFORE the termination call, not after", () => {
    const guardAt = TERMINATE_BRANCH.indexOf("heldBalance");
    const terminateAt = TERMINATE_BRANCH.indexOf('action: "TERMINATE"');
    expect(guardAt).toBeGreaterThan(-1);
    expect(terminateAt).toBeGreaterThan(guardAt);
  });

  it("checks the balance BEFORE advancing nsfDay", () => {
    const guardAt = TERMINATE_BRANCH.indexOf("heldBalance");
    const nsfDayAt = TERMINATE_BRANCH.indexOf("nsfDay: stageDay");
    expect(nsfDayAt).toBeGreaterThan(guardAt);
  });
});

describe("a refusal is reported, not swallowed", () => {
  it("logs loudly, because an unclosable card needs a human", () => {
    expect(TERMINATE_BRANCH).toMatch(/REFUSING to terminate/);
    expect(TERMINATE_BRANCH).toMatch(/console\.error/);
  });

  it("raises a security event so it appears in the operator queue", () => {
    expect(TERMINATE_BRANCH).toMatch(/card_termination_blocked_balance/);
  });

  it("the event is registered at high severity", () => {
    expect(TELEMETRY).toMatch(/\| "card_termination_blocked_balance"/);
    expect(TELEMETRY).toMatch(/card_termination_blocked_balance: "high"/);
  });

  it("the event failure is swallowed, so telemetry cannot cause a termination", () => {
    const eventCall = TERMINATE_BRANCH.slice(
      TERMINATE_BRANCH.indexOf("card_termination_blocked_balance"),
      TERMINATE_BRANCH.indexOf("continue;", TERMINATE_BRANCH.indexOf("card_termination_blocked_balance")),
    );
    expect(eventCall).toMatch(/\.catch\(\(\) => \{\}\)/);
  });
});

describe("the root cause is fixed: the fee is no longer wallet-only", () => {
  const CHARGE = (() => {
    const at = ROUTES.indexOf("async function chargeMaintenance");
    expect(at, "chargeMaintenance could not be located").toBeGreaterThan(-1);
    return ROUTES.slice(at, ROUTES.indexOf("async function runCardMaintenance"));
  })();

  it("asks the waterfall where to collect from", () => {
    expect(CHARGE).toMatch(/planFeeCollection\(/);
  });

  it("still reaches the wallet, which remains a valid last resort", () => {
    expect(CHARGE).toMatch(/update\(wallets\)/);
  });

  it("considers the card's own balance BEFORE the wallet debit", () => {
    const planAt = CHARGE.indexOf("planFeeCollection(");
    const walletDebitAt = CHARGE.indexOf("update(wallets)");
    expect(planAt).toBeGreaterThan(-1);
    expect(walletDebitAt).toBeGreaterThan(planAt);
  });

  it("debits the card balance under a guard of its own", () => {
    expect(CHARGE).toMatch(
      /virtualCards\.balance\} >= \$\{amountUsd\.toFixed\(2\)\}::numeric/,
    );
    expect(CHARGE).toMatch(
      /virtualCards\.balance\} >= \$\{amountNgn\.toFixed\(2\)\}::numeric/,
    );
  });

  it("escalates to NSF only when the waterfall found no source at all", () => {
    expect(CHARGE).toMatch(/if \(!decided\.source\) throw new Error\("CARD_FEE_NSF"\)/);
  });
});
