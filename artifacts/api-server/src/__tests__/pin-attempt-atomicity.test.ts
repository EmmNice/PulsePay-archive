import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import bcrypt from "bcryptjs";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  verifyTransferPin,
  setTransferPin,
  checkLockout,
  MAX_PIN_ATTEMPTS,
  PIN_LOCK_DURATION_MS,
  PIN_ATTEMPT_WINDOW_MS,
} =
  await import("../pin");

const USER = "u1";
const REAL_PIN = "1234";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (security_restriction text, duress_pin_hash text, 
      id text PRIMARY KEY,
      transfer_pin_hash varchar,
      pin_attempts integer NOT NULL DEFAULT 0,
      -- When the last WRONG PIN was entered. What turns the four attempts into a rolling 24-hour
      -- budget instead of a lifetime total. See PIN_ATTEMPT_WINDOW_MS.
      pin_last_failed_at timestamp,
      account_locked_until timestamp,
      is_manually_locked boolean NOT NULL DEFAULT false,
      -- Post No Debit. Mirrors migrate_pnd.ts. Present because assertSpendWithinLimits and
      -- enforceKycLimits both name this column in their in-transaction read, so its absence
      -- fails the query rather than the limit check — an error nowhere near the code under test.
      pnd_restricted_at timestamp,
      forces_pin_reset boolean NOT NULL DEFAULT false,
      postal_code                   varchar
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
  const hash = await bcrypt.hash(REAL_PIN, 4);
  await client.query(`INSERT INTO users (id, transfer_pin_hash) VALUES ($1, $2)`, [USER, hash]);
});

const attempts = async (): Promise<number> => {
  const r = await client.query<{ pin_attempts: number }>(
    `SELECT pin_attempts FROM users WHERE id = $1`,
    [USER],
  );
  return Number(r.rows[0].pin_attempts);
};

const lastFailedAt = async (): Promise<Date | null> => {
  const r = await client.query<{ pin_last_failed_at: string | null }>(
    `SELECT pin_last_failed_at FROM users WHERE id = $1`,
    [USER],
  );
  const raw = r.rows[0]?.pin_last_failed_at ?? null;
  return raw ? new Date(raw) : null;
};

describe("wrong PINs, one at a time", () => {
  it("locks the account on the fourth wrong PIN and not before", async () => {
    for (let i = 1; i < MAX_PIN_ATTEMPTS; i++) {
      const r = await verifyTransferPin(USER, "0000");
      expect(r.valid, `attempt ${i}`).toBe(false);
      expect(r.locked, `attempt ${i}`).toBe(false);
      expect(r.attemptsLeft, `attempt ${i}`).toBe(MAX_PIN_ATTEMPTS - i);
    }

    const last = await verifyTransferPin(USER, "0000");
    expect(last.locked).toBe(true);
    expect(last.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + PIN_LOCK_DURATION_MS - 5_000);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("refuses even the correct PIN once the account is locked", async () => {
    for (let i = 0; i < MAX_PIN_ATTEMPTS; i++) await verifyTransferPin(USER, "0000");
    const r = await verifyTransferPin(USER, REAL_PIN);
    expect(r.valid).toBe(false);
    expect(r.locked).toBe(true);
  });

  it("forgives the earlier misses once the right PIN arrives", async () => {
    await verifyTransferPin(USER, "0000");
    await verifyTransferPin(USER, "0000");
    expect(await attempts()).toBe(2);

    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
    expect(await attempts()).toBe(0);
  });
});

describe("wrong PINs, all at once — the attack", () => {
  it("counts every concurrent guess, so the budget cannot be held at 1", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => verifyTransferPin(USER, "0000")),
    );

    expect(results.every((r) => r.valid === false)).toBe(true);

    const spent = results.filter((r) => r.attemptsLeft !== undefined || r.locked).length;
    expect(spent).toBeGreaterThanOrEqual(MAX_PIN_ATTEMPTS);
    expect(results.some((r) => r.locked)).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("never hands out more than four attempts however many arrive", async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => verifyTransferPin(USER, "0000")),
    );
    const consumed = results.filter((r) => r.attemptsLeft !== undefined);
    expect(consumed.length).toBeLessThanOrEqual(MAX_PIN_ATTEMPTS - 1);
    const values = consumed.map((r) => r.attemptsLeft);
    expect(new Set(values).size).toBe(values.length);
  });

  it("still lets a correct PIN through when it races wrong ones", async () => {
    const results = await Promise.all([
      verifyTransferPin(USER, REAL_PIN),
      verifyTransferPin(USER, "0000"),
      verifyTransferPin(USER, "0001"),
    ]);
    expect(results.filter((r) => r.valid).length).toBe(1);
  });
});

describe("the states that are not a wrong PIN", () => {
  it("reports an account with no PIN rather than spending an attempt", async () => {
    await client.query(`UPDATE users SET transfer_pin_hash = NULL WHERE id = $1`, [USER]);
    const r = await verifyTransferPin(USER, "0000");
    expect(r).toMatchObject({ valid: false, locked: false, noPinSet: true });
    expect(await attempts()).toBe(0);
  });

  it("reports an unknown account without throwing", async () => {
    expect(await verifyTransferPin("nobody", "0000")).toMatchObject({
      valid: false,
      locked: false,
    });
  });

  it("refuses a manually locked account without touching the counter", async () => {
    await client.query(`UPDATE users SET is_manually_locked = true WHERE id = $1`, [USER]);
    const r = await verifyTransferPin(USER, REAL_PIN);
    expect(r.locked).toBe(true);
    expect(await attempts()).toBe(0);
  });

  it("lets the customer back in once a time lock lapses", async () => {
    await client.query(
      `UPDATE users SET account_locked_until = now() - interval '1 minute' WHERE id = $1`,
      [USER],
    );
    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
  });

  it("finishes a lock that a crashed process left half-written", async () => {
    await client.query(
      `UPDATE users SET pin_attempts = $2, pin_last_failed_at = now() WHERE id = $1`,
      [USER, MAX_PIN_ATTEMPTS],
    );
    const r = await verifyTransferPin(USER, REAL_PIN);
    expect(r.locked).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("clears the lock and the counter when a new PIN is set", async () => {
    for (let i = 0; i < MAX_PIN_ATTEMPTS; i++) await verifyTransferPin(USER, "0000");
    expect(await checkLockout(USER)).toMatchObject({ locked: true });

    await setTransferPin(USER, "4321");
    expect(await checkLockout(USER)).toMatchObject({ locked: false });
    expect((await verifyTransferPin(USER, "4321")).valid).toBe(true);
  });
});

describe("the four attempts are a rolling 24-hour budget, not a lifetime total", () => {
  const ageLastFailure = async (ms: number) =>
    client.query(
      `UPDATE users SET pin_last_failed_at = now() - (interval '1 millisecond' * $2) WHERE id = $1`,
      [USER, ms],
    );

  it("does not carry a stale miss into today's budget", async () => {
    for (let i = 0; i < 3; i++) await verifyTransferPin(USER, "0000");
    expect(await attempts()).toBe(3);

    await ageLastFailure(PIN_ATTEMPT_WINDOW_MS + 60_000);

    const r = await verifyTransferPin(USER, "0000");
    expect(r.locked).toBe(false);
    expect(r.attemptsLeft).toBe(MAX_PIN_ATTEMPTS - 1);
    expect(await attempts()).toBe(1);
    expect(await checkLockout(USER)).toMatchObject({ locked: false });
  });

  it("lets a customer back in whose budget was spent but has since aged out", async () => {
    await client.query(`UPDATE users SET pin_attempts = $2 WHERE id = $1`, [USER, MAX_PIN_ATTEMPTS]);
    await ageLastFailure(PIN_ATTEMPT_WINDOW_MS + 60_000);

    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: false });
  });

  it("still locks on the fourth wrong PIN INSIDE the window", async () => {
    for (let i = 0; i < MAX_PIN_ATTEMPTS - 1; i++) {
      const r = await verifyTransferPin(USER, "0000");
      expect(r.locked).toBe(false);
    }
    expect((await verifyTransferPin(USER, "0000")).locked).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("concedes nothing: the window is no shorter than the lock it replaces", () => {
    expect(PIN_ATTEMPT_WINDOW_MS).toBeGreaterThanOrEqual(PIN_LOCK_DURATION_MS);
  });

  it("clears the failure timestamp on a correct PIN, so no stale time survives a success", async () => {
    await verifyTransferPin(USER, "0000");
    expect(await lastFailedAt()).not.toBeNull();

    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
    expect(await attempts()).toBe(0);
    expect(await lastFailedAt()).toBeNull();
  });

  it("records the failure time on every wrong attempt, or the window cannot work", async () => {
    const before = Date.now();
    await verifyTransferPin(USER, "0000");
    const at = await lastFailedAt();
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBeGreaterThanOrEqual(before - 5_000);
  });
});
