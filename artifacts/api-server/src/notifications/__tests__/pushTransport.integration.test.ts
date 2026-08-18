import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The push transport against a real PostgreSQL server.
 *
 * ## Why this is gated
 *
 * Every other suite in this package runs without a database. This one cannot: the
 * behaviour worth proving here IS database behaviour — a UNIQUE constraint that
 * reassigns rather than duplicates, an ON CONFLICT that suppresses a duplicate without a
 * prior SELECT, a migration that can run twice, and a receipt that actually flips
 * `disabled_at`. Asserting the SQL as text, which `migrate_push_devices.test.ts` does,
 * shows none of that.
 *
 * It runs only when `PUSH_INTEGRATION_DB=1` and `DATABASE_URL` point at a throwaway
 * database. `scripts/run-push-integration.sh` starts one, runs this, and stops it.
 *
 * Imports are dynamic and inside `beforeAll`, because `../db` builds a connection pool at
 * import time and throws without `DATABASE_URL`. A static import would break the normal
 * suite for everyone.
 *
 * ## Why every test calls reset() itself
 *
 * The first version truncated in an outer `beforeEach` while nested `beforeEach` hooks
 * inserted the device each test needed. Setup then depended on hook nesting order, and
 * the suite failed in different combinations on different runs. Flaky failures that look
 * like product bugs are worse than no tests, so setup is explicit and first-line.
 */

const ENABLED = process.env.PUSH_INTEGRATION_DB === "1";

const USER_A = "user-a-0000-0000-0000-000000000001";
const USER_B = "user-b-0000-0000-0000-000000000002";
const TOKEN = "ExponentPushToken[shared-handset-token]";
const TOKEN_2 = "ExponentPushToken[second-device]";

/* eslint-disable @typescript-eslint/no-explicit-any */
let db: any;
let sql: any;
let storage: any;
let notifyUser: any;
let drainOutbox: any;
let pollReceipts: any;
let runPushDevicesMigration: any;

/** Stub Expo. Handlers are swapped per test. */
let expo: http.Server;
let sendHandler: (body: any) => { status: number; body: unknown };
let receiptHandler: (body: any) => { status: number; body: unknown };
let sendCalls: any[] = [];
let ticketSeq = 0;

async function startExpoStub(): Promise<void> {
  expo = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const isSend = (req.url ?? "").includes("send");
      if (isSend) sendCalls.push(body);
      const out = isSend ? sendHandler(body) : receiptHandler(body);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => expo.listen(0, r));
  const { port } = expo.address() as AddressInfo;
  process.env.EXPO_PUSH_SEND_URL = `http://127.0.0.1:${port}/send`;
  process.env.EXPO_PUSH_RECEIPTS_URL = `http://127.0.0.1:${port}/receipts`;
}

/** Every message accepted. */
function acceptAll(): void {
  sendHandler = (body) => ({
    status: 200,
    body: {
      // A monotonic id: Date.now() collides within a millisecond and ticket_id is the
      // primary key of push_receipts, so colliding ids silently lost receipt rows.
      data: (body as any[]).map(() => ({ status: "ok", id: `tk-${(ticketSeq += 1)}` })),
    },
  });
}

/** Every message rejected with one Expo error code. */
function rejectAllWith(code: string, message = code): void {
  sendHandler = (body) => ({
    status: 200,
    body: {
      data: (body as any[]).map(() => ({
        status: "error",
        message,
        details: { error: code },
      })),
    },
  });
}

describe.runIf(ENABLED)("Expo push transport against real PostgreSQL", () => {
  beforeAll(async () => {
    await startExpoStub();

    ({ db } = await import("../../db.js"));
    ({ sql } = await import("drizzle-orm"));
    ({ storage } = await import("../../storage.js"));
    ({ notifyUser } = await import("../notifyUser.js"));
    ({ drainOutbox, pollReceipts } = await import("../worker.js"));
    ({ runPushDevicesMigration } = await import("../../migrate_push_devices.js"));

    // The two tables the push tables reference or write to. Only the columns that matter
    // here — this is the minimum the foreign keys need, not a schema fixture.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS users (
        id varchar PRIMARY KEY,
        email varchar
      );
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS notifications (
        id serial PRIMARY KEY,
        user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title text NOT NULL,
        body text NOT NULL,
        type text NOT NULL DEFAULT 'info',
        is_read boolean NOT NULL DEFAULT false,
        created_at timestamp NOT NULL DEFAULT now()
      );
    `);

    /*
     * A legacy table, so the DROP in the migration has something to remove. In a real
     * environment it may or may not exist — nothing ever created it in a migration —
     * which is exactly why that statement is IF EXISTS.
     */
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id serial PRIMARY KEY,
        user_id varchar NOT NULL,
        endpoint text NOT NULL,
        p256dh text NOT NULL,
        auth text NOT NULL
      );
    `);

    await db.execute(sql`
      INSERT INTO users (id, email) VALUES
        (${USER_A}, 'a@example.com'),
        (${USER_B}, 'b@example.com')
      ON CONFLICT (id) DO NOTHING;
    `);

    // The real migration, run once here because everything below needs its tables. The
    // migration tests then assert the resulting state and re-run it to show it repeats.
    await runPushDevicesMigration();
  }, 60_000);

  afterAll(async () => {
    if (expo?.listening) await new Promise<void>((r) => expo.close(() => r()));
  });

  // ── 1. The migration ────────────────────────────────────────────────────────

  describe("check 1 — the migration", () => {
    it("created the tables and dropped the legacy one", async () => {
      for (const table of ["push_devices", "push_outbox", "push_receipts"]) {
        const r: any = await db.execute(sql`SELECT to_regclass(${table}) AS reg`);
        expect((r.rows ?? r)[0].reg, table).not.toBeNull();
      }

      const legacy: any = await db.execute(
        sql`SELECT to_regclass('push_subscriptions') AS reg`,
      );
      expect((legacy.rows ?? legacy)[0].reg, "push_subscriptions should be gone").toBeNull();
    });

    it("is idempotent — running it again twice changes nothing and does not throw", async () => {
      await expect(runPushDevicesMigration()).resolves.not.toThrow();
      await expect(runPushDevicesMigration()).resolves.not.toThrow();

      // Still present and still usable afterwards.
      await reset();
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "ios" });
      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(1);
    });

    it("created both constraints the application depends on", async () => {
      const r: any = await db.execute(sql`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('push_devices','push_outbox')
      `);
      const rows = (r.rows ?? r) as { indexname: string; indexdef: string }[];

      const tokenIdx = rows.find((x) => x.indexname === "idx_push_devices_token");
      expect(tokenIdx, "idx_push_devices_token missing").toBeDefined();
      expect(tokenIdx!.indexdef).toContain("UNIQUE");
      // On the token ALONE. See the shared-handset test for why that matters.
      expect(tokenIdx!.indexdef).toMatch(/\(token\)/);

      const dedupeIdx = rows.find((x) => x.indexname === "idx_push_outbox_dedupe");
      expect(dedupeIdx, "idx_push_outbox_dedupe missing").toBeDefined();
      expect(dedupeIdx!.indexdef).toContain("UNIQUE");
    });
  });

  // ── 4. Shared handset — the data-leak check ─────────────────────────────────

  describe("check 4 — shared handset", () => {
    /*
     * The check the handoff says not to skip. Expo issues ONE token per app install, so
     * signing A out and B in on the same phone presents the same token again. Were the
     * unique constraint on (user_id, token), A's row would survive and B's handset would
     * be delivered A's transaction alerts.
     */
    it("moves the token to whoever signed in last, leaving exactly one row", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });

      let rows = await tokenRows(TOKEN);
      expect(rows).toHaveLength(1);
      expect(rows[0].user_id).toBe(USER_A);

      // Same device, new customer.
      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "android" });

      rows = await tokenRows(TOKEN);
      expect(rows, "a second row means B's phone would get A's alerts").toHaveLength(1);
      expect(rows[0].user_id).toBe(USER_B);
    });

    it("delivers to B and not to A after the handover", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });
      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "android" });

      // A has no reachable device at all now.
      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(0);
      expect(await storage.getLivePushTokens(USER_B)).toHaveLength(1);

      await notifyUser({
        userId: USER_A,
        title: "A's money",
        body: "should reach nobody",
        dedupeKey: "leak-check-a",
        channelId: "transactions",
      });
      await drainNow();

      // Nothing was sent for A, so the shared handset saw none of it.
      expect(sendCalls.flat()).toHaveLength(0);
    });

    it("removes the row on sign-out", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "ios" });
      await storage.deletePushDevice(USER_B, TOKEN);
      expect(await tokenRows(TOKEN)).toHaveLength(0);
    });

    it("will not let one account unregister another's device", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "ios" });
      await storage.deletePushDevice(USER_A, TOKEN);
      // Scoped by user id, so A's attempt is a no-op.
      expect(await tokenRows(TOKEN)).toHaveLength(1);
    });
  });

  // ── 5 & 6. Delivery and duplicate suppression ───────────────────────────────

  describe("checks 5 and 6 — delivery, and no duplicates", () => {
    it("delivers a queued notification and records a ticket", async () => {
      await resetWithDevice(USER_A);

      await notifyUser({
        userId: USER_A,
        title: "Card Spend 💳",
        body: "$4.20 deducted from your USD card.",
        type: "alert",
        channelId: "transactions",
        data: { url: "/cards" },
        dedupeKey: "card-spend:evt-1",
      });

      const stats = await drainNow();
      expect(stats.sent).toBe(1);

      const row = await outboxRow("card-spend:evt-1");
      expect(row.status).toBe("sent");

      // A ticket is stored so its receipt can be collected later.
      expect(await allRows("push_receipts")).toHaveLength(1);

      // The message carried the routing payload and the channel.
      const sent = sendCalls.flat();
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(TOKEN);
      expect(sent[0].channelId).toBe("transactions");
      expect(sent[0].data).toEqual({ url: "/cards" });
      // transactions is not `general`, so it should wake the device.
      expect(sent[0].priority).toBe("high");
    });

    it("writes the in-app row as well as the push, with the same wording", async () => {
      await resetWithDevice(USER_A);

      await notifyUser({
        userId: USER_A,
        title: "Card Spend 💳",
        body: "one wording for both surfaces",
        dedupeKey: "card-spend:evt-2",
      });

      const inApp = await allRows("notifications");
      expect(inApp).toHaveLength(1);
      expect(inApp[0].body).toBe("one wording for both surfaces");

      await drainNow();
      expect(sendCalls.flat()[0].body).toBe("one wording for both surfaces");
    });

    it("suppresses a replayed event — the same dedupe key enqueues once", async () => {
      await resetWithDevice(USER_A);

      const input = {
        userId: USER_A,
        title: "Card Spend 💳",
        body: "$4.20 deducted",
        dedupeKey: "card-spend:replayed-event",
        channelId: "transactions" as const,
      };

      const first = await notifyUser(input);
      const second = await notifyUser(input);

      expect(first.queued).toBe(true);
      expect(second.queued).toBe(false);
      expect(second.duplicate).toBe(true);

      expect(await allRows("push_outbox")).toHaveLength(1);

      await drainNow();
      expect(sendCalls.flat()).toHaveLength(1);
    });

    it("fans out to every device the customer has, which is not duplication", async () => {
      await resetWithDevice(USER_A);
      await storage.savePushDevice({ userId: USER_A, token: TOKEN_2, platform: "ios" });

      await notifyUser({
        userId: USER_A,
        title: "Card Spend 💳",
        body: "two handsets, one event",
        dedupeKey: "card-spend:two-devices",
      });
      await drainNow();

      // One row, two messages, two tickets.
      expect(await allRows("push_outbox")).toHaveLength(1);
      expect(sendCalls.flat()).toHaveLength(2);
      expect(await allRows("push_receipts")).toHaveLength(2);
    });

    it("completes a row for a customer with no device rather than retrying it", async () => {
      await reset();

      await notifyUser({
        userId: USER_A,
        title: "nobody home",
        body: "no device",
        dedupeKey: "no-device",
      });
      const stats = await drainNow();

      expect(stats.skippedNoDevice).toBe(1);
      const row = await outboxRow("no-device");
      expect(row.status).toBe("sent");
      expect(row.attempts).toBe(0);
      expect(sendCalls.flat()).toHaveLength(0);
    });
  });

  // ── 7. Uninstall → DeviceNotRegistered ─────────────────────────────────────

  describe("check 7 — uninstall, then send", () => {
    /*
     * The path the old Web Push cleanup never executed. It called
     * deletePushSubscription("") with an empty user id against a query filtering
     * WHERE user_id = '', so nothing was ever removed and the table only grew.
     *
     * The TIMING is the point: the send reports success, and the device only turns out
     * to be gone when the receipt is collected. Cleanup driven off send responses would
     * never see it.
     */
    it("disables the token from the RECEIPT, not the send", async () => {
      await resetWithDevice(USER_A);

      await notifyUser({
        userId: USER_A,
        title: "to an uninstalled app",
        body: "accepted, then fails",
        dedupeKey: "uninstalled-1",
      });

      // The send succeeds — exactly what Expo does for an uninstalled app.
      const stats = await drainNow();
      expect(stats.sent).toBe(1);
      expect(await allRows("push_receipts")).toHaveLength(1);
      expect((await tokenRows(TOKEN))[0].disabled_at, "nothing disabled yet").toBeNull();

      // Expo asks for 15 minutes before a receipt is queried; age the row rather than
      // waiting, since the wait is the only thing being skipped.
      await db.execute(
        sql`UPDATE push_receipts SET created_at = now() - interval '20 minutes'`,
      );

      receiptHandler = (body) => ({
        status: 200,
        body: {
          data: Object.fromEntries(
            (body.ids as string[]).map((id) => [
              id,
              {
                status: "error",
                message: "not registered",
                details: { error: "DeviceNotRegistered" },
              },
            ]),
          ),
        },
      });

      const receiptStats = await pollReceipts();
      expect(receiptStats.disabled).toBe(1);

      const device = (await tokenRows(TOKEN))[0];
      expect(device.disabled_at).not.toBeNull();
      expect(device.disabled_reason).toBe("DeviceNotRegistered");

      // The ticket is settled, so it is not queried forever.
      expect(await allRows("push_receipts")).toHaveLength(0);
    });

    it("excludes a disabled device from the next send", async () => {
      await resetWithDevice(USER_A);
      await storage.disablePushDevice(TOKEN, "DeviceNotRegistered");

      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(0);

      await notifyUser({
        userId: USER_A,
        title: "after uninstall",
        body: "nothing to send to",
        dedupeKey: "after-disable",
      });
      const stats = await drainNow();

      expect(sendCalls.flat()).toHaveLength(0);
      expect(stats.skippedNoDevice).toBe(1);
    });

    it("brings a reinstalled device back when it registers again", async () => {
      await resetWithDevice(USER_A);
      await storage.disablePushDevice(TOKEN, "DeviceNotRegistered");
      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(0);

      // Re-registration is the evidence that it is reachable again.
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });

      const device = (await tokenRows(TOKEN))[0];
      expect(device.disabled_at).toBeNull();
      expect(device.disabled_reason).toBeNull();
      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(1);
    });

    it("does not disable anything when OUR credentials are the problem", async () => {
      /*
       * MismatchSenderId and InvalidCredentials arrive per message exactly like
       * DeviceNotRegistered. Treating them the same way would empty the device table on
       * the first send after a bad deploy — and a token can only be reissued by the
       * client, so every customer would have to reopen the app.
       */
      await resetWithDevice(USER_A);
      rejectAllWith("MismatchSenderId", "sender id mismatch");

      await notifyUser({
        userId: USER_A,
        title: "config fault",
        body: "our problem, not theirs",
        dedupeKey: "config-fault-1",
      });
      await drainNow();

      const device = (await tokenRows(TOKEN))[0];
      expect(device.disabled_at, "a config fault must not disable a token").toBeNull();

      // And the row is retried rather than written off, so it survives the fix.
      const row = await outboxRow("config-fault-1");
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(1);
      expect(row.last_error).toContain("MismatchSenderId");
    });
  });

  // ── Retry and abandonment ──────────────────────────────────────────────────

  describe("retry and abandonment", () => {
    it("backs off on the approved schedule, then abandons and keeps the failure", async () => {
      await resetWithDevice(USER_A);
      rejectAllWith("MessageRateExceeded", "slow down");

      await notifyUser({
        userId: USER_A,
        title: "retry me",
        body: "transient",
        dedupeKey: "retry-schedule",
      });

      // One initial send plus five retries on the approved schedule, then abandoned.
      const expectedMinutes = [1, 5, 25, 120, 600];

      for (let attempt = 1; attempt <= 6; attempt += 1) {
        // Make the row due again; the scheduled delay itself is asserted below.
        await db.execute(
          sql`UPDATE push_outbox SET next_attempt_at = now() - interval '1 second' WHERE status = 'pending'`,
        );
        await drainNow();

        const row = await outboxRow("retry-schedule");
        expect(row.attempts, `attempt ${attempt}`).toBe(attempt);

        if (attempt <= 5) {
          expect(row.status, `attempt ${attempt}`).toBe("pending");
          const delayMin =
            (new Date(row.next_attempt_at).getTime() - Date.now()) / 60_000;
          expect(
            Math.abs(delayMin - expectedMinutes[attempt - 1]),
            `attempt ${attempt} scheduled ${delayMin.toFixed(1)}min, expected ~${expectedMinutes[attempt - 1]}min`,
          ).toBeLessThan(1.5);
        }
      }

      const final = await outboxRow("retry-schedule");
      expect(final.status).toBe("abandoned");
      expect(final.attempts).toBe(6);
      // The final failure is kept — "why did this customer never hear" is asked later.
      expect(final.last_error).toContain("abandoned after 6 attempts");
      expect(final.last_error).toContain("MessageRateExceeded");
    });

    it("waits a full minute before the first retry", async () => {
      // The step that was unreachable until an integration test drove the real path:
      // the delay was indexed by the failure count rather than count-minus-one, so the
      // first retry waited five minutes and the last step never ran.
      await resetWithDevice(USER_A);
      rejectAllWith("MessageRateExceeded");

      await notifyUser({
        userId: USER_A,
        title: "first retry",
        body: "one minute",
        dedupeKey: "first-retry-delay",
      });
      await drainNow();

      const row = await outboxRow("first-retry-delay");
      const delayMin = (new Date(row.next_attempt_at).getTime() - Date.now()) / 60_000;
      expect(Math.abs(delayMin - 1)).toBeLessThan(0.5);
    });

    it("does not pick up a row before its next attempt is due", async () => {
      await resetWithDevice(USER_A);
      rejectAllWith("MessageRateExceeded");

      await notifyUser({
        userId: USER_A,
        title: "not yet",
        body: "backed off",
        dedupeKey: "not-due",
      });
      await drainNow();

      const deferred = await outboxRow("not-due");
      expect(deferred.status).toBe("pending");
      expect(new Date(deferred.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

      sendCalls = [];
      // Deliberately the real function, NOT drainNow(): the whole point is that a row
      // which is not yet due must be left alone.
      const stats = await drainOutbox();
      expect(stats.considered).toBe(0);
      expect(sendCalls.flat()).toHaveLength(0);
    });
  });

  // ── Account deletion ───────────────────────────────────────────────────────

  describe("account deletion cascades", () => {
    it("removes devices and queued notifications with the user", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_B, token: TOKEN_2, platform: "ios" });
      await notifyUser({
        userId: USER_B,
        title: "queued",
        body: "then deleted",
        dedupeKey: "cascade-1",
      });

      expect(await allRows("push_devices")).toHaveLength(1);
      expect(await allRows("push_outbox")).toHaveLength(1);

      await db.execute(sql`DELETE FROM users WHERE id = ${USER_B}`);

      expect(await allRows("push_devices")).toHaveLength(0);
      expect(await allRows("push_outbox")).toHaveLength(0);

      // Restore, so ordering between tests cannot matter.
      await db.execute(
        sql`INSERT INTO users (id, email) VALUES (${USER_B}, 'b@example.com') ON CONFLICT DO NOTHING`,
      );
    });
  });

  // ── helpers ────────────────────────────────────────────────────────────────

  /**
   * Truncate and reset the stub. Called first in every test, not from a hook — see the
   * note at the top of this file.
   */
  async function reset(): Promise<void> {
    sendCalls = [];
    acceptAll();
    receiptHandler = () => ({ status: 200, body: { data: {} } });

    await db.execute(sql`DELETE FROM push_receipts`);
    await db.execute(sql`DELETE FROM push_outbox`);
    await db.execute(sql`DELETE FROM push_devices`);
    await db.execute(sql`DELETE FROM notifications`);
  }

  /** Reset, then register one live device. */
  async function resetWithDevice(
    userId: string,
    token = TOKEN,
    platform = "android",
  ): Promise<void> {
    await reset();
    await storage.savePushDevice({ userId, token, platform });
  }

  /**
   * Drain, having first made every pending row unambiguously due.
   *
   * `notifyUser` inserts with `next_attempt_at DEFAULT now()` — the PostgreSQL
   * transaction clock — and the worker claims rows with `next_attempt_at <= $1`, where
   * `$1` is a JavaScript `Date`. The two are microseconds apart, so draining in the same
   * breath as enqueueing sits exactly on that boundary and the row was sometimes skipped.
   *
   * That is a property of this test, not of the product: in production the cron tick
   * arrives up to a minute later, so the row is long since due. Nudging the timestamp
   * removes the boundary rather than papering over a real defect — and the one test that
   * genuinely needs a row NOT to be due calls `drainOutbox` directly instead.
   */
  async function drainNow(): Promise<any> {
    await db.execute(
      sql`UPDATE push_outbox SET next_attempt_at = now() - interval '2 seconds' WHERE status = 'pending'`,
    );
    return drainOutbox();
  }

  async function tokenRows(token: string): Promise<any[]> {
    const r: any = await db.execute(
      sql`SELECT user_id, token, platform, disabled_at, disabled_reason
          FROM push_devices WHERE token = ${token}`,
    );
    return r.rows ?? r;
  }

  async function allRows(table: string): Promise<any[]> {
    const r: any = await db.execute(sql`SELECT * FROM ${sql.identifier(table)} ORDER BY 1`);
    return r.rows ?? r;
  }

  /**
   * One outbox row, by dedupe key.
   *
   * Keyed rather than taking the first row of the table, so an assertion cannot depend
   * on what a previous test left behind.
   */
  async function outboxRow(dedupeKey: string): Promise<any> {
    const r: any = await db.execute(
      sql`SELECT * FROM push_outbox WHERE dedupe_key = ${dedupeKey}`,
    );
    const rows = r.rows ?? r;
    expect(rows, `expected exactly one outbox row for ${dedupeKey}`).toHaveLength(1);
    return rows[0];
  }
});
