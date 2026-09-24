import { describe, it, expect } from "vitest";

import {
  exactProviderTransactionId,
  issuerLedgerTransactionId,
  matchesExactProviderTransactionId,
} from "../providerTransactionId.js";

describe("exactProviderTransactionId", () => {
  it("takes a string id, trimmed", () => {
    expect(exactProviderTransactionId("txn_1")).toBe("txn_1");
    expect(exactProviderTransactionId("  txn_1  ")).toBe("txn_1");
  });

  it("accepts a numeric id, because a provider may send one and dropping it queues a refund", () => {
    expect(exactProviderTransactionId(918273)).toBe("918273");
    expect(exactProviderTransactionId(0)).toBe("0");
  });

  it("accepts a bigint id", () => {
    expect(exactProviderTransactionId(9007199254740993n)).toBe("9007199254740993");
  });

  it("refuses absent and empty values — those prove no identity", () => {
    expect(exactProviderTransactionId(null)).toBeNull();
    expect(exactProviderTransactionId(undefined)).toBeNull();
    expect(exactProviderTransactionId("")).toBeNull();
    expect(exactProviderTransactionId("   ")).toBeNull();
  });

  it("refuses anything a coercion could invent a match out of", () => {
    expect(exactProviderTransactionId({})).toBeNull();
    expect(exactProviderTransactionId([])).toBeNull();
    expect(exactProviderTransactionId(true)).toBeNull();
    expect(exactProviderTransactionId(Number.NaN)).toBeNull();
    expect(exactProviderTransactionId(Number.POSITIVE_INFINITY)).toBeNull();
    expect(exactProviderTransactionId(1e21)).toBeNull();
    expect(exactProviderTransactionId(1.5)).toBeNull();
  });
});

describe("issuerLedgerTransactionId", () => {
  it("reads the dedicated field, which is never filled from a reference", () => {
    expect(issuerLedgerTransactionId({ providerTransactionId: "txn_1", id: "ref_1" })).toBe("txn_1");
  });

  it("honours an explicit null as 'this row has no transaction id' and does NOT fall back to id", () => {
    expect(issuerLedgerTransactionId({ providerTransactionId: null, id: "ref_only" })).toBeNull();
  });

  it("falls back to id only when the dedicated field is absent from the object entirely", () => {
    expect(issuerLedgerTransactionId({ id: "txn_legacy" })).toBe("txn_legacy");
    expect(issuerLedgerTransactionId({ id: 4242 })).toBe("4242");
  });

  it("is null for nothing at all", () => {
    expect(issuerLedgerTransactionId(null)).toBeNull();
    expect(issuerLedgerTransactionId(undefined)).toBeNull();
    expect(issuerLedgerTransactionId({})).toBeNull();
  });
});

describe("matchesExactProviderTransactionId", () => {
  it("matches a numeric issuer id against our stored string id", () => {
    expect(matchesExactProviderTransactionId({ providerTransactionId: 918273 }, "918273")).toBe(true);
    expect(matchesExactProviderTransactionId({ providerTransactionId: 918273n }, " 918273 ")).toBe(true);
  });

  it("matches an exact string id, trimming both sides", () => {
    expect(matchesExactProviderTransactionId({ providerTransactionId: " txn_1 " }, "txn_1")).toBe(true);
  });

  it("never matches a reference-only row, even when the reference IS the value we hold", () => {
    expect(
      matchesExactProviderTransactionId(
        { providerTransactionId: null, id: "shared_value", reference: "shared_value" } as any,
        "shared_value",
      ),
    ).toBe(false);
  });

  it("never matches on an absent or empty id on either side", () => {
    expect(matchesExactProviderTransactionId({ providerTransactionId: "" }, "txn_1")).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: null }, "txn_1")).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: "txn_1" }, null)).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: "txn_1" }, "")).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: "txn_1" }, "   ")).toBe(false);
  });

  it("is case- and substring-sensitive: a different id is a different movement", () => {
    expect(matchesExactProviderTransactionId({ providerTransactionId: "TXN_1" }, "txn_1")).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: "txn_10" }, "txn_1")).toBe(false);
    expect(matchesExactProviderTransactionId({ providerTransactionId: 9182730 }, "918273")).toBe(false);
  });
});
