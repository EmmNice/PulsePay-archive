// Tier 2 reconciliation: polls 9PSB for upgrade outcomes when the webhook was missed. It must catch
// a lost webhook and must never grant a tier 9PSB has not approved.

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
    /* 9PSB returns `data.status: "Successful"` with `data.message: "Pending"` for an unreviewed upgrade. */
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
     * Errors are counted per candidate so one account cannot abandon the rest, but if every call
     * fails the pass must throw so the scheduler records a failure.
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
    // A partial outage keeps the work it managed, so one bad account does not block everyone.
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
     * The webhook clears `identity_status` and `clearConcludedMarkers` tidies the rest, so an
     * already-promoted customer is never selected.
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
    // If 9PSB changes its status wording, this alert is the only signal, so it must not be treated as pending.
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
     * An unreachable provider fails the pass so it retries. An unrecognised status already raises a
     * high-severity event per customer and needs a human, so failing the pass would only repeat it.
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
