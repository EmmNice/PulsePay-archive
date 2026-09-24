import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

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

const { reconcilePendingUpgrades } = await import("../kycUpgradeReconciler");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      identity_status varchar,
      -- The dedicated pending clock. updated_at is a generic row-touch column, and
      -- using it as the clock is what let a customer be neither polled nor reported.
      identity_pending_since timestamptz,
      updated_at timestamptz,
      postal_code                   varchar
    );
    /*
     * provider defaults to 'psb' HERE ONLY, so the many fixtures below can stay
     * positional and readable. Production defaults to 'legacy'; that is not a property
     * of the reconciler, and the property that IS -- that a legacy account is never
     * polled against 9PSB -- is proven by an explicit 'legacy' fixture further down.
     */
    CREATE TABLE virtual_accounts (
      account_number text PRIMARY KEY,
      user_id text,
      provider text NOT NULL DEFAULT 'psb',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean DEFAULT true,
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text,
      severity text,
      user_id text,
      ip_address text,
      endpoint text,
      details text,
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text,
      created_at timestamptz DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users; DELETE FROM virtual_accounts; DELETE FROM security_events;`);
});

afterAll(async () => {
  await client.close();
});

async function pass(status = "Pending") {
  const asked: string[] = [];
  const result = await reconcilePendingUpgrades({
    fetchStatus: async (accountNumber: string) => {
      asked.push(accountNumber);
      return {
        status: "SUCCESS",
        message: "Status request successful",
        data: { message: status, status: "Successful" },
      };
    },
    applyOutcome: async () => {},
  });
  return { asked, result };
}

describe("the shipped Drizzle query runs at all", () => {
  it("executes without a SQL error on an empty database", async () => {
    const { result } = await pass();
    expect(result.examined).toBe(0);
    expect(result.errors).toBe(0);
  });

  it("finds a genuinely stuck customer and asks 9PSB about their account", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('stuck', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1100090101', 'stuck');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toEqual(["1100090101"]);
  });
});

describe("the shipped query selects exactly who it should", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('stuck', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000001', 'stuck');

      -- Submitted 5 minutes ago. 9PSB retry a webhook 5 times, so the delivery
      -- sequence may still be in progress; polling now would spend a billable call to
      -- learn something already on its way.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('fresh', 1, 'PENDING', now() - interval '5 minutes');
      INSERT INTO virtual_accounts VALUES ('1000000002', 'fresh');

      -- Already resolved by the webhook.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('verified', 2, 'VERIFIED', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000003', 'verified');

      -- Declined. Also terminal.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('failed', 1, 'FAILED', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000004', 'failed');

      -- Never applied for Tier 2 at all.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('idle', 1, NULL, now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000005', 'idle');

      -- Pending, but no virtual account: cannot be asked about.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('accountless', 1, 'PENDING', now() - interval '20 days');
    `);
  });

  it("asks about the stuck customer and nobody else", async () => {
    const { asked } = await pass();
    expect(asked).toEqual(["1000000001"]);
  });

  it("does not spend a provider call on a resolved customer", async () => {
    const { asked } = await pass();
    expect(asked).not.toContain("1000000003");
    expect(asked).not.toContain("1000000004");
    expect(asked).not.toContain("1000000005");
  });

  it("gives the webhook its grace period", async () => {
    const { asked } = await pass();
    expect(asked).not.toContain("1000000002");
  });

  it("skips a pending customer with no virtual account, via the INNER join", async () => {
    const { result } = await pass();
    expect(result.examined).toBe(1);
  });

  it("is idempotent across consecutive passes", async () => {
    const first = await pass();
    expect(first.asked).toHaveLength(1);
    await client.query(`UPDATE users SET identity_status = 'VERIFIED' WHERE id = 'stuck'`);
    const second = await pass();
    expect(second.asked).toHaveLength(0);
  });
});

describe("the ordering and the cap are real, not intended", () => {
  it("returns the longest-waiting customer first", async () => {
    await client.exec(`
      -- Just past the 30-minute grace period, which is set to outlast 9PSB's five
      -- webhook retry attempts rather than race them.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('recent', 1, 'PENDING', now() - interval '40 minutes');
      INSERT INTO virtual_accounts VALUES ('2000000001', 'recent');
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('2000000002', 'ancient');
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('middling', 1, 'PENDING', now() - interval '5 days');
      INSERT INTO virtual_accounts VALUES ('2000000003', 'middling');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["2000000002", "2000000003", "2000000001"]);
  });

  it("SELECTS a row with no timestamp at all, instead of silently dropping it", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('nulled', 1, 'PENDING', NULL, NULL);
      INSERT INTO virtual_accounts VALUES ('3000000001', 'nulled');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toEqual(["3000000001"]);
    expect(result.errors).toBe(0);
  });

  it("sorts an unknown start date first, ahead of a known old one", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('nulled', 1, 'PENDING', NULL);
      INSERT INTO virtual_accounts VALUES ('3100000001', 'nulled');
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('old', 1, 'PENDING', now() - interval '30 days');
      INSERT INTO virtual_accounts VALUES ('3100000002', 'old');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["3100000001", "3100000002"]);
  });

  it("uses identity_pending_since in preference to updated_at", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('touched', 1, 'PENDING', now() - interval '20 days', now());
      INSERT INTO virtual_accounts VALUES ('3200000001', 'touched');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toEqual(["3200000001"]);
  });

  it("still respects the grace period when the dedicated clock is fresh", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('brandnew', 1, 'PENDING', now() - interval '2 minutes', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('3300000001', 'brandnew');
    `);
    const { result } = await pass();
    expect(result.examined).toBe(0);
  });
});

describe("PENDING markers that cannot describe an open upgrade are cleared", () => {
  it("clears the marker for somebody already at Tier 2", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('promoted', 2, 'PENDING', now() - interval '30 days');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status, identity_pending_since FROM users WHERE id = 'promoted'`,
    );
    expect(rows.rows[0].identity_status).toBe("VERIFIED");
    expect(rows.rows[0].identity_pending_since).toBeNull();
  });

  it("clears an abandoned Tier 1 identity session", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('gaveup', 0, 'PENDING', now() - interval '18 days');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'gaveup'`,
    );
    expect(rows.rows[0].identity_status).toBeNull();
  });

  it("leaves a Tier 0 session that is still fresh alone", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('midflow', 0, 'PENDING', now() - interval '5 minutes');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'midflow'`,
    );
    expect(rows.rows[0].identity_status).toBe("PENDING");
  });

  it("does not touch a genuine Tier 1 to Tier 2 upgrade in flight", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('genuine', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('7000000001', 'genuine');
    `);
    const { asked } = await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'genuine'`,
    );
    expect(rows.rows[0].identity_status).toBe("PENDING");
    expect(asked).toEqual(["7000000001"]);
  });
});

describe("only 9PSB accounts are asked about", () => {
  it("never polls a legacy account number against 9PSB", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('legacyonly', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000001', 'legacyonly', 'legacy');
    `);
    const { asked, result } = await pass();
    expect(asked).toEqual([]);
    expect(result.examined).toBe(0);
    expect(result.errors).toBe(0);
  });

  it("polls the 9PSB account of a customer who also has a legacy one", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('both', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000002', 'both', 'legacy');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000003', 'both', 'psb');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["9900000003"]);
  });

  it("asks once per customer, not once per virtual account", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('multi', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider, is_active)
        VALUES ('9900000004', 'multi', 'psb', false);
      INSERT INTO virtual_accounts (account_number, user_id, provider, is_active)
        VALUES ('9900000005', 'multi', 'psb', true);
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toHaveLength(1);
    expect(asked).toEqual(["9900000005"]);
  });

  it("caps the batch at 25 even with a larger backlog", async () => {
    let values = "";
    for (let i = 0; i < 40; i++) {
      const id = `u${String(i).padStart(2, "0")}`;
      values += `
        INSERT INTO users (id, kyc_tier, identity_status, updated_at)
          VALUES ('${id}', 1, 'PENDING', now() - interval '${i + 1} days');
        INSERT INTO virtual_accounts VALUES ('40000000${String(i).padStart(2, "0")}', '${id}');
      `;
    }
    await client.exec(values);
    const { asked, result } = await pass();
    expect(result.examined).toBe(25);
    expect(asked).toHaveLength(25);
    expect(asked[0]).toBe("4000000039");
  });
});

describe("a real pass writes the telemetry it claims to", () => {
  it("records kyc_upgrade_stuck_pending for a months-old review", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000001', 'ancient');
    `);
    const { result } = await pass("Pending");
    expect(result.stale).toBe(1);

    const rows: any = await client.query(
      `SELECT type, severity, user_id FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      type: "kyc_upgrade_stuck_pending",
      severity: "high",
      user_id: "ancient",
    });
  });

  it("does not repeat the same alert on every pass", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000003', 'ancient');
    `);

    await pass("Pending");
    await pass("Pending");
    await pass("Pending");

    const rows: any = await client.query(
      `SELECT type FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("still counts the customer as stale on every pass, even when it stays quiet", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000004', 'ancient');
    `);
    const first = await pass("Pending");
    const second = await pass("Pending");
    expect(first.result.stale).toBe(1);
    expect(second.result.stale).toBe(1);
  });

  it("alerts again once the interval has elapsed", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000005', 'ancient');
    `);
    await pass("Pending");
    await client.query(
      `UPDATE security_events SET created_at = now() - interval '25 hours'
        WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    await pass("Pending");
    const rows: any = await client.query(
      `SELECT type FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(2);
  });

  it("does not alert inside 9PSB's stated 24-48 hour approval window", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('recent', 1, 'PENDING', now() - interval '2 days');
      INSERT INTO virtual_accounts VALUES ('5000000002', 'recent');
    `);
    await pass("Pending");
    const rows: any = await client.query(`SELECT type FROM security_events`);
    expect(rows.rows).toHaveLength(0);
  });
});
