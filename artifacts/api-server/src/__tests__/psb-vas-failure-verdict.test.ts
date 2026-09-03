/**
 * A failure the provider has STATED must not be shown to the customer as "processing".
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE BUG, AND HOW IT WAS FOUND
 * ─────────────────────────────────────────────────────────────────────────────
 * A customer bought ₦95 of Glo airtime. Their wallet was debited and the app told them:
 *
 *   "…has been sent to the network and your wallet has been debited. It usually lands
 *    within a minute."
 *
 * It had not been sent to anything. Probing the live 9PSB sandbox with a valid debit
 * account and a well-formed 18-character reference returns:
 *
 *   HTTP 200  {"status":"404","responseCode":"300"}
 *
 * and `300` is FAILED in 9PSB's own response-code table. The vend had definitively
 * failed before the customer ever saw that screen.
 *
 * Two defects combined to produce it:
 *
 *  1. `vasRequest` threw a bare `Error`, discarding `responseCode`. `deliverBill` could
 *     not distinguish "the provider says this failed" from "we never heard back".
 *  2. It therefore requeried — and the status endpoint answers `"404"` for every
 *     reference on that host — so the row fell through to `processing` and sat there
 *     until a reconciler released it fifteen hours later.
 *
 * The row was eventually refunded, so no money was lost. What was lost is the customer's
 * afternoon and their belief in the status shown on screen.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_VAS_API_KEY = "k";
process.env.PSB_VAS_SECRET_KEY = "s";
process.env.PSB_VAS_DEBIT_ACCOUNT = "1100011303";
process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Auth always succeeds; the next call returns whatever body the test wants. */
function mockProvider(body: unknown, httpStatus = 200) {
  globalThis.fetch = vi.fn((url: any) => {
    const u = String(url);
    if (u.includes("/authenticate")) {
      return Promise.resolve(
        new Response(JSON.stringify({ status: "success", responseCode: "200", data: { accessToken: "t" } }), {
          status: 200,
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status: httpStatus }));
  }) as any;
}

describe("the provider's responseCode survives as a verdict", () => {
  it("attaches responseCode 300 to the thrown error", async () => {
    // The exact shape the live sandbox returns for a failed airtime vend.
    mockProvider({ status: "404", responseCode: "300" });
    const vas = await import("../psb-vas");
    await expect(
      vas.purchaseAirtime({ network: "GLO", phoneNumber: "09152466555", amount: 100, transactionReference: "9PA000000000000050" }),
    ).rejects.toMatchObject({ providerResponseCode: "300" });
  });

  it("does not rely on the HTTP status, which lies", async () => {
    /*
     * The sandbox answers HTTP 202 — a 2xx — with responseCode 400 for a malformed
     * request. Anything reading `res.ok` would call that a success.
     */
    mockProvider({ status: "failed", responseCode: "400", message: "transaction reference should be between 18 - 25 characters" }, 202);
    const vas = await import("../psb-vas");
    await expect(
      vas.purchaseAirtime({ network: "MTN", phoneNumber: "08031234567", amount: 100, transactionReference: "short" }),
    ).rejects.toMatchObject({ providerResponseCode: "400" });
  });
});

describe("isVasDefinitiveFailure", () => {
  it("treats a stated failure or rejection as definitive", async () => {
    const vas = await import("../psb-vas");
    // 300 FAILED, and the 4xx family: the request was never accepted.
    for (const code of ["300", "400", "401", "403", "404"]) {
      expect(vas.isVasDefinitiveFailure(Object.assign(new Error("x"), { providerResponseCode: code }))).toBe(true);
    }
  });

  it("does NOT treat a 500 as definitive", async () => {
    /*
     * The one that matters for money. A server error may have been raised after the vend
     * was accepted downstream, so refunding on it could pay the customer twice — once in
     * airtime and once in cash. It belongs with timeouts: unknown, requery.
     */
    const vas = await import("../psb-vas");
    expect(vas.isVasDefinitiveFailure(Object.assign(new Error("x"), { providerResponseCode: "500" }))).toBe(false);
  });

  it("does not treat a timeout as definitive", async () => {
    const vas = await import("../psb-vas");
    // A timeout has no responseCode at all — we never heard back.
    expect(vas.isVasDefinitiveFailure(Object.assign(new Error("t"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(vas.isVasDefinitiveFailure(new Error("plain"))).toBe(false);
    expect(vas.isVasDefinitiveFailure(null)).toBe(false);
  });
});

describe("deliverBill refunds a stated failure instead of parking it", () => {
  it("checks the verdict BEFORE requerying", async () => {
    /*
     * Structural, and the ordering is the fix. Requerying first is what produced the
     * false "processing": the status endpoint returns "404" for everything on that host,
     * so the poll could never contradict it.
     */
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-bills.ts"), "utf8");

    /*
     * Scoped to deliverBill. An earlier version of this test matched every
     * `catch (err: any)` in the file and picked up unrelated ones in the refund helper
     * and the reconciler, so it failed on blocks that have no business consulting a
     * provider verdict.
     */
    const fn = src.slice(src.indexOf("export async function deliverBill"));
    const body = fn.slice(0, fn.indexOf("\n// ── Reconciliation worker"));

    /*
     * The retry polls — `poll*Status(reference, 2, 1500)` — are the ones that run AFTER a
     * throw. Each must be preceded by a verdict check, with no other retry poll in
     * between, which is what "checks the verdict before requerying" means concretely.
     */
    const retryPolls = [...body.matchAll(/poll(?:Topup|Bills)Status\(reference, 2, 1500\)/g)].map(
      (m) => m.index as number,
    );
    expect(retryPolls, "expected a retry poll in each of the two branches").toHaveLength(2);

    const verdicts = [...body.matchAll(/isVasDefinitiveFailure\(err\)/g)].map((m) => m.index as number);
    expect(verdicts, "expected a verdict check in each of the two branches").toHaveLength(2);

    for (const pollAt of retryPolls) {
      const preceding = verdicts.filter((v) => v < pollAt);
      expect(preceding.length, "a retry poll runs before any verdict check").toBeGreaterThan(0);
      // The nearest verdict check must be close by — i.e. in the same catch block,
      // not merely somewhere earlier in the function.
      const nearest = Math.max(...preceding);
      expect(pollAt - nearest).toBeLessThan(900);
    }
  });

  it("maps the status endpoint's bare \"404\" to its own outcome, not to pending", async () => {
    /*
     * `"404"` is 9PSB's not-found code leaking into a field their doc describes as a
     * status. It must not read as IN_PROGRESS — claiming a transaction the provider has
     * never heard of is still in flight is what kept rows in `processing`.
     *
     * Nor as FAILED: verified live, that host returns "404" for EVERY reference,
     * including transactions this platform recorded as completed, so reading it as
     * failure would refund successful purchases.
     */
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-bills.ts"), "utf8");
    const fn = src.slice(src.indexOf("function normalizeStatus"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    expect(body).toMatch(/"404"/);
    expect(body).toMatch(/NOT_FOUND/);
    // The mapping for "404" must not be IN_PROGRESS.
    expect(body).not.toMatch(/=== "404"[\s\S]{0,40}IN_PROGRESS/);
  });
});
