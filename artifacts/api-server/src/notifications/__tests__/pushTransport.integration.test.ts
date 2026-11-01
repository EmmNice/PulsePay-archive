import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

function acceptAll(): void {
  sendHandler = (body) => ({
    status: 200,
    body: {
      data: (body as any[]).map(() => ({ status: "ok", id: `tk-${(ticketSeq += 1)}` })),
    },
  });
}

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
        -- The rich-broadcast columns (lib/db schema.ts). Drizzle names every model column in its
        -- INSERT, so a fixture without them makes the in-app write fail — silently, because
        -- notifyUser deliberately never throws.
        category varchar(16),
        icon_type varchar(24),
        short_summary text,
        image_url text,
        action_type varchar(16),
        action_target text,
        action_label varchar(48),
        broadcast_id varchar(64),
        created_at timestamp NOT NULL DEFAULT now()
      );
    `);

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

    await runPushDevicesMigration();
  }, 60_000);

  afterAll(async () => {
    if (expo?.listening) await new Promise<void>((r) => expo.close(() => r()));
  });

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
      expect(tokenIdx!.indexdef).toMatch(/\(token\)/);

      const dedupeIdx = rows.find((x) => x.indexname === "idx_push_outbox_dedupe");
      expect(dedupeIdx, "idx_push_outbox_dedupe missing").toBeDefined();
      expect(dedupeIdx!.indexdef).toContain("UNIQUE");
    });
  });

  describe("check 4 — shared handset", () => {
    it("moves the token to whoever signed in last, leaving exactly one row", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });

      let rows = await tokenRows(TOKEN);
      expect(rows).toHaveLength(1);
      expect(rows[0].user_id).toBe(USER_A);

      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "android" });

      rows = await tokenRows(TOKEN);
      expect(rows, "a second row means B's phone would get A's alerts").toHaveLength(1);
      expect(rows[0].user_id).toBe(USER_B);
    });

    it("delivers to B and not to A after the handover", async () => {
      await reset();
      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });
      await storage.savePushDevice({ userId: USER_B, token: TOKEN, platform: "android" });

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
      expect(await tokenRows(TOKEN)).toHaveLength(1);
    });
  });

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

      expect(await allRows("push_receipts")).toHaveLength(1);

      const sent = sendCalls.flat();
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(TOKEN);
      expect(sent[0].channelId).toBe("transactions");
      expect(sent[0].data).toEqual({ url: "/cards" });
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

  describe("check 7 — uninstall, then send", () => {
    it("disables the token from the RECEIPT, not the send", async () => {
      await resetWithDevice(USER_A);

      await notifyUser({
        userId: USER_A,
        title: "to an uninstalled app",
        body: "accepted, then fails",
        dedupeKey: "uninstalled-1",
      });

      const stats = await drainNow();
      expect(stats.sent).toBe(1);
      expect(await allRows("push_receipts")).toHaveLength(1);
      expect((await tokenRows(TOKEN))[0].disabled_at, "nothing disabled yet").toBeNull();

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

      await storage.savePushDevice({ userId: USER_A, token: TOKEN, platform: "android" });

      const device = (await tokenRows(TOKEN))[0];
      expect(device.disabled_at).toBeNull();
      expect(device.disabled_reason).toBeNull();
      expect(await storage.getLivePushTokens(USER_A)).toHaveLength(1);
    });

    it("does not disable anything when OUR credentials are the problem", async () => {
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

      const row = await outboxRow("config-fault-1");
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(1);
      expect(row.last_error).toContain("MismatchSenderId");
    });
  });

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

      const expectedMinutes = [1, 5, 25, 120, 600];

      for (let attempt = 1; attempt <= 6; attempt += 1) {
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
      expect(final.last_error).toContain("abandoned after 6 attempts");
      expect(final.last_error).toContain("MessageRateExceeded");
    });

    it("waits a full minute before the first retry", async () => {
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
      const stats = await drainOutbox();
      expect(stats.considered).toBe(0);
      expect(sendCalls.flat()).toHaveLength(0);
    });
  });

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

      await db.execute(
        sql`INSERT INTO users (id, email) VALUES (${USER_B}, 'b@example.com') ON CONFLICT DO NOTHING`,
      );
    });
  });

  async function reset(): Promise<void> {
    sendCalls = [];
    acceptAll();
    receiptHandler = () => ({ status: 200, body: { data: {} } });

    await db.execute(sql`DELETE FROM push_receipts`);
    await db.execute(sql`DELETE FROM push_outbox`);
    await db.execute(sql`DELETE FROM push_devices`);
    await db.execute(sql`DELETE FROM notifications`);
  }

  async function resetWithDevice(
    userId: string,
    token = TOKEN,
    platform = "android",
  ): Promise<void> {
    await reset();
    await storage.savePushDevice({ userId, token, platform });
  }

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

  async function outboxRow(dedupeKey: string): Promise<any> {
    const r: any = await db.execute(
      sql`SELECT * FROM push_outbox WHERE dedupe_key = ${dedupeKey}`,
    );
    const rows = r.rows ?? r;
    expect(rows, `expected exactly one outbox row for ${dedupeKey}`).toHaveLength(1);
    return rows[0];
  }
});
