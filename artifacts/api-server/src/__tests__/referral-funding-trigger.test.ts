import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

const referral = await import("../referral");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      referral_code varchar,
      referred_by varchar,
      bvn_verified boolean DEFAULT false NOT NULL,
      is_suspended boolean DEFAULT false NOT NULL,
      free_transfer_tokens integer DEFAULT 0 NOT NULL,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now(),
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      balance numeric(10,2) DEFAULT '0.00' NOT NULL,
      currency text DEFAULT 'NGN' NOT NULL
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid DEFAULT gen_random_uuid() NOT NULL UNIQUE,
      gateway_transaction_reference text,
      from_wallet_id integer REFERENCES wallets(id),
      to_wallet_id integer REFERENCES wallets(id),
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text DEFAULT 'completed' NOT NULL,
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE referrals (
      id serial PRIMARY KEY,
      referrer_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      referee_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status text DEFAULT 'pending' NOT NULL,
      completed_at timestamp,
      tokens_awarded integer DEFAULT 0 NOT NULL,
      created_at timestamp DEFAULT now(),
      referrer_reward_ngn numeric(12,2) DEFAULT '0.00' NOT NULL,
      referee_reward_ngn numeric(12,2) DEFAULT '0.00' NOT NULL,
      earned_at timestamp,
      approved_at timestamp,
      approved_by text,
      paid_at timestamp,
      rejected_at timestamp,
      rejected_by text,
      rejection_reason text,
      referrer_transaction_id integer,
      referee_transaction_id integer
    );
    CREATE UNIQUE INDEX referrals_referee_unique ON referrals (referee_id);
    CREATE TABLE bank_controls (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp DEFAULT now(),
      updated_by text
    );
  `);
});

afterAll(async () => {
  await client.close();
});

let seq = 0;

async function makeUser(opts: { code?: string; bvn?: boolean } = {}) {
  const id = `u${++seq}`;
  const code = opts.code ?? `PPTRIG${String(seq).padStart(2, "0")}`;
  await client.query(
    `INSERT INTO users (id, email, referral_code, bvn_verified)
     VALUES ($1, $2, $3, $4)`,
    [id, `${id}@test.local`, code, opts.bvn ?? true],
  );
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, '0.00') RETURNING id`,
    [id],
  );
  return { id, code, walletId: r.rows[0].id };
}

async function fund(walletId: number, amount: string, type = "funding") {
  await client.query(
    `INSERT INTO transactions (to_wallet_id, amount, type, direction, status)
     VALUES ($1, $2, $3, 'CREDIT', 'completed')`,
    [walletId, amount, type],
  );
}

async function setControl(key: string, value: string) {
  await client.query(
    `INSERT INTO bank_controls (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = $2`,
    [key, value],
  );
}

async function statusOf(refereeId: string): Promise<string> {
  const r = await client.query<{ status: string }>(
    `SELECT status FROM referrals WHERE referee_id = $1`,
    [refereeId],
  );
  return r.rows[0]?.status;
}

beforeEach(async () => {
  await client.exec(
    `DELETE FROM referrals; DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users; DELETE FROM bank_controls;`,
  );
  await setControl("referral_cash_reward_ngn", "500");
  await setControl("referral_cash_budget_cap_ngn", "1000000");
  await setControl("referral_cash_paid_ngn", "0");
  await setControl("referral_auto_payout", "false");
  await setControl("referral_funding_threshold_ngn", "1000");
  await setControl("referral_enabled", "true");
});

describe("the verify-then-fund journey, which is the one the product encourages", () => {
  it("does not earn on verification alone, because the wallet has not been funded", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);

    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });

  it("earns once the funding arrives — but ONLY if something checks again", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await referral.checkAndProcessMilestone(referee.id);
    expect(await statusOf(referee.id)).toBe("pending");

    await fund(referee.walletId, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("earned");
  });

  it("freezes the reward owed to each side when it earns", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);

    const r = await client.query<any>(
      `SELECT referrer_reward_ngn, referee_reward_ngn, earned_at FROM referrals WHERE referee_id = $1`,
      [referee.id],
    );
    expect(Number(r.rows[0].referrer_reward_ngn)).toBe(500);
    expect(Number(r.rows[0].referee_reward_ngn)).toBe(500);
    expect(r.rows[0].earned_at).not.toBeNull();
  });

  it("is safe to call on every credit — a re-check that finds nothing changes nothing", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "1000.00");

    await referral.checkAndProcessMilestone(referee.id);
    await referral.checkAndProcessMilestone(referee.id);
    await referral.checkAndProcessMilestone(referee.id);

    const r = await client.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM referrals WHERE referee_id = $1 AND status = 'earned'`,
      [referee.id],
    );
    expect(Number(r.rows[0].cnt)).toBe(1);
    const stranger = await makeUser();
    await expect(referral.checkAndProcessMilestone(stranger.id)).resolves.toBeUndefined();
  });

  it("still refuses a credit below the configured threshold", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "999.00");
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });

  it("does not let a referral bonus itself satisfy the funding bar", async () => {
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "5000.00", "referral_bonus");
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });

  it("keeps a paused programme paused, rather than accruing quietly", async () => {
    await setControl("referral_enabled", "false");
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "1000.00");
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });
});

function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\") {
          out += src[i];
          i++;
        }
        out += src[i];
        i++;
      }
      out += src[i] ?? "";
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

describe("the trigger is actually installed on the credit path", () => {
  const storageSrc = stripComments(readFileSync(join(__dirname, "..", "storage.ts"), "utf8"));

  it("calls the milestone check from creditWallet", () => {
    expect(storageSrc).toContain("checkAndProcessMilestone(creditedUserId)");
  });

  it("fires it from the same funding-type guard as the other post-credit hooks", () => {
    const guard = storageSrc.indexOf("isCustomerFundingType(type) && !opts?.tx");
    const call = storageSrc.indexOf("checkAndProcessMilestone(creditedUserId)");
    expect(guard).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(guard);
    expect(call).toBeLessThan(storageSrc.indexOf("return result;", guard));
  });

  it("imports referral lazily, because referral.ts imports storage", () => {
    expect(storageSrc).toMatch(/import\("\.\/referral"\)/);
    expect(storageSrc).not.toMatch(/^import .*from "\.\/referral"/m);
  });

  it("cannot turn a failed reward into a failed customer top-up", () => {
    const at = storageSrc.indexOf('import("./referral")');
    expect(at).toBeGreaterThan(-1);
    const tail = storageSrc.slice(at, at + 300);
    expect(tail).toContain("checkAndProcessMilestone(creditedUserId)");
    expect(tail).toContain(".catch(() => {})");
    expect(storageSrc.slice(Math.max(0, at - 20), at)).toContain("void ");
  });
});
