// The shape of Fin's data-access surface, asserted against its source.
//
// finDataAccessIsolation.integration.test.ts proves the ownership predicates work. This file
// proves the surface cannot grow in the wrong direction: that no accessor can write, that none
// of them accepts a caller-supplied selector instead of a scope, that no table outside the
// customer's own financial records is reachable, and that the money-chat handler reads through
// this module rather than around it.
//
// Source assertions are the right tool here because the property being defended is the ABSENCE of
// code. A runtime test can only exercise what exists; it cannot show that nobody added an UPDATE.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const source = read("fin/dataAccess.ts");
const code = stripComments(source);
const routes = stripComments(read("routes/routes.ts"));

const ACCESSORS = [
  "resolveFinScope",
  "getCurrentBalance",
  "getTransactionHistory",
  "getBalanceSnapshots",
  "searchTransactionNarration",
  "searchTransferNarration",
  "getTransferRecords",
  "getTransferFees",
  "getVaults",
  "getVaultClosures",
  "getAutoFundSchedules",
  "getAutoFundOccurrences",
  "getRecurringPayments",
  "getCounterpartyNames",
] as const;

function blockFor(name: string): string {
  const at = code.indexOf(`export async function ${name}`);
  expect(at, `${name} must exist`).toBeGreaterThan(-1);
  const next = code.indexOf("\nexport async function ", at + 1);
  return code.slice(at, next === -1 ? undefined : next);
}

describe("the accessors Fin's context is built from all exist", () => {
  it.each(ACCESSORS)("exports %s", (name) => {
    expect(code).toContain(`export async function ${name}`);
  });
});

describe("the surface is read-only", () => {
  // Fin cannot move money or change a setting because the capability is absent, not because a
  // prompt asks it not to. This is the assertion that keeps it absent.
  it.each(["insert", "update", "delete"])("contains no %s call", (verb) => {
    expect(code.toLowerCase()).not.toContain(`db.${verb}(`);
    expect(code.toLowerCase()).not.toContain(`.${verb}(`.replace(verb, verb));
  });

  it("performs no write of any kind", () => {
    for (const forbidden of [
      "db.insert",
      "db.update",
      "db.delete",
      "db.transaction",
      "db.execute",
      "INSERT INTO",
      "UPDATE ",
      "DELETE FROM",
    ]) {
      expect(code, `dataAccess must not contain ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("only ever selects", () => {
    const selects = [...code.matchAll(/db\s*\.\s*(\w+)\(/g)].map((m) => m[1]);
    expect(selects.length).toBeGreaterThan(0);
    expect([...new Set(selects)]).toEqual(["select"]);
  });
});

describe("every accessor is scoped to the authenticated user", () => {
  it("takes a FinScope rather than a caller-supplied id", () => {
    for (const name of ACCESSORS) {
      if (name === "resolveFinScope") continue;
      expect(blockFor(name), `${name} must take a scope`).toMatch(/scope:\s*FinScope/);
    }
  });

  it("never accepts a userId or walletId parameter, so no id can be aimed at another account", () => {
    for (const name of ACCESSORS) {
      if (name === "resolveFinScope") continue;
      const signature = blockFor(name).split(") {")[0] ?? "";
      expect(signature, `${name} must not take a userId`).not.toMatch(/userId\s*:/);
      expect(signature, `${name} must not take a walletId`).not.toMatch(/walletId\s*:/);
    }
  });

  it("derives every ownership predicate from the scope", () => {
    for (const name of ACCESSORS) {
      if (name === "resolveFinScope") continue;
      const block = blockFor(name);
      expect(block, `${name} must filter on the scope`).toMatch(
        /scope\.(userId|walletId)/,
      );
    }
  });

  it("resolves the scope from a user id and nothing else", () => {
    const block = blockFor("resolveFinScope");
    expect(block).toMatch(/eq\(wallets\.userId, id\)/);
    // Blank identity must not match a row.
    expect(block).toContain("if (!id) return null");
  });

  it("scopes the ledger reads through walletStatementScope", () => {
    for (const name of ["getTransactionHistory", "getBalanceSnapshots", "searchTransactionNarration"]) {
      expect(blockFor(name)).toContain("storage.walletStatementScope(scope.walletId)");
    }
  });

  it("scopes the vault and Auto Fund reads by user", () => {
    expect(blockFor("getVaults")).toContain("eq(vaultSavings.userId, scope.userId)");
    expect(blockFor("getVaultClosures")).toContain("eq(vaultPayouts.userId, scope.userId)");
    expect(blockFor("getAutoFundSchedules")).toContain(
      "eq(vaultAutoFundSchedules.userId, scope.userId)",
    );
    expect(blockFor("getAutoFundOccurrences")).toContain(
      "eq(vaultAutoFundOccurrences.userId, scope.userId)",
    );
  });

  it("scopes recurring payments by the wallet on the scope", () => {
    expect(blockFor("getRecurringPayments")).toContain(
      "eq(subscriptions.walletId, scope.walletId)",
    );
  });

  it("requires both the wallet and its owner to match when reading the balance", () => {
    const block = blockFor("getCurrentBalance");
    expect(block).toContain("eq(wallets.id, scope.walletId)");
    expect(block).toContain("eq(wallets.userId, scope.userId)");
  });
});

describe("nothing outside the customer's own financial records is reachable", () => {
  it("touches no staff, admin or security table", () => {
    for (const table of [
      "adminUsers",
      "adminPricingTiers",
      "securityEvents",
      "activeSessions",
      "supportTickets",
      "supportMessages",
      "platformRevenue",
      "webhookLogs",
      "webhookQueue",
      "reconciliationReports",
      "identityVerificationSessions",
      "virtualCards",
      "virtualAccounts",
    ]) {
      expect(code, `dataAccess must not read ${table}`).not.toContain(table);
    }
  });

  it("reads no credential, secret or key column", () => {
    for (const forbidden of [
      "password",
      "pinHash",
      "transactionPin",
      "apiKey",
      "secret",
      "token",
      "bvn",
      "nin",
      "cvv",
      "cardNumber",
      "pan",
    ]) {
      expect(code.toLowerCase(), `must not read ${forbidden}`).not.toContain(
        forbidden.toLowerCase(),
      );
    }
  });

  it("projects explicit columns rather than whole rows", () => {
    // `select()` with no projection returns whatever the table has now, so a column added later
    // would enter Fin's context unreviewed.
    expect(code).not.toMatch(/\.select\(\)/);
  });

  it("never selects the recipient account number", () => {
    expect(code).not.toContain("recipientAccountNumber");
  });

  it("reads only dates from a vault payout, never the amounts", () => {
    // The payout row is read to DATE a withdrawal, so a closed vault can be aged out of Fin's context.
    // The principal, the penalty and the net are not needed for that and stay out.
    const block = blockFor("getVaultClosures");
    expect(block).toContain("requestedAt");
    expect(block).toContain("creditedAt");
    for (const money of ["grossAmount", "penaltyAmount", "netAmount"]) {
      expect(block, `must not read ${money}`).not.toContain(money);
    }
    expect(block).not.toContain("transactionId");
  });

  it("caps every unbounded read", () => {
    const selects = (code.match(/db\s*\n?\s*\.select\(/g) ?? []).length;
    const limits = (code.match(/\.limit\(/g) ?? []).length;
    expect(limits).toBeGreaterThanOrEqual(selects);
  });
});

describe("the money-chat handler reads through this module, not around it", () => {
  const handler = (() => {
    const at = routes.indexOf('app.post("/api/ai/money-chat"');
    expect(at).toBeGreaterThan(-1);
    const next = routes.indexOf("\n  app.", at + 1);
    return routes.slice(at, next === -1 ? undefined : next);
  })();

  it("builds its scope from the session user id", () => {
    expect(handler).toContain("const userId = getUserId(req)");
    expect(handler).toContain("await resolveFinScope(userId)");
  });

  it("does not read any table directly", () => {
    for (const table of [
      "transactions",
      "wallets",
      "vaultSavings",
      "vaultAutoFundSchedules",
      "vaultAutoFundOccurrences",
      "subscriptions",
      "bankTransfers",
    ]) {
      expect(handler, `handler must not query ${table} directly`).not.toContain(
        `.from(${table})`,
      );
    }
  });

  it("never takes an account selector from the request body", () => {
    expect(handler).not.toMatch(/req\.body\.(userId|walletId|vaultId|accountId)/);
    expect(handler).not.toMatch(/req\.(params|query)\.(userId|walletId)/);
  });

  // The counterparty join was written inline here and applied to the recent-ledger list only. The
  // narration search results went into the prompt with no counterparty at all, so "find the transfer
  // I described as food and tell me who got it" could name a person only because a regex scraped the
  // name back out of the composed note — and could never name the bank, which is not in that note.
  //
  // Both lists must go through the same join, and the assertion is a count rather than a presence
  // check because "it is called somewhere in this handler" is exactly what was true while the bug
  // was live.
  describe("both lists of transactions get the same counterparty treatment", () => {
    it("enriches the recent ledger and the search results", () => {
      const calls = (handler.match(/enrichCounterparties\(/g) ?? []).length;
      expect(calls).toBeGreaterThanOrEqual(2);
    });

    it("searches the composed ledger note and the customer's own narration", () => {
      expect(handler).toContain("searchTransactionNarration(scope");
      expect(handler).toContain("searchTransferNarration(scope");
    });

    it("reduces the second result set so one payment is not listed twice", () => {
      expect(handler).toContain("transfersMissingFromLedger(");
    });

    it("does the counterparty join through the shared module, not inline again", () => {
      // The symptom of a re-inlined join: the handler reconstructing the transfer reference itself.
      expect(handler).not.toContain("PP-XFER-(\\d+)");
    });
  });

  it("stays behind authentication and the chat rate limiter", () => {
    expect(routes).toContain('app.post("/api/ai/money-chat", isAuthenticated, aiChatLimiter,');
  });

  it("answers 404 rather than disclosing whether a wallet exists for someone else", () => {
    expect(handler).toContain('res.status(404).json({ reply: "Wallet not found." })');
    expect(handler).not.toContain("res.status(403)");
  });

  // A customer asked how often their Auto Fund runs and was told the schedule could not be seen.
  // One cause of that shape of answer is a shared failure boundary: the Vault read sitting in the
  // same try/catch as an unrelated query, so a fault in the other one silently removes the Vault
  // from the context and Fin truthfully reports that it cannot see a schedule.
  //
  // The reads are therefore isolated, and this asserts they stay isolated.
  describe("the optional reads fail independently", () => {
    it("reads vaults in a boundary of their own", () => {
      const at = handler.indexOf("const vaultRows = await getVaults(scope)");
      expect(at, "the vault read should exist in the handler").toBeGreaterThan(-1);

      // Nothing unrelated may share the vault block: walking back to the enclosing try and
      // forward to its catch must not cross a budget, goal or memory read.
      const tryAt = handler.lastIndexOf("try {", at);
      const catchAt = handler.indexOf("} catch", at);
      const block = handler.slice(tryAt, catchAt);

      for (const unrelated of ["listBudgets", "listGoals", "getMemory", "getRecurringPayments"]) {
        expect(block, `the vault boundary must not also contain ${unrelated}`).not.toContain(
          unrelated,
        );
      }
    });

    it("drops only the vault context when the vault read fails", () => {
      const at = handler.indexOf("[Fin] vault data unavailable");
      expect(at).toBeGreaterThan(-1);
      const recovery = handler.slice(at, at + 260);
      expect(recovery).toContain("vaultsContext = undefined");
      // The planning store and the subscription register must survive it.
      expect(recovery).not.toContain("budgetsWithProgress = undefined");
      expect(recovery).not.toContain("recurringPayments = undefined");
    });

    it("keeps the vault context when the planning store fails", () => {
      const at = handler.indexOf("[Fin] planning data unavailable");
      expect(at).toBeGreaterThan(-1);
      const recovery = handler.slice(at, at + 260);
      expect(recovery).toContain("budgetsWithProgress = undefined");
      // This is the regression: a budgets failure must not clear the Vault.
      expect(recovery).not.toContain("vaultsContext = undefined");
      expect(recovery).not.toContain("commitments = undefined");
    });

    it("gives each boundary its own diagnosable log line", () => {
      for (const message of [
        "[Fin] subscriptions unavailable",
        "[Fin] vault data unavailable",
        "[Fin] planning data unavailable",
        "[Fin] fee and balance detail unavailable",
        "[Fin] balance history unavailable",
      ]) {
        expect(handler, `missing log for ${message}`).toContain(message);
      }
    });
  });
});
