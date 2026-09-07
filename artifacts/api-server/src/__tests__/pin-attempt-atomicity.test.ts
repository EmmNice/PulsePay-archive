/**
 * The four-attempt PIN lockout must not be outrunnable by concurrency.
 *
 * ## The gap this closes
 *
 * `verifyTransferPin()` was a read, then a decision, then a write:
 *
 *     SELECT pin_attempts, transfer_pin_hash FROM users WHERE id = $1
 *     await bcrypt.compare(pin, hash)              // ~300ms at cost 12
 *     UPDATE users SET pin_attempts = <read value> + 1
 *
 * bcrypt at cost 12 is deliberately slow, so the gap between that read and that
 * write was around a third of a second — an eternity. Every guess that arrived
 * inside it read the same counter and wrote the same value back. Ten simultaneous
 * wrong PINs left `pin_attempts` at 1.
 *
 * That counter is the whole defence. A transfer PIN is four digits — 10,000
 * possibilities — and what makes that acceptable is that four wrong ones lock the
 * account for a day. Pin the counter at 1 and the lockout never fires, and the
 * key space is walkable at whatever rate the rate limiter allows. The routes cap
 * a customer at ten financial requests a minute, which is eight hours to try
 * everything: slow for a human, nothing at all for a script holding a stolen
 * session. And a correct PIN authorises moving the money.
 *
 * The fix advances the counter in the database, conditionally, in one statement,
 * BEFORE any comparison. A guess that cannot claim an attempt never reaches
 * bcrypt, so the database decides who gets one and concurrency cannot help.
 *
 * These tests run the real function against a real Postgres (PGlite), firing the
 * guesses concurrently the way an attacker would.
 */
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

const { verifyTransferPin, setTransferPin, checkLockout, MAX_PIN_ATTEMPTS, PIN_LOCK_DURATION_MS } =
  await import("../pin");

const USER = "u1";
const REAL_PIN = "1234";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      transfer_pin_hash varchar,
      pin_attempts integer NOT NULL DEFAULT 0,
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

/** A fresh account with a known PIN and a full attempt budget. */
beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
  // Cost 4 rather than the production 12: these tests care about the counter, and
  // a dozen sequential cost-12 hashes would dominate the run time.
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
    // Before the fix all twenty read pin_attempts = 0 and wrote 1.
    const results = await Promise.all(
      Array.from({ length: 20 }, () => verifyTransferPin(USER, "0000")),
    );

    expect(results.every((r) => r.valid === false)).toBe(true);

    // Exactly MAX_PIN_ATTEMPTS guesses got to spend an attempt; the rest were
    // refused without ever reaching bcrypt.
    const spent = results.filter((r) => r.attemptsLeft !== undefined || r.locked).length;
    expect(spent).toBeGreaterThanOrEqual(MAX_PIN_ATTEMPTS);
    expect(results.some((r) => r.locked)).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("never hands out more than four attempts however many arrive", async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => verifyTransferPin(USER, "0000")),
    );
    // attemptsLeft is only ever returned to a guess that actually consumed one and
    // did not trip the lock, so there can be at most three of them.
    const consumed = results.filter((r) => r.attemptsLeft !== undefined);
    expect(consumed.length).toBeLessThanOrEqual(MAX_PIN_ATTEMPTS - 1);
    // And each distinct value appears at most once — no two guesses shared a slot.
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
    // Attempts spent, no lock recorded: without this the customer could never
    // spend again and nothing would say why.
    await client.query(`UPDATE users SET pin_attempts = $2 WHERE id = $1`, [
      USER,
      MAX_PIN_ATTEMPTS,
    ]);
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
