/**
 * The tables behind Expo push, and the removal of the Web Push table they replace.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `push_subscriptions` stored a browser Web Push subscription — `{ endpoint,
 * p256dh, auth }` — and had no column that could hold a device token. So the mobile
 * app had nowhere to register, and the only sender the server had, `sendWebPush`,
 * spoke a protocol no phone understands.
 *
 * Three tables rather than one, because Expo delivery is asynchronous in two stages
 * and each stage has to survive a process restart. On Railway that is every deploy,
 * and the previous implementation lost anything in flight:
 *
 *   push_devices   who we can reach
 *   push_outbox    what we intend to say, and whether it has been said
 *   push_receipts  tickets whose outcome we have not heard yet
 *
 * NOT FATAL ON FAILURE
 * ─────────────────────────────────────────────────────────────────────────────
 * Registered in app.ts alongside the others but deliberately outside the group that
 * refuses to boot. Those four guard money — idempotency, fraud monitoring, card
 * encryption, the biller's uniqueness index — and serving without them is worse than
 * an outage. Push is not in that category: an account that cannot send a
 * notification still holds the customer's money correctly, and refusing to start
 * would turn a silent notification into a total outage.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
export const DEVICES_TABLE = "push_devices";
export const OUTBOX_TABLE = "push_outbox";
export const RECEIPTS_TABLE = "push_receipts";
export const LEGACY_TABLE = "push_subscriptions";

export const CREATE_DEVICES_SQL = `
  CREATE TABLE IF NOT EXISTS ${DEVICES_TABLE} (
    id              serial PRIMARY KEY,
    user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token           text NOT NULL,
    platform        varchar(16) NOT NULL,
    device_id       text,
    disabled_at     timestamp,
    disabled_reason varchar(48),
    last_seen_at    timestamp NOT NULL DEFAULT now(),
    created_at      timestamp NOT NULL DEFAULT now()
  );
`;

export const CREATE_OUTBOX_SQL = `
  CREATE TABLE IF NOT EXISTS ${OUTBOX_TABLE} (
    id              serial PRIMARY KEY,
    dedupe_key      text NOT NULL,
    user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           text NOT NULL,
    body            text NOT NULL,
    data            jsonb NOT NULL DEFAULT '{}'::jsonb,
    channel_id      varchar(32) NOT NULL DEFAULT 'general',
    status          varchar(16) NOT NULL DEFAULT 'pending',
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamp NOT NULL DEFAULT now(),
    last_error      text,
    created_at      timestamp NOT NULL DEFAULT now()
  );
`;

/*
 * Rich (big-picture) push. Added after the table shipped, so it is an ALTER rather
 * than a change to CREATE_OUTBOX_SQL above — the table already exists in production,
 * where editing the CREATE is a no-op. Null for every transactional push; set only
 * for an admin marketing broadcast that carries a banner image.
 */
export const ALTER_OUTBOX_IMAGE_SQL = `ALTER TABLE ${OUTBOX_TABLE} ADD COLUMN IF NOT EXISTS image_url text;`;

export const CREATE_RECEIPTS_SQL = `
  CREATE TABLE IF NOT EXISTS ${RECEIPTS_TABLE} (
    ticket_id  text PRIMARY KEY,
    outbox_id  integer NOT NULL REFERENCES ${OUTBOX_TABLE}(id) ON DELETE CASCADE,
    token      text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now()
  );
`;

export const INDEXES_SQL = [
  /*
   * UNIQUE on the token alone, and NOT on (user_id, token).
   *
   * An Expo token identifies one app install, globally. Sign user A out and user B
   * in on the same handset and Expo issues the same token, so registration has to
   * move it. Keyed per user, A's row would survive and B's phone would receive A's
   * transaction alerts. `savePushDevice` relies on this constraint to reassign
   * through ON CONFLICT (token).
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${DEVICES_TABLE}_token ON ${DEVICES_TABLE} (token);`,
  // "Every live device for this user" — the fan-out query on every send.
  `CREATE INDEX IF NOT EXISTS idx_${DEVICES_TABLE}_user_live ON ${DEVICES_TABLE} (user_id) WHERE disabled_at IS NULL;`,

  /*
   * The duplicate suppression. A replayed webhook, a re-invoked handler or a retry
   * cannot enqueue the same logical notification twice, without any caller having to
   * remember to check first.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${OUTBOX_TABLE}_dedupe ON ${OUTBOX_TABLE} (dedupe_key);`,
  // The worker's claim query.
  `CREATE INDEX IF NOT EXISTS idx_${OUTBOX_TABLE}_due ON ${OUTBOX_TABLE} (next_attempt_at) WHERE status = 'pending';`,

  // The receipt sweep scans by age: Expo asks for a 15-minute wait, and rows are
  // retained 72 hours before being written off.
  `CREATE INDEX IF NOT EXISTS idx_${RECEIPTS_TABLE}_created ON ${RECEIPTS_TABLE} (created_at);`,
];

/**
 * Remove the Web Push table.
 *
 * `IF EXISTS` because nothing ever created it in a migration — it came from a
 * `drizzle push` or by hand, so it is present in some environments and absent in
 * others. Dropping it is safe: every reader was removed in the same change, and the
 * rows were browser subscriptions that were already worthless, because with no VAPID
 * keys configured the server generated ephemeral ones per boot and invalidated every
 * stored subscription on each deploy.
 */
export const DROP_LEGACY_SQL = `DROP TABLE IF EXISTS ${LEGACY_TABLE};`;

/**
 * `pool` is imported here rather than at module scope on purpose.
 *
 * `./db.js` resolves the connection string when it is first imported and throws if
 * none is configured. With a top-level import, reading the SQL constants above would
 * require a database — so the statements could not be checked by a test, even though
 * they are only strings. Every other migration in this package has that problem; this
 * one does not.
 */
export async function runPushDevicesMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(CREATE_DEVICES_SQL);
  await pool.query(CREATE_OUTBOX_SQL);
  await pool.query(ALTER_OUTBOX_IMAGE_SQL);
  await pool.query(CREATE_RECEIPTS_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  await pool.query(DROP_LEGACY_SQL);
  console.log(
    `[Push] ${DEVICES_TABLE}, ${OUTBOX_TABLE}, ${RECEIPTS_TABLE} ready; ${LEGACY_TABLE} dropped.`,
  );
}
