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
      // A Vault is created empty — `savedAmount: "0.00"` — with a name and a target and nothing
      // else. Funding it, and scheduling money into it, are separate PIN-gated routes Fin does not
      // call. Creating one moves nothing and needs no credential.
      "create_vault",
      // The only destructive action, and the smallest write here: one planning row. It exists
      // because Fin created goals that no screen in the app can list or delete.
      "delete_goal",
      // Money Manager: records a bill to be reminded about. Paying it stays on the PIN-gated screens.
      "track_bill",
      // Fin intelligence: a debt the customer reports owing elsewhere, kept for payoff planning.
      // Writes fin_debts only. PulsePay does not lend, so nothing is paid and no lender is contacted.
      "record_debt",
    ]);
  });

  it("no longer sets up automatic saving, which was the only PIN-gated thing on it", () => {
    // A schedule is a standing instruction to take money every week. The product gates it behind the
    // transaction PIN, which made Fin the one place in the app raising a PIN prompt inside a chat.
    // It moved to the Vault screen, and Fin offers a link there instead — see fin/destinations.ts.
    expect(isSafeFinAction("create_auto_fund")).toBe(false);
    expect(isSafeFinAction("update_auto_fund")).toBe(false);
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
      // A Vault row, created empty. Three tables are deliberately absent: `subscriptions`, because
      // recurring bills left Fin's surface, and both `vault_auto_fund_*` tables, because setting up
      // automatic saving needs the transaction PIN and moved to the Vault screen.
      "vault_savings",
      // A tracked bill in Money Manager: a reminder, never a payment.
      "mm_bills",
      // Self-reported debts for payoff planning. A planning record, never a balance.
      "fin_debts",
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
      // Nothing proposed may be a schedule against a vault — Fin cannot create one at all.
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

// The rule that replaced "an Auto Fund is configuration, so Fin may create it". It could, and it
// moved no money — but it needed the transaction PIN, and a chat is the wrong place to collect one.
// So the invariant is now stronger and much easier to state: NOTHING Fin does needs a credential.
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
    // How this would regress: not by re-adding the action kind, but by someone calling the service
    // from an executor that already exists.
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
    // Auto Fund is for locked vaults only, and Fin never chooses a lock (it carries the early-break
    // penalty). A Flexible Vault cannot take the weekly saving they asked for, so opening one would
    // promise something the server then refuses. fin/destinations.ts offers the create screen.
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
    // "Save ₦20,000 a week" with a Vault already open is not a request for another Vault. The useful
    // answer is the handoff to the one they have, which fin/destinations.ts supplies.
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

// This used to be "an edit may change the amount and the date, and nothing else" — a field allowlist
// guarding `execUpdateAutoFund`. There is no such executor now, so the guard is not a narrower
// surface but an absent one, which is what these assert.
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
