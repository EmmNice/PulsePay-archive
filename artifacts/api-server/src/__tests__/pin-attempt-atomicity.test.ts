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
    CREATE TABLE users (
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

/** The recorded time of the last wrong PIN — what makes the budget a rolling window. */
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
    /*
     * Attempts spent, no lock recorded: without this the customer could never spend again and nothing
     * would say why.
     *
     * The fixture now also sets `pin_last_failed_at`, because that is what the real state looks like.
     * The single claim statement writes the counter and the timestamp TOGETHER, so a process that dies
     * after claiming the last attempt leaves both behind — attempts at the ceiling AND a failure time
     * from moments ago. Setting only the counter described a state the code cannot produce, and it
     * mattered once the lock became conditional on the failure being recent: an aged-out budget must
     * NOT be completed into a lock, which is the reported bug and is covered separately below.
     */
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

// ════════════════════════════════════════════════════════════════════════════
// THE ROLLING WINDOW — the reported bug
// ════════════════════════════════════════════════════════════════════════════

/**
 * A customer was locked out of money-out without getting a single TRANSFER PIN wrong.
 *
 * They were right, and the mechanism was that the budget of four had no expiry. `pin_attempts` was
 * cleared only by a correct PIN, by the lock being written, or by a PIN reset — so wrong attempts
 * accumulated for the life of the account. And the budget is shared by about fifteen endpoints,
 * several of which move no money: opening the Cards tab fires `POST /api/pin/verify`, and setting a
 * CARD PIN is authorised with the TRANSACTION PIN.
 *
 * Their own timeline was: set a card PIN at 11:56, mistype the confirming transaction PIN, be told at
 * 11:58 that money-out is paused. Add a stale mistype or two from previous days and four is reached
 * without the customer ever associating an attempt with moving money.
 */
describe("the four attempts are a rolling 24-hour budget, not a lifetime total", () => {
  /** Backdate the recorded failure time, which is how a "yesterday" attempt is simulated. */
  const ageLastFailure = async (ms: number) =>
    client.query(
      `UPDATE users SET pin_last_failed_at = now() - (interval '1 millisecond' * $2) WHERE id = $1`,
      [USER, ms],
    );

  it("does not carry a stale miss into today's budget", async () => {
    /*
     * THE REGRESSION TEST. Three wrong attempts, aged past the window, then a fourth: under the old
     * rule that fourth was the lockout. It must now be treated as the first of a fresh budget.
     */
    for (let i = 0; i < 3; i++) await verifyTransferPin(USER, "0000");
    expect(await attempts()).toBe(3);

    await ageLastFailure(PIN_ATTEMPT_WINDOW_MS + 60_000);

    const r = await verifyTransferPin(USER, "0000");
    expect(r.locked).toBe(false);
    expect(r.attemptsLeft).toBe(MAX_PIN_ATTEMPTS - 1);
    // Restarted at 1 rather than continuing to 4.
    expect(await attempts()).toBe(1);
    expect(await checkLockout(USER)).toMatchObject({ locked: false });
  });

  it("lets a customer back in whose budget was spent but has since aged out", async () => {
    /*
     * The exact state the reported lockout left behind: attempts at the ceiling, no lock recorded,
     * and the last failure long ago. Under the old rule `explainRefusal` completed the lock on the
     * NEXT request — so a lock arrived with no failed attempt anywhere near it, which is the most
     * confusing shape this bug had.
     */
    await client.query(`UPDATE users SET pin_attempts = $2 WHERE id = $1`, [USER, MAX_PIN_ATTEMPTS]);
    await ageLastFailure(PIN_ATTEMPT_WINDOW_MS + 60_000);

    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: false });
  });

  it("still locks on the fourth wrong PIN INSIDE the window", async () => {
    /*
     * The security half, and the reason the window is 24 hours rather than something friendlier. The
     * lockout is the only thing making a 4-digit PIN safe, so the window must not become a way to
     * keep guessing.
     */
    for (let i = 0; i < MAX_PIN_ATTEMPTS - 1; i++) {
      const r = await verifyTransferPin(USER, "0000");
      expect(r.locked).toBe(false);
    }
    expect((await verifyTransferPin(USER, "0000")).locked).toBe(true);
    expect(await checkLockout(USER)).toMatchObject({ locked: true });
  });

  it("concedes nothing: the window is no shorter than the lock it replaces", () => {
    /*
     * Stated as an assertion because it is the whole safety argument, and a future "let us be kinder"
     * edit would break it silently.
     *
     * `lockAccount` already resets `pin_attempts` to 0 and sets a 24-hour lock, so an attacker who
     * spends all four ALREADY receives a fresh budget of four every 24 hours. A window equal to the
     * lock therefore grants exactly the rate they had.
     *
     * A SHORTER window would be a real regression, and it would look like a kindness: an attacker who
     * stops at three never trips the lock, so a 30-minute window would hand them three guesses per
     * half hour — 144 a day against four — cutting the walk through a 4-digit space from years to
     * weeks.
     */
    expect(PIN_ATTEMPT_WINDOW_MS).toBeGreaterThanOrEqual(PIN_LOCK_DURATION_MS);
  });

  it("clears the failure timestamp on a correct PIN, so no stale time survives a success", async () => {
    await verifyTransferPin(USER, "0000");
    expect(await lastFailedAt()).not.toBeNull();

    expect((await verifyTransferPin(USER, REAL_PIN)).valid).toBe(true);
    expect(await attempts()).toBe(0);
    // A zero counter beside a recent failure time is a state nothing should have to interpret.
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
