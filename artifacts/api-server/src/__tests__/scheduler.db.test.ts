// The scheduler, executed against a real table.
//
// ## What this is defending
//
// Every background job used to be a bare `setInterval` in the API process, which made the schedule a
// property of process uptime. An hourly job with no boot run only fired if the server stayed up for an
// uninterrupted hour, so deploying more often than that meant it never ran — and nothing recorded that
// it hadn't. A customer's Tier 2 approval sat unapplied for a fortnight because the poll that existed to
// catch a missed webhook kept being reset by deploys.
//
// These tests are the properties that make that impossible: the schedule lives in the database, a
// restart cannot defer a due job or repeat a fresh one, and two instances cannot both run the same pass.
// The claim SQL is the load-bearing part, so it runs for real here rather than being described.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();
let failQueries = false;

vi.mock("../db", () => ({
  get pool() {
    return {
      query: (sql: string, params?: unknown[]) => {
        if (failQueries) throw new Error("connection refused");
        return client.query(sql, params as any[]);
      },
    };
  },
  db: {},
}));

const { CREATE_TABLE_SQL, INDEXES_SQL } = await import("../migrate_scheduled_jobs");
const { attemptJob, claimJob, finishJob, jobHealth } = await import("../cron-utils");

const HOUR = 60 * 60_000;

beforeAll(async () => {
  await client.exec(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await client.exec(sql);
});

beforeEach(async () => {
  failQueries = false;
  await client.exec(`DELETE FROM scheduled_job_runs`);
});

afterAll(async () => {
  await client.close();
});

const row = async (name = "job") => {
  const r: any = await client.query(`SELECT * FROM scheduled_job_runs WHERE job_name = $1`, [name]);
  return r.rows[0];
};

/** Pretend the last success was `ms` ago, as a restart-and-time-passes simulation. */
const ageLastSuccess = (name: string, ms: number) =>
  client.query(
    `UPDATE scheduled_job_runs SET last_success_at = now() - ($2::bigint * interval '1 millisecond')
      WHERE job_name = $1`,
    [name, String(ms)],
  );

describe("a restart cannot starve a job", () => {
  it("runs a job that has never run", async () => {
    let ran = 0;
    const ok = await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
      ran += 1;
    });
    expect(ok).toBe(true);
    expect(ran).toBe(1);
  });

  it("runs an overdue job on the very first attempt after boot", async () => {
    /*
     * The fix, stated as a test. Under the old scheduler this job would have waited a further hour
     * after every restart, and with deploys more frequent than that it would never have run at all.
     */
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => {});
    await ageLastSuccess("job", 2 * HOUR);

    let ran = 0;
    const ok = await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
      ran += 1;
    });
    expect(ok).toBe(true);
    expect(ran).toBe(1);
  });

  it("does NOT re-run a job that succeeded moments ago, however often the process restarts", async () => {
    // The other half: attempting on boot must not turn a crash loop into a burst of provider calls.
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => {});

    let ran = 0;
    for (let i = 0; i < 5; i += 1) {
      await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
        ran += 1;
      });
    }
    expect(ran).toBe(0);
  });

  it("measures the schedule from the last SUCCESS, not the last attempt", async () => {
    // An attempt that failed must not push the next run out by a full interval.
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
      throw new Error("provider down");
    });
    expect((await row()).last_outcome).toBe("FAILED");
    expect((await row()).last_success_at).toBeNull();

    let ran = 0;
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
      ran += 1;
    });
    expect(ran).toBe(1);
  });
});

describe("two instances cannot run the same job", () => {
  it("only one of two simultaneous claims wins", async () => {
    /*
     * The claim is a single conditional UPDATE precisely so this holds: Postgres serialises the row
     * write, and the loser finds the predicates no longer true.
     */
    const [a, b] = await Promise.all([
      claimJob("job", HOUR, HOUR),
      claimJob("job", HOUR, HOUR),
    ]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
  });

  it("refuses a job another instance is holding, and says why", async () => {
    await claimJob("job", HOUR, HOUR);
    const second = await claimJob("job", HOUR, HOUR);
    expect(second.claimed).toBe(false);
    expect(second.claimed === false && second.reason).toBe("HELD_ELSEWHERE");
  });

  it("recovers a lease left behind by a process that died mid-pass", async () => {
    // A plain "running" flag set by a process that then crashes is a job that never runs again. An
    // expiring lease heals itself.
    await claimJob("job", HOUR, 1_000);
    await client.query(
      `UPDATE scheduled_job_runs SET lease_until = now() - interval '1 second' WHERE job_name = 'job'`,
    );
    const again = await claimJob("job", HOUR, HOUR);
    expect(again.claimed).toBe(true);
  });

  it("does not let one process overlap itself when a pass outlives its interval", async () => {
    // `setInterval` fires on schedule whether or not the previous pass finished.
    let concurrent = 0;
    let maxConcurrent = 0;
    const slow = async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 40));
      concurrent -= 1;
    };
    await Promise.all([
      attemptJob({ name: "job", intervalMs: 10 }, slow),
      attemptJob({ name: "job", intervalMs: 10 }, slow),
      attemptJob({ name: "job", intervalMs: 10 }, slow),
    ]);
    expect(maxConcurrent).toBe(1);
  });
});

describe("a timeout keeps the lease", () => {
  it("records TIMEOUT and does not hand the job to anyone else", async () => {
    /*
     * The scheduler can stop WAITING for a pass; it cannot cancel it. Releasing the lease on timeout
     * would invite a second copy of a provider poll that is still in flight, duplicating billable calls
     * and any write they make.
     */
    const ok = await attemptJob({ name: "job", intervalMs: HOUR, timeoutMs: 20 }, async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(ok).toBe(false);

    const r = await row();
    expect(r.last_outcome).toBe("TIMEOUT");
    expect(r.running_since).not.toBeNull();
    expect(r.lease_until).not.toBeNull();

    const second = await claimJob("job", HOUR, HOUR);
    expect(second.claimed).toBe(false);
  });
});

describe("the database being unreachable is not a licence to run unlocked", () => {
  it("skips the attempt rather than running without a claim", async () => {
    failQueries = true;
    let ran = 0;
    const ok = await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
      ran += 1;
    });
    expect(ok).toBe(false);
    expect(ran).toBe(0);
  });

  it("reports why, so a silent stop is distinguishable from a quiet system", async () => {
    failQueries = true;
    const claim = await claimJob("job", HOUR, HOUR);
    expect(claim.claimed).toBe(false);
    expect(claim.claimed === false && claim.reason).toBe("UNAVAILABLE");
  });
});

describe("what actually happened is written down", () => {
  it("records duration, outcome and records affected", async () => {
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => ({ records: 7, note: "seven" }));
    const r = await row();
    expect(r.last_outcome).toBe("SUCCESS");
    expect(Number(r.last_records)).toBe(7);
    expect(Number(r.last_duration_ms)).toBeGreaterThanOrEqual(0);
    expect(Number(r.total_runs)).toBe(1);
    expect(Number(r.consecutive_failures)).toBe(0);
  });

  it("accepts a bare count as well as an object", async () => {
    await attemptJob({ name: "job", intervalMs: HOUR }, async () => 3);
    expect(Number((await row()).last_records)).toBe(3);
  });

  it("counts consecutive failures and clears them on a success", async () => {
    for (let i = 0; i < 3; i += 1) {
      await ageLastSuccess("job", 2 * HOUR).catch(() => {});
      await attemptJob({ name: "job", intervalMs: HOUR }, async () => {
        throw new Error("nope");
      });
    }
    expect(Number((await row()).consecutive_failures)).toBe(3);
    expect((await row()).last_error).toMatch(/nope/);

    await attemptJob({ name: "job", intervalMs: HOUR }, async () => {});
    expect(Number((await row()).consecutive_failures)).toBe(0);
    expect((await row()).last_error).toBeNull();
  });

  it("answers 'when did this last actually run' without reading logs", async () => {
    // The question that had no answer before: a log line only proves a process said something once.
    await attemptJob({ name: "compliance-sweep", intervalMs: HOUR }, async () => 12);
    await ageLastSuccess("compliance-sweep", 3 * HOUR);

    const health = await jobHealth();
    const sweep = health.find((h) => h.jobName === "compliance-sweep")!;
    expect(sweep.lastSuccessAt).not.toBeNull();
    expect(sweep.lastRecords).toBe(12);
    expect(sweep.overdueMs).toBeGreaterThan(HOUR);
  });

  it("shows a never-run job as maximally overdue rather than as fine", async () => {
    await claimJob("never", HOUR, HOUR);
    const health = await jobHealth();
    expect(health.find((h) => h.jobName === "never")!.overdueMs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("names the instance holding a job, so a stuck lease can be traced", async () => {
    await claimJob("job", HOUR, HOUR);
    const health = await jobHealth();
    expect(health.find((h) => h.jobName === "job")!.lockedBy).toMatch(/:\d+:/);
  });
});

describe("finishJob on its own", () => {
  it("leaves the lease alone for a timeout but releases it for a failure", async () => {
    await claimJob("job", HOUR, HOUR);
    await finishJob("job", { outcome: "TIMEOUT", durationMs: 1 });
    expect((await row()).running_since).not.toBeNull();

    await finishJob("job", { outcome: "FAILED", durationMs: 1, error: "x" });
    expect((await row()).running_since).toBeNull();
  });
});
