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

const count = (actorId: string, role?: ApproverRole | null) =>
  countOtherActiveAdmins(actorId, role, testDb as any);

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE staff_accounts (
      id text PRIMARY KEY,
      status text NOT NULL DEFAULT 'ACTIVE',
      roles jsonb NOT NULL DEFAULT '[]'::jsonb
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM staff_accounts;`);
});

afterAll(async () => {
  await client.close();
});

describe("it returns a NUMBER, not a bigint string", () => {
  it("is strictly equal to 0 when there is nobody else", async () => {
    await client.exec(`INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["support"]')`);
    const n = await count("solo");
    expect(n).toBe(0);
    expect(typeof n).toBe("number");
  });

  it("is a number when non-zero too", async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('other', 'ACTIVE', '["support"]');
    `);
    const n = await count("solo");
    expect(n).toBe(1);
    expect(typeof n).toBe("number");
    expect(n).not.toBe("1");
  });
});

describe("the actor never counts as their own approver", () => {
  it("returns 0 for the only administrator", async () => {
    await client.exec(`INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["support"]')`);
    expect(await count("solo")).toBe(0);
  });

  it("NEGATIVE CONTROL: without the actor exclusion, a sole admin looks accompanied", async () => {
    await client.exec(`INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["support"]')`);
    const naive: any = await client.query(
      `SELECT cast(count(*) as int) AS count FROM staff_accounts WHERE status = 'ACTIVE'`,
    );
    expect(naive.rows[0].count).toBe(1);
  });
});

describe("only administrators who could actually approve are counted", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('actor', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('active', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('suspended', 'SUSPENDED', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('no-role', 'ACTIVE', '[]');
    `);
  });

  it("counts the one active peer administrator", async () => {
    expect(await count("actor")).toBe(1);
  });

  it("does not count an invited account that has not set a password yet", async () => {
    await client.query(`UPDATE staff_accounts SET status = 'INVITED' WHERE id = 'active'`);
    expect(await count("actor")).toBe(0);
  });

  it("does not count a suspended admin, who cannot sign in to approve", async () => {
    await client.query(`UPDATE staff_accounts SET status = 'SUSPENDED' WHERE id = 'active'`);
    expect(await count("actor")).toBe(0);
  });

  it("does not count staff accounts with no role", async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('no-role-2', 'ACTIVE', '[]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('no-role-3', 'ACTIVE', '[]');
    `);
    expect(await count("actor")).toBe(1);
  });

  it("counts every active peer when there are several", async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('a2', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('a3', 'ACTIVE', '["support"]');
    `);
    expect(await count("actor")).toBe(3);
  });
});

describe("the direction of failure is the safe one", () => {
  it("an unknown actor id still sees the real administrators", async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('a1', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('a2', 'ACTIVE', '["support"]');
    `);
    expect(await count("does-not-exist")).toBe(2);
  });

  it("an empty staff table returns 0 rather than throwing", async () => {
    expect(await count("anyone")).toBe(0);
  });

  it("reports 0 only when the table genuinely holds no other active admin", async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('actor', 'ACTIVE', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('susp', 'SUSPENDED', '["support"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('no-role', 'ACTIVE', '[]');
    `);
    expect(await count("actor")).toBe(0);
    await client.exec(`INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '["support"]')`);
    expect(await count("actor")).toBe(1);
  });
});

describe("an approver who cannot approve is not an approver", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('super', 'ACTIVE', '["super_admin"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('roleless', 'ACTIVE', '["support"]');
    `);
  });

  it("REGRESSION: a role-less peer does not make a finance action look approvable", async () => {
    expect(await count("super", "finance")).toBe(0);
  });

  it("but that same peer IS an approver for an action with no required role", async () => {
    expect(await count("super", null)).toBe(1);
    expect(await count("super")).toBe(1);
  });

  it("granting Finance Admin to the existing peer restores dual control, with no config", async () => {
    await client.query(`UPDATE staff_accounts SET roles = '["support","finance"]' WHERE id = 'roleless'`);
    expect(await count("super", "finance")).toBe(1);
  });

  it("a second super admin can approve anything, so the control applies again", async () => {
    await client.query(`UPDATE staff_accounts SET roles = '["super_admin"]' WHERE id = 'roleless'`);
    expect(await count("super", "finance")).toBe(1);
    expect(await count("super", "compliance")).toBe(1);
    expect(await count("super", "super")).toBe(1);
  });

  it("a finance admin cannot stand in for a compliance or super approver", async () => {
    await client.query(`UPDATE staff_accounts SET roles = '["support","finance"]' WHERE id = 'roleless'`);
    expect(await count("super", "compliance")).toBe(0);
    expect(await count("super", "super")).toBe(0);
  });

  it("a suspended eligible approver still does not count", async () => {
    await client.query(
      `UPDATE staff_accounts SET roles = '["support","finance"]', status = 'SUSPENDED' WHERE id = 'roleless'`,
    );
    expect(await count("super", "finance")).toBe(0);
  });
});

describe("this query and canApprove agree on every case", () => {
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
          INSERT INTO staff_accounts (id, status, roles) VALUES ('actor', 'ACTIVE', '["super_admin"]');
          INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '${JSON.stringify([...(flags.isSuperAdmin ? ["super_admin"] : []), ...(flags.isFinanceAdmin ? ["finance"] : []), ...(flags.isComplianceAdmin ? ["compliance"] : []), "support"])}');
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
    await client.exec(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('actor', 'ACTIVE', '["super_admin"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '["support"]');
    `);
    expect(await count("actor", "treasury" as any)).toBe(1);
  });
});

describe("the middleware and this query agree on what 0 means", () => {
  it("bypasses only on a strict numeric 0", async () => {
    const { requireDualControl, DUAL_CONTROL_ACTIONS } = await import("../fourEyes");

    await client.exec(`INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["support"]')`);

    const created: any[] = [];
    let bypassed = false;
    const middleware = requireDualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST, {
      store: {
        create: async (i: any) => { created.push(i); return 1; },
        findById: async () => null,
        claimForExecution: async () => true,
      } as any,
      actorOf: () => ({ id: "solo" }),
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

    expect(bypassed).toBe(true);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(428);
    expect(created).toHaveLength(0);
  });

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
    const r = await runBalanceAdjust(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["super_admin"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '["support"]');
    `);
    expect(r.bypassed).toBe(true);
    expect(r.nexted).toBe(false);
    expect(r.res.statusCode).toBe(428);
    expect(r.created).toHaveLength(0);
    expect(r.soleAdminRole).toBe("finance");

    const o = await runBalanceAdjust(``, { emergencyOverride: true });
    expect(o.nexted).toBe(true);
    expect(o.created).toHaveLength(0);
  });

  it("enforces once a peer who can actually approve exists, through the same real query", async () => {
    const r = await runBalanceAdjust(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["super_admin"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '["finance"]');
    `);
    expect(r.bypassed).toBe(false);
    expect(r.nexted).toBe(false);
    expect(r.res.statusCode).toBe(202);
    expect(r.created).toHaveLength(1);
  });

  it("a super admin is NOT exempt: a finance peer binds them exactly as before", async () => {
    const r = await runBalanceAdjust(`
      INSERT INTO staff_accounts (id, status, roles) VALUES ('solo', 'ACTIVE', '["super_admin"]');
      INSERT INTO staff_accounts (id, status, roles) VALUES ('peer', 'ACTIVE', '["finance"]');
    `);
    expect(r.res.statusCode).toBe(202);
    expect(r.created[0].actionKey).toBe("USER_BALANCE_ADJUST");
  });
});
