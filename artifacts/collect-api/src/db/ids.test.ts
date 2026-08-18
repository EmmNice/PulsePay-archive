import { describe, expect, it } from "vitest";
import {
  ID_PREFIXES,
  isPublicId,
  last4,
  newApiKeySecret,
  newPublicId,
  resourceKindOf,
} from "./ids.js";

describe("public ids", () => {
  it("prefixes by resource kind", () => {
    expect(newPublicId("payment")).toMatch(/^pay_[0-9A-HJKMNP-TV-Z]{24}$/);
    expect(newPublicId("payout")).toMatch(/^pyt_/);
    expect(newPublicId("transaction")).toMatch(/^txn_/);
  });

  it("uses a distinct prefix for every resource kind", () => {
    // A shared prefix would defeat the point: passing a payout id where a
    // payment id belongs should be detectable, not ambiguous.
    const prefixes = Object.values(ID_PREFIXES);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("excludes characters that get misread", () => {
    // No I, L, O or U anywhere in 2,000 identifiers.
    const sample = Array.from({ length: 2000 }, () => newPublicId("payment")).join("");
    expect(sample).not.toMatch(/[ILOU]/);
  });

  it("is not sequential or guessable", () => {
    const ids = new Set(Array.from({ length: 5000 }, () => newPublicId("payment")));
    expect(ids.size).toBe(5000);
  });

  it("distributes the alphabet roughly evenly, so the generator is not biased", () => {
    // Rejection sampling rather than a bare modulo. A biased id generator is
    // invisible in review, so it is worth a test.
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) {
      for (const c of newPublicId("payment").split("_")[1]!) {
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
    }
    expect(counts.size).toBe(32);
    const frequencies = [...counts.values()];
    const expected = (4000 * 24) / 32;
    // Generous bound: this catches a structural bias, not statistical noise.
    for (const frequency of frequencies) {
      expect(frequency).toBeGreaterThan(expected * 0.7);
      expect(frequency).toBeLessThan(expected * 1.3);
    }
  });

  it("validates a well-formed id of the expected kind", () => {
    const id = newPublicId("payment");
    expect(isPublicId(id, "payment")).toBe(true);
    // Right shape, wrong resource: this is the mis-wired-integration case.
    expect(isPublicId(id, "payout")).toBe(false);
  });

  it("rejects malformed ids", () => {
    for (const bad of ["", "pay_", "pay_short", "payment_ABCDEFGHJKMNPQRSTVWXYZ", 42, null]) {
      expect(isPublicId(bad, "payment"), String(bad)).toBe(false);
    }
  });

  it("rejects an id containing an excluded character", () => {
    expect(isPublicId(`pay_${"I".repeat(24)}`, "payment")).toBe(false);
  });

  it("identifies the resource kind from a prefix", () => {
    expect(resourceKindOf(newPublicId("settlement"))).toBe("settlement");
    expect(resourceKindOf("zzz_ABC")).toBeNull();
    expect(resourceKindOf("nounderscore")).toBeNull();
  });
});

describe("api key secrets", () => {
  it("names its environment and type in plaintext", () => {
    // A key pasted into the wrong deployment should be identifiable before it is
    // used, and a leaked string should look like a credential.
    expect(newApiKeySecret("sandbox", "secret")).toMatch(/^pp_sk_test_/);
    expect(newApiKeySecret("production", "secret")).toMatch(/^pp_sk_live_/);
    expect(newApiKeySecret("sandbox", "public")).toMatch(/^pp_pk_test_/);
    expect(newApiKeySecret("production", "public")).toMatch(/^pp_pk_live_/);
  });

  it("generates 32 random characters, so guessing is infeasible", () => {
    expect(newApiKeySecret("sandbox", "secret")).toMatch(/^pp_sk_test_[0-9A-HJKMNP-TV-Z]{32}$/);
  });

  it("never repeats", () => {
    const keys = new Set(Array.from({ length: 2000 }, () => newApiKeySecret("sandbox", "secret")));
    expect(keys.size).toBe(2000);
  });

  it("exposes only the last four characters for display", () => {
    const secret = newApiKeySecret("sandbox", "secret");
    expect(last4(secret)).toHaveLength(4);
    expect(secret.endsWith(last4(secret))).toBe(true);
  });
});
