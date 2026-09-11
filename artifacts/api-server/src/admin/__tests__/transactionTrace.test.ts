/**
 * The trace cannot settle anything, and cannot be made to.
 * ─────────────────────────────────────────────────────────────────────────────
 * The requirement behind this file is "no duplicate settlement or unauthorized wallet
 * adjustment". That is not a property of one function call — it is a property of how many code
 * paths in the repository are ABLE to move money. A forensic screen is the most tempting place
 * to add one, because the person writing it is looking straight at a broken transaction and has
 * everything needed to fix it in hand.
 *
 * So the strongest available assertion is structural: this module contains no money-moving call
 * and no write of any kind, and the trace's advertised remediations are the endpoints that
 * already existed. A future edit that adds a credit here fails this file rather than review.
 *
 * The behavioural half — that the existing settlement paths are themselves exactly-once — is
 * already covered by refund-exactly-once.db.test.ts and the transfer state-machine tests. This
 * file's job is to prove the trace did not open a second door beside them.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * The module imports the shared db handle, which refuses to construct without a connection
 * string. Nothing in this file touches the database — every assertion is either on the source
 * text or on a pure function — so a placeholder is enough, and it is set before the import
 * rather than after. Same idiom as the other suites that import a db-touching module.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  buildTimeline,
  correlationKeys,
  describeEvidenceGaps,
  isAuthenticatedPsbReversalEvidence,
  isBillTransaction,
  normaliseEventRef,
  traceToCsv,
} = await import("../transactionTrace");
type TransactionTrace = Awaited<ReturnType<typeof import("../transactionTrace").traceTransaction>> & object;

const HERE = path.join(import.meta.dirname, "..");
const MODULE_SRC = readFileSync(path.join(HERE, "transactionTrace.ts"), "utf8");
const ROUTES_SRC = readFileSync(path.join(HERE, "..", "routes", "routes.ts"), "utf8");

/** Source with block and line comments removed, so prose ABOUT a call is not read as the call. */
/**
 * Source with comments removed — LINE comments first, and the order is load-bearing.
 *
 * Stripping block comments first looks equivalent and is not. `transactionTrace.ts` contains the line
 *
 *     // Bare specifier, matching the majority of `src`/`**` and ...
 *
 * whose backticked glob contains a slash-star. A block-comment pass run first reads that as the START
 * of a comment and deletes everything up to the next close — which silently swallowed the entire
 * import block beneath it. Assertions about those imports then failed for a reason with nothing to do
 * with the code under test, which is a long detour to arrive at a regex.
 *
 * Removing whole line-comment lines first makes that impossible: the fragment never survives to be
 * misread. The line-comment pattern is anchored to the start of a line, so a URL's double slash
 * inside real code is untouched.
 *
 * Worth recording that writing THIS comment hit the same class of bug twice over: an earlier draft
 * quoted the line-comment regex literally, and the star-then-slash inside it closed this docblock at
 * that point, leaving the rest as syntax. Which is a fair demonstration that the hazard is real.
 */
const stripComments = (s: string): string =>
  s.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const MODULE_CODE = stripComments(MODULE_SRC);

describe("the trace module cannot move money", () => {
  /*
   * Every function in this repository that changes a balance or advances a settlement state.
   * If a new one is added, it belongs on this list — the list is the definition of "settlement
   * path", and it is short on purpose.
   */
  const MONEY_MOVERS = [
    "creditWallet",
    "debitWallet",
    "updateBankTransferStatus",
    "flagTransferForRefund",
    "approveTransferRefund",
    "rejectTransferRefund",
    "confirmWithdrawal",
    "refundTransaction",
    "reverseConfirmedWithdrawal",
  ];

  it.each(MONEY_MOVERS)("never calls %s", (fn) => {
    expect(MODULE_CODE, `transactionTrace.ts calls ${fn} — the trace must stay read-only`).not.toContain(fn);
  });

  it("performs no write of any kind", () => {
    /*
     * Broader than the list above, and deliberately so. A direct `db.insert(transactions)` would
     * bypass every named settlement function and still create money, so the absence of writes is
     * the assertion that actually closes the hole.
     */
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*insert/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*update/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*delete/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*transaction/);
  });

  it("issues no INSERT, UPDATE or DELETE through raw SQL either", () => {
    // The one raw-SQL query in here reads card_webhook_events. Nothing else may.
    for (const verb of ["INSERT INTO", "UPDATE ", "DELETE FROM"]) {
      expect(MODULE_CODE.toUpperCase()).not.toContain(verb);
    }
  });

  it("never asks the provider anything", () => {
    /*
     * A read view that calls out to 9PSB would change the thing it is describing — a requery
     * response can move a transfer to `completed` — and would make opening a customer's record a
     * rate-limited network call. Live status is a button, and it goes through the route that owns
     * that transition.
     */
    expect(MODULE_CODE).not.toContain("getDisbursementStatus");
    expect(MODULE_CODE).not.toContain("fetch(");
    expect(MODULE_CODE).not.toContain("transfers.");
  });

  it("parameterises the raw card_webhook_events query", () => {
    // Provider-chosen strings reach this query. Hand-rolled quote doubling inside sql.raw is not
    // good enough for a value we did not mint.
    const raw = MODULE_CODE.slice(MODULE_CODE.indexOf("card_webhook_events"));
    expect(raw).not.toContain("sql.raw");
    expect(MODULE_CODE).toContain("sql.join");
  });
});

describe("the trace adds no new money endpoint", () => {
  /** The two routes this feature registered, and nothing else. */
  const traceRoutes = [...ROUTES_SRC.matchAll(/app\.(get|post|patch|put|delete)\(\s*"(\/api\/admin\/transactions\/:txId\/trace[^"]*)"/g)];

  it("registers exactly the two trace routes", () => {
    expect(traceRoutes.map((m) => `${m[1]!.toUpperCase()} ${m[2]!}`).sort()).toEqual([
      "GET /api/admin/transactions/:txId/trace",
      "GET /api/admin/transactions/:txId/trace.csv",
    ]);
  });

  it("registers both as GET only, so neither can be a write in disguise", () => {
    for (const m of traceRoutes) expect(m[1]).toBe("get");
  });

  it("gates both behind finance-admin authority and the review permission", () => {
    /*
     * A trace is the most complete picture of one customer's money this platform can produce,
     * including a third party's bank details on the far leg. Read-only is not a reason to gate it
     * loosely.
     */
    for (const route of ["/api/admin/transactions/:txId/trace\"", "/api/admin/transactions/:txId/trace.csv\""]) {
      const at = ROUTES_SRC.indexOf(route);
      expect(at, `${route} not found`).toBeGreaterThan(-1);
      const signature = ROUTES_SRC.slice(at, ROUTES_SRC.indexOf("async (req", at));
      expect(signature).toContain("isAuthenticated");
      expect(signature).toContain("isAdminMiddleware");
      expect(signature).toContain("isFinanceAdminMiddleware");
      expect(signature).toContain('requirePermission("transactions.review")');
    }
  });

  it("masks the third party's account number on the transfer leg", () => {
    const at = ROUTES_SRC.indexOf('app.get("/api/admin/transactions/:txId/trace"');
    const handler = ROUTES_SRC.slice(at, at + 3000);
    expect(handler).toContain("maskAdminTransfer");
  });

  it("records the read as a security event before it can 404", () => {
    /*
     * A 404 that logs nothing is a free enumeration oracle: an admin can sweep the id space to
     * discover which transactions exist and leave no trail. And for the CSV, an EXPORT that
     * failed is more interesting than one that succeeded, not less.
     */
    for (const route of ['app.get("/api/admin/transactions/:txId/trace"', 'app.get("/api/admin/transactions/:txId/trace.csv"']) {
      const at = ROUTES_SRC.indexOf(route);
      const handler = ROUTES_SRC.slice(at, at + 3000);
      const logged = handler.indexOf("logSecurityEvent");
      const notFound = handler.indexOf("Transaction not found");
      expect(logged, `${route} does not log the access`).toBeGreaterThan(-1);
      expect(logged, `${route} logs after its 404`).toBeLessThan(notFound);
    }
  });
});

describe("provider references are found even when they have been renamed", () => {
  it("strips the receipt_ prefix", () => {
    expect(normaliseEventRef("receipt_PSB-99")).toBe("PSB-99");
  });

  it("strips the released mutex prefix, timestamp and all", () => {
    /*
     * `released:<epochMs>:<ref>` is a DELIBERATE rename on a failure path, so the provider's
     * retry is not answered "duplicate, success" and the money silently dropped. It means a
     * trace matching on the raw column would find nothing for exactly the transactions most
     * likely to be disputed — the failed ones.
     */
    expect(normaliseEventRef("released:1736899200000:PSB-99")).toBe("PSB-99");
  });

  it("leaves a plain reference alone", () => {
    expect(normaliseEventRef("PSB-99")).toBe("PSB-99");
  });

  it("does not mistake a reference that merely contains the word released", () => {
    // No timestamp, no colon-delimited shape: it is a reference, not a renamed row.
    expect(normaliseEventRef("released-PSB-99")).toBe("released-PSB-99");
  });

  it("returns null rather than an empty string for nothing", () => {
    expect(normaliseEventRef(null)).toBeNull();
    expect(normaliseEventRef(undefined)).toBeNull();
    expect(normaliseEventRef("")).toBeNull();
  });

  it("includes the deterministic PP-XFER fallback", () => {
    /*
     * A transfer the provider never acknowledged has a null gateway_reference, and that is
     * precisely the transfer somebody disputes. Without this key it has no correlation key at
     * all.
     */
    expect(correlationKeys({ gatewayReference: null, bankTransferId: 4102 })).toEqual(["PP-XFER-4102"]);
  });

  it("searches both the provider reference and the fallback when both exist", () => {
    expect(correlationKeys({ gatewayReference: "PSB-1", bankTransferId: 7 })).toEqual(["PSB-1", "PP-XFER-7"]);
  });

  it("does not invent a key when there is nothing to search for", () => {
    expect(correlationKeys({ gatewayReference: null, bankTransferId: null })).toEqual([]);
  });
});

describe("the timeline distinguishes the three ways a payment can be stuck", () => {
  const base = {
    createdAt: new Date("2026-09-01T10:00:00Z"),
    ledgerStatus: "pending",
    direction: "DEBIT",
    gatewayReference: null as string | null,
  };

  const stage = (steps: ReturnType<typeof buildTimeline>, name: string) =>
    steps.find((s) => s.stage === name)!;

  it("reads in lifecycle order", () => {
    expect(buildTimeline(base).map((s) => s.stage)).toEqual([
      "initiated",
      "ledger",
      "provider_called",
      "webhook",
      "settled",
    ]);
  });

  it("says the ledger row exists even while the transaction is pending", () => {
    /*
     * The row EXISTS, so the debit was written. Conflating "not settled" with "never recorded"
     * sends an investigator looking in the wrong place.
     */
    expect(stage(buildTimeline(base), "ledger").state).toBe("done");
  });

  it("calls a missing provider reference unknown, not 'never called'", () => {
    /*
     * The distinction this whole timeline exists for. No reference means EITHER never dispatched
     * OR dispatched and the response was lost — and an admin adjustment legitimately has no
     * provider leg at all. Rendering that as "not called" invites a refund for money that may
     * already be in flight.
     */
    const step = stage(buildTimeline(base), "provider_called");
    expect(step.state).toBe("unknown");
    expect(step.detail).toMatch(/never dispatched, or the response was lost/);
  });

  it("does not treat a prepared correlation as proof that 9PSB received the dispatch", () => {
    const step = stage(
      buildTimeline({ ...base, gatewayReference: "PPY632PPXOMZKD" }),
      "provider_called",
    );
    expect(step.state).toBe("unknown");
    expect(step.detail).toMatch(/stored reference alone does not prove dispatch/i);
  });

  it("does not promote a generic or unauthenticated webhook receipt to dispatch evidence", () => {
    const step = stage(
      buildTimeline({ ...base, gatewayReference: "PPY632PPXOMZKD", webhookAt: new Date() }),
      "provider_called",
    );
    expect(step.state).toBe("unknown");
    expect(step.detail).toMatch(/unauthenticated receipt does not prove/i);
  });

  it("marks dispatch evidence done only for authenticated processed 9PSB reversal evidence", () => {
    const evidenceAt = new Date("2026-09-01T10:05:00Z");
    const step = stage(
      buildTimeline({ ...base, gatewayReference: "PPY632PPXOMZKD", providerEvidenceAt: evidenceAt }),
      "provider_called",
    );
    expect(step.state).toBe("done");
    expect(step.at).toBe(evidenceAt.toISOString());
    expect(step.detail).toMatch(/authenticated, processed 9PSB reversal matched/i);
  });

  it("qualifies 9PSB reversal evidence by provider, event type, and final status", () => {
    expect(isAuthenticatedPsbReversalEvidence({
      provider: "psb", eventType: "reversal", status: "processed",
    })).toBe(true);
    for (const candidate of [
      { provider: "psb", eventType: "reversal", status: "rejected_bad_auth" },
      { provider: "psb", eventType: "reversal", status: "auth_ok" },
      { provider: "flutterwave", eventType: "reversal", status: "processed" },
      { provider: "psb", eventType: "bank_credit", status: "processed" },
      { provider: "psb", eventType: "reversal", status: "failed" },
    ]) {
      expect(isAuthenticatedPsbReversalEvidence(candidate), JSON.stringify(candidate)).toBe(false);
    }
  });

  it("distinguishes 'no webhook yet' from 'a webhook that failed'", () => {
    expect(stage(buildTimeline(base), "webhook").state).toBe("pending");
    const answered = buildTimeline({ ...base, webhookAt: new Date(), webhookStatus: "failed" });
    expect(stage(answered, "webhook").state).toBe("failed");
    const ok = buildTimeline({ ...base, webhookAt: new Date(), webhookStatus: "processed" });
    expect(stage(ok, "webhook").state).toBe("done");
  });

  it("leaves the settlement timestamp null while nothing is settled", () => {
    // A date here would be false certainty about when something happened that has not happened.
    const step = stage(buildTimeline(base), "settled");
    expect(step.state).toBe("pending");
    expect(step.at).toBeNull();
  });

  it("marks a completed transaction settled and a failed one failed", () => {
    expect(stage(buildTimeline({ ...base, ledgerStatus: "completed" }), "settled").state).toBe("done");
    expect(stage(buildTimeline({ ...base, ledgerStatus: "failed" }), "settled").state).toBe("failed");
    expect(stage(buildTimeline({ ...base, ledgerStatus: "refunded" }), "settled").state).toBe("failed");
  });

  it("labels the ledger leg by direction", () => {
    expect(stage(buildTimeline({ ...base, direction: "CREDIT" }), "ledger").label).toBe("Local ledger credited");
    expect(stage(buildTimeline(base), "ledger").label).toBe("Local ledger debited");
  });
});

describe("evidence the platform does not hold is stated, not left blank", () => {
  it("says 'Not captured/stored' for data the platform genuinely never recorded", () => {
    /*
     * The exact phrasing is the requirement: an investigator has to be able to tell "we hold this and
     * it is empty" from "we never recorded this" without knowing the schema, and any other wording
     * invites the reader to assume evidence was withheld.
     *
     * Two entries are deliberately NOT worded this way, and the distinction is the point:
     *
     *   9PSB NIP session ID  — IS stored. It is the provider reference, under another name. Calling
     *                          it "not captured" would be false, and would send somebody looking for
     *                          a value that is already on the screen.
     *   Inbound confirmation — a fact about the PROVIDER (nothing arrived), not about our storage.
     */
    const STORED_UNDER_ANOTHER_NAME = ["9PSB NIP session ID"];
    const PROVIDER_SIDE_ABSENCE = ["Inbound confirmation"];
    const gaps = describeEvidenceGaps({ hasCardLeg: false, walletWebhookCount: 0 });

    for (const g of gaps) {
      if (STORED_UNDER_ANOTHER_NAME.includes(g.field) || PROVIDER_SIDE_ABSENCE.includes(g.field)) continue;
      expect(g.reason, `"${g.field}" does not say it was not captured/stored`).toMatch(
        /Not captured\/stored/i,
      );
    }
    // And the two exceptions must actually be present, or this test is silently vacuous.
    const fields = gaps.map((g) => g.field);
    for (const f of [...STORED_UNDER_ANOTHER_NAME, ...PROVIDER_SIDE_ABSENCE]) {
      expect(fields, `${f} is missing — the exemption above is describing nothing`).toContain(f);
    }
  });

  it("does not claim the session ID is missing, because it is not", () => {
    // Preserving the existing mapping was the explicit instruction: the reference IS the session id.
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const session = gaps.find((g) => /session ID/i.test(g.field))!;
    expect(session.reason).not.toMatch(/Not captured\/stored/i);
    expect(session.reason).toMatch(/already is the session ID/);
  });

  it("never invents an HTTP code, and says so", () => {
    // Provider HTTP codes were never persisted per transaction. Reconstructing a plausible one would
    // be the single most misleading thing this screen could do.
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const http = gaps.find((g) => /HTTP status codes/.test(g.field))!;
    expect(http.reason).toMatch(/Nothing here is reconstructed or inferred/);
  });

  it("says raw bank-webhook JSON is not stored, and why", () => {
    /*
     * There genuinely is none: webhook_logs has no payload column, and webhook_queue.payload is
     * trimmed to { ref, kind, amount, accountNumber } with headers redacted because an inbound
     * credit body carries a third party's name and NUBAN. An empty panel would read as "no
     * webhook arrived", which is a different fact and leads to a wrong refund.
     */
    const gaps = describeEvidenceGaps({ hasCardLeg: false, walletWebhookCount: 1 });
    const raw = gaps.find((g) => /Raw provider webhook JSON/.test(g.field));
    expect(raw).toBeTruthy();
    expect(raw!.reason).toMatch(/no payload column/);
    // And it states the receipt IS held, so the absence is scoped rather than total.
    expect(raw!.reason).toMatch(/receipt itself/);
  });

  it("does not claim that gap for a card transaction, which does keep a raw payload", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    expect(gaps.some((g) => /Raw provider webhook JSON/.test(g.field))).toBe(false);
  });

  it("says HTTP status codes are not recoverable per transaction", () => {
    // providerDiag is an in-memory, bounded, digit-scrubbed buffer with no link to a transaction.
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    expect(gaps.find((g) => /HTTP status codes/.test(g.field))!.reason).toMatch(/in-memory/);
  });

  it("explains that 9PSB's NIP session id IS the stored provider reference", () => {
    /*
     * On an inbound credit, `nipsessionid` becomes providerRef (PsbInboundWebhook.ts). There is
     * no separate column, so a trace with a blank "session ID" field would look like missing
     * evidence for a value that is already on the screen under another name.
     */
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const session = gaps.find((g) => /session ID/i.test(g.field))!;
    expect(session.reason).toMatch(/IS the provider reference/);
    // The mapping is named, so a reader can verify the claim rather than take it on trust.
    expect(session.reason).toMatch(/PsbInboundWebhook/);
    // And it is explicit that nothing is fabricated when there is no session id to show.
    expect(session.reason).toMatch(/none is shown rather than one being invented/);
  });

  it("separates 'we never stored it' from 'nothing arrived'", () => {
    const none = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 0 });
    const absence = none.find((g) => g.field === "Inbound confirmation");
    expect(absence).toBeTruthy();
    expect(absence!.reason).toMatch(/genuine absence rather than a storage gap/);
    // And it is not claimed when a receipt was in fact found.
    const some = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 2 });
    expect(some.some((g) => g.field === "Inbound confirmation")).toBe(false);
  });

  it("gives every gap a reason long enough to be an explanation", () => {
    for (const g of describeEvidenceGaps({ hasCardLeg: false, walletWebhookCount: 0 })) {
      expect(g.reason.length, `${g.field} has a stub reason`).toBeGreaterThan(60);
    }
  });
});

describe("the CSV export survives a dispute", () => {
  const trace = (over: Partial<TransactionTrace> = {}): TransactionTrace => ({
    ledger: { id: 1, narration: 'Paid "Ada", Lagos', status: "completed" },
    counterparties: { fromWallet: { id: 9 }, toWallet: null },
    idempotency: [],
    providerAttribution: {
      row: { rail: "Unknown", basis: "fixture", confidence: "unknown" },
      reference: { rail: "Unknown", basis: "fixture", confidence: "unknown" },
      conflict: null,
    },
    transfer: null,
    cardLeg: null,
    billReconciliation: null,
    webhooks: [],
    queue: [],
    cardWebhookEvents: [],
    quarantine: [],
    timeline: buildTimeline({ createdAt: null, ledgerStatus: "completed", direction: "DEBIT", gatewayReference: null }),
    availableActions: [],
    evidenceGaps: [{ field: "Provider HTTP status codes", reason: "Not recoverable per transaction." }],
    ...over,
  });

  it("quotes every value and doubles inner quotes", () => {
    /*
     * A narration can and does contain commas and quotation marks — it is partly customer-typed.
     * An unquoted CSV silently shifts every later column, which in an exported audit log means
     * an amount landing under a timestamp heading.
     */
    const csv = traceToCsv(trace());
    expect(csv).toContain('"Paid ""Ada"", Lagos"');
    for (const line of csv.split("\n")) expect(line.startsWith('"')).toBe(true);
  });

  it("has a header row", () => {
    expect(traceToCsv(trace()).split("\n")[0]).toBe('"SECTION","FIELD","VALUE"');
  });

  it("carries the timeline, so the reader sees where it stopped", () => {
    expect(traceToCsv(trace())).toMatch(/"timeline_1","initiated"/);
  });

  it("carries the not-captured notes into the file", () => {
    /*
     * This file is what gets attached to a chargeback response. A reader who finds no raw-payload
     * section will otherwise conclude the evidence was withheld rather than never captured.
     */
    expect(traceToCsv(trace())).toContain('"not_captured","Provider HTTP status codes"');
  });

  it("serialises nested objects rather than emitting [object Object]", () => {
    const csv = traceToCsv(trace({ webhooks: [{ id: 3, meta: { a: 1 } }] }));
    expect(csv).toContain('"{""a"":1}"');
    expect(csv).not.toContain("[object Object]");
  });

  /** A bill leg with every part populated, which is the shape a real dispute arrives as. */
  const billLeg = {
    provider: "vtpass",
    providerReference: "202609070837VTA0000000106",
    providerStatus: "delivered",
    pulsepayStatus: "refunded",
    reconciliationStatus: "REQUIRED",
    reconciliationNote: "VTpass gave no definitive verdict within 30m",
    lastRequeryAt: "2026-09-07T08:37:00.000Z",
    requeryAttempts: 4,
    customerDebit: { amount: "1000.00", availableBalanceBefore: "5000.00", availableBalanceAfter: "4000.00" },
    providerCost: {
      totalCharged: "985.00",
      netMargin: "15.00",
      recordedAt: "2026-09-07T08:38:00.000Z",
      description: "airtime via vtpass",
    },
    providerCostNote: "The provider's own figure for this vend, not an estimate.",
    meterToken: "0123 4567 8901 2345 6789",
    meterTokenAt: "2026-09-07T08:40:00.000Z",
    refundLeg: {
      transactionId: 2,
      amount: "1000.00",
      status: "completed",
      reference: "REFUND-1",
      createdAt: "2026-09-07T08:39:00.000Z",
    },
    exceptions: [
      {
        kind: "REFUNDED_BUT_PROVIDER_DELIVERED" as const,
        transactionId: 1,
        ledgerStatus: "refunded",
        providerStatus: "delivered",
        provider: "vtpass",
        providerReference: "202609070837VTA0000000106",
        amount: "1000.00",
        createdAt: "2026-09-07T08:30:00.000Z",
        detail: "We refunded but VTpass reports delivered.",
      },
    ],
  };

  it("carries the two numbers a bill dispute turns on as plain rows", () => {
    /*
     * What we charged the customer and what the provider charged us live in different tables, and
     * the whole argument is between them. Nested as JSON in one cell they are unreadable to the
     * person who actually settles the claim, so both are flattened into their own sections.
     */
    const csv = traceToCsv(trace({ billReconciliation: billLeg }));
    expect(csv).toContain('"bill_customer_debit","amount","1000.00"');
    expect(csv).toContain('"bill_provider_cost","totalCharged","985.00"');
    expect(csv).toContain('"bill","providerStatus","delivered"');
    expect(csv).toContain('"bill","pulsepayStatus","refunded"');
    expect(csv).toContain('"bill","reconciliationStatus","REQUIRED"');
    expect(csv).toContain('"bill_refund","amount","1000.00"');
    expect(csv).toContain('"bill_exception_1","REFUNDED_BUT_PROVIDER_DELIVERED"');
  });

  it("explains an absent provider cost rather than leaving it blank", () => {
    /*
     * An empty cost is not evidence our float was untouched — 9PSB never reports what a vend cost.
     * A reader who takes the blank as zero closes a real loss, so the reason travels with the export.
     */
    const csv = traceToCsv(
      trace({
        billReconciliation: { ...billLeg, providerCost: null, providerCostNote: "9PSB VAS does not report what a vend cost." },
      }),
    );
    expect(csv).toContain('"bill","providerCostNote","9PSB VAS does not report what a vend cost."');
  });

  it("carries the electricity token, which is the answer to an electricity dispute", () => {
    /*
     * "Did the customer receive what they paid for" is not answered by the ledger status. A row can be
     * `completed` with no token, which is a customer debited for nothing they can use — so the token
     * travels with the export that gets attached to their complaint.
     */
    const csv = traceToCsv(trace({ billReconciliation: billLeg }));
    expect(csv).toContain('"bill","meterToken","0123 4567 8901 2345 6789"');
    expect(csv).toContain('"bill","meterTokenAt","2026-09-07T08:40:00.000Z"');
  });

  it("adds no bill sections to a transaction that is not a bill", () => {
    // A panel of dashes on a transfer would imply a bill whose provider details went missing.
    const csv = traceToCsv(trace());
    expect(csv).not.toContain('"bill"');
    expect(csv).not.toContain('"bill_provider_cost"');
  });
});

describe("only bills get a bill leg", () => {
  it.each(["airtime", "data", "electricity", "cable", "AIRTIME", "Cable"])(
    "%s is a bill",
    (t) => expect(isBillTransaction(t)).toBe(true),
  );

  it.each(["transfer", "funding", "bill_refund", "card_withdrawal", "vault_deposit", "", null, undefined])(
    "%s is not",
    (t) => expect(isBillTransaction(t as string)).toBe(false),
  );

  it("does not treat a bill refund as a bill", () => {
    /*
     * `bill_refund` is the CREDIT leg written by the refund path, and it carries the
     * `REFUND-<id>` reference the bill panel looks up. Classifying it as a bill would give the
     * refund its own bill panel, pointing at a provider reference that belongs to the debit.
     */
    expect(isBillTransaction("bill_refund")).toBe(false);
  });
});


const ATTRIBUTE_CODE = stripComments(
  readFileSync(path.join(HERE, "attributeLedger.ts"), "utf8"),
);

/**
 * The card correlation is scoped to the customer, and the docblock is no longer aspirational.
 *
 * ## The bug
 *
 * `cardProviderReferenceFor`'s docblock said "matched by user, direction and time". The SQL matched
 * on **time alone** — no user id, no direction, no amount — so `ORDER BY created_at DESC LIMIT 1`
 * over a three-minute window returned the newest card transaction *anywhere on the platform*.
 *
 * On a quiet system that is almost always the right row, which is exactly why it survived review:
 * it is wrong only under load, and only in a way that looks entirely plausible. The failure mode is
 * the worst one this screen has available — an operator investigating customer A's card funding
 * shown customer B's issuer reference, presented as evidence, on the page where the decision to
 * refund gets made. The tool built to prevent a money mistake was manufacturing one.
 *
 * ## Why these assertions read `attributeLedger.ts`
 *
 * The query moved there when the support console needed the same answer. That is the point of the
 * move: two places deciding which rail a movement is on would drift apart the first time either was
 * touched, and support and finance disagreeing about one transaction is how a customer gets two
 * different answers. So the scoping is asserted once, against the one implementation.
 */
describe("the card provider reference belongs to the right customer", () => {
  const fn = ATTRIBUTE_CODE.slice(
    ATTRIBUTE_CODE.indexOf("export async function cardIssuerFor"),
    ATTRIBUTE_CODE.indexOf("async function fundingAccountProviderFor"),
  );

  it("was found, so the assertions below mean something", () => {
    expect(fn.length).toBeGreaterThan(200);
  });

  it("scopes the correlation by user_id", () => {
    expect(fn).toMatch(/ct\.user_id\s*=/);
  });

  it("refuses to correlate at all without a user id", () => {
    // An unscoped match IS the bug, so the absence of an owner must return nothing rather than widen.
    expect(fn).toMatch(/if \(!ownerId\) return NONE/);
  });

  it("keeps the window tight rather than compensating for the new scoping", () => {
    /*
     * Adding the user id makes a wider window tempting. It must stay narrow: two card operations by
     * ONE customer inside 90 seconds are still ambiguous, and that residual ambiguity is only
     * acceptable while it is small.
     */
    expect(fn).toMatch(/90_000/);
  });

  it("reads the issuer from virtual_cards rather than assuming one", () => {
    /*
     * `virtual_cards.provider` is a stored column, which is what lets `providerAttribution` call a
     * card row's rail `proven` instead of `declared`.
     */
    expect(fn).toMatch(/LEFT JOIN virtual_cards/);
    expect(fn).toMatch(/vc\.provider/);
  });

  it("returns a null provider as null, never as a default", () => {
    // An empty provider column is a data gap to report, not a blank to fill with the usual vendor.
    expect(fn).toMatch(/provider: hit\.provider \?\? null/);
  });
});

/**
 * The trace names the provider holding the money.
 *
 * This is the reported defect: the console printed "Provider reference" with a bare value and no
 * provider name for every kind of row, while the page around it was branded 9PSB throughout — so a
 * card issuer's reference read as a 9PSB one to whoever was deciding whether to refund it.
 */
describe("the trace states whose system holds the movement", () => {
  it("delegates to the shared attribution module rather than deciding locally", () => {
    /*
     * Called, not reimplemented — so this screen and the support console cannot disagree about which
     * rail a movement is on.
     */
    expect(MODULE_CODE).toMatch(/providerAttribution,/);
    expect(MODULE_CODE).toMatch(/attributeLedgerRow\(ledger, \{/);
    expect(MODULE_CODE).toMatch(/from "\.\/attributeLedger\.js"/);
  });

  it("hands over what it already resolved, so the card row is not queried twice", () => {
    const at = MODULE_CODE.indexOf("attributeLedgerRow(ledger, {");
    const call = MODULE_CODE.slice(at, at + 400);
    expect(call).toMatch(/knownOwnerId: ledgerOwnerId/);
    expect(call).toMatch(/knownGatewayReference: gatewayReference/);
    expect(call).toMatch(/knownCardProvider/);
  });

  it("feeds attribution from STORED columns, not from the transaction type alone", () => {
    /*
     * The difference between `proven` and `declared`, and the reason the extra reads are worth it:
     * every one of these is a column somebody wrote deliberately.
     */
    expect(ATTRIBUTE_CODE).toMatch(/billProvider/);
    expect(ATTRIBUTE_CODE).toMatch(/cardProvider/);
    expect(ATTRIBUTE_CODE).toMatch(/fundingAccountProvider/);
  });

  it("reads the funding account's provider by user, exactly, with no time window", () => {
    /*
     * `virtual_accounts` is keyed by user and its `provider` column is NOT NULL. Two exact hops —
     * credited wallet to owner, owner to account — so unlike the card leg there is no correlation
     * and no ambiguity to concede.
     */
    const block = ATTRIBUTE_CODE.slice(
      ATTRIBUTE_CODE.indexOf("async function fundingAccountProviderFor"),
      ATTRIBUTE_CODE.indexOf("async function ownerOf"),
    );
    expect(block).toMatch(/eq\(virtualAccounts\.userId, ownerId\)/);
    expect(block).not.toMatch(/BETWEEN|90_000/);
  });

  it("the attribution module cannot write anything either", () => {
    /*
     * The same guarantee the trace module carries, extended to the module it now delegates to —
     * otherwise the read-only property would have been quietly relocated out of its own test.
     */
    expect(ATTRIBUTE_CODE).not.toMatch(/\.insert\(|\.update\(|\.delete\(|creditWallet|debitWallet/);
  });
});
