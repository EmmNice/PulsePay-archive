/**
 * The console half of the forensic trace.
 * ─────────────────────────────────────────────────────────────────────────────
 * The requirement is "no duplicate settlement or unauthorized wallet adjustment". On the server
 * that is enforced by the trace module holding no write. On the CLIENT the equivalent risk is
 * different and worth naming: a screen that shows an operator a broken transaction and a text box
 * is a screen somebody will wire straight to a credit. So what is pinned here is that every
 * action on this page is an EXISTING audited endpoint chosen by the server, that the
 * dual-controlled one is not reported as done when it is merely queued, and that the export is a
 * GET.
 *
 * Source assertions, because these are React screens and this suite has no DOM (see
 * vitest.config.ts). The pure helpers are imported and tested for real.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { STAGE_LABELS, stateAppearance } from "@/components/admin/TransactionTrace";

const WEB = path.join(import.meta.dirname, "..");
const TRACE = readFileSync(path.join(WEB, "components", "admin", "TransactionTrace.tsx"), "utf8");
const ADMIN = readFileSync(path.join(WEB, "pages", "Admin.tsx"), "utf8");

/** Code with comments removed, so prose describing a call is not read as the call. */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const TRACE_CODE = code(TRACE);

describe("the trace page invents no way to move money", () => {
  it("never calls apiRequest with a URL of its own choosing", () => {
    /*
     * The precise property. Every mutation takes its URL from `availableActions`, which the
     * SERVER builds — so a hardcoded path here would be a second settlement route wearing the
     * clothes of a read-only screen. Asserted on the argument rather than on the file's string
     * literals, because the cache-invalidation query keys are admin paths too and they are reads.
     */
    const calls = [...TRACE_CODE.matchAll(/apiRequest\(\s*("[A-Z]+")\s*,\s*([^,)]+)/g)];
    expect(calls.length, "no apiRequest calls found — did the file move?").toBeGreaterThan(0);
    for (const [, verb, urlArg] of calls) {
      expect(urlArg!.trim(), `apiRequest(${verb}, ...) uses a literal URL`).toBe("endpoint");
    }
  });

  it("reads the trace itself over GET, and that is the only path it composes", () => {
    /*
     * `traceKey` is both the query key and the URL — the default queryFn joins the key. The only
     * other literal path is the CSV anchor. Everything else in this file is an invalidation key
     * for a list the console already owned.
     */
    expect(TRACE_CODE).toContain("const traceKey = `/api/admin/transactions/${txId}/trace`");
    /*
     * Every admin path anywhere in the file, regardless of what precedes it in the literal —
     * the CSV href is prefixed with `${API_BASE}`, and an anchored match would silently skip it,
     * which would make this assertion weaker than it looks.
     */
    const literals = new Set(
      [...TRACE_CODE.matchAll(/\/api\/admin[^"'`\n]*/g)].map((m) => m[0]!),
    );
    expect([...literals].sort()).toEqual([
      "/api/admin/refunds/pending",
      "/api/admin/transactions",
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
    // The mutations receive an endpoint; they do not compose one.
    expect(TRACE_CODE).toContain("requeryMut.mutate(requery.endpoint)");
    expect(TRACE_CODE).toContain("approveRefundMut.mutate(refund.endpoint)");
    expect(TRACE_CODE).toContain("endpoint: reconcile.endpoint");
  });

  it("uses the existing verbs — POST to requery and refund, PATCH to adjust", () => {
    expect(TRACE_CODE).toMatch(/requeryMut[\s\S]{0,200}apiRequest\("POST", endpoint/);
    expect(TRACE_CODE).toMatch(/reconcileMut[\s\S]{0,300}apiRequest\("PATCH", endpoint/);
  });

  it("exports over GET, so the audit log cannot be a write", () => {
    // A plain anchor download, the same idiom as the transactions CSV export.
    expect(TRACE_CODE).toContain("/api/admin/transactions/${txId}/trace.csv");
    expect(TRACE_CODE).not.toMatch(/apiRequest\("POST",\s*`\$\{API_BASE\}/);
  });
});

describe("the dual-controlled adjustment is not reported as done", () => {
  it("routes the response through the console's single 202 handler", () => {
    /*
     * Telling an operator "customer credited" when the request is queued is how the same
     * correction gets submitted twice by two people who each believed the first attempt failed.
     * The helper is passed in rather than re-implemented, so exactly one place knows what 202
     * means.
     */
    expect(TRACE_CODE).toContain("onDualControl: (res: Response) => Promise<boolean>");
    expect(TRACE_CODE).toContain("const awaitingApproval = await onDualControl(res)");
  });

  it("returns before the success toast when the request is only queued", () => {
    const body = TRACE_CODE.slice(TRACE_CODE.indexOf("const reconcileMut"), TRACE_CODE.indexOf("onError:", TRACE_CODE.indexOf("const reconcileMut")));
    expect(body).toContain("if (awaitingApproval) return;");
    expect(body.indexOf("if (awaitingApproval) return;")).toBeLessThan(body.indexOf("Balance adjusted"));
  });

  it("is handed the same helper the balance screen uses, not a copy", () => {
    expect(ADMIN).toContain("onDualControl={describeDualControl}");
  });

  it("says on the button and in the panel that a second administrator is required", () => {
    // "Force Reconcile" implies immediate effect. The panel has to correct that before the
    // operator commits, not after.
    expect(TRACE).toContain("Force Reconcile / Refund");
    expect(TRACE).toContain("A second\n              administrator must approve it");
    expect(TRACE_CODE).toContain("Send for approval");
  });

  it("requires a reason of real length, because it becomes the customer's narration", () => {
    /*
     * "System Adjustment" on a disputed correction is how a second investigation starts from
     * nothing. The server defaults to it; this screen refuses to let it happen silently.
     */
    expect(TRACE_CODE).toContain("reconcileNote.trim().length < 4");
  });

  it("clears the form after submitting, so the same figure is not sent twice", () => {
    const body = TRACE_CODE.slice(TRACE_CODE.indexOf("const reconcileMut"), TRACE_CODE.indexOf("onError:", TRACE_CODE.indexOf("const reconcileMut")));
    expect(body).toContain('setReconcileAmount("")');
  });
});

describe("the provider's answer reaches the operator unedited", () => {
  it("shows the requery outcome verbatim rather than a reassuring paraphrase", () => {
    /*
     * "Still pending" is the answer that means DO NOT refund yet, because the money may be in
     * flight. A generic "checked with provider" toast destroys the only information that mattered.
     */
    expect(TRACE_CODE).toContain("Provider says: ${data?.outcome");
    expect(TRACE_CODE).toContain("description: data?.message");
  });

  it("refetches the trace after any action, so the page cannot describe a stale state", () => {
    const invalidations = [...TRACE_CODE.matchAll(/invalidateQueries\(\{ queryKey: \[traceKey\] \}\)/g)];
    expect(invalidations.length).toBeGreaterThanOrEqual(3);
  });

  it("explains why Requery is unavailable instead of hiding the button", () => {
    // A missing control looks like a broken page; a disabled one with a reason teaches the rule.
    expect(TRACE).toContain("it applies only to a bank transfer still marked pending");
  });
});

describe("absent evidence is labelled, never left blank", () => {
  it("renders the server's evidenceGaps as a panel of its own", () => {
    /*
     * An empty "Raw payload" box reads as "no webhook arrived" when it means "we do not store
     * the body". Those lead to opposite decisions, and one of them refunds money that was
     * delivered.
     */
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
    /*
     * "We cannot tell whether the provider was called" and "the provider has not answered yet"
     * lead to different decisions. Rendering both as a grey clock is how somebody refunds a
     * payment that is still in flight.
     */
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
    // Defaulting to a green tick would be the one failure mode worth never having.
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
    /*
     * "It says completed but the money never arrived" is the commonest dispute there is. A trace
     * button that only appears on rows already known to be wrong cannot answer it.
     */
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
    /*
     * This listener did not exist anywhere in the web app. Every admin navigation pushed a
     * history entry and the Back button called history.back(), but nothing listened — so the
     * entry popped, wouter saw no path change because every pushState reused the same URL, React
     * state was untouched, and the operator stayed exactly where they were while historyDepth
     * climbed forever. Both the in-console and the browser Back button were inert.
     */
    expect(ADMIN).toContain('window.addEventListener("popstate", onPopState)');
    expect(ADMIN).toContain('window.removeEventListener("popstate", onPopState)');
    expect(ADMIN).toContain("setTraceTxId(state.traceTxId ?? null)");
  });

  it("decrements the navigation depth on Back, so the Back button stops when there is nowhere left", () => {
    expect(ADMIN).toContain("setHistoryDepth(d => Math.max(0, d - 1))");
    // Landing on the pre-console entry resets to zero rather than guessing d-1.
    expect(ADMIN).toContain("if (!state?.adminNav) {");
  });

  it("drops any revealed contact details when history moves", () => {
    // A revealed value must not outlive the reason it was revealed for.
    const at = ADMIN.indexOf("const onPopState");
    expect(ADMIN.slice(at, at + 400)).toContain("setRevealedContact(null)");
  });
});
