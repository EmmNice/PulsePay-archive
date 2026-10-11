import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const pg = new PGlite();
const pool = {
  query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
  connect: async () => ({ query: (text: string, params?: unknown[]) => pg.query(text, params as any[]), release: () => {}, on: () => {} }),
};
vi.mock("../../../db.js", () => ({ pool, db: {} }));
vi.mock("../../../db", () => ({ pool, db: {} }));
const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const store = await import("../store.js");
const { drainSupportNotificationIntents } = await import("../notificationWorker.js");

beforeAll(async () => { for (const command of supportAiCommands()) await pg.query(command); }, 60_000);
afterAll(async () => pg.close());

describe("durable support notification recovery", () => {
  it("retains a transactional intent after delivery failure and eventually delivers once", async () => {
    const session = await store.openSessionFor("notify-user");
    await store.updateTriage(session.id, {
      version: 1, humanRequested: true, category: "security", issueType: "fraud",
      referenceDisposition: "unavailable", referenceDetails: null, description: "Unknown transfer",
      expectedResolution: "Secure the account", troubleshooting: [], verifiedKnowledge: [],
      noVerifiedKnowledge: true, missingFields: [], urgent: true, priority: "URGENT",
      handoverReason: "Urgent security report",
    });
    await store.createEscalation(session.id);
    expect((await pg.query(`SELECT count(*)::int AS n FROM support_notification_intents`)).rows[0]).toMatchObject({ n: 1 });

    const failed = await drainSupportNotificationIntents();
    expect(failed).toMatchObject({ considered: 1, delivered: 0, failed: 1 });
    expect((await pg.query<any>(`SELECT state,last_error FROM support_notification_intents`)).rows[0]).toMatchObject({ state: "PENDING", last_error: expect.any(String) });

    await pg.exec(`
      CREATE TABLE notifications (
        id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        type VARCHAR NOT NULL, is_read BOOLEAN NOT NULL DEFAULT FALSE, category VARCHAR,
        icon_type VARCHAR, short_summary TEXT, image_url TEXT, action_type VARCHAR,
        action_target TEXT, action_label TEXT, broadcast_id VARCHAR
      );
      CREATE TABLE push_outbox (
        id SERIAL PRIMARY KEY, dedupe_key VARCHAR NOT NULL UNIQUE, user_id VARCHAR NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb,
        image_url TEXT, channel_id VARCHAR NOT NULL DEFAULT 'general'
      );
      UPDATE support_notification_intents SET next_attempt_at = now();
    `);
    const delivered = await drainSupportNotificationIntents();
    expect(delivered).toMatchObject({ considered: 1, delivered: 1, failed: 0 });
    expect((await pg.query(`SELECT count(*)::int AS n FROM notifications`)).rows[0]).toMatchObject({ n: 1 });
    expect((await pg.query(`SELECT count(*)::int AS n FROM push_outbox`)).rows[0]).toMatchObject({ n: 1 });
    expect(await drainSupportNotificationIntents()).toMatchObject({ considered: 0 });
  });
});
