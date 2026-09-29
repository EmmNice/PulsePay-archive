import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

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

const stripComments = (s: string): string =>
  s.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const MODULE_CODE = stripComments(MODULE_SRC);

describe("the trace module cannot move money", () => {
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
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*insert/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*update/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*delete/);
    expect(MODULE_CODE).not.toMatch(/db\s*\.\s*transaction/);
  });

  it("issues no INSERT, UPDATE or DELETE through raw SQL either", () => {
    for (const verb of ["INSERT INTO", "UPDATE ", "DELETE FROM"]) {
      expect(MODULE_CODE.toUpperCase()).not.toContain(verb);
    }
  });

  it("never asks the provider anything", () => {
    expect(MODULE_CODE).not.toContain("getDisbursementStatus");
    expect(MODULE_CODE).not.toContain("fetch(");
    expect(MODULE_CODE).not.toContain("transfers.");
  });

  it("parameterises the raw card_webhook_events query", () => {
    const raw = MODULE_CODE.slice(MODULE_CODE.indexOf("card_webhook_events"));
    expect(raw).not.toContain("sql.raw");
    expect(MODULE_CODE).toContain("sql.join");
  });
});

describe("the trace adds no new money endpoint", () => {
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
    for (const route of ["/api/admin/transactions/:txId/trace\"", "/api/admin/transactions/:txId/trace.csv\""]) {
      const at = ROUTES_SRC.indexOf(route);
      expect(at, `${route} not found`).toBeGreaterThan(-1);
      const signature = ROUTES_SRC.slice(at, ROUTES_SRC.indexOf("async (req", at));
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
    expect(normaliseEventRef("released:1736899200000:PSB-99")).toBe("PSB-99");
  });

  it("leaves a plain reference alone", () => {
    expect(normaliseEventRef("PSB-99")).toBe("PSB-99");
  });

  it("does not mistake a reference that merely contains the word released", () => {
    expect(normaliseEventRef("released-PSB-99")).toBe("released-PSB-99");
  });

  it("returns null rather than an empty string for nothing", () => {
    expect(normaliseEventRef(null)).toBeNull();
    expect(normaliseEventRef(undefined)).toBeNull();
    expect(normaliseEventRef("")).toBeNull();
  });

  it("includes the deterministic PP-XFER fallback", () => {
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
    expect(stage(buildTimeline(base), "ledger").state).toBe("done");
  });

  it("calls a missing provider reference unknown, not 'never called'", () => {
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
    const STORED_UNDER_ANOTHER_NAME = ["9PSB NIP session ID"];
    const PROVIDER_SIDE_ABSENCE = ["Inbound confirmation"];
    const gaps = describeEvidenceGaps({ hasCardLeg: false, walletWebhookCount: 0 });

    for (const g of gaps) {
      if (STORED_UNDER_ANOTHER_NAME.includes(g.field) || PROVIDER_SIDE_ABSENCE.includes(g.field)) continue;
      expect(g.reason, `"${g.field}" does not say it was not captured/stored`).toMatch(
        /Not captured\/stored/i,
      );
    }
    const fields = gaps.map((g) => g.field);
    for (const f of [...STORED_UNDER_ANOTHER_NAME, ...PROVIDER_SIDE_ABSENCE]) {
      expect(fields, `${f} is missing — the exemption above is describing nothing`).toContain(f);
    }
  });

  it("does not claim the session ID is missing, because it is not", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const session = gaps.find((g) => /session ID/i.test(g.field))!;
    expect(session.reason).not.toMatch(/Not captured\/stored/i);
    expect(session.reason).toMatch(/already is the session ID/);
  });

  it("never invents an HTTP code, and says so", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const http = gaps.find((g) => /HTTP status codes/.test(g.field))!;
    expect(http.reason).toMatch(/Nothing here is reconstructed or inferred/);
  });

  it("says raw bank-webhook JSON is not stored, and why", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: false, walletWebhookCount: 1 });
    const raw = gaps.find((g) => /Raw provider webhook JSON/.test(g.field));
    expect(raw).toBeTruthy();
    expect(raw!.reason).toMatch(/no payload column/);
    expect(raw!.reason).toMatch(/receipt itself/);
  });

  it("does not claim that gap for a card transaction, which does keep a raw payload", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    expect(gaps.some((g) => /Raw provider webhook JSON/.test(g.field))).toBe(false);
  });

  it("says HTTP status codes are not recoverable per transaction", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    expect(gaps.find((g) => /HTTP status codes/.test(g.field))!.reason).toMatch(/in-memory/);
  });

  it("explains that 9PSB's NIP session id IS the stored provider reference", () => {
    const gaps = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 1 });
    const session = gaps.find((g) => /session ID/i.test(g.field))!;
    expect(session.reason).toMatch(/IS the provider reference/);
    expect(session.reason).toMatch(/PsbInboundWebhook/);
    expect(session.reason).toMatch(/none is shown rather than one being invented/);
  });

  it("separates 'we never stored it' from 'nothing arrived'", () => {
    const none = describeEvidenceGaps({ hasCardLeg: true, walletWebhookCount: 0 });
    const absence = none.find((g) => g.field === "Inbound confirmation");
    expect(absence).toBeTruthy();
    expect(absence!.reason).toMatch(/genuine absence rather than a storage gap/);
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
    // Sent explicitly by the server so the console never has to infer which side of a transfer owns
    // the wallet an adjustment would be raised against.
    ownerUserId: "user-9",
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
    expect(traceToCsv(trace())).toContain('"not_captured","Provider HTTP status codes"');
  });

  it("serialises nested objects rather than emitting [object Object]", () => {
    const csv = traceToCsv(trace({ webhooks: [{ id: 3, meta: { a: 1 } }] }));
    expect(csv).toContain('"{""a"":1}"');
    expect(csv).not.toContain("[object Object]");
  });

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
    const csv = traceToCsv(
      trace({
        billReconciliation: { ...billLeg, providerCost: null, providerCostNote: "9PSB VAS does not report what a vend cost." },
      }),
    );
    expect(csv).toContain('"bill","providerCostNote","9PSB VAS does not report what a vend cost."');
  });

  it("carries the electricity token, which is the answer to an electricity dispute", () => {
    const csv = traceToCsv(trace({ billReconciliation: billLeg }));
    expect(csv).toContain('"bill","meterToken","0123 4567 8901 2345 6789"');
    expect(csv).toContain('"bill","meterTokenAt","2026-09-07T08:40:00.000Z"');
  });

  it("adds no bill sections to a transaction that is not a bill", () => {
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
    expect(isBillTransaction("bill_refund")).toBe(false);
  });
});

const ATTRIBUTE_CODE = stripComments(
  readFileSync(path.join(HERE, "attributeLedger.ts"), "utf8"),
);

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
    expect(fn).toMatch(/if \(!ownerId\) return NONE/);
  });

  it("keeps the window tight rather than compensating for the new scoping", () => {
    expect(fn).toMatch(/90_000/);
  });

  it("reads the issuer from virtual_cards rather than assuming one", () => {
    expect(fn).toMatch(/LEFT JOIN virtual_cards/);
    expect(fn).toMatch(/vc\.provider/);
  });

  it("returns a null provider as null, never as a default", () => {
    expect(fn).toMatch(/provider: hit\.provider \?\? null/);
  });
});

describe("the trace states whose system holds the movement", () => {
  it("delegates to the shared attribution module rather than deciding locally", () => {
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
    expect(ATTRIBUTE_CODE).toMatch(/billProvider/);
    expect(ATTRIBUTE_CODE).toMatch(/cardProvider/);
    expect(ATTRIBUTE_CODE).toMatch(/fundingAccountProvider/);
  });

  it("reads the funding account's provider by user, exactly, with no time window", () => {
    const block = ATTRIBUTE_CODE.slice(
      ATTRIBUTE_CODE.indexOf("async function fundingAccountProviderFor"),
      ATTRIBUTE_CODE.indexOf("async function ownerOf"),
    );
    expect(block).toMatch(/eq\(virtualAccounts\.userId, ownerId\)/);
    expect(block).not.toMatch(/BETWEEN|90_000/);
  });

  it("the attribution module cannot write anything either", () => {
    expect(ATTRIBUTE_CODE).not.toMatch(/\.insert\(|\.update\(|\.delete\(|creditWallet|debitWallet/);
  });
});
