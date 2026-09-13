/**
 * A VTpass-only product must actually reach VTpass.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this pins
 *
 * Every Spectranet and Smile purchase answered `Request failed (502)`.
 *
 * The VTpass payload was NOT at fault. A live vend against the VTpass sandbox with
 * `serviceID: spectranet` and `variation_code: vt-1000` succeeds and returns a real token. The
 * request never got there:
 *
 *   1. `bills.ts` tries providers in order — 9PSB, then VTpass, then Flutterwave.
 *   2. 9PSB's `deliverBill` split `spectranet:vt-1000` and sent network `"SPECTRANET"` to a
 *      provider that sells four mobile networks, because `toPsbNetworkName` returns anything it
 *      does not recognise unchanged.
 *   3. 9PSB stated a failure. The definitive-failure branch did the right thing for a real
 *      network and refunded, returning `refunded`.
 *   4. `canFallBack` is `status === "unconfigured"` — deliberately, so a confirmed-and-reversed
 *      vend is never retried elsewhere. `refunded` is not `unconfigured`, so the chain stopped
 *      at step 3 and the only provider that can sell Spectranet was never asked.
 *
 * The fix is a mapping guard, not a looser fallback rule: 9PSB now reports `unconfigured` for a
 * network it does not sell, BEFORE it sends anything. These tests assert both halves — that the
 * guard reports the status that permits a fallback, and that it does so without attempting a
 * vend, which is the property that makes the fallback safe.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

/*
 * Every 9PSB VAS call, mocked to explode. Not `vi.fn()` returning a benign value: the whole point
 * is that a Spectranet key must not reach any of them, and a test that would still pass if the
 * call happened proves nothing. `psbVasEnabled` is true so the guard, not the kill switch, is
 * what produces `unconfigured`.
 */
const purchaseData = vi.fn(() => {
  throw new Error("purchaseData must never be called for a network 9PSB does not sell");
});
const purchaseAirtime = vi.fn(() => {
  throw new Error("purchaseAirtime must never be called for a network 9PSB does not sell");
});

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: false,
  // The real implementation, because the guard's normalisation must match the vend's exactly.
  toPsbNetworkName: (network: string) => {
    const n = network.trim().toUpperCase();
    if (n === "T2" || n === "9MOBILE") return "9MOBILE";
    return n;
  },
  purchaseAirtime: (...args: unknown[]) => purchaseAirtime(...(args as [])),
  purchaseData: (...args: unknown[]) => purchaseData(...(args as [])),
  getTopupStatus: vi.fn(() => {
    throw new Error("getTopupStatus must never be called");
  }),
  getBillerFields: vi.fn(),
  validateBillerInputs: vi.fn(),
  initiateBillsPayment: vi.fn(),
  getBillsPaymentStatus: vi.fn(),
  isVasTimeout: () => false,
  /*
   * True so the two "lets through" cases below fail immediately instead of spending three seconds
   * in the requery ladder. They assert only that the vend was ATTEMPTED; what happens after is
   * covered by `psb-vas-failure-verdict.test.ts`.
   */
  isVasDefinitiveFailure: () => true,
  /* Not a caller-refusal in these scenarios — they are about products 9PSB does not sell, which are
     reported `unconfigured` BEFORE any vend is attempted. */
  isVasProviderFault: () => false,
  vasResponseCode: () => "",
  psbVasDebitAccountConfigured: true,
}));

/*
 * `deliverBill` refunds through the database. Reaching it at all would already be the failure
 * these tests describe, so the mock is a tripwire rather than a working fake.
 */
vi.mock("../db", () => ({
  get db(): never {
    throw new Error("the database must not be touched — no wallet movement is owed here");
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {},
}));
vi.mock("../refundGuard", () => ({
  isDuplicateRefund: () => false,
}));

const { deliverBill, psbSellsNetwork } = await import("../psb-bills.js");

/** The fields `deliverBill` needs; none of them are read before the guard runs. */
function opts(kind: "airtime" | "data", productKey: string) {
  return {
    kind,
    transactionId: 4242,
    productKey,
    customerId: "08031234567",
    amount: 1000,
    walletId: 7,
    refundAmount: 1000,
    refundNote: "unused",
    needsValidation: false,
  } as const;
}

beforeEach(() => {
  purchaseData.mockClear();
  purchaseAirtime.mockClear();
});

describe("psbSellsNetwork", () => {
  it("accepts the four networks 9PSB actually sells", () => {
    for (const network of ["MTN", "Airtel", "Glo", "9mobile"]) {
      expect(psbSellsNetwork(network), network).toBe(true);
    }
  });

  it("accepts T2, which is PulsePay's own name for 9mobile", () => {
    // A false here would take 9mobile top-ups off 9PSB entirely — the guard becoming an outage.
    expect(psbSellsNetwork("T2")).toBe(true);
    expect(psbSellsNetwork("t2")).toBe(true);
  });

  it("rejects the broadband providers only VTpass sells", () => {
    expect(psbSellsNetwork("spectranet")).toBe(false);
    expect(psbSellsNetwork("smile")).toBe(false);
    expect(psbSellsNetwork("Spectranet")).toBe(false);
  });

  it("rejects empty and absent values rather than passing them on", () => {
    expect(psbSellsNetwork("")).toBe(false);
    expect(psbSellsNetwork("   ")).toBe(false);
    expect(psbSellsNetwork(null)).toBe(false);
    expect(psbSellsNetwork(undefined)).toBe(false);
  });
});

describe("9PSB reports unconfigured for a product it cannot sell", () => {
  it("returns unconfigured for a Spectranet data bundle", async () => {
    const result = await deliverBill(opts("data", "spectranet:vt-1000"));
    /*
     * `unconfigured` and nothing else. `refunded` was the old behaviour and is what produced the
     * 502: it is the one status that both stops the chain AND reverses the wallet.
     */
    expect(result.status).toBe("unconfigured");
  });

  it("returns unconfigured for a Smile data bundle", async () => {
    const result = await deliverBill(opts("data", "smile:smile-2gb"));
    expect(result.status).toBe("unconfigured");
  });

  it("sends nothing to 9PSB before answering", async () => {
    await deliverBill(opts("data", "spectranet:vt-1000"));
    /*
     * THE safety property. `unconfigured` licenses `bills.ts` to vend the same money through
     * another provider, and that is only sound because no vend was attempted here.
     */
    expect(purchaseData).not.toHaveBeenCalled();
    expect(purchaseAirtime).not.toHaveBeenCalled();
  });

  it("still refuses a malformed data key, without reaching the provider", async () => {
    // No colon, so the network half is the whole string — not a network 9PSB sells.
    const result = await deliverBill(opts("data", "spectranet"));
    expect(result.status).toBe("unconfigured");
    expect(purchaseData).not.toHaveBeenCalled();
  });
});

describe("a VTpass-sourced bundle for a network 9PSB DOES sell", () => {
  /*
   * ── THE SECOND HALF OF THE SAME TRAP ───────────────────────────────────────
   *
   * The guard above keys on the NETWORK, which is sufficient for Smile and Spectranet because 9PSB
   * does not sell them. It is not sufficient once VTpass can supply MTN, Airtel, Glo and 9mobile
   * bundles — which it now does, because `getDataPlanCatalogue`'s error branch had no fallback and
   * one provider throwing took mobile data down on every network.
   *
   * For those four the network test PASSES, so a VTpass `variation_code` would be sent to 9PSB as
   * though it were a 9PSB productId. Same ending as the Spectranet bug: definitive rejection →
   * `refunded` → terminal → the provider that could vend it is never asked → debit and refund on
   * every attempt.
   *
   * So the plan id carries a `vt:` tag, and these tests assert the tag is honoured for exactly the
   * networks where the network test alone cannot help.
   */
  it("returns unconfigured for a tagged Airtel bundle, though 9PSB sells Airtel", async () => {
    expect(psbSellsNetwork("Airtel")).toBe(true);
    const result = await deliverBill(opts("data", "Airtel:vt:626"));
    expect(result.status).toBe("unconfigured");
  });

  it("sends nothing to 9PSB for a tagged bundle", async () => {
    /*
     * THE safety property, again. `unconfigured` licenses `bills.ts` to vend the same money
     * elsewhere, and that is only sound because nothing was attempted here.
     */
    await deliverBill(opts("data", "MTN:vt:mtn-1gb-1000"));
    expect(purchaseData).not.toHaveBeenCalled();
    expect(purchaseAirtime).not.toHaveBeenCalled();
  });

  it("honours the tag for every network 9PSB sells", async () => {
    for (const network of ["MTN", "Airtel", "Glo", "9mobile", "T2"]) {
      purchaseData.mockClear();
      const result = await deliverBill(opts("data", `${network}:vt:626`));
      expect(result.status, network).toBe("unconfigured");
      expect(purchaseData, network).not.toHaveBeenCalled();
    }
  });

  it("does not apply the tag rule to airtime, which has no plan id", async () => {
    /*
     * An airtime product key is the bare network, so there is no second half to inspect. Reading one
     * anyway would be reading the network name as a plan id — and a network literally called `vt:…`
     * does not exist, so the risk is not a false positive but the confusion of a guard that claims to
     * cover a product it cannot.
     */
    await deliverBill(opts("airtime", "MTN")).catch(() => undefined);
    expect(purchaseAirtime).toHaveBeenCalledTimes(1);
  });
});

describe("the guard does not disturb the networks 9PSB does serve", () => {
  it("lets an MTN data bundle through to the provider", async () => {
    /*
     * `purchaseData` throws, so this rejects — and that is the assertion: the throw can only come
     * from inside the vend, which means the guard let MTN past. A guard that blocked everything
     * would satisfy every test above while taking data top-ups offline.
     */
    await deliverBill(opts("data", "MTN:624")).catch(() => undefined);
    expect(purchaseData).toHaveBeenCalledTimes(1);
  });

  it("lets an airtime top-up through to the provider", async () => {
    await deliverBill(opts("airtime", "Glo")).catch(() => undefined);
    expect(purchaseAirtime).toHaveBeenCalledTimes(1);
  });
});

describe("the fallback rule itself is unchanged", () => {
  const billsSource = fs
    .readFileSync(path.resolve(__dirname, "../bills.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  it("falls back on unconfigured and on nothing else", () => {
    /*
     * The tempting fix for the 502 was to add `|| result.status === "refunded"` here. That would
     * retry a vend the provider had already confirmed failed and reversed — a double vend on any
     * transaction where the refund and the retry both land. Pinned so the shortcut cannot be
     * reintroduced as a "quick" fix for the next unmapped product.
     */
    expect(billsSource).toMatch(
      /canFallBack:\s*\(result\)\s*=>\s*result\.status === "unconfigured",/,
    );
    expect(billsSource).not.toMatch(/canFallBack[\s\S]{0,120}"refunded"/);
    expect(billsSource).not.toMatch(/canFallBack[\s\S]{0,120}"pending"/);
  });
});

/**
 * Each provider in the chain must receive ITS OWN vend code.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported as "TV is not working". The retail-price change means the amount charged is PulsePay's
 * figure and can no longer identify a bouquet, so cable now requires an explicit mapping — and the
 * dispatcher was handing the SAME `itemId` to every provider in the chain. Their codes are unrelated:
 * our DStv Padi is `ng_dstv_nltese36` at 9PSB and `dstv-padi` at VTpass. So the fallback received a
 * 9PSB itemId, could not find it, and refused. Cable could never fall back.
 */
describe("the chain scopes each attempt to that provider's own vend code", () => {
  const SRC = fs.readFileSync(path.resolve(__dirname, "../bills.ts"), "utf8");

  it("resolves the code per provider inside attempt(), not once for the whole chain", () => {
    const at = SRC.indexOf("attempt: async (provider) => {");
    expect(at, "the attempt callback moved").toBeGreaterThan(-1);
    const body = SRC.slice(at, SRC.indexOf("recordBillOutcome", at));
    expect(body).toContain("opts.providerItemIds?.[provider]");
    // Falls back to the single itemId, so electricity and single-provider callers are unchanged.
    expect(body).toContain("?? opts.itemId");
    // The scoped object is what the adapter receives — not the raw opts.
    expect(body).toMatch(/deliverBill\(scoped\)/);
  });

  it("does not mutate the shared opts, which every later attempt also reads", () => {
    /*
     * A `opts.itemId = …` here would leak the first provider's code into the second attempt — the
     * very bug being fixed, reintroduced one line lower. A fresh object per attempt is the point.
     */
    const at = SRC.indexOf("attempt: async (provider) => {");
    const body = SRC.slice(at, SRC.indexOf("recordBillOutcome", at));
    expect(body).not.toMatch(/opts\.itemId\s*=/);
    expect(body).toContain("{ ...opts, itemId: scopedItemId }");
  });

  it("still falls back only on unconfigured — the safety rule is untouched", () => {
    expect(SRC).toContain('canFallBack: (result) => result.status === "unconfigured",');
  });
});
