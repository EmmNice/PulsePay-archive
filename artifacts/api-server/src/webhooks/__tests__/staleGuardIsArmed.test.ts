/**
 * The stale-balance guard has to be ARMED, not merely present.
 *
 * ## The near-miss this pins
 *
 * `handleCardTransaction` and `handleCardUpdated` both write a balance only when the incoming
 * event is not older than the one already stored:
 *
 *     WHERE balance_synced_at IS NULL OR balance_synced_at <= <event time>
 *
 * `IS NULL` means "anything is newer", which is right for a card whose balance has never been
 * synced. But it also means the guard is OFF for every card that existed before
 * `balance_synced_at` was added — those cards have a synced balance and a NULL column until
 * their next `card.updated` arrives.
 *
 * MEASURED IN PRODUCTION 2026-09-10, minutes after the column shipped: all three live cards had
 * `balance_synced_at = NULL` and a populated `status_synced_at`. Replaying the USD card's dropped
 * creation event — inbox row 18, `card_balance: 1`, event time 2026-09-07T17:19:35Z — would have
 * written $1.00 over a real balance of $2.34. A $1.00 bookkeeping gap would have become $1.34 of
 * destroyed customer balance, by the very mechanism added to prevent that.
 *
 * The migration therefore seeds the column from `status_synced_at`. These tests assert the seed
 * exists and that a stale event is refused once it has run.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const DDL_FILE = path.resolve(__dirname, "../../migrate_card_reconciliation.ts");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the migration arms the guard rather than only adding the column", () => {
  const source = fs.readFileSync(DDL_FILE, "utf8");

  it("adds the column", () => {
    expect(codeOnly(source)).toMatch(
      /ALTER TABLE virtual_cards ADD COLUMN IF NOT EXISTS balance_synced_at/,
    );
  });

  it("SEEDS it from status_synced_at, so existing cards are protected immediately", () => {
    const code = codeOnly(source);
    expect(code).toMatch(/UPDATE virtual_cards\s+SET balance_synced_at = status_synced_at/);
  });

  it("seeds only where it is NULL, so a real event time is never overwritten", () => {
    const code = codeOnly(source);
    const seed = code.slice(code.indexOf("SET balance_synced_at = status_synced_at"));
    expect(seed.slice(0, 200)).toMatch(/WHERE balance_synced_at IS NULL/);
    expect(seed.slice(0, 200)).toMatch(/status_synced_at IS NOT NULL/);
  });
});

// ── And the behaviour the seed buys, against a real database ─────────────────

const client = new PGlite();

beforeEach(async () => {
  await client.exec(`
    DROP TABLE IF EXISTS virtual_cards;
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY, card_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      status_synced_at timestamp, balance_synced_at timestamp
    );
    -- A card exactly as production had it: balance synced on the 9th, column NULL.
    INSERT INTO virtual_cards (card_id, balance, status_synced_at, balance_synced_at)
      VALUES ('card_usd', '2.34', '2026-09-09T22:40:06Z', NULL);
  `);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

/** The guard, exactly as both handlers express it. */
const applyBalance = async (cardId: string, balance: string, eventAt: string) =>
  client.query(
    `UPDATE virtual_cards SET balance = $2, balance_synced_at = $3
     WHERE card_id = $1 AND (balance_synced_at IS NULL OR balance_synced_at <= $3)
     RETURNING balance`,
    [cardId, balance, eventAt],
  );

const balanceOf = async (): Promise<number> => {
  const r = await client.query(`SELECT balance FROM virtual_cards WHERE card_id = 'card_usd'`);
  return Number((r.rows[0] as { balance: string }).balance);
};

describe("a stale event against an UNSEEDED card", () => {
  it("would overwrite a real balance — which is why the seed exists", async () => {
    /*
     * This is the near-miss reproduced. It asserts the DANGEROUS behaviour on purpose, so that
     * the value of the seed below is visible rather than asserted.
     */
    await applyBalance("card_usd", "1.00", "2026-09-07T17:19:35Z");
    expect(await balanceOf()).toBe(1);
  });
});

describe("a stale event against a SEEDED card", () => {
  beforeEach(async () => {
    // The migration's seed.
    await client.exec(
      `UPDATE virtual_cards SET balance_synced_at = status_synced_at
       WHERE balance_synced_at IS NULL AND status_synced_at IS NOT NULL`,
    );
  });

  it("is refused, and the real balance survives", async () => {
    const result = await applyBalance("card_usd", "1.00", "2026-09-07T17:19:35Z");
    expect(result.rows).toHaveLength(0);
    expect(await balanceOf()).toBe(2.34);
  });

  it("still accepts a genuinely newer event", async () => {
    const result = await applyBalance("card_usd", "9.99", "2026-09-10T02:00:00Z");
    expect(result.rows).toHaveLength(1);
    expect(await balanceOf()).toBe(9.99);
  });

  it("accepts an event at exactly the stored moment, because one movement fires two events", async () => {
    const result = await applyBalance("card_usd", "3.34", "2026-09-09T22:40:06Z");
    expect(result.rows).toHaveLength(1);
  });
});
