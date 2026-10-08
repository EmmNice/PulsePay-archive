import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

const purchaseData = vi.fn(() => {
  throw new Error("purchaseData must never be called for a network 9PSB does not sell");
});
const purchaseAirtime = vi.fn(() => {
  throw new Error("purchaseAirtime must never be called for a network 9PSB does not sell");
});

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: false,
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
  isVasDefinitiveFailure: () => true,
  isVasProviderFault: () => false,
  vasResponseCode: () => "",
  psbVasDebitAccountConfigured: true,
}));

const stampWhere = vi.fn(async () => []);
const stampSet = vi.fn(() => ({ where: stampWhere }));
const stampUpdate = vi.fn(() => ({ set: stampSet }));

vi.mock("../db", () => ({
  db: { update: stampUpdate },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {},
}));
vi.mock("../refundGuard", () => ({
  isDuplicateRefund: () => false,
}));

const { deliverBill, psbSellsNetwork } = await import("../psb-bills.js");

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
  stampUpdate.mockClear();
  stampSet.mockClear();
  stampWhere.mockClear();
});

describe("psbSellsNetwork", () => {
  it("accepts the four networks 9PSB actually sells", () => {
    for (const network of ["MTN", "Airtel", "Glo", "9mobile"]) {
      expect(psbSellsNetwork(network), network).toBe(true);
    }
  });

  it("accepts T2, which is PulsePay's own name for 9mobile", () => {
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
    expect(result.status).toBe("unconfigured");
  });

  it("returns unconfigured for a Smile data bundle", async () => {
    const result = await deliverBill(opts("data", "smile:smile-2gb"));
    expect(result.status).toBe("unconfigured");
  });

  it("sends nothing to 9PSB before answering", async () => {
    await deliverBill(opts("data", "spectranet:vt-1000"));
    expect(purchaseData).not.toHaveBeenCalled();
    expect(purchaseAirtime).not.toHaveBeenCalled();
    expect(stampUpdate).not.toHaveBeenCalled();
  });

  it("still refuses a malformed data key, without reaching the provider", async () => {
    const result = await deliverBill(opts("data", "spectranet"));
    expect(result.status).toBe("unconfigured");
    expect(purchaseData).not.toHaveBeenCalled();
  });
});

describe("a VTpass-sourced bundle for a network 9PSB DOES sell", () => {
  it("returns unconfigured for a tagged Airtel bundle, though 9PSB sells Airtel", async () => {
    expect(psbSellsNetwork("Airtel")).toBe(true);
    const result = await deliverBill(opts("data", "Airtel:vt:626"));
    expect(result.status).toBe("unconfigured");
  });

  it("sends nothing to 9PSB for a tagged bundle", async () => {
    await deliverBill(opts("data", "MTN:vt:mtn-1gb-1000"));
    expect(purchaseData).not.toHaveBeenCalled();
    expect(purchaseAirtime).not.toHaveBeenCalled();
    expect(stampUpdate).not.toHaveBeenCalled();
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
    await deliverBill(opts("airtime", "MTN")).catch(() => undefined);
    expect(purchaseAirtime).toHaveBeenCalledTimes(1);
  });
});

describe("the guard does not disturb the networks 9PSB does serve", () => {
  it("lets an MTN data bundle through to the provider", async () => {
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
    expect(billsSource).toMatch(
      /canFallBack:\s*\(result\)\s*=>\s*result\.status === "unconfigured",/,
    );
    expect(billsSource).not.toMatch(/canFallBack[\s\S]{0,120}"refunded"/);
    expect(billsSource).not.toMatch(/canFallBack[\s\S]{0,120}"pending"/);
  });
});

describe("the chain scopes each attempt to that provider's own vend code", () => {
  const SRC = fs.readFileSync(path.resolve(__dirname, "../bills.ts"), "utf8");

  it("resolves the code per provider inside attempt(), not once for the whole chain", () => {
    const at = SRC.indexOf("attempt: async (provider) => {");
    expect(at, "the attempt callback moved").toBeGreaterThan(-1);
    const body = SRC.slice(at, SRC.indexOf("recordBillOutcome", at));
    expect(body).toContain("opts.providerItemIds?.[provider]");
    expect(body).toContain("?? opts.itemId");
    expect(body).toMatch(/deliverBill\(scoped\)/);
  });

  it("does not mutate the shared opts, which every later attempt also reads", () => {
    const at = SRC.indexOf("attempt: async (provider) => {");
    const body = SRC.slice(at, SRC.indexOf("recordBillOutcome", at));
    expect(body).not.toMatch(/opts\.itemId\s*=/);
    expect(body).toContain("{ ...opts, itemId: scopedItemId }");
  });

  it("still falls back only on unconfigured — the safety rule is untouched", () => {
    expect(SRC).toContain('canFallBack: (result) => result.status === "unconfigured",');
  });
});
