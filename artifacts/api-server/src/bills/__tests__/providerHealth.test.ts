import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  isBillProviderShunned,
  isBillProviderUsable,
  recordBillOutcome,
  resetBillProviderHealth,
  billProviderHealthSnapshot,
} from "../providerHealth.js";

const bothConfigured = () => true;
const CHAIN = ["psb", "flutterwave"] as const;

beforeEach(() => {
  resetBillProviderHealth();
  vi.useRealTimers();
});

describe("a provider that keeps failing gets shunned", () => {
  it("is still asked after a single failure", () => {
    recordBillOutcome("psb", "refunded", "declined");
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(true);
  });

  it("is shunned after the threshold, so the chain starts at the next provider", () => {
    recordBillOutcome("psb", "refunded", "declined");
    recordBillOutcome("psb", "refunded", "declined");
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(false);
    expect(isBillProviderUsable("flutterwave", CHAIN, bothConfigured)).toBe(true);
  });

  it("closes the moment the provider delivers again", () => {
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(false);

    recordBillOutcome("psb", "delivered");
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(billProviderHealthSnapshot().psb.consecutiveFailures).toBe(0);
  });

  it("treats an accepted-but-pending vend as working", () => {
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "pending");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(false);
  });

  it("counts CONSECUTIVE failures, not lifetime ones", () => {
    for (let i = 0; i < 10; i += 1) {
      recordBillOutcome("psb", "refunded");
      recordBillOutcome("psb", "delivered");
    }
    expect(isBillProviderShunned("psb")).toBe(false);
  });
});

describe("`unconfigured` is not a health signal", () => {
  it("never shuns a provider for not carrying a product", () => {
    for (let i = 0; i < 20; i += 1) recordBillOutcome("psb", "unconfigured");
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(true);
  });

  it("does not reset a real failure streak either", () => {
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "unconfigured");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);
  });
});

describe("the breaker never takes the whole product down", () => {
  it("keeps asking a failing provider when it is the only one configured", () => {
    const onlyPsb = (name: string) => name === "psb";
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderUsable("psb", CHAIN, onlyPsb)).toBe(true);
  });

  it("keeps asking when every alternative is ALSO shunned", () => {
    for (const p of CHAIN) {
      recordBillOutcome(p, "refunded");
      recordBillOutcome(p, "refunded");
    }
    for (const p of CHAIN) {
      expect(isBillProviderUsable(p, CHAIN, bothConfigured), p).toBe(true);
    }
  });

  it("still refuses a provider with no credentials", () => {
    const noFlutterwave = (name: string) => name !== "flutterwave";
    expect(isBillProviderUsable("flutterwave", CHAIN, noFlutterwave)).toBe(false);
  });
});

describe("recovery", () => {
  it("allows exactly one probe after the cooldown, not a burst", () => {
    vi.useFakeTimers();
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);

    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderShunned("psb")).toBe(true);
  });

  it("re-shuns immediately when the probe also fails", () => {
    vi.useFakeTimers();
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(isBillProviderShunned("psb")).toBe(false);

    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);
  });

  it("stays shunned for the whole cooldown", () => {
    vi.useFakeTimers();
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    vi.advanceTimersByTime(60 * 1000);
    expect(isBillProviderShunned("psb")).toBe(true);
  });
});

describe("the snapshot", () => {
  it("reports nothing for a provider that has not attempted a vend", () => {
    expect(billProviderHealthSnapshot()).toEqual({});
  });

  it("reports the failure count, the remaining cooldown and the provider's own words", () => {
    recordBillOutcome("psb", "refunded", "9PSB VAS: insufficient float");
    recordBillOutcome("psb", "refunded", "9PSB VAS: insufficient float");
    const snap = billProviderHealthSnapshot().psb;
    expect(snap.healthy).toBe(false);
    expect(snap.consecutiveFailures).toBe(2);
    expect(snap.shunnedForMs).toBeGreaterThan(0);
    expect(snap.lastFailure).toContain("insufficient float");
  });
});

describe('a provider that goes SILENT is shunned on the first timeout', () => {
  it('opens on ONE timeout, without waiting for a streak', () => {
    recordBillOutcome('psb', 'pending', '9PSB VAS timeout: purchaseAirtime', { indeterminate: true });
    expect(isBillProviderShunned('psb')).toBe(true);
    expect(isBillProviderUsable('psb', CHAIN, bothConfigured)).toBe(false);
    expect(isBillProviderUsable('flutterwave', CHAIN, bothConfigured)).toBe(true);
  });

  it('still treats an ACCEPTED pending as healthy', () => {
    recordBillOutcome('psb', 'pending', undefined, { indeterminate: false });
    expect(isBillProviderShunned('psb')).toBe(false);
    recordBillOutcome('psb', 'pending');
    expect(isBillProviderShunned('psb')).toBe(false);
  });

  it('records the timeout as the reason, so the diagnosis is not a guess', () => {
    recordBillOutcome('psb', 'pending', '9PSB VAS timeout: purchaseAirtime did not respond within 12000ms', {
      indeterminate: true,
    });
    const snap = billProviderHealthSnapshot().psb;
    expect(snap.healthy).toBe(false);
    expect(snap.lastFailure).toContain('timeout');
  });

  it('closes as soon as the provider answers properly again', () => {
    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    expect(isBillProviderShunned('psb')).toBe(true);
    recordBillOutcome('psb', 'delivered');
    expect(isBillProviderShunned('psb')).toBe(false);
    expect(billProviderHealthSnapshot().psb.consecutiveFailures).toBe(0);
  });

  it('does not shun the last usable provider, even on a timeout', () => {
    const onlyPsb = (name: string) => name === 'psb';
    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    expect(isBillProviderUsable('psb', CHAIN, onlyPsb)).toBe(true);
  });

  it('keeps the cooldown running when a probe times out again', () => {
    vi.useFakeTimers();
    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(isBillProviderShunned('psb')).toBe(false);

    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    expect(isBillProviderShunned('psb')).toBe(true);
    expect(isBillProviderShunned('psb')).toBe(true);
  });
});

describe("a customer's mistake is not a provider outage", () => {
  it("does not count repeat declines from the same customer", () => {
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });

    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(false);
    expect(isBillProviderUsable("flutterwave", CHAIN, bothConfigured, "electricity")).toBe(true);
  });

  it("still shuns when DIFFERENT customers fail, which is the actual pattern", () => {
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-2" });

    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);
  });

  it("counts a fresh customer after a repeat from the previous one", () => {
    recordBillOutcome("flutterwave", "refunded", "x", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("flutterwave", "refunded", "x", { kind: "electricity", actorKey: "wallet-1" });
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(false);

    recordBillOutcome("flutterwave", "refunded", "x", { kind: "electricity", actorKey: "wallet-9" });
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);
  });

  it("keeps counting when no customer is attributed, so the old guarantee is unchanged", () => {
    recordBillOutcome("psb", "refunded", "declined", { kind: "cable" });
    recordBillOutcome("psb", "refunded", "declined", { kind: "cable" });
    expect(isBillProviderShunned("psb", "cable")).toBe(true);
  });
});

describe("the breaker is scoped to one bill kind", () => {
  it("shunning electricity leaves airtime, data and cable alone", () => {
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);
    for (const kind of ["airtime", "data", "cable"]) {
      expect(isBillProviderShunned("flutterwave", kind)).toBe(false);
      expect(isBillProviderUsable("flutterwave", CHAIN, bothConfigured, kind)).toBe(true);
    }
  });

  it("reports the provider as shunned across kinds for diagnostics, without spending the probe", async () => {
    const { isBillProviderShunnedForAnyKind } = await import("../providerHealth.js");

    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    expect(isBillProviderShunnedForAnyKind("flutterwave")).toBe(true);
    expect(isBillProviderShunnedForAnyKind("flutterwave")).toBe(true);
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);
  });

  it("keeps each kind's recovery independent", () => {
    recordBillOutcome("flutterwave", "refunded", "x", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("flutterwave", "refunded", "x", { kind: "electricity", actorKey: "w2" });
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);

    recordBillOutcome("flutterwave", "delivered", undefined, { kind: "airtime", actorKey: "w3" });
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(true);

    recordBillOutcome("flutterwave", "delivered", undefined, { kind: "electricity", actorKey: "w4" });
    expect(isBillProviderShunned("flutterwave", "electricity")).toBe(false);
  });

  it("names the kind in the snapshot, so an operator can see WHICH product is degraded", () => {
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("flutterwave", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    const snapshot = billProviderHealthSnapshot();
    expect(Object.keys(snapshot)).toContain("flutterwave@electricity");
    expect(snapshot["flutterwave@electricity"]!.healthy).toBe(false);
  });
});
