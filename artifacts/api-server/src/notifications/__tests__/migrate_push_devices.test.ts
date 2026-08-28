import { describe, expect, it } from "vitest";
import {
  CREATE_DEVICES_SQL,
  CREATE_OUTBOX_SQL,
  CREATE_RECEIPTS_SQL,
  DEVICES_TABLE,
  DROP_LEGACY_SQL,
  INDEXES_SQL,
  LEGACY_TABLE,
  OUTBOX_TABLE,
  RECEIPTS_TABLE,
} from "../../migrate_push_devices";

/**
 * The migration's SQL, asserted as text.
 *
 * There is no database in this environment, so this checks the properties that would
 * otherwise only be discovered on a deploy: that it can run twice, and that the two
 * constraints the application's correctness depends on are actually created.
 */

const ALL_SQL = [
  CREATE_DEVICES_SQL,
  CREATE_OUTBOX_SQL,
  CREATE_RECEIPTS_SQL,
  ...INDEXES_SQL,
  DROP_LEGACY_SQL,
];

describe("the migration is safe to run twice", () => {
  it("guards every CREATE TABLE", () => {
    for (const sql of [CREATE_DEVICES_SQL, CREATE_OUTBOX_SQL, CREATE_RECEIPTS_SQL]) {
      expect(sql).toContain("CREATE TABLE IF NOT EXISTS");
    }
  });

  it("guards every CREATE INDEX", () => {
    for (const sql of INDEXES_SQL) {
      expect(sql, sql).toMatch(/CREATE (UNIQUE )?INDEX IF NOT EXISTS/);
    }
  });

  it("guards the drop, because nothing ever created the legacy table in a migration", () => {
    // push_subscriptions came from a drizzle push or by hand, so it is present in some
    // environments and absent in others.
    expect(DROP_LEGACY_SQL).toContain("DROP TABLE IF EXISTS");
    expect(DROP_LEGACY_SQL).toContain(LEGACY_TABLE);
  });
});

describe("the constraints the application relies on", () => {
  /*
   * `savePushDevice` uses ON CONFLICT (token) to REASSIGN a device to whoever signed in
   * on it. Without a unique index on the token alone that statement errors, and if the
   * index were on (user_id, token) instead it would insert a second row — leaving the
   * previous user's row live, so their transaction alerts would go to a handset now
   * being used by somebody else.
   */
  it("makes the device token unique on its own, not per user", () => {
    const tokenIndex = INDEXES_SQL.find((s) => s.includes(`${DEVICES_TABLE} (token)`));
    expect(tokenIndex).toBeDefined();
    expect(tokenIndex).toContain("CREATE UNIQUE INDEX");
    // The mistake being guarded against.
    expect(INDEXES_SQL.join("\n")).not.toContain("(user_id, token)");
  });

  /*
   * `notifyUser` uses ON CONFLICT DO NOTHING against this to suppress duplicates without
   * a prior SELECT. A check-then-insert would race two concurrent webhook deliveries;
   * without the index there is no suppression at all.
   */
  it("makes the outbox dedupe key unique", () => {
    const dedupeIndex = INDEXES_SQL.find((s) => s.includes(`${OUTBOX_TABLE} (dedupe_key)`));
    expect(dedupeIndex).toBeDefined();
    expect(dedupeIndex).toContain("CREATE UNIQUE INDEX");
  });

  it("indexes the worker's claim query and the receipt sweep", () => {
    const joined = INDEXES_SQL.join("\n");
    expect(joined).toContain(`${OUTBOX_TABLE} (next_attempt_at)`);
    expect(joined).toContain(`${RECEIPTS_TABLE} (created_at)`);
  });
});

describe("the columns the transport needs", () => {
  it("stores a token, a platform and a disabled marker", () => {
    // The Web Push table could hold none of these — it had endpoint, p256dh and auth.
    for (const column of ["token", "platform", "disabled_at", "disabled_reason", "device_id"]) {
      expect(CREATE_DEVICES_SQL, column).toContain(column);
    }
  });

  it("stores retry state durably, so a restart does not lose a send", () => {
    for (const column of ["status", "attempts", "next_attempt_at", "last_error"]) {
      expect(CREATE_OUTBOX_SQL, column).toContain(column);
    }
  });

  it("keeps the token on the receipt row so a dead device can be identified", () => {
    // A DeviceNotRegistered receipt names a ticket, not a token.
    expect(CREATE_RECEIPTS_SQL).toContain("token");
    expect(CREATE_RECEIPTS_SQL).toContain("ticket_id");
  });

  it("cascades from users, so a deleted account cannot leave rows behind", () => {
    expect(CREATE_DEVICES_SQL).toContain("REFERENCES users(id) ON DELETE CASCADE");
    expect(CREATE_OUTBOX_SQL).toContain("REFERENCES users(id) ON DELETE CASCADE");
  });

  it("matches users.id, which is varchar and not text", () => {
    // A mismatched FK type fails at migration time on a fresh database.
    expect(CREATE_DEVICES_SQL).toMatch(/user_id\s+varchar/);
    expect(CREATE_OUTBOX_SQL).toMatch(/user_id\s+varchar/);
  });
});

describe("no Web Push assumptions survive", () => {
  it("mentions none of the browser subscription columns", () => {
    const joined = ALL_SQL.join("\n");
    for (const column of ["p256dh", "endpoint", "auth "]) {
      expect(joined, column).not.toContain(column);
    }
  });
});
