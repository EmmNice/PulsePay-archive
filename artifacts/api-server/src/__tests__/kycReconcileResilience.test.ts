// The Tier 2 safety net: webhook first, reconciliation only if the webhook was missed.
//
// ## The sequence being protected
//
// 9PSB approve an upgrade and tell us by webhook. If that delivery is lost the customer is stranded —
// "Under review" forever, unable to retry, capped at Tier 1, no card, and invisible to the admin queue.
// The reconciler polls 9PSB for the answer the webhook never brought.
//
// Two things must both hold, and they pull in opposite directions:
//
//   · it has to catch a genuinely lost webhook, and
//   · it must never grant a tier the bank has not actually approved.
//
// The second is the one worth being strict about. An earlier version completed a pending upgrade itself
// when the provider was unresponsive, which made PulsePay the verifier and left customers holding a tier
// nobody had checked.

import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { reconcilePendingUpgrades } = await import("../kycUpgradeReconciler");

const ok = (dataMessage: string, extra: Record<string, unknown> = {}) => ({
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: dataMessage, status: "Successful", ...extra },
});

const candidate = (over: Partial<{ userId: string; accountNumber: string; pendingSince: Date | null; requestedTier: 2 | 3 }> = {}) => ({
  userId: "u1",
  accountNumber: "1100090640",
  pendingSince: new Date(Date.now() - 60 * 60_000),
  requestedTier: 2 as const,
  ...over,
});

describe("a missed webhook is caught", () => {
  it("applies an approval the webhook never delivered", async () => {
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Approved"),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });

    expect(result.resolved).toBe(1);
    expect(applied).toHaveLength(1);
    expect(applied[0].accountNumber).toBe("1100090640");
  });

  it("applies a decline the same way, rather than leaving it open", async () => {
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Declined"),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(result.resolved).toBe(1);
    expect(applied).toHaveLength(1);
  });

  it("routes a tier-3 outcome through its own path, so a decline cannot rewrite tier-2 identity", async () => {
    const tier3: any[] = [];
    const tier2: any[] = [];
    await reconcilePendingUpgrades({
      listCandidates: async () => [candidate({ requestedTier: 3 })],
      fetchStatus: async () => ok("Declined"),
      applyOutcome: async (a) => {
        tier2.push(a);
      },
      applyTier3Outcome: async (a) => {
        tier3.push(a);
      },
    });
    expect(tier3).toHaveLength(1);
    expect(tier3[0].approved).toBe(false);
    expect(tier2).toHaveLength(0);
  });
});

describe("an approval still in progress changes nothing", () => {
  it("leaves a pending upgrade pending", async () => {
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Pending"),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(result.stillPending).toBe(1);
    expect(result.resolved).toBe(0);
    expect(applied).toHaveLength(0);
  });

  it("never reads the envelope's own success wording as an approval", async () => {
    /*
     * A real sandbox response for an unreviewed upgrade is `data.status: "Successful"` alongside
     * `data.message: "Pending"`. Reading the wrong field granted a tier on an unreviewed upgrade once.
     */
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ({
        status: "SUCCESS",
        data: { message: "Pending", status: "Successful" },
      }),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(applied).toHaveLength(0);
    expect(result.stillPending).toBe(1);
  });

  it("prefers the provider naming the thing explicitly", async () => {
    const applied: any[] = [];
    await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Pending", { upgradeStatus: "Approved" }),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(applied).toHaveLength(1);
  });

  it("polls the same customer again next pass without duplicating anything", async () => {
    // Repeated polling of a still-pending upgrade is expected and must stay a no-op.
    const applied: any[] = [];
    for (let i = 0; i < 3; i += 1) {
      await reconcilePendingUpgrades({
        listCandidates: async () => [candidate()],
        fetchStatus: async () => ok("Pending"),
        applyOutcome: async (a) => {
        applied.push(a);
      },
      });
    }
    expect(applied).toHaveLength(0);
  });
});

describe("a provider outage does not move customer state", () => {
  it("changes nothing when the envelope itself failed", async () => {
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ({ status: "FAILED", message: "service unavailable" }),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    }).catch((e) => e);
    expect(applied).toHaveLength(0);
    expect(result).toBeInstanceOf(Error);
  });

  it("changes nothing when the call throws", async () => {
    const applied: any[] = [];
    const thrown = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => {
        throw new Error("ETIMEDOUT");
      },
      applyOutcome: async (a) => {
        applied.push(a);
      },
    }).catch((e) => e);
    expect(applied).toHaveLength(0);
    expect(thrown).toBeInstanceOf(Error);
  });

  it("reports a pass that reached nobody as a FAILURE, not a quiet success", async () => {
    /*
     * This is the fix. Errors are counted and swallowed per candidate so one unreachable account cannot
     * abandon the rest — but when every call failed, returning normally told the scheduler the job had
     * succeeded. It would record a success, wait a full hour, and show green having achieved nothing:
     * the same silence that let a customer sit unapproved for a fortnight.
     */
    const thrown = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate(), candidate({ userId: "u2", accountNumber: "2" })],
      fetchStatus: async () => {
        throw new Error("provider down");
      },
    }).catch((e: Error) => e);

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/Could not reach 9PSB for any of the 2 pending upgrade/);
  });

  it("does NOT fail the pass when only some calls failed", async () => {
    // A partial outage must still bank the work it managed, or one bad account blocks everyone.
    let call = 0;
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate(), candidate({ userId: "u2", accountNumber: "2" })],
      fetchStatus: async () => {
        call += 1;
        if (call === 1) throw new Error("one bad account");
        return ok("Approved");
      },
      applyOutcome: async () => {},
    });
    expect(result.errors).toBe(1);
    expect(result.resolved).toBe(1);
  });

  it("does nothing at all when there is nobody to ask", async () => {
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [],
      fetchStatus: async () => {
        throw new Error("should not be called");
      },
    });
    expect(result.examined).toBe(0);
    expect(result.errors).toBe(0);
  });
});

describe("an already-processed customer is not processed again", () => {
  it("is simply absent from the candidate set", async () => {
    /*
     * Idempotency here is structural rather than defensive: the webhook clears `identity_status` and
     * `clearConcludedMarkers` tidies anything left, so a customer the webhook already promoted is not
     * selected. There is no second code path to keep in step.
     */
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [],
      fetchStatus: async () => ok("Approved"),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(result.examined).toBe(0);
    expect(applied).toHaveLength(0);
  });

  it("promotes through the same function the webhook uses", async () => {
    // One promotion path, so a reconciled upgrade gets the same guards as a delivered one.
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../kycUpgradeReconciler.ts", import.meta.url), "utf8"),
    );
    expect(src).toMatch(/applyAccountUpgrade/);
    expect(src).toMatch(/classifyUpgradeStatus/);
    expect(src).toMatch(/from "\.\/webhooks\/handleInboundWebhook"/);
  });
});

describe("a status nobody taught us is escalated, not guessed at", () => {
  it("passes an unrecognised status through so the alarm fires", async () => {
    // If 9PSB change their approval spelling, every upgraded customer is silently stuck on Tier 1. The
    // only way we would learn is this alert, so the poll must raise it rather than treat it as pending.
    const applied: any[] = [];
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Sideways"),
      applyOutcome: async (a) => {
        applied.push(a);
      },
    });
    expect(applied).toHaveLength(1);
    expect(result.errors).toBe(1);
  });

  it("does not fail the pass for it, because retrying will not teach us the word", async () => {
    /*
     * The distinction the outage rule has to make. An unreachable provider should fail the pass so it
     * retries within the minute; an unrecognised status is a reached provider giving a real answer that
     * needs a human. It already raises a high-severity event per customer — failing the pass as well
     * would re-raise it on every tick and turn an alert into noise.
     */
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ok("Sideways"),
      applyOutcome: async () => {},
    }).catch((e: Error) => e);
    expect(result).not.toBeInstanceOf(Error);
  });

  it("still fails the pass when the provider was genuinely unreachable", async () => {
    const result = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => {
        throw new Error("ECONNREFUSED");
      },
    }).catch((e: Error) => e);
    expect(result).toBeInstanceOf(Error);
  });
});
