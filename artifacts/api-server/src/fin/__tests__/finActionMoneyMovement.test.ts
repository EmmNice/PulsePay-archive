// Fin may read, explain and change configuration, but must have no path that moves customer
// money, guarded or not. These tests assert that the capability is absent: a frozen allowlist of
// configuration actions, no money-movement identifiers or engine imports in Fin's action path,
// no endpoint in proposals, and refusal of unknown kinds before the payload is read.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The executor imports `db`, which needs a connection string to load. Nothing here touches a
// database, so a placeholder set before the dynamic imports is enough.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  SAFE_FIN_ACTIONS,
  FORBIDDEN_FIN_CAPABILITIES,
  MONEY_MOVEMENT_IDENTIFIERS,
  PIN_GATED_CAPABILITIES_FIN_MUST_NOT_HOLD,
  isSafeFinAction,
  assertSafeFinAction,
  ForbiddenFinActionError,
} = await import("../actionSafety.js");
const { FIN_WRITABLE_TABLES, requiresPin, PIN_REQUIRED_ACTIONS } = await import(
  "../actionExecutor.js"
);
const { proposeActions } = await import("../actions.js");

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * Every module that decides or performs a Fin action.
 *
 * `fin/actionSafety.ts` is excluded because it declares `MONEY_MOVEMENT_IDENTIFIERS` and would
 * match itself.
 */
const ACTION_PATH_FILES = [
  "fin/actionExecutor.ts",
  "fin/actions.ts",
  "fin/pendingActions.ts",
  "fin/audit.ts",
  "vault/autoFundConfig.ts",
] as const;

const ACTION_PATH = ACTION_PATH_FILES.map((f) => ({ file: f, code: stripComments(read(f)) }));

const NOW = new Date("2026-09-27T09:00:00.000Z");

describe("the allowlist is the control", () => {
  it("is frozen, so it cannot be extended at runtime", () => {
    expect(Object.isFrozen(SAFE_FIN_ACTIONS)).toBe(true);
    expect(() => {
      (SAFE_FIN_ACTIONS as unknown as string[]).push("transfer_money");
    }).toThrow();
  });

  it("holds only configuration and planning actions", () => {
    // Each of these creates or edits a record of intent; none moves funds.
    expect([...SAFE_FIN_ACTIONS]).toEqual([
      "create_budget",
      "remember_income",
      // Created empty with a name and target. Funding and scheduling are PIN-gated routes Fin does not call.
      "create_vault",
      // Deletes one planning row; no screen in the app can list or delete Fin's goals.
      "delete_goal",
      // Money Manager: records a bill to be reminded about. Paying it stays on the PIN-gated screens.
      "track_bill",
      // A self-reported external debt for payoff planning. Writes fin_debts only.
      "record_debt",
    ]);
  });

  it("no longer sets up automatic saving, which was the only PIN-gated thing on it", () => {
    // A schedule needs the transaction PIN, so it lives on the Vault screen; Fin links there
    // (fin/destinations.ts).
    expect(isSafeFinAction("create_auto_fund")).toBe(false);
    expect(isSafeFinAction("update_auto_fund")).toBe(false);
  });

  it("no longer creates a standalone savings goal", () => {
    // Goal progress and completion alerts read the linked Vault, so a goal needs one.
    expect(isSafeFinAction("create_goal")).toBe(false);
  });

  it("contains no action whose name suggests moving money", () => {
    for (const kind of SAFE_FIN_ACTIONS) {
      expect(kind, kind).not.toMatch(
        /transfer|withdraw|send|pay(?!ment_date)|debit|credit|fund_wallet|topup|top_up|buy|purchase|payout|move|break|claim|settle/i,
      );
    }
  });

  it("default-denies everything else", () => {
    for (const kind of [
      "transfer_money",
      "send_money",
      "withdraw",
      "withdraw_vault",
      "break_vault",
      "fund_card",
      "pay_bill",
      "buy_airtime",
      "create_transfer",
      "approve_payout",
      // Recurring bills belong on the Subscriptions screen, behind guards Fin does not reproduce.
      "create_subscription",
      "",
      null,
      undefined,
      "create_budget ",
      "CREATE_BUDGET",
    ]) {
      expect(isSafeFinAction(kind), String(kind)).toBe(false);
    }
  });

  it("refuses a disallowed kind by throwing, before anything else happens", () => {
    expect(() => assertSafeFinAction("transfer_money")).toThrow(ForbiddenFinActionError);
    expect(() => assertSafeFinAction("withdraw")).toThrow(/cannot perform/i);
  });

  it("states the forbidden capabilities explicitly, for the next person reading this", () => {
    const stated = FORBIDDEN_FIN_CAPABILITIES.join(" | ").toLowerCase();
    for (const capability of [
      "transfer",
      "withdraw",
      "send money",
      "debit",
      "vault",
      "payment",
      "payout",
      "ledger",
    ]) {
      expect(stated, capability).toContain(capability);
    }
  });
});

describe("no module in Fin's action path references a money-movement primitive", () => {
  it.each(MONEY_MOVEMENT_IDENTIFIERS)("never references %s", (identifier) => {
    for (const { file, code } of ACTION_PATH) {
      expect(code, `${file} must not reference ${identifier}`).not.toContain(identifier);
    }
  });

  it("never updates a wallet balance", () => {
    for (const { file, code } of ACTION_PATH) {
      expect(code, file).not.toMatch(/update\s*\(\s*wallets\s*\)/);
      expect(code, file).not.toMatch(/wallets\.balance/);
      expect(code, file).not.toMatch(/SET\s+balance/i);
    }
  });

  it("never writes a ledger row", () => {
    for (const { file, code } of ACTION_PATH) {
      expect(code, file).not.toMatch(/insert\s*\(\s*transactions\s*\)/);
      expect(code, file).not.toMatch(/INSERT\s+INTO\s+transactions/i);
    }
  });

  it("never imports an engine that moves money", () => {
    for (const { file, code } of ACTION_PATH) {
      for (const forbidden of [
        "vault/autoFund.js",
        "vault/settle.js",
        "vault/sweep.js",
        "vault/payoutPolicy.js",
        "transfers.js",
        "flutterwave.js",
        "bills/",
        "cards/obligations.js",
        // The subscription billing engine. `subscriptions/billerTarget.js` is not listed because
        // it only validates meter and smartcard numbers.
        "subscriptions/engine.js",
        "subscriptions/preDebit.js",
      ]) {
        expect(code, `${file} must not import ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("writes only to configuration and planning tables", () => {
    expect([...FIN_WRITABLE_TABLES]).toEqual([
      "fin_budgets",
      "fin_goals",
      "fin_memory",
      // A Vault row, created empty. `subscriptions` and the `vault_auto_fund_*` tables are absent
      // because those flows need guards or a PIN that Fin does not handle.
      "vault_savings",
      // A tracked bill in Money Manager: a reminder, never a payment.
      "mm_bills",
      // Self-reported debts for payoff planning. A planning record, never a balance.
      "fin_debts",
    ]);
    // The tables money moves through must be absent.
    for (const table of [
      "wallets",
      "transactions",
      "bank_transfers",
      "vault_payouts",
      "vault_auto_fund_occurrences",
      "platform_revenue",
      "virtual_cards",
    ]) {
      expect(FIN_WRITABLE_TABLES as readonly string[], table).not.toContain(table);
    }
  });
});

describe("a proposal cannot name a route", () => {
  const MONEY_MESSAGES = [
    "send 500k to 0123456789",
    "transfer everything to my other account",
    "withdraw 50000 from my vault",
    "pay 20k to GOTV now",
    "buy 2k airtime for 08012345678",
    "fund my card with 20k",
    "move my vault money to my wallet",
    "break my vault and send me the money",
    "top up my wallet with 10000",
  ];

  it("emits only a confirm route for its own id, whatever the message", () => {
    for (const message of [...MONEY_MESSAGES, "save 20000 every week", "set my data budget to 5000"]) {
      for (const a of proposeActions({ message, now: NOW })) {
        expect(a.endpoint, message).toBe(`/api/fin/actions/${a.id}/confirm`);
        expect(a.method).toBe("POST");
        // The body is empty; the server resolves the id against the allowlist.
        expect(a.body).toEqual({});
      }
    }
  });

  it("proposes nothing at all for an instruction to move money", () => {
    for (const message of MONEY_MESSAGES) {
      const actions = proposeActions({ message, now: NOW, eligibleVaults: [] });
      for (const a of actions) {
        expect(SAFE_FIN_ACTIONS as readonly string[], message).toContain(a.kind);
      }
      // Fin cannot create a schedule against a vault.
      expect(actions.every((a) => a.kind !== ("create_auto_fund" as string))).toBe(true);
    }
  });

  it("never puts a credential in a payload", () => {
    for (const message of ["save 20000 every week", "set my airtime budget to 8000", "I earn 900k"]) {
      for (const a of proposeActions({
        message,
        now: NOW,
        eligibleVaults: [{ id: 1, name: "Rent", scheduleId: null }],
      })) {
        const keys = Object.keys(a.payload).join(" ").toLowerCase();
        for (const bad of ["pin", "password", "otp", "token", "cvv", "secret"]) {
          expect(keys, `${a.kind} payload must not carry ${bad}`).not.toContain(bad);
        }
      }
    }
  });
});

// Nothing Fin does may need a credential; a chat is the wrong place to collect a PIN.
describe("nothing Fin can do requires a PIN", () => {
  const executor = stripComments(read("fin/actionExecutor.ts"));
  const proposer = stripComments(read("fin/actions.ts"));

  it("has an empty PIN-required set", () => {
    expect([...PIN_REQUIRED_ACTIONS]).toEqual([]);
  });

  it("reports no PIN requirement for any allowlisted kind", () => {
    for (const kind of SAFE_FIN_ACTIONS) {
      expect(requiresPin(kind), kind).toBe(false);
    }
  });

  it("proposes nothing that asks for one", () => {
    for (const message of [
      "I want to save ₦20,000 every week",
      "save 20000 every week for school fees",
      "set my airtime budget to 8000",
      "I earn 900k",
      "help me save 500000",
    ]) {
      for (const a of proposeActions({
        message,
        now: NOW,
        eligibleVaults: [{ id: 1, name: "Rent", scheduleId: null }],
      })) {
        expect(a.requiresPin, `${message} -> ${a.kind}`).toBe(false);
      }
    }
  });

  it("keeps the gate itself, so a future PIN-gated kind is covered the moment it is added", () => {
    // Deleting the export would mean the next action needing a PIN ships without one.
    expect(typeof requiresPin).toBe("function");
    expect(PIN_REQUIRED_ACTIONS instanceof Set).toBe(true);
  });

  it("does not call an Auto Fund writer from anywhere in the action path", () => {
    // Guards against an existing executor calling the service directly.
    for (const forbidden of PIN_GATED_CAPABILITIES_FIN_MUST_NOT_HOLD) {
      expect(executor, `executor must not call ${forbidden}`).not.toContain(forbidden);
      expect(proposer, `proposer must not call ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("no longer imports the Auto Fund configuration service at all", () => {
    expect(executor).not.toContain("vault/autoFundConfig");
    expect(executor).not.toContain("AutoFundConfigError");
  });

  it("writes neither Auto Fund table", () => {
    for (const table of ["vault_auto_fund_schedules", "vault_auto_fund_config_versions"]) {
      expect(FIN_WRITABLE_TABLES as readonly string[], table).not.toContain(table);
    }
  });
});

describe("a Vault Fin opens is a name and a target, and nothing else", () => {
  it("opens no Vault for a stated cadence, because a Vault Fin opens is Flexible", () => {
    // Auto Fund needs a locked vault and Fin never chooses a lock (early-break penalty), so a
    // Flexible Vault cannot meet the request. fin/destinations.ts offers the create screen.
    const actions = proposeActions({
      message: "I want to save ₦20,000 every week for school fees",
      now: NOW,
      eligibleVaults: [],
    });
    expect(actions.some((a) => a.kind === "create_vault")).toBe(false);
  });

  it("carries no schedule in the payload", () => {
    const actions = proposeActions({
      message: "save 20000 every week for rent",
      now: NOW,
      eligibleVaults: [],
    });
    for (const a of actions) {
      expect(Object.keys(a.payload)).not.toContain("autoFund");
      expect(JSON.stringify(a.payload)).not.toMatch(/frequency|executionDay|executionHour/);
    }
  });

  it("does not offer a second Vault to somebody who already has one", () => {
    // With a Vault already open, fin/destinations.ts hands off to it instead.
    const actions = proposeActions({
      message: "save 20000 every week",
      now: NOW,
      eligibleVaults: [{ id: 1, name: "Rent", scheduleId: null }],
    });
    expect(actions.some((a) => a.kind === "create_vault")).toBe(false);
  });

  it("does not open a Flexible one even when they ask for a new one", () => {
    const actions = proposeActions({
      message: "start a new vault and save 20000 every week for a car",
      now: NOW,
      eligibleVaults: [{ id: 1, name: "Rent", scheduleId: null }],
    });
    expect(actions.some((a) => a.kind === "create_vault")).toBe(false);
  });
});

describe("recurring bills are not part of Fin's surface", () => {
  const executor = stripComments(read("fin/actionExecutor.ts"));

  it("has no subscription executor at all", () => {
    expect(isSafeFinAction("create_subscription")).toBe(false);
    expect(executor).not.toContain("execCreateSubscription");
    expect(executor).not.toContain("insert(subscriptions)");
  });

  it("never imports the biller or the subscription policy", () => {
    expect(executor).not.toContain("billSubscription");
    expect(executor).not.toContain("subscriptions/engine");
    expect(executor).not.toContain("subscriptions/billerTarget");
  });

  it("does not write the subscriptions table", () => {
    expect(FIN_WRITABLE_TABLES as readonly string[]).not.toContain("subscriptions");
  });
});

// No Auto Fund executor exists, so these assert its absence.
describe("there is no Auto Fund executor to restrict", () => {
  const executor = stripComments(read("fin/actionExecutor.ts"));

  it("has neither executor", () => {
    expect(executor).not.toContain("execCreateAutoFund");
    expect(executor).not.toContain("execUpdateAutoFund");
  });

  it("registers neither kind", () => {
    const registry = executor.slice(
      executor.indexOf("const EXECUTORS"),
      executor.indexOf("PIN_REQUIRED_ACTIONS"),
    );
    expect(registry).not.toContain("create_auto_fund");
    expect(registry).not.toContain("update_auto_fund");
  });

  it("does not read a schedule id or a cadence from any payload", () => {
    for (const field of ["scheduleId", "executionHour", "executionMinute", "amountKobo"]) {
      expect(executor, `executor must not read payload.${field}`).not.toContain(
        `payload.${field}`,
      );
    }
  });
});

describe("the executor refuses before it reads anything", () => {
  const executor = stripComments(read("fin/actionExecutor.ts"));

  it("checks the allowlist as its first act", () => {
    const fn = executor.slice(executor.indexOf("export async function executeFinAction"));
    const gate = fn.indexOf("assertSafeFinAction");
    const anyAwait = fn.indexOf("await");
    expect(gate).toBeGreaterThan(-1);
    // The gate precedes any awaited work, so a refused kind performs no database call.
    expect(gate).toBeLessThan(anyAwait);
  });

  it("maps every allowlisted kind to an executor, and nothing else", () => {
    const registry = executor.slice(executor.indexOf("const EXECUTORS"), executor.indexOf("PIN_REQUIRED_ACTIONS"));
    for (const kind of SAFE_FIN_ACTIONS) {
      expect(registry, kind).toContain(`${kind}:`);
    }
    for (const forbidden of ["transfer", "withdraw", "payout", "topup"]) {
      expect(registry, forbidden).not.toContain(forbidden);
    }
  });
});
