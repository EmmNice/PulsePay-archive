import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(__dirname, "..");
const src = (...p: string[]) => readFileSync(join(...p), "utf8");
const stripComments = (s: string): string =>
  s
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");

const SERVICE = src(HERE, "TicketService.ts");
const SERVICE_CODE = stripComments(SERVICE);
const ROUTES_CODE = stripComments(src(HERE, "routes.ts"));
const CONSOLE_CODE = stripComments(
  src(HERE, "..", "..", "..", "pulsepay-web", "src", "components", "admin", "SupportCenter.tsx"),
);

describe("a case does not contain the customer's account", () => {
  it("the console no longer fetches the customer's whole account for a case", () => {
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/users\/\$\{[^}]*\}\/details/);
    expect(CONSOLE_CODE).not.toMatch(/attach-candidates/);
  });

  it("renders no list of the customer's transactions", () => {
    expect(CONSOLE_CODE).not.toMatch(/This customer's recent transactions/);
    expect(CONSOLE_CODE).not.toMatch(/candidateRows/);
  });

  it("attaches by a typed reference instead", () => {
    expect(CONSOLE_CODE).toMatch(/input-attach-tx-reference/);
    expect(CONSOLE_CODE).toMatch(/reference: txReference/);
  });
});

describe("resolving a reference cannot reach another customer's transaction", () => {
  const fn = SERVICE.slice(
    SERVICE.indexOf("async function findTransactionByReferenceImpl"),
    SERVICE.indexOf("async function recordEvent"),
  );

  it("was found, so the assertions below mean something", () => {
    expect(fn.length).toBeGreaterThan(400);
  });

  it("constrains the search to the customer's own wallets IN the query", () => {
    expect(fn).toMatch(/FROM wallets WHERE user_id = \$\{userId\}/);
    expect(fn).toMatch(/from_wallet_id IN \(SELECT id FROM owned\)/);
    expect(fn).toMatch(/to_wallet_id IN \(SELECT id FROM owned\)/);
  });

  it("matches a reference exactly, never as a prefix", () => {
    const where = fn.slice(fn.indexOf("AND ("));
    expect(where).not.toMatch(/LIKE\s+upper|ILIKE|%\$\{ref\}/);
    expect(fn).toMatch(/upper\(t\.wallet_transaction_reference\) = upper/);
  });

  it("accepts all three references a customer could be holding", () => {
    expect(fn).toMatch(/wallet_transaction_reference/);
    expect(fn).toMatch(/gateway_transaction_reference/);
    expect(fn).toMatch(/public_reference/);
  });

  it("refuses an ambiguous reference rather than picking the newest", () => {
    expect(fn).toMatch(/LIMIT 2/);
    expect(fn).toMatch(/if \(list\.length !== 1\) return null/);
  });
});

describe("the attach endpoint keeps its guarantees", () => {
  const body = ROUTES_CODE.slice(
    ROUTES_CODE.indexOf('app.post("/api/admin/support/tickets/:reference/attach-transaction"'),
  ).slice(0, 4500);

  it("still refuses a case with no customer, so ownership can always be checked", () => {
    expect(body).toMatch(/NO_CUSTOMER_LINKED/);
  });

  it("still refuses to overwrite an existing attachment", () => {
    expect(body).toMatch(/ALREADY_ATTACHED/);
  });

  it("resolves the reference against the ticket's own customer", () => {
    expect(body).toMatch(/findTransactionByReference\(ticket\.userId, rawReference\)/);
  });

  it("answers an unknown reference and a stranger's identically", () => {
    const notFound = body.match(/not found on this customer's account/g) ?? [];
    expect(notFound.length).toBeGreaterThanOrEqual(2);
  });

  it("still accepts an id, because the trace hands one over", () => {
    expect(body).toMatch(/req\.body\?\.transactionId/);
  });

  it("attaches evidence only — no status change and no money", () => {
    expect(body).not.toMatch(/creditWallet|debitWallet|refund/i);
  });
});

describe("support separates the customer reference from the 9PSB submitted correlation", () => {
  it("uses the public reference only for the customer-facing snapshot", () => {
    const attach = SERVICE_CODE.slice(
      SERVICE_CODE.indexOf("async function attachTransaction"),
      SERVICE_CODE.indexOf("async function findTransactionByReferenceImpl"),
    );
    expect(attach).toContain("bankTransfer?.publicReference ??");
    expect(attach).toContain("transactionProviderRef:");
    expect(attach).toContain("transferProviderReference(bankTransfer)");
  });

  it("preserves the same submitted-reference fallback in the live admin projection", () => {
    const at = ROUTES_CODE.indexOf("let linkedTransaction");
    const linked = ROUTES_CODE.slice(at, ROUTES_CODE.indexOf("res.json({", at));
    expect(linked).toContain("id: bankTransfers.id");
    expect(linked).toContain("transferProviderReference(bankTransfer)");
    expect(linked).not.toMatch(/providerReference:\s*bankTransfer\?\.publicReference/);
  });

  it("labels the admin-only field as the reference submitted to 9PSB", () => {
    expect(CONSOLE_CODE).toContain('label="Reference submitted to 9PSB"');
    expect(CONSOLE_CODE).toContain("linkedTransaction?.providerReference ?? ticket.transactionProviderRef");
    expect(CONSOLE_CODE).not.toContain('label="Provider ref"');
  });
});

describe("support gets reconciliation scoped to the one transaction", () => {
  it("the ticket response carries the live reconciliation state", () => {
    const block = ROUTES_CODE.slice(
      ROUTES_CODE.indexOf("let linkedTransaction"),
      ROUTES_CODE.indexOf("res.json({", ROUTES_CODE.indexOf("let linkedTransaction")),
    );
    for (const field of [
      "providerStatus",
      "reconciliationStatus",
      "lastRequeryAt",
      "requeryAttempts",
    ]) {
      expect(block, `${field} must reach the console`).toContain(field);
    }
  });

  it("reads the LIVE row rather than the snapshot taken when the case opened", () => {
    const at = ROUTES_CODE.indexOf("let linkedTransaction");
    expect(at, "the linked-transaction block must exist").toBeGreaterThan(-1);
    expect(ROUTES_CODE.slice(at, at + 900)).toMatch(/\.from\(transactions\)/);
  });

  it("names which provider holds it, using the SAME module as the trace", () => {
    expect(ROUTES_CODE).toMatch(/attributeLedgerRow\(tx, \{/);
    expect(ROUTES_CODE).toMatch(/from "\.\.\/admin\/attributeLedger\.js"/);
  });

  it("does not let a failed attribution read take out the case", () => {
    const at = ROUTES_CODE.indexOf("attributeLedgerRow(tx, {");
    expect(ROUTES_CODE.slice(at, at + 200)).toMatch(/\.catch\(\(\) => null\)/);
  });

  it("is scoped to the ticket, and reaches for no global queue", () => {
    expect(CONSOLE_CODE).toMatch(/Reconciliation for this transaction/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/cards\/reconciliation/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/diag\/bill-reconciliation/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/inbound-funding\/reconcile/);
  });

  it("shows the requery attempt count, which was fetched and never rendered", () => {
    expect(CONSOLE_CODE).toMatch(/Requery attempts/);
  });

  it("stays read-only — money actions remain behind the finance-gated trace", () => {
    const panel = CONSOLE_CODE.slice(CONSOLE_CODE.indexOf("Reconciliation for this transaction"));
    expect(panel.slice(0, 3000)).not.toMatch(/requery|refund|reverse/i);
    expect(CONSOLE_CODE).toMatch(/btn-open-transaction-trace/);
  });
});
