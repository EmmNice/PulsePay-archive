/**
 * A bill provider that cannot deliver must stop being asked first.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this pins
 *
 * Airtime, data, electricity and cable were ALL failing on a deployment where VTpass vends every one
 * of them. Verified live against their sandbox, all four returned `TRANSACTION SUCCESSFUL`: MTN
 * airtime, MTN data, Ikeja prepaid (with a real token), DStv. The bills were never reaching VTpass.
 *
 * The cause is two individually-correct rules meeting:
 *
 *   1. `dispatchBill` may only fall through on `unconfigured`. `refunded` is terminal — and it has to
 *      be, because the wallet has already been credited back, so vending at a second provider would
 *      hand the customer the product for free.
 *   2. 9PSB is first in the default chain, and its VAS host on that deployment is a SANDBOX. A
 *      sandbox rejection is a definitive failure, which becomes `refunded`.
 *
 * So every bill was debited, rejected by 9PSB, refunded, and the healthy provider next in line was
 * never asked. Nothing was lost and nothing could be bought.
 *
 * The fix is eligibility, not fallback: a provider with a run of definitive failures is SKIPPED, which
 * the chain already documents as safe because nothing is attempted, so there is nothing to double.
 * These tests pin the four properties that make that safe rather than reckless.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  isBillProviderShunned,
  isBillProviderUsable,
  recordBillOutcome,
  resetBillProviderHealth,
  billProviderHealthSnapshot,
} from "../providerHealth.js";

/** Both credentialed, which is the state that produced the bug. */
const bothConfigured = () => true;
const CHAIN = ["psb", "vtpass", "flutterwave"] as const;

beforeEach(() => {
  resetBillProviderHealth();
  vi.useRealTimers();
});

describe("a provider that keeps failing gets shunned", () => {
  it("is still asked after a single failure", () => {
    /*
     * One failure is not a pattern. A biller can decline a single vend for reasons that say nothing
     * about the provider — and shunning on the first would reroute traffic away from a working primary
     * because one customer mistyped a meter number.
     */
    recordBillOutcome("psb", "refunded", "declined");
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(true);
  });

  it("is shunned after the threshold, so the chain starts at the next provider", () => {
    recordBillOutcome("psb", "refunded", "declined");
    recordBillOutcome("psb", "refunded", "declined");
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(false);
    // And the healthy one is untouched — this must reroute, not shut everything down.
    expect(isBillProviderUsable("vtpass", CHAIN, bothConfigured)).toBe(true);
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
    /*
     * `pending` means the vend WAS accepted. The provider is reachable and doing its job; the outcome
     * is simply not known yet. Counting it as a failure would shun a provider that is working.
     */
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "pending");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(false);
  });

  it("counts CONSECUTIVE failures, not lifetime ones", () => {
    // Otherwise every provider is eventually shunned for ever, having simply been used a lot.
    for (let i = 0; i < 10; i += 1) {
      recordBillOutcome("psb", "refunded");
      recordBillOutcome("psb", "delivered");
    }
    expect(isBillProviderShunned("psb")).toBe(false);
  });
});

describe("`unconfigured` is not a health signal", () => {
  it("never shuns a provider for not carrying a product", () => {
    /*
     * THE most important negative in this file.
     *
     * `unconfigured` means "I do not sell this" — 9PSB asked for Smile, a VTpass bundle with no
     * mapping. That is normal routing. Counting it would take a perfectly healthy primary offline the
     * first time somebody bought a product only the fallback carries, which would convert this
     * safety net into an outage generator.
     */
    for (let i = 0; i < 20; i += 1) recordBillOutcome("psb", "unconfigured");
    expect(isBillProviderShunned("psb")).toBe(false);
    expect(isBillProviderUsable("psb", CHAIN, bothConfigured)).toBe(true);
  });

  it("does not reset a real failure streak either", () => {
    /*
     * It is NEITHER signal. A provider failing two vends and then being asked for a product it does
     * not carry is still a provider that failed two vends.
     */
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "unconfigured");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);
  });
});

describe("the breaker never takes the whole product down", () => {
  it("keeps asking a failing provider when it is the only one configured", () => {
    /*
     * THE rule that stops this making things worse. `runProviderChain` throws
     * `NoEligibleProviderError` when nothing was attempted, so a bill route would answer 500 rather
     * than trying. Failing at a provider is strictly better than refusing to try.
     */
    const onlyPsb = (name: string) => name === "psb";
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderUsable("psb", CHAIN, onlyPsb)).toBe(true);
  });

  it("keeps asking when every alternative is ALSO shunned", () => {
    for (const p of ["psb", "vtpass", "flutterwave"]) {
      recordBillOutcome(p, "refunded");
      recordBillOutcome(p, "refunded");
    }
    // All unhealthy — so all stay usable, and the chain behaves exactly as it did before this file.
    for (const p of CHAIN) {
      expect(isBillProviderUsable(p, CHAIN, bothConfigured), p).toBe(true);
    }
  });

  it("still refuses a provider with no credentials", () => {
    // Health is an ADDITIONAL reason to skip, never a reason to start using an unconfigured provider.
    const noVtpass = (name: string) => name !== "vtpass";
    expect(isBillProviderUsable("vtpass", CHAIN, noVtpass)).toBe(false);
  });
});

describe("recovery", () => {
  it("allows exactly one probe after the cooldown, not a burst", () => {
    /*
     * Every probe that fails costs a customer a debit and a refund. Letting the whole backlog through
     * the moment the cooldown expires would spend one of those per concurrent request against a
     * provider that is probably still broken.
     */
    vi.useFakeTimers();
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    expect(isBillProviderShunned("psb")).toBe(true);

    vi.advanceTimersByTime(11 * 60 * 1000);
    // First caller probes…
    expect(isBillProviderShunned("psb")).toBe(false);
    // …and everybody else still waits.
    expect(isBillProviderShunned("psb")).toBe(true);
    expect(isBillProviderShunned("psb")).toBe(true);
  });

  it("re-shuns immediately when the probe also fails", () => {
    vi.useFakeTimers();
    recordBillOutcome("psb", "refunded");
    recordBillOutcome("psb", "refunded");
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(isBillProviderShunned("psb")).toBe(false); // probe allowed

    recordBillOutcome("psb", "refunded"); // probe failed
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
    // Absent, not "healthy: true" with fabricated counters — we genuinely do not know yet.
    expect(billProviderHealthSnapshot()).toEqual({});
  });

  it("reports the failure count, the remaining cooldown and the provider's own words", () => {
    recordBillOutcome("psb", "refunded", "9PSB VAS: insufficient float");
    recordBillOutcome("psb", "refunded", "9PSB VAS: insufficient float");
    const snap = billProviderHealthSnapshot().psb;
    expect(snap.healthy).toBe(false);
    expect(snap.consecutiveFailures).toBe(2);
    expect(snap.shunnedForMs).toBeGreaterThan(0);
    /*
     * The provider's message, because "nothing works" was undiagnosable from outside the container
     * and that cost days. "insufficient float" and "invalid credentials" need different actions.
     */
    expect(snap.lastFailure).toContain("insufficient float");
  });
});


describe('a provider that goes SILENT is shunned on the first timeout', () => {
  /*
   * ── THE BUG THAT MADE THE BREAKER DECORATIVE ───────────────────────────────
   *
   * `pending` covers two opposite situations:
   *
   *   accepted   the provider took the vend. It is healthy.
   *   silent     it never answered within its timeout, and the requery timed out too.
   *
   * The breaker was told `pending` means success. So a provider that timed out on EVERY vend looked
   * perfectly healthy for ever, the breaker never opened, and every bill kept being offered to it
   * first. The customer's app waited out its own 45-second request timeout and showed
   * "Not confirmed yet" — for airtime, for DStv, for everything — while a working provider sat next
   * in the chain and was never asked.
   *
   * The money is handled correctly either way: a silent vend may really have landed, so it stays
   * committed and the reconciler owns it. This is purely about not sending the NEXT customer to the
   * same dead provider.
   */
  it('opens on ONE timeout, without waiting for a streak', () => {
    /*
     * Threshold of one, unlike a decline. A decline can be about a single customer's meter number, so
     * it needs a second occurrence to look like a pattern. A timeout is never customer-specific — and
     * the only thing a second one teaches us is what it feels like to make another customer wait 45
     * seconds for a screen that cannot say where their money went.
     */
    recordBillOutcome('psb', 'pending', '9PSB VAS timeout: purchaseAirtime', { indeterminate: true });
    expect(isBillProviderShunned('psb')).toBe(true);
    expect(isBillProviderUsable('psb', CHAIN, bothConfigured)).toBe(false);
    expect(isBillProviderUsable('vtpass', CHAIN, bothConfigured)).toBe(true);
  });

  it('still treats an ACCEPTED pending as healthy', () => {
    /*
     * The other half, and it must not regress. A vend the provider accepted and is working on is the
     * normal happy path for a slow biller — shunning on that would take a working provider offline
     * for being asynchronous.
     */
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
    /*
     * Same rule as everywhere else in this file: a breaker that opens on everything converts a
     * degraded service into a 500, because `runProviderChain` throws when nothing was attempted.
     */
    const onlyPsb = (name: string) => name === 'psb';
    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    expect(isBillProviderUsable('psb', CHAIN, onlyPsb)).toBe(true);
  });

  it('keeps the cooldown running when a probe times out again', () => {
    vi.useFakeTimers();
    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(isBillProviderShunned('psb')).toBe(false); // one probe

    recordBillOutcome('psb', 'pending', 'timeout', { indeterminate: true });
    expect(isBillProviderShunned('psb')).toBe(true);
    // And it does not immediately hand out another probe.
    expect(isBillProviderShunned('psb')).toBe(true);
  });
});


/*
 * ─────────────────────────────────────────────────────────────────────────────
 * THE LIVE ELECTRICITY OUTAGE THIS SECTION PINS
 * ─────────────────────────────────────────────────────────────────────────────
 * Electricity worked one day and failed the next, on the same meter number.
 *
 * What happened, from the transaction rows: a customer tried two IKEJA postpaid payments with meter
 * numbers that do not exist. VTpass declined both — correctly, code 016. That reached the breaker's
 * threshold of two, and the breaker was keyed on the PROVIDER ALONE, so VTpass was shunned for every
 * bill kind for ten minutes. VTpass is the only provider that can actually vend electricity on this
 * deployment (9PSB's VAS sandbox answers "Invalid Account number" for every meter and reports
 * `unconfigured`, which is deliberately not a health signal — so 9PSB always looks healthy and always
 * counts as the "alternative" that permits shunning). The next electricity payment, on the meter that
 * had worked the day before, was refunded with `no eligible provider` without any provider being asked.
 *
 * Two independent faults, each sufficient on its own:
 *   1. the breaker's scope was too wide — one kind's failures shunned all kinds;
 *   2. a streak was counted per ATTEMPT rather than per CUSTOMER, so one person getting a detail wrong
 *      repeatedly looked exactly like a provider outage.
 */
describe("a customer's mistake is not a provider outage", () => {
  it("does not count repeat declines from the same customer", () => {
    // Same wallet, two different bad meters — which is precisely what happened.
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });

    expect(isBillProviderShunned("vtpass", "electricity")).toBe(false);
    expect(isBillProviderUsable("vtpass", CHAIN, bothConfigured, "electricity")).toBe(true);
  });

  it("still shuns when DIFFERENT customers fail, which is the actual pattern", () => {
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "wallet-2" });

    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);
  });

  it("counts a fresh customer after a repeat from the previous one", () => {
    // The dedupe must not swallow a real second data point that arrives late.
    recordBillOutcome("vtpass", "refunded", "x", { kind: "electricity", actorKey: "wallet-1" });
    recordBillOutcome("vtpass", "refunded", "x", { kind: "electricity", actorKey: "wallet-1" });
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(false);

    recordBillOutcome("vtpass", "refunded", "x", { kind: "electricity", actorKey: "wallet-9" });
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);
  });

  it("keeps counting when no customer is attributed, so the old guarantee is unchanged", () => {
    recordBillOutcome("psb", "refunded", "declined", { kind: "cable" });
    recordBillOutcome("psb", "refunded", "declined", { kind: "cable" });
    expect(isBillProviderShunned("psb", "cable")).toBe(true);
  });
});

describe("the breaker is scoped to one bill kind", () => {
  it("shunning electricity leaves airtime, data and cable alone", () => {
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);
    for (const kind of ["airtime", "data", "cable"]) {
      expect(isBillProviderShunned("vtpass", kind)).toBe(false);
      expect(isBillProviderUsable("vtpass", CHAIN, bothConfigured, kind)).toBe(true);
    }
  });

  it("reports the provider as shunned across kinds for diagnostics, without spending the probe", async () => {
    const { isBillProviderShunnedForAnyKind } = await import("../providerHealth.js");

    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    expect(isBillProviderShunnedForAnyKind("vtpass")).toBe(true);
    // Reading it twice must not hand out electricity's single half-open probe.
    expect(isBillProviderShunnedForAnyKind("vtpass")).toBe(true);
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);
  });

  it("keeps each kind's recovery independent", () => {
    recordBillOutcome("vtpass", "refunded", "x", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("vtpass", "refunded", "x", { kind: "electricity", actorKey: "w2" });
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);

    // A success on another kind says nothing about electricity, and must not reopen it.
    recordBillOutcome("vtpass", "delivered", undefined, { kind: "airtime", actorKey: "w3" });
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(true);

    // A success on electricity does.
    recordBillOutcome("vtpass", "delivered", undefined, { kind: "electricity", actorKey: "w4" });
    expect(isBillProviderShunned("vtpass", "electricity")).toBe(false);
  });

  it("names the kind in the snapshot, so an operator can see WHICH product is degraded", () => {
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w1" });
    recordBillOutcome("vtpass", "refunded", "code 016", { kind: "electricity", actorKey: "w2" });

    const snapshot = billProviderHealthSnapshot();
    expect(Object.keys(snapshot)).toContain("vtpass@electricity");
    expect(snapshot["vtpass@electricity"]!.healthy).toBe(false);
  });
});
