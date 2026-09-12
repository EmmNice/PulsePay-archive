/**
 * The one comparison a card funding's financial verdict is allowed to rest on.
 *
 * `cards/fundingReconciler.ts` asks the issuer whether a funding is in that card's history. Found →
 * the record settles. Provably absent, past the grace window → `FLAG_FOR_REFUND`, and a customer's
 * naira is queued to be returned. So "was this entry the funding?" has two ways to be wrong and only
 * one of them looks like a bug:
 *
 *   · matching too readily — on a reference, on an amount, on a time window — settles or refunds
 *     against the WRONG movement. Every test here that refuses a match is guarding that;
 *   · failing to match something that IS the funding makes it invisible, which is not neutral: the
 *     verdict becomes "the issuer has no record of this", and past the grace window that means a
 *     naira refund for money that actually landed. This is the defect the numeric cases below pin —
 *     a JSON id of `918273` compared with `typeof === "string"` was neither equal nor different.
 */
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
    /*
     * `String({})` is "[object Object]" and would equal another "[object Object]"; `String(NaN)` is
     * "NaN"; `String(true)` is "true". A coercion that manufactures equality is worse than one that
     * drops a value, because the manufactured match settles or refunds real money.
     */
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
    /*
     * This is the reference-only ledger row. The Swerv DTO sets `id` to `t.id ?? t.reference ?? ""`,
     * so a row with no transaction id arrives carrying a REFERENCE in `id`. The adapter states null
     * here, and that statement has to win — otherwise a reference enters an identity comparison,
     * which is the one thing this whole path refuses.
     */
    expect(issuerLedgerTransactionId({ providerTransactionId: null, id: "ref_only" })).toBeNull();
  });

  it("falls back to id only when the dedicated field is absent from the object entirely", () => {
    // An adapter or fixture that predates the field. Absent is "not taught yet"; null is a fact.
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
    // The defect: this pair used to be neither equal nor different, so the funding read as absent.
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
