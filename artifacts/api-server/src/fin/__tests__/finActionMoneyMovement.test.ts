// Fin cannot move customer money. This file is the proof, and it is deliberately paranoid.
//
// The rule is permanent and architectural: Fin may read, explain, and create or change
// CONFIGURATION, and it must never have a tool, route, permission or service path that transfers,
// withdraws, sends, funds, debits, or in any way moves a customer's funds. Not behind a
// confirmation, not behind a PIN, not at all — the capability must be absent rather than guarded.
//
// A prompt cannot establish that. A prompt constrains what the model says; this constrains what the
// system can do. So the assertions below are about the ABSENCE of code, which is the only thing that
// can be asserted about a capability that must not exist:
//
//   1. The allowlist is exhaustive, frozen, and every member is a configuration writer.
//   2. No module in Fin's action path references any money-movement primitive in this codebase.
//   3. Fin's action path never imports the engines that DO move money.
//   4. A proposal cannot name an endpoint, so it cannot name a money-moving one.
//   5. An action kind outside the allowlist is refused before any payload is read.
//   6. The one action adjacent to money — a future-dated bill — is structurally prevented from
//      billing now, and the executor does not import the biller that would.
//
// If a future change gives Fin a write path to money, one of these fails.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The executor imports `db`, which refuses to load without a connection string. Nothing here
// touches a database — these are structural assertions — so a placeholder is enough, and it is set
// before the dynamic imports below for the same reason the other suites do it.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  SAFE_FIN_ACTIONS,
  FORBIDDEN_FIN_CAPABILITIES,
  MONEY_MOVEMENT_IDENTIFIERS,
  FIN_EDITABLE_AUTOFUND_FIELDS,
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
 * Every module that DECIDES or PERFORMS a Fin action.
 *
 * `fin/actionSafety.ts` is deliberately not in this list. It is the module that NAMES the forbidden
 * primitives — `MONEY_MOVEMENT_IDENTIFIERS` is literally a list of them — so scanning it for its own
 * contents would fail by construction. It is the declaration; these are the behaviour.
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
    // Read as a sentence: every one of these creates or edits a record describing intent. None of
    // them names a movement of funds.
    expect([...SAFE_FIN_ACTIONS]).toEqual([
      "create_budget",
      "remember_income",
      "create_auto_fund",
      "update_auto_fund",
      // A Vault is created empty — `savedAmount: "0.00"` — and funding it is a separate PIN-gated
      // route Fin does not call. Creating one moves nothing.
      "create_vault",
      // The only destructive action, and the smallest write here: one planning row. It exists
      // because Fin created goals that no screen in the app can list or delete.
      "delete_goal",
    ]);
  });

  it("no longer creates a standalone savings goal", () => {
    // An unlinked goal reports no progress and can never fire its completion alert, because both
    // read the linked Vault. A goal is now created attached to one, or not at all.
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
      // Removed from the allowlist by product decision. A recurring bill belongs on the
      // Subscriptions screen, behind guards Fin does not reproduce.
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
        // The subscription BILLING engine. `subscriptions/billerTarget.js` is deliberately NOT
        // listed: it is pure validation of a meter or smartcard number and moves nothing. This is
        // the module that actually charges, and it is the one Fin must not reach.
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
      "vault_auto_fund_schedules",
      "vault_auto_fund_config_versions",
      // A Vault row, created empty. `subscriptions` is deliberately gone: recurring bills left
      // Fin's surface.
      "vault_savings",
    ]);
    // The tables money moves through are absent, and that is the point.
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
        // The legacy body is empty: there is nothing a client could put in it that would redirect
        // the action, because the server resolves the id against the allowlist.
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
      // Nothing proposed here may be an auto-fund against a vault, since none was supplied.
      expect(actions.every((a) => a.kind !== "create_auto_fund")).toBe(true);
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

describe("creating an Auto Fund arranges a future debit without performing one", () => {
  it("is proposed for a stated cadence and amount", () => {
    const actions = proposeActions({
      message: "I want to save ₦20,000 every week",
      now: NOW,
      eligibleVaults: [{ id: 7, name: "Rent 2027", scheduleId: null }],
    });
    const autoFund = actions.find((a) => a.kind === "create_auto_fund");
    expect(autoFund).toBeTruthy();
    expect(autoFund!.payload).toMatchObject({ vaultId: 7, amount: 20_000, frequency: "weekly" });
  });

  it("says in the confirmation that nothing is taken now", () => {
    const actions = proposeActions({
      message: "save 20000 every week",
      now: NOW,
      eligibleVaults: [{ id: 7, name: "Rent", scheduleId: null }],
    });
    expect(actions[0]!.summary).toMatch(/Nothing is taken now/i);
  });

  it("requires the product's PIN gate, like every other mandate", () => {
    expect(requiresPin("create_auto_fund")).toBe(true);
    expect(requiresPin("update_auto_fund")).toBe(true);
    // Planning records touch no mandate and need no step-up.
    expect(requiresPin("create_budget")).toBe(false);
    expect(requiresPin("remember_income")).toBe(false);
    // An empty Vault moves nothing; a schedule attached to one does, and that is gated above.
    expect(requiresPin("create_vault")).toBe(false);
    // Removing a planning row moves no money.
    expect(requiresPin("delete_goal")).toBe(false);
  });

  it("gates every action that creates a debit mandate", () => {
    expect([...PIN_REQUIRED_ACTIONS].sort()).toEqual([
      "create_auto_fund",
      "update_auto_fund",
    ]);
  });

  it("is not offered when the vault could not be identified", () => {
    // No vault, or several: funding an unnamed pot is a guess about where money goes.
    for (const eligibleVaults of [
      [],
      [
        { id: 1, name: "A", scheduleId: null },
        { id: 2, name: "B", scheduleId: null },
      ],
    ]) {
      const actions = proposeActions({
        message: "save 20000 every week",
        now: NOW,
        eligibleVaults,
      });
      expect(actions.some((a) => a.kind === "create_auto_fund")).toBe(false);
    }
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

describe("an edit may change the amount and the date, and nothing else", () => {
  const executor = stripComments(read("fin/actionExecutor.ts"));

  it("allows exactly those fields", () => {
    expect([...FIN_EDITABLE_AUTOFUND_FIELDS]).toEqual(["amount", "frequency", "executionDay"]);
  });

  it("does not let Fin touch an end date or an execution time", () => {
    for (const field of ["endDate", "executionHour", "executionMinute", "startDate", "status"]) {
      expect(FIN_EDITABLE_AUTOFUND_FIELDS as readonly string[], field).not.toContain(field);
    }
  });

  it("refuses an unexpected field rather than filtering it out", () => {
    // Silently dropping part of a payload means the confirmation the customer read and the change
    // that happened were different things, and afterwards nobody can see the difference.
    const fn = executor.slice(executor.indexOf("async function execUpdateAutoFund"));
    expect(fn).toContain("FIN_EDITABLE_AUTOFUND_FIELDS");
    expect(fn).toMatch(/disallowed/);
    expect(fn).toMatch(/return fail\(/);
  });

  it("passes no field beyond the allowed ones to the service", () => {
    const fn = executor.slice(
      executor.indexOf("async function execUpdateAutoFund"),
      executor.indexOf("async function execCreateVault"),
    );
    // The service can change these; Fin must never supply them.
    expect(fn).not.toMatch(/endDate:/);
    expect(fn).not.toMatch(/executionHour:/);
    expect(fn).not.toMatch(/executionMinute:/);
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
