/**
 * server/__tests__/referral-funding-trigger.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The missing second trigger — why referrals were earned by almost nobody.
 *
 * ## The defect these tests pin
 *
 * A referral qualifies only when the referee has done BOTH of two things: verified their
 * BVN, and received a qualifying wallet credit. Two conditions that can be satisfied in
 * either order therefore need TWO triggers, and `referral.ts`'s own header comment says so
 * — it lists "a user completes BVN verification" and "a wallet funding completes".
 *
 * Only the first was ever wired. `checkAndProcessMilestone` had exactly one call site in the
 * entire codebase: the identity-verification route. Nothing called it from any funding path,
 * any webhook, or `creditWallet`.
 *
 * The result was a programme that looked finished and paid nobody in the common case.
 * PulsePay pushes customers through verification FIRST, because verification is what
 * provisions the virtual account they fund into. So the ordinary journey is:
 *
 *   1. Sign up with a friend's code      → referral row created, status `pending`
 *   2. Verify BVN                        → milestone checked. Funding condition not met
 *                                          (they have no account to fund into yet), so it
 *                                          stays `pending`. **This was the only check that
 *                                          ever ran.**
 *   3. Fund the wallet                   → nothing looked at the referral again. Ever.
 *
 * And it failed silently in both directions: a milestone that does not qualify is not an
 * error, so there was nothing in any log, and both customers were shown a "Refer & Earn"
 * card that implied a reward was on its way.
 *
 * ## Why a real database
 *
 * Same reason as referral-cash-rewards.test.ts: the milestone's funding condition is a
 * `COUNT(*)` joining transactions to wallets with a type filter and a threshold. Mocking
 * `db` would assert that the code intends to check funding, not that the check matches the
 * rows a real funding actually writes.
 */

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

    // This is the trigger that DID exist: the identity-verification route.
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });

  it("earns once the funding arrives — but ONLY if something checks again", async () => {
    /*
     * The heart of the defect. Step one leaves the referral pending, correctly. Step two
     * satisfies the last outstanding condition. Nothing about step two is special: the row
     * simply needs to be looked at once more.
     *
     * Before the `creditWallet` hook, no code path performed this second call, so this
     * referral stayed `pending` permanently — with both customers believing otherwise.
     */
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
    /*
     * This is what licenses hooking it to `creditWallet` unconditionally. The hook fires on
     * every customer funding credit, most of which belong to customers with no referral at
     * all, so a spurious call has to be inert rather than merely harmless-looking.
     */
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
    // And a user with no referral at all must not raise anything.
    const stranger = await makeUser();
    await expect(referral.checkAndProcessMilestone(stranger.id)).resolves.toBeUndefined();
  });

  it("still refuses a credit below the configured threshold", async () => {
    /*
     * The anti-abuse bar has to survive the new trigger. Firing the milestone on EVERY
     * credit would be a hole if the amount were not re-derived server-side — a farm could
     * earn rewards with ₦1 top-ups.
     */
    const referrer = await makeUser();
    const referee = await makeUser({ bvn: true });
    await referral.registerReferral(referee.id, referrer.code);
    await fund(referee.walletId, "999.00");
    await referral.checkAndProcessMilestone(referee.id);

    expect(await statusOf(referee.id)).toBe("pending");
  });

  it("does not let a referral bonus itself satisfy the funding bar", async () => {
    /*
     * `referral_bonus` is excluded by the milestone's type filter. Worth pinning now that
     * the trigger fires on credits: a payout is a credit, and if it qualified, one paid
     * reward would bootstrap the next.
     */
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

/**
 * Remove comments, keeping string literals intact.
 *
 * ## Why this is not optional
 *
 * The first version of the suite below asserted `expect(storageSrc).toContain(
 * "checkAndProcessMilestone")`. A mutation test — deleting the hook from `creditWallet`
 * entirely — showed those assertions still PASSED, because the identifier appears in the
 * long explanatory comment that sits directly above the call. The tests were reading the
 * prose describing the fix rather than the fix.
 *
 * That is the most dangerous shape a test can have: it is green, it names the right thing,
 * and it would not have noticed the exact regression it was written to prevent. Every
 * assertion below therefore runs against code with the commentary stripped out.
 */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    // Preserve string and template literals verbatim — a URL inside one contains "//".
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
    /*
     * The behavioural tests above prove the milestone works when called. This is the
     * assertion that it IS called — which is precisely what was missing, and which no
     * behavioural test of `referral.ts` could ever have caught.
     */
    expect(storageSrc).toContain("checkAndProcessMilestone(creditedUserId)");
  });

  it("fires it from the same funding-type guard as the other post-credit hooks", () => {
    const guard = storageSrc.indexOf("isCustomerFundingType(type) && !opts?.tx");
    const call = storageSrc.indexOf("checkAndProcessMilestone(creditedUserId)");
    expect(guard).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(guard);
    /*
     * Inside the guard, not merely after it. The nearest `return result;` closes the block,
     * so the call must come first.
     */
    expect(call).toBeLessThan(storageSrc.indexOf("return result;", guard));
  });

  it("imports referral lazily, because referral.ts imports storage", () => {
    /*
     * A static import would close a require cycle — `payReferral` credits both wallets
     * through `storage` — and with `storage` being a module-level const the
     * partially-initialised binding fails at import time rather than in a test.
     */
    expect(storageSrc).toMatch(/import\("\.\/referral"\)/);
    expect(storageSrc).not.toMatch(/^import .*from "\.\/referral"/m);
  });

  it("cannot turn a failed reward into a failed customer top-up", () => {
    /*
     * The credit has already committed by this point and the customer is watching for it.
     * A rejected promise here must not propagate, so the call is fire-and-forget with its
     * own catch — the same contract as the two recovery hooks beside it.
     */
    const at = storageSrc.indexOf('import("./referral")');
    expect(at).toBeGreaterThan(-1);
    const tail = storageSrc.slice(at, at + 300);
    expect(tail).toContain("checkAndProcessMilestone(creditedUserId)");
    expect(tail).toContain(".catch(() => {})");
    expect(storageSrc.slice(Math.max(0, at - 20), at)).toContain("void ");
  });
});
