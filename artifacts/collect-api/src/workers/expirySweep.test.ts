/**
 * Expiry sweep tests.
 *
 * The sweep's whole safety property is negative: it must be incapable of concluding
 * anything. Most of what follows checks that it does not.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type TestDatabase,
  createTestDatabase,
  seedBusiness,
} from "../__tests__/support/database.js";
import { runExpirySweep, startExpirySweep } from "./expirySweep.js";

let database: TestDatabase;
let businessId: number;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

async function seedPayment(options: {
  status?: string;
  expiresAt?: string | null;
  environment?: "sandbox" | "production";
}): Promise<string> {
  sequence += 1;
  const tag = `sw${sequence}`;
  const rows = await database.query<{ public_id: string }>(
    `INSERT INTO collect.payments
       (public_id, business_id, environment, reference, amount_minor, currency, status, expires_at)
     VALUES ($1, $2, $3, $4, 500000, 'NGN', $5, $6)
     RETURNING public_id`,
    [
      `pay_${tag}`,
      businessId,
      options.environment ?? "sandbox",
      `REF-${tag}`,
      options.status ?? "pending",
      options.expiresAt ?? null,
    ],
  );
  return rows[0]!.public_id;
}

const statusOf = async (publicId: string): Promise<string> => {
  const rows = await database.query<{ status: string }>(
    `SELECT status FROM collect.payments WHERE public_id = $1`,
    [publicId],
  );
  return rows[0]!.status;
};

describe("one pass", () => {
  it("expires a payment past its window", async () => {
    const publicId = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    const result = await runExpirySweep(database.collect, "sandbox");
    expect(result.expired).toContain(publicId);
    expect(await statusOf(publicId)).toBe("expired");
  });

  it("reports what it did rather than logging and swallowing", () => {
    // So a caller decides how to report and a test can assert the outcome. A worker that
    // only logs is a worker whose behaviour is untestable.
    return runExpirySweep(database.collect, "sandbox").then((result) => {
      expect(result.environment).toBe("sandbox");
      expect(Array.isArray(result.expired)).toBe(true);
      expect(result.finishedAt.getTime()).toBeGreaterThanOrEqual(result.startedAt.getTime());
    });
  });

  it("leaves a payment with no window alone", async () => {
    // A payment without an expiry is open-ended by design, not overdue.
    const publicId = await seedPayment({ expiresAt: null });
    await runExpirySweep(database.collect, "sandbox");
    expect(await statusOf(publicId)).toBe("pending");
  });

  it("leaves a payment whose window has not passed", async () => {
    const publicId = await seedPayment({ expiresAt: "2099-01-01T00:00:00Z" });
    await runExpirySweep(database.collect, "sandbox");
    expect(await statusOf(publicId)).toBe("pending");
  });

  it("does not touch a terminal payment", async () => {
    /*
     * `cancelled` has no outgoing edge at all, so an attempt would be refused by the
     * database. The sweep filters to non-terminal statuses instead of relying on that
     * refusal — one such payment would otherwise turn every pass into an error.
     */
    const publicId = await seedPayment({
      status: "cancelled",
      expiresAt: "2020-01-01T00:00:00Z",
    });
    await expect(runExpirySweep(database.collect, "sandbox")).resolves.toBeDefined();
    expect(await statusOf(publicId)).toBe("cancelled");
  });

  it("does not cross environments", async () => {
    const publicId = await seedPayment({
      expiresAt: "2020-01-01T00:00:00Z",
      environment: "production",
    });
    await runExpirySweep(database.collect, "sandbox");
    expect(await statusOf(publicId)).toBe("pending");
  });

  it("is idempotent across passes", async () => {
    // It re-selects the due payments every pass, so the correct response to a transient
    // failure is simply to run again.
    const publicId = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    await runExpirySweep(database.collect, "sandbox");
    const second = await runExpirySweep(database.collect, "sandbox");
    expect(second.expired).not.toContain(publicId);
    expect(await statusOf(publicId)).toBe("expired");
  });

  it("records the sweep as the cause, not a person", async () => {
    const publicId = await seedPayment({ expiresAt: "2020-01-01T00:00:00Z" });
    await runExpirySweep(database.collect, "sandbox");
    const rows = await database.query<{ source: string; actor_type: string }>(
      `SELECT t.source, t.actor_type FROM collect.payment_state_transitions t
         JOIN collect.payments p ON p.id = t.payment_id WHERE p.public_id = $1`,
      [publicId],
    );
    expect(rows[0]).toMatchObject({ source: "expiry_sweep", actor_type: "system" });
  });

  it("uses the injected clock", async () => {
    // So a test does not have to wait, and so a backfill can sweep as of a past time.
    const publicId = await seedPayment({ expiresAt: "2026-08-18T12:00:00Z" });
    await runExpirySweep(database.collect, "sandbox", () => new Date("2026-08-18T11:00:00Z"));
    expect(await statusOf(publicId)).toBe("pending");
    await runExpirySweep(database.collect, "sandbox", () => new Date("2026-08-18T13:00:00Z"));
    expect(await statusOf(publicId)).toBe("expired");
  });
});

describe("the loop", () => {
  it("stops when told to, without running a pass first", async () => {
    /*
     * The first pass is scheduled rather than immediate, so a process that starts and
     * immediately shuts down does not leave a pass half-finished. `stop()` must therefore
     * be able to cancel before anything ran.
     */
    let passes = 0;
    const stop = startExpirySweep(database.collect, "sandbox", {
      intervalMs: 5,
      onResult: () => {
        passes += 1;
      },
    });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(passes).toBe(0);
  });

  it("keeps going after a failed pass", async () => {
    /*
     * A rejection escaping would silently end expiry for the lifetime of the process, and
     * nothing downstream would notice for hours. The sweep is idempotent, so retrying next
     * interval is the correct response to a transient error.
     */
    const broken = {
      withTenant: async () => {
        throw new Error("database unavailable");
      },
      withService: async () => {
        throw new Error("database unavailable");
      },
    } as unknown as Parameters<typeof startExpirySweep>[0];

    let errors = 0;
    const stop = startExpirySweep(broken, "sandbox", {
      intervalMs: 5,
      onError: () => {
        errors += 1;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();
    expect(errors).toBeGreaterThan(1);
  });

  it("does not overlap passes", async () => {
    /*
     * Chained `setTimeout` rather than `setInterval`. Two concurrent sweeps would contend
     * on the same rows and, worse, each would see the other's pre-transition state — so a
     * payment could be selected as due by both.
     */
    let running = 0;
    let overlapped = false;
    const slow = {
      withService: async (work: (scope: { tx: unknown }) => Promise<unknown>) => {
        running += 1;
        if (running > 1) overlapped = true;
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        void work;
        return [];
      },
      withTenant: async () => undefined,
    } as unknown as Parameters<typeof startExpirySweep>[0];

    const stop = startExpirySweep(slow, "sandbox", { intervalMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop();
    expect(overlapped).toBe(false);
  });
});
