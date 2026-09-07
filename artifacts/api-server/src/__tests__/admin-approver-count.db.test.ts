/**
 * The predicate that decides whether dual control can be bypassed. Executed.
 *
 * ## Why this needs a real database
 *
 * `countOtherActiveAdmins` answers one question: is there anybody else who could
 * approve this? When it says "no", a money-moving admin action proceeds with no
 * second pair of eyes. So there are two failure directions, and they are not
 * equally bad:
 *
 *   - Too HIGH (reports approvers who cannot approve) → the old deadlock returns.
 *     Annoying, visible immediately, nothing unsafe.
 *   - Too LOW (reports 0 while other admins exist) → dual control is silently
 *     bypassed on a deployment that has witnesses available, and the `critical`
 *     audit event reads as expected behaviour rather than as an alarm.
 *
 * The second is a security regression that no amount of reading the source
 * reliably catches, because the ways it happens are all in SQL semantics rather
 * than in the code's shape:
 *
 *   - `count(*)` is `bigint`, which node-postgres returns as the STRING "0".
 *     `"0" === 0` is false, so the bypass branch would never fire — the fix would
 *     appear to be present and do nothing.
 *   - `eq(is_suspended, false)` evaluates to NULL, not true, for a NULL column, so
 *     a nullable column would silently drop real administrators from the count.
 *
 * Neither is visible to TypeScript and neither is visible to a source-level
 * assertion. Both are visible here.
 */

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

const { countOtherActiveAdmins } = await import("../adminApprovers");
const { canApprove } = await import("../fourEyes");
type ApproverRole = "super" | "finance" | "compliance";

/** The real function, against the real planner. */
const count = (actorId: string, role?: ApproverRole | null) =>
  countOtherActiveAdmins(actorId, role, testDb as any);

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      is_admin boolean NOT NULL DEFAULT false,
      is_suspended boolean NOT NULL DEFAULT false,
      is_super_admin boolean NOT NULL DEFAULT false,
      is_finance_admin boolean NOT NULL DEFAULT false,
      is_compliance_admin boolean NOT NULL DEFAULT false,
      postal_code                   varchar
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
});

afterAll(async () => {
  await client.close();
});

describe("it returns a NUMBER, not a bigint string", () => {
  it("is strictly equal to 0 when there is nobody else", async () => {
    /*
     * The assertion that protects the entire fix. `requireDualControl` tests
     * `others === 0`, so a string "0" would silently never bypass and the
     * sole-administrator deadlock would remain — with the code looking correct.
     */
    await client.exec(`INSERT INTO users (id, is_admin) VALUES ('solo', true)`);
    const n = await count("solo");
    expect(n).toBe(0);
    expect(typeof n).toBe("number");
  });

  it("is a number when non-zero too", async () => {
    await client.exec(`
      INSERT INTO users (id, is_admin) VALUES ('solo', true);
      INSERT INTO users (id, is_admin) VALUES ('other', true);
    `);
    const n = await count("solo");
    expect(n).toBe(1);
    expect(typeof n).toBe("number");
    // Not the string that a bare count(*) would have produced.
    expect(n).not.toBe("1");
  });
});

describe("the actor never counts as their own approver", () => {
  it("returns 0 for the only administrator", async () => {
    // This is the reported defect: with one admin the action could never be
    // completed by anyone, so every dual-control route was dead.
    await client.exec(`INSERT INTO users (id, is_admin) VALUES ('solo', true)`);
    expect(await count("solo")).toBe(0);
  });

  it("NEGATIVE CONTROL: without the actor exclusion, a sole admin looks accompanied", async () => {
    // Counting yourself is the mistake that would make this fix a no-op.
    await client.exec(`INSERT INTO users (id, is_admin) VALUES ('solo', true)`);
    const naive: any = await client.query(
      `SELECT cast(count(*) as int) AS count FROM users WHERE is_admin = true AND is_suspended = false`,
    );
    expect(naive.rows[0].count).toBe(1); // wrong answer, hence the ne() clause
  });
});

describe("only administrators who could actually approve are counted", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('actor',     true,  false);
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('active',    true,  false);
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('suspended', true,  true);
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('customer',  false, false);
    `);
  });

  it("counts the one active peer administrator", async () => {
    expect(await count("actor")).toBe(1);
  });

  it("does not count a suspended admin, who cannot sign in to approve", async () => {
    // Treating them as eligible reinstates the deadlock, and is hard to diagnose
    // because the account is still visible in the admin list.
    await client.query(`UPDATE users SET is_suspended = true WHERE id = 'active'`);
    expect(await count("actor")).toBe(0);
  });

  it("does not count ordinary customers", async () => {
    await client.exec(`
      INSERT INTO users (id, is_admin) VALUES ('c2', false);
      INSERT INTO users (id, is_admin) VALUES ('c3', false);
    `);
    expect(await count("actor")).toBe(1);
  });

  it("counts every active peer when there are several", async () => {
    await client.exec(`
      INSERT INTO users (id, is_admin) VALUES ('a2', true);
      INSERT INTO users (id, is_admin) VALUES ('a3', true);
    `);
    expect(await count("actor")).toBe(3);
  });
});

describe("the direction of failure is the safe one", () => {
  it("an unknown actor id still sees the real administrators", async () => {
    /*
     * `ne(id, actorId)` matching nothing must not zero the count. If a stale or
     * malformed actor id produced 0, dual control would be bypassed on a
     * deployment full of administrators — the exact security regression this file
     * exists to rule out.
     */
    await client.exec(`
      INSERT INTO users (id, is_admin) VALUES ('a1', true);
      INSERT INTO users (id, is_admin) VALUES ('a2', true);
    `);
    expect(await count("does-not-exist")).toBe(2);
  });

  it("an empty users table returns 0 rather than throwing", async () => {
    // Only reachable before the first admin exists, but it must be a clean 0: a
    // throw here would 500 every dual-control route.
    expect(await count("anyone")).toBe(0);
  });

  it("reports 0 only when the table genuinely holds no other active admin", async () => {
    // The complete truth table for the one value that permits a bypass.
    await client.exec(`
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('actor', true, false);
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('susp',  true, true);
      INSERT INTO users (id, is_admin, is_suspended) VALUES ('cust',  false, false);
    `);
    expect(await count("actor")).toBe(0);
    // Add one eligible peer and it must immediately stop reporting 0.
    await client.exec(`INSERT INTO users (id, is_admin) VALUES ('peer', true)`);
    expect(await count("actor")).toBe(1);
  });
});

describe("an approver who cannot approve is not an approver", () => {
  /*
   * The production defect. Two admins existed: a super admin, and one account with
   * `is_admin = true` and no role flags. Counting "anybody else" returned 1, so dual
   * control applied — and then `canApprove` refused the only candidate for
   * `insufficient_role`. The draft could never be approved by anyone, so manual
   * balance adjustment was not restricted but impossible, and it failed by silently
   * queueing a row nobody could act on.
   */
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, is_admin, is_super_admin) VALUES ('super', true, true);
      INSERT INTO users (id, is_admin) VALUES ('roleless', true);
    `);
  });

  it("REGRESSION: a role-less peer does not make a finance action look approvable", async () => {
    // The exact production shape. Before the fix this returned 1 and deadlocked.
    expect(await count("super", "finance")).toBe(0);
  });

  it("but that same peer IS an approver for an action with no required role", async () => {
    // USER_UNSUSPEND has no approverRole, so any other admin genuinely can approve it
    // and dual control must still be enforced. The fix must not have relaxed that.
    expect(await count("super", null)).toBe(1);
    expect(await count("super")).toBe(1);
  });

  it("granting Finance Admin to the existing peer restores dual control, with no config", async () => {
    await client.query(`UPDATE users SET is_finance_admin = true WHERE id = 'roleless'`);
    expect(await count("super", "finance")).toBe(1);
  });

  it("a second super admin can approve anything, so the control applies again", async () => {
    await client.query(`UPDATE users SET is_super_admin = true WHERE id = 'roleless'`);
    expect(await count("super", "finance")).toBe(1);
    expect(await count("super", "compliance")).toBe(1);
    expect(await count("super", "super")).toBe(1);
  });

  it("a finance admin cannot stand in for a compliance or super approver", async () => {
    await client.query(`UPDATE users SET is_finance_admin = true WHERE id = 'roleless'`);
    expect(await count("super", "compliance")).toBe(0);
    expect(await count("super", "super")).toBe(0);
  });

  it("a suspended eligible approver still does not count", async () => {
    // Role and reachability are separate conditions; holding the role is not enough.
    await client.query(
      `UPDATE users SET is_finance_admin = true, is_suspended = true WHERE id = 'roleless'`,
    );
    expect(await count("super", "finance")).toBe(0);
  });
});

describe("this query and canApprove agree on every case", () => {
  /*
   * The two halves of "eligible" live in different modules — `canApprove` in
   * database-free fourEyes.ts, `holdsApproverRole` in SQL here — because neither can
   * do the other's job. Their disagreement IS the bug above, so agreement is pinned
   * exhaustively rather than described in a comment.
   */
  const roles: (ApproverRole | null)[] = [null, "finance", "compliance", "super"];
  const flagCombos = [
    { isSuperAdmin: false, isFinanceAdmin: false, isComplianceAdmin: false },
    { isSuperAdmin: false, isFinanceAdmin: true, isComplianceAdmin: false },
    { isSuperAdmin: false, isFinanceAdmin: false, isComplianceAdmin: true },
    { isSuperAdmin: false, isFinanceAdmin: true, isComplianceAdmin: true },
    { isSuperAdmin: true, isFinanceAdmin: false, isComplianceAdmin: false },
    { isSuperAdmin: true, isFinanceAdmin: true, isComplianceAdmin: true },
  ];

  for (const role of roles) {
    for (const flags of flagCombos) {
      const label = `role=${role ?? "none"} peer=${JSON.stringify(flags)}`;
      it(`agrees for ${label}`, async () => {
        await client.exec(`
          INSERT INTO users (id, is_admin, is_super_admin) VALUES ('actor', true, true);
          INSERT INTO users (id, is_admin, is_super_admin, is_finance_admin, is_compliance_admin)
          VALUES ('peer', true, ${flags.isSuperAdmin}, ${flags.isFinanceAdmin}, ${flags.isComplianceAdmin});
        `);

        const sqlSaysEligible = (await count("actor", role)) === 1;
        const canApproveSaysEligible = canApprove(
          { requestedBy: "actor", approverRole: role },
          { id: "peer", ...flags },
        ).ok;

        expect(sqlSaysEligible).toBe(canApproveSaysEligible);
      });
    }
  }
});

describe("an unrecognised role fails towards the jam, not the bypass", () => {
  it("counts every peer rather than none", async () => {
    /*
     * If a fourth role is added to the union and this module is not updated, the
     * default branch must over-report (deadlock: visible, safe) and never
     * under-report to 0 (silent dual-control bypass on a deployment that has
     * witnesses). Asserted with a deliberately invalid role.
     */
    await client.exec(`
      INSERT INTO users (id, is_admin, is_super_admin) VALUES ('actor', true, true);
      INSERT INTO users (id, is_admin) VALUES ('peer', true);
    `);
    expect(await count("actor", "treasury" as any)).toBe(1);
  });
});

describe("the middleware and this query agree on what 0 means", () => {
  it("bypasses only on a strict numeric 0", async () => {
    /*
     * The two halves were verified separately — the middleware with a stubbed
     * counter, this query against a database. This is the seam between them, and a
     * seam is where a type mismatch hides. Wiring the REAL query into the REAL
     * middleware is the only assertion that covers it end to end.
     */
    const { requireDualControl, DUAL_CONTROL_ACTIONS } = await import("../fourEyes");

    await client.exec(`INSERT INTO users (id, is_admin) VALUES ('solo', true)`);

    const created: any[] = [];
    let bypassed = false;
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store: {
        create: async (i: any) => { created.push(i); return 1; },
        findById: async () => null,
        claimForExecution: async () => true,
      } as any,
      actorOf: () => ({ id: "solo" }),
      // Wired exactly as routes.ts wires it, role included — passing only the actor id
      // is the mistake that caused the production deadlock.
      countEligibleApprovers: (actorId, role) => count(actorId, role),
      onSoleAdministrator: () => { bypassed = true; },
    });

    let nexted = false;
    const res = {
      statusCode: 0,
      status(c: number) { this.statusCode = c; return this; },
      json() { return this; },
    };
    await middleware(
      { method: "PATCH", path: "/api/admin/users/u1/balance", baseUrl: "", params: { userId: "u1" }, body: { amount: "5000" }, ip: "203.0.113.7" } as any,
      res as any,
      () => { nexted = true; },
    );

    /*
     * The seam still resolves 0 the same way — `onSoleAdministrator` fires, and no draft is
     * created that nobody could approve. What CHANGED deliberately is the outcome: the
     * middleware no longer passes the action through silently. It refuses with 428 and names
     * the explicit `emergencyOverride` needed, so a critical action can never execute
     * unwitnessed without somebody choosing that.
     */
    expect(bypassed).toBe(true);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(428);
    expect(created).toHaveLength(0);
  });

  /** The three deployment shapes that matter, driven through the real middleware. */
  const runBalanceAdjust = async (seed: string, extraBody: Record<string, unknown> = {}) => {
    const { requireDualControl, DUAL_CONTROL_ACTIONS } = await import("../fourEyes");
    await client.exec(seed);

    const created: any[] = [];
    let bypassed = false;
    let soleAdminRole: string | undefined | null = "unset";
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store: {
        create: async (i: any) => { created.push(i); return 1; },
        findById: async () => null,
        claimForExecution: async () => true,
      } as any,
      actorOf: () => ({ id: "solo" }),
      countEligibleApprovers: (actorId, role) => count(actorId, role),
      onSoleAdministrator: ({ approverRole }) => { bypassed = true; soleAdminRole = approverRole; },
    });

    let nexted = false;
    const res = {
      statusCode: 0,
      body: null as any,
      status(c: number) { this.statusCode = c; return this; },
      json(p: any) { this.body = p; return this; },
    };
    await middleware(
      { method: "PATCH", path: "/api/admin/users/u1/balance", baseUrl: "", params: { userId: "u1" }, body: { amount: "5000", ...extraBody }, ip: "203.0.113.7" } as any,
      res as any,
      () => { nexted = true; },
    );
    return { created, bypassed, nexted, res, soleAdminRole };
  };

  it("REGRESSION: production's shape — a role-less peer — no longer deadlocks", async () => {
    /*
     * The end-to-end assertion for the reported bug, through the real middleware and
     * the real query: one super admin, one admin with no role flags. This previously
     * returned 202 and wrote a draft that nobody on the deployment could approve.
     */
    const r = await runBalanceAdjust(`
      INSERT INTO users (id, is_admin, is_super_admin) VALUES ('solo', true, true);
      INSERT INTO users (id, is_admin) VALUES ('peer', true);
    `);
    /*
     * The reported bug was a DEADLOCK: a 202 plus a draft nobody on the deployment could
     * approve. That is still fixed — `created` is empty, so there is no unapprovable row.
     *
     * The action no longer proceeds silently, though: it is refused with 428 until the sole
     * administrator explicitly overrides, which is asserted immediately below. Refusing is not
     * a deadlock — it is an answer, with the remedy in it.
     */
    expect(r.bypassed).toBe(true);
    expect(r.nexted).toBe(false);
    expect(r.res.statusCode).toBe(428);
    expect(r.created).toHaveLength(0);
    // The audit event must be able to say a *role* was missing, not a person.
    expect(r.soleAdminRole).toBe("finance");

    // And the owner is not locked out: an acknowledged override executes the action.
    const o = await runBalanceAdjust(``, { emergencyOverride: true });
    expect(o.nexted).toBe(true);
    expect(o.created).toHaveLength(0);
  });

  it("enforces once a peer who can actually approve exists, through the same real query", async () => {
    const r = await runBalanceAdjust(`
      INSERT INTO users (id, is_admin, is_super_admin) VALUES ('solo', true, true);
      INSERT INTO users (id, is_admin, is_finance_admin) VALUES ('peer', true, true);
    `);
    expect(r.bypassed).toBe(false);
    expect(r.nexted).toBe(false);
    expect(r.res.statusCode).toBe(202);
    expect(r.created).toHaveLength(1);
  });

  it("a super admin is NOT exempt: a finance peer binds them exactly as before", async () => {
    /*
     * The guard on the fix. The request was "remove the restriction for the super
     * admin", and this asserts that is not what was built: the moment a real approver
     * exists, the super admin is subject to dual control again, automatically.
     */
    const r = await runBalanceAdjust(`
      INSERT INTO users (id, is_admin, is_super_admin) VALUES ('solo', true, true);
      INSERT INTO users (id, is_admin, is_finance_admin) VALUES ('peer', true, true);
    `);
    expect(r.res.statusCode).toBe(202);
    expect(r.created[0].actionKey).toBe("USER_BALANCE_ADJUST");
  });
});
