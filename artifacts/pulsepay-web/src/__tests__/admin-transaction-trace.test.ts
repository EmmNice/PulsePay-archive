import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { STAGE_LABELS, stateAppearance } from "@/components/admin/TransactionTrace";

const WEB = path.join(import.meta.dirname, "..");
const TRACE = readFileSync(path.join(WEB, "components", "admin", "TransactionTrace.tsx"), "utf8");
const ADMIN = readFileSync(path.join(WEB, "pages", "Admin.tsx"), "utf8");

const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const TRACE_CODE = code(TRACE);

describe("the trace page invents no way to move money", () => {
  it("never calls apiRequest with a URL of its own choosing", () => {
    const calls = [...TRACE_CODE.matchAll(/apiRequest\(\s*("[A-Z]+")\s*,\s*([^,)]+)/g)];
    expect(calls.length, "no apiRequest calls found — did the file move?").toBeGreaterThan(0);
    for (const [, verb, urlArg] of calls) {
      expect(urlArg!.trim(), `apiRequest(${verb}, ...) uses a literal URL`).toBe("endpoint");
    }
  });

  it("reads the trace itself over GET, and that is the only path it composes", () => {
    expect(TRACE_CODE).toContain("const traceKey = `/api/admin/transactions/${txId}/trace`");
    const literals = new Set(
      [...TRACE_CODE.matchAll(/\/api\/admin[^"'`\n]*/g)].map((m) => m[0]!),
    );
    expect([...literals].sort()).toEqual([
      // A query-cache key, not a URL the page calls: after raising an adjustment the review queue is
      // invalidated so it shows the new pending request.
      "/api/admin/balance-adjustments",
      "/api/admin/refunds/pending",
      // `/api/admin/transactions` (the bare list) is deliberately absent. It used to be invalidated
      // here because the adjustment was applied on the spot. Raising a request moves no money, so
      // invalidating the ledger list would tell the operator something had changed when nothing had.
      "/api/admin/transactions/${txId}/trace",
      "/api/admin/transactions/${txId}/trace.csv",
      "/api/admin/transfers/pending",
    ]);
  });

  it("takes every action's endpoint from the server's availableActions", () => {
    expect(TRACE_CODE).toContain("trace?.availableActions.find");
    for (const action of ["requery_provider", "approve_refund", "force_reconcile"]) {
      expect(TRACE_CODE).toContain(`actionFor("${action}")`);
    }
    expect(TRACE_CODE).toContain("requeryMut.mutate(requery.endpoint)");
    expect(TRACE_CODE).toContain("approveRefundMut.mutate(refund.endpoint)");
    expect(TRACE_CODE).toContain("endpoint: reconcile.endpoint");
  });

  it("uses the existing verbs — POST to requery, refund, and to RAISE an adjustment", () => {
    expect(TRACE_CODE).toMatch(/requeryMut[\s\S]{0,200}apiRequest\("POST", endpoint/);
    /*
     * POST, not PATCH. The old PATCH applied the balance change immediately; it is retired. The page now
     * raises a request that a second administrator approves, which is what its button always claimed.
     */
    expect(TRACE_CODE).toMatch(/reconcileMut[\s\S]{0,600}apiRequest\("POST", endpoint/);
    expect(TRACE_CODE).not.toMatch(/apiRequest\("PATCH"/);
  });

  it("exports over GET, so the audit log cannot be a write", () => {
    expect(TRACE_CODE).toContain("/api/admin/transactions/${txId}/trace.csv");
    expect(TRACE_CODE).not.toMatch(/apiRequest\("POST",\s*`\$\{API_BASE\}/);
  });
});

describe("the adjustment is never reported as done", () => {
  /*
   * The property is unchanged and now holds more strongly: the page cannot apply an adjustment at all.
   * It raises a request, so there is no success path that could claim the money moved — where before it
   * had to be careful to distinguish a 202 from a 200.
   */
  it("never tells the operator the balance moved", () => {
    const body = TRACE_CODE.slice(
      TRACE_CODE.indexOf("const reconcileMut"),
      TRACE_CODE.indexOf("onError:", TRACE_CODE.indexOf("const reconcileMut")),
    );
    expect(body).not.toContain("Balance adjusted");
    expect(body).not.toContain("on the customer's ledger");
    expect(body).toContain("Sent for approval");
    expect(body).toMatch(/Nothing has moved/);
  });

  it("names the customer from the server rather than inferring it", () => {
    // Raising an adjustment against the wrong side of a transfer would correct the wrong person.
    expect(TRACE_CODE).toContain("trace?.ownerUserId");
    expect(TRACE_CODE).toContain("userId: ownerUserId");
  });

  it("sends the traced transaction as the supporting evidence", () => {
    expect(TRACE_CODE).toContain("evidence: `Transaction trace #${txId}`");
    expect(TRACE_CODE).toContain("sourceTransactionId: txId");
  });

  it("says on the button and in the panel that a second administrator is required", () => {
    expect(TRACE).toContain("Force Reconcile / Refund");
    expect(TRACE).toContain("A second\n              administrator must approve it");
    expect(TRACE_CODE).toContain("Send for approval");
  });

  it("requires a reason of real length, matching the server's floor", () => {
    // Ten, as the server enforces, so the operator is told before submitting rather than after.
    expect(TRACE_CODE).toContain("reconcileNote.trim().length < 10");
  });

  it("clears the form after submitting, so the same figure is not sent twice", () => {
    const body = TRACE_CODE.slice(TRACE_CODE.indexOf("const reconcileMut"), TRACE_CODE.indexOf("onError:", TRACE_CODE.indexOf("const reconcileMut")));
    expect(body).toContain('setReconcileAmount("")');
  });
});

describe("the provider's answer reaches the operator unedited", () => {
  it("shows the requery outcome verbatim rather than a reassuring paraphrase", () => {
    expect(TRACE_CODE).toContain("Provider says: ${data?.outcome");
    expect(TRACE_CODE).toContain("description: data?.message");
  });

  it("refetches the trace after any action, so the page cannot describe a stale state", () => {
    const invalidations = [...TRACE_CODE.matchAll(/invalidateQueries\(\{ queryKey: \[traceKey\] \}\)/g)];
    expect(invalidations.length).toBeGreaterThanOrEqual(3);
  });

  it("explains why Requery is unavailable instead of hiding the button", () => {
    expect(TRACE).toContain("it applies only to a bank transfer still marked pending");
  });
});

describe("absent evidence is labelled, never left blank", () => {
  it("renders the server's evidenceGaps as a panel of its own", () => {
    expect(TRACE_CODE).toContain("trace.evidenceGaps.map");
    expect(TRACE).toContain('title="Not captured"');
  });

  it("says which prefixed webhook forms were searched when none matched", () => {
    expect(TRACE).toContain("released:&lt;ts&gt;:");
    expect(TRACE_CODE).toContain("receipt_");
  });

  it("labels a probable transfer match as probable", () => {
    expect(TRACE_CODE).toContain('trace.transfer.matchedBy ?? "provider reference"');
  });

  it("says the idempotency link is corroboration, not proof", () => {
    expect(TRACE).toContain("Corroborating evidence, not proof of link");
  });
});

describe("the timeline reads as the five stages, and keeps unknown separate from pending", () => {
  it("labels all five stages", () => {
    expect(Object.keys(STAGE_LABELS)).toEqual([
      "initiated",
      "ledger",
      "provider_called",
      "webhook",
      "settled",
    ]);
    expect(Object.values(STAGE_LABELS)).toEqual([
      "User Initiated",
      "Local Ledger Debited",
      "9PSB Dispatch Evidence",
      "Webhook Received",
      "Final Status Settlement",
    ]);
  });

  it("gives unknown its own word and icon, not pending's", () => {
    const unknown = stateAppearance("unknown");
    const pending = stateAppearance("pending");
    expect(unknown.word).toBe("Unknown");
    expect(pending.word).toBe("Awaiting");
    expect(unknown.Icon).not.toBe(pending.Icon);
  });

  it("distinguishes all four states by word and icon", () => {
    const states = ["done", "failed", "pending", "unknown"].map(stateAppearance);
    expect(new Set(states.map((s) => s.word)).size).toBe(4);
    expect(new Set(states.map((s) => s.Icon)).size).toBe(4);
  });

  it("treats an unrecognised state as unknown rather than as success", () => {
    expect(stateAppearance("something-new").word).toBe("Unknown");
  });

  it("renders WAT on the page and both zones on the ledger card", () => {
    expect(TRACE_CODE).toContain('timeZone: "Africa/Lagos"');
    expect(TRACE_CODE).toContain('["Created (UTC)", "createdAtUtc"]');
    expect(TRACE_CODE).toContain('["Created (WAT)", "createdAtWat"]');
  });
});

describe("the trace is reachable, and leaving it works", () => {
  it("is drilled into from every transaction row, not only the failed ones", () => {
    expect(ADMIN).toContain("navigateToTrace(Number(tx.id))");
    expect(ADMIN).toContain("btn-trace-tx-");
  });

  it("replaces the transactions list rather than appearing beneath it", () => {
    expect(ADMIN).toContain('{tab === "transactions" && traceTxId !== null && (');
    expect(ADMIN).toContain('{tab === "transactions" && traceTxId === null && (');
  });

  it("puts the transaction in the URL, so an investigation can be shared", () => {
    expect(ADMIN).toContain("?trace=${txId}");
    expect(ADMIN).toContain('new URLSearchParams(window.location.search).get("trace")');
  });

  it("restores state on browser Back", () => {
    expect(ADMIN).toContain('window.addEventListener("popstate", onPopState)');
    expect(ADMIN).toContain('window.removeEventListener("popstate", onPopState)');
    expect(ADMIN).toContain("setTraceTxId(state.traceTxId ?? null)");
  });

  it("decrements the navigation depth on Back, so the Back button stops when there is nowhere left", () => {
    expect(ADMIN).toContain("setHistoryDepth(d => Math.max(0, d - 1))");
    expect(ADMIN).toContain("if (!state?.adminNav) {");
  });

  it("drops any revealed contact details when history moves", () => {
    const at = ADMIN.indexOf("const onPopState");
    expect(ADMIN.slice(at, at + 400)).toContain("setRevealedContact(null)");
  });
});
