/**
 * A case shows ONE transaction, and support can reconcile it without leaving the case.
 *
 * ## The report
 *
 * > "When a customer submits a ticket please don't add other of the customer's transactions, only
 * > that ticket's details, because I went to reconciliation and I am seeing other transactions. If
 * > you can create separate reconciliation for support to be able to handle customer issues
 * > diligently, please. Customer satisfaction is our priority."
 *
 * Two things, and they are connected.
 *
 * **The unrelated transactions.** The attach-transaction control fetched
 * `/api/admin/users/:userId/details` — the customer's whole account — and rendered "This customer's
 * recent transactions" for the agent to click through. That had already been corrected once: the
 * first version showed the history on every case unprompted, and the fix was to hide it behind a
 * button. Hiding it was not enough, because the objection is not about when the list appears. A case
 * is a record of one complaint about one payment, and every other row on that list is a
 * counterparty, an amount and a spending habit belonging to somebody who complained about something
 * else. The query is now gone rather than gated, and the agent types the reference instead.
 *
 * **The reconciliation.** Every reconciliation surface in the console is platform-wide — six panels,
 * none of which accepts a ticket or a customer id. So an agent working one complaint had to open a
 * global queue and find their customer among everybody else's rows. That is both the wrong tool and
 * the mechanism by which unrelated transactions ended up in front of them.
 *
 * These are source assertions because the properties are structural: a query that must not exist, a
 * scoping clause inside one SQL statement, and a response field. None is expressible in a type.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(__dirname, "..");
const src = (...p: string[]) => readFileSync(join(...p), "utf8");
/**
 * Line comments first, then block comments — the order matters.
 *
 * A line comment containing a glob like `src/**` embeds a slash-star, and a block-comment pass run
 * first reads it as the start of a comment and deletes everything up to the next close. That bit once
 * already in this repo, swallowing a whole import block and failing assertions for a reason unrelated
 * to the code. Removing line-comment lines first means the fragment never survives to be misread.
 */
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
    /*
     * THE assertion. `/api/admin/users/:id/details` is an entire-account payload, and there is no
     * legitimate reason for a single complaint to load one. Deleted rather than gated: a query that
     * exists behind a flag is one `enabled` change away from being on again.
     */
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
    /*
     * Scoped in the first clause, not filtered after the fact. A lookup that found any transaction
     * and then checked ownership would still have read a stranger's row into memory, and would take
     * measurably different time for a reference that exists versus one that does not — which is a
     * way to probe whether an arbitrary reference is real.
     */
    expect(fn).toMatch(/FROM wallets WHERE user_id = \$\{userId\}/);
    expect(fn).toMatch(/from_wallet_id IN \(SELECT id FROM owned\)/);
    expect(fn).toMatch(/to_wallet_id IN \(SELECT id FROM owned\)/);
  });

  it("matches a reference exactly, never as a prefix", () => {
    /*
     * A `LIKE` prefix match would let a partial reference hit one of several transactions and staple
     * the wrong payment to a complaint. Being told "not found" is recoverable; silently attaching
     * the wrong evidence to a dispute is not.
     */
    const where = fn.slice(fn.indexOf("AND ("));
    expect(where).not.toMatch(/LIKE\s+upper|ILIKE|%\$\{ref\}/);
    expect(fn).toMatch(/upper\(t\.wallet_transaction_reference\) = upper/);
  });

  it("accepts all three references a customer could be holding", () => {
    // Receipt, bank statement, and the PP… code built to be read out loud.
    expect(fn).toMatch(/wallet_transaction_reference/);
    expect(fn).toMatch(/gateway_transaction_reference/);
    expect(fn).toMatch(/public_reference/);
  });

  it("refuses an ambiguous reference rather than picking the newest", () => {
    /*
     * `LIMIT 2` so ambiguity is detectable, then a refusal. Choosing "the newest" would be a guess
     * about the evidence a dispute rests on.
     */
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
    /*
     * Both 404, and the wording matches deliberately. A distinguishable answer turns this endpoint
     * into an oracle for whether a reference exists.
     */
    const notFound = body.match(/not found on this customer's account/g) ?? [];
    expect(notFound.length).toBeGreaterThanOrEqual(2);
  });

  it("still accepts an id, because the trace hands one over", () => {
    // A ticket raised FROM a transaction arrives pre-attached by id through the same service.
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
    /*
     * The snapshot is what the complaint was about and it goes stale. "Has the requery landed yet"
     * is the question being asked, and only the current row can answer it.
     */
    /*
     * Sliced RELATIVE to the match, not to a fixed offset. The first version used
     * `slice(indexOf(...), 20_000)`, which silently produced an empty string the moment unrelated edits
     * pushed this block past character 20,000 — an assertion that passes on nothing and then fails for
     * a reason unconnected to what it tests.
     */
    const at = ROUTES_CODE.indexOf("let linkedTransaction");
    expect(at, "the linked-transaction block must exist").toBeGreaterThan(-1);
    expect(ROUTES_CODE.slice(at, at + 900)).toMatch(/\.from\(transactions\)/);
  });

  it("names which provider holds it, using the SAME module as the trace", () => {
    /*
     * Called, not reimplemented. Two places deciding which rail a movement is on drift apart the
     * first time either is touched — and support and finance giving a customer different answers
     * about the same transaction is exactly the confusion this started as.
     */
    expect(ROUTES_CODE).toMatch(/attributeLedgerRow\(tx, \{/);
    expect(ROUTES_CODE).toMatch(/from "\.\.\/admin\/attributeLedger\.js"/);
  });

  it("does not let a failed attribution read take out the case", () => {
    // Attribution is a nicety on this screen; the case notes are what a customer is waiting on.
    const at = ROUTES_CODE.indexOf("attributeLedgerRow(tx, {");
    expect(ROUTES_CODE.slice(at, at + 200)).toMatch(/\.catch\(\(\) => null\)/);
  });

  it("is scoped to the ticket, and reaches for no global queue", () => {
    /*
     * The distinction that makes this "reconciliation for support" rather than a link to the
     * platform-wide queues: nothing here fetches a list.
     */
    expect(CONSOLE_CODE).toMatch(/Reconciliation for this transaction/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/cards\/reconciliation/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/diag\/bill-reconciliation/);
    expect(CONSOLE_CODE).not.toMatch(/\/api\/admin\/inbound-funding\/reconcile/);
  });

  it("shows the requery attempt count, which was fetched and never rendered", () => {
    /*
     * The difference between "we have not asked" and "we have asked eleven times and it is still
     * unresolved". The second is an escalation, not a wait — and an agent who cannot see it tells
     * the customer to keep waiting.
     */
    expect(CONSOLE_CODE).toMatch(/Requery attempts/);
  });

  it("stays read-only — money actions remain behind the finance-gated trace", () => {
    const panel = CONSOLE_CODE.slice(CONSOLE_CODE.indexOf("Reconciliation for this transaction"));
    expect(panel.slice(0, 3000)).not.toMatch(/requery|refund|reverse/i);
    expect(CONSOLE_CODE).toMatch(/btn-open-transaction-trace/);
  });
});
