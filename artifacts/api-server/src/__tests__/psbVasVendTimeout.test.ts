/**
 * A vend that succeeds must not be aborted by our own deadline.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The measurement this encodes
 *
 * Every bill payment failed with "Not confirmed yet". 9PSB was blamed, then VTpass, then the mobile
 * bundle. The provider was working the whole time.
 *
 * Measured against the sandbox at `http://102.216.128.75:9090` with the production credentials,
 * four consecutive airtime vends:
 *
 *     18.95s  HTTP 200  responseCode 200  "Airtime topup successful"
 *     18.90s  HTTP 200  responseCode 200  "Airtime topup successful"
 *     20.63s  HTTP 200  responseCode 200  "Airtime topup successful"
 *     21.23s  HTTP 200  responseCode 200  "Airtime topup successful"
 *
 * All four SUCCEEDED. All four were cancelled by our own 12-second deadline first. So the customer
 * was debited, the airtime was delivered, and the app was told the outcome was unknown — the worst
 * available result, because it manufactures the "did it vend?" ambiguity that the refund path and the
 * reconciler exist to resolve, on every single purchase.
 *
 * On the same host: authenticate 0.43s, network lookup 0.75s, data plans 0.89s, bills categories
 * 0.33s, biller fields 0.35s, topup status 0.36s. The READS genuinely answer in under a second.
 *
 * So the deadline is per OPERATION. These tests pin the two halves that matter, and the direction of
 * the inequality that makes the fix work rather than merely move the problem.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({
  get db(): never {
    throw new Error("timeout selection is pure — it must not read the database");
  },
  pool: {},
}));
vi.mock("../storage", () => ({ storage: {} }));

const ORIGINAL = { ...process.env };

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  process.env = { ...ORIGINAL, ...env };
  return await import("../psb-vas.js");
}

/** The sandbox host actually configured in production. */
const SANDBOX = "http://102.216.128.75:9090";
/** A live-looking host, to prove the sandbox rules are host-gated. */
const LIVE = "https://api.9psb.com.ng";

describe("which calls are vends", () => {
  it("recognises the three money-moving endpoints", async () => {
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    for (const p of [
      "/vas/api/v1/topup/airtime",
      "/vas/api/v1/topup/data",
      "/vas/api/v1/billspayment/pay",
    ]) {
      expect(isVendPath(p), p).toBe(true);
    }
  });

  it("treats everything else as a read", async () => {
    /*
     * Reads must keep the SHORT deadline. A silent read holding a customer for 35 seconds to learn
     * nothing is the failure the short deadline was introduced for, and it is still real.
     */
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    for (const p of [
      "/identity/api/v1/authenticate",
      "/vas/api/v1/topup/network?phone=09124455555",
      "/vas/api/v1/topup/dataPlans?phone=09124455555",
      "/vas/api/v1/topup/status?transReference=9PA000000000004242",
      "/vas/api/v1/billspayment/categories",
      "/vas/api/v1/billspayment/billers/4",
      "/vas/api/v1/billspayment/fields/CW-DSTV",
      "/vas/api/v1/billspayment/validate",
      "/vas/api/v1/billspayment/status?transReference=9PB000000000004242",
    ]) {
      expect(isVendPath(p), p).toBe(false);
    }
  });

  it("does not mistake `validate` for `pay`", async () => {
    /*
     * `validate` runs BEFORE the payment and is a read — it answered in 0.35s. Giving it the vend
     * deadline would be harmless; the reverse would not, which is why the list is explicit rather
     * than a prefix match on `/billspayment/`.
     */
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    expect(isVendPath("/vas/api/v1/billspayment/validate")).toBe(false);
    expect(isVendPath("/vas/api/v1/billspayment/pay")).toBe(true);
  });
});

describe("the sandbox deadlines", () => {
  it("gives a vend more than the SLOWEST measured latency, not the average", async () => {
    /*
     * THE assertion, and it has already had to move once. The first version of this file used 21.2s —
     * the airtime worst case — and 35s satisfied it comfortably. Then cable was measured and a DStv
     * vend that answered `200 "Payment Successful"` took **44.72s**, minutes after another took
     * 20.48s. A 35s deadline would have gone on aborting successful DStv purchases exactly as 12s
     * aborted successful airtime.
     *
     * So the figure here is the slowest thing observed across ALL bill kinds. A deadline calibrated on
     * the fastest product silently truncates the slowest one, and the failure is indistinguishable
     * from a provider outage.
     */
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    const MEASURED_WORST_CASE_MS = 44_720; // DStv billspayment/pay
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBeGreaterThan(MEASURED_WORST_CASE_MS);
    expect(vasTimeoutMs("/vas/api/v1/billspayment/pay")).toBeGreaterThan(MEASURED_WORST_CASE_MS);
  });

  it("keeps a vend BELOW the mobile client's BILL request budget", async () => {
    /*
     * The other end of the inequality, and just as load-bearing: a server deadline above the client's
     * own timeout is not a fix, it is the same abort moved to the other end of the wire — the app
     * gives up first and shows a payment as unresolved that the server went on to complete.
     *
     * This used to compare against `DEFAULT_REQUEST_TIMEOUT_MS` (45s), and raising the server deadline
     * to 60s for cable made it fail — correctly. The answer was not to loosen this assertion but to
     * raise the client too: the bill screens now pass `BILL_REQUEST_TIMEOUT_MS` (90s), which is the
     * budget this must sit under.
     *
     * The full chain of inequalities, each one deliberate:
     *     44.7s worst observed vend  <  60s server deadline  <  90s client bill budget
     */
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    const CLIENT_BILL_BUDGET_MS = 90_000; // BILL_REQUEST_TIMEOUT_MS in the mobile client
    expect(vasTimeoutMs("/vas/api/v1/billspayment/pay")).toBeLessThan(CLIENT_BILL_BUDGET_MS - 10_000);
  });

  it("keeps reads on the short deadline", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    expect(vasTimeoutMs("/vas/api/v1/topup/network?phone=1")).toBe(12_000);
    // And a call with no path at all — the auth request — is treated as a read.
    expect(vasTimeoutMs()).toBe(12_000);
  });

  it("gives a vend strictly longer than a read", async () => {
    // The property, independent of either number.
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBeGreaterThan(
      vasTimeoutMs("/vas/api/v1/topup/status?transReference=x"),
    );
  });

  it("is overridable, so an operator can retune without a deploy", async () => {
    const { vasTimeoutMs } = await load({
      PSB_BASE_URL: SANDBOX,
      PSB_VAS_SANDBOX_VEND_TIMEOUT_MS: "70000",
      PSB_VAS_SANDBOX_TIMEOUT_MS: "9000",
    });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(70_000);
    expect(vasTimeoutMs("/vas/api/v1/topup/network")).toBe(9_000);
  });
});

describe("the live host is unaffected", () => {
  it("uses the production deadline for reads AND vends", async () => {
    /*
     * The 20-second latency is a fact about 9PSB's SANDBOX. Nothing has been measured about their
     * live host, so nothing here presumes it is slow — the sandbox allowance must not silently become
     * the production one, or a genuinely hung live vend would hold a customer for 35 seconds.
     */
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: LIVE });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(30_000);
    expect(vasTimeoutMs("/vas/api/v1/topup/network")).toBe(30_000);
  });

  it("still honours PAYMENT_REQUEST_TIMEOUT_MS on the live host", async () => {
    const { vasTimeoutMs } = await load({
      PSB_BASE_URL: LIVE,
      PAYMENT_REQUEST_TIMEOUT_MS: "25000",
    });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(25_000);
  });
});
