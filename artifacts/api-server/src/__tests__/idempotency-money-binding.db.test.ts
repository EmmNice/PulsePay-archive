import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import express from "express";
import type { Server } from "http";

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

const { idempotent, bindMoneyInFlight, fingerprintOf, countIndeterminateKeys } = await import(
  "../idempotency.js"
);

const USER = "user-buyer";

interface KeyRow {
  id: number;
  state: string;
  money_ref: string | null;
  scope: string;
}

async function keys(): Promise<KeyRow[]> {
  const r = await client.query<KeyRow>(
    `SELECT id, state, money_ref, scope FROM idempotency_keys ORDER BY id`,
  );
  return r.rows;
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE idempotency_keys (
      id              serial PRIMARY KEY,
      user_id         text NOT NULL,
      scope           text NOT NULL,
      request_key     text NOT NULL,
      fingerprint     text NOT NULL,
      state           text NOT NULL DEFAULT 'in_progress',
      response_status integer,
      response_body   text,
      money_ref       text,
      created_at      timestamp NOT NULL DEFAULT now(),
      settled_at      timestamp
    );
    CREATE UNIQUE INDEX idempotency_keys_user_scope_key_idx
      ON idempotency_keys (user_id, scope, request_key);
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`DELETE FROM idempotency_keys;`);
});

function buildApp(opts: {
  scope: string;
  bind: boolean;
  hang: boolean;
  onDebit?: () => void;
}): { app: express.Express; debits: () => number } {
  let debitCount = 0;
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.session = { userId: USER };
    next();
  });
  app.post(
    "/pay",
    idempotent(opts.scope, fingerprintOf({ body: ["amount", "target"] })),
    async (req: any, res) => {
      debitCount += 1;
      opts.onDebit?.();

      if (opts.bind) {
        await bindMoneyInFlight(req, `${opts.scope}:tx=${debitCount}`);
      }

      if (opts.hang) {
        await new Promise((r) => setTimeout(r, 3000));
      }
      res.status(201).json({ ok: true, debits: debitCount });
    },
  );
  return { app, debits: () => debitCount };
}

async function listen(app: express.Express): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      resolve({ server, port });
    });
  });
}

async function postThenAbort(port: number, body: unknown, abortAfterMs: number): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), abortAfterMs);
  try {
    await fetch(`http://127.0.0.1:${port}/pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
  } finally {
    clearTimeout(timer);
  }
  await new Promise((r) => setTimeout(r, 300));
}

async function post(port: number, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

describe("a bound key survives the connection dropping", () => {
  it("parks the key as indeterminate instead of deleting it", async () => {
    const { app } = buildApp({ scope: "bill.electricity", bind: true, hang: true });
    const { server, port } = await listen(app);
    try {
      await postThenAbort(port, { amount: 1000, target: "meter-1" }, 400);

      const rows = await keys();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.state).toBe("indeterminate");
      expect(rows[0]!.money_ref).toBe("bill.electricity:tx=1");
    } finally {
      server.close();
    }
  });

  it("refuses the retry with 409 rather than debiting a second time", async () => {
    const { app, debits } = buildApp({ scope: "bill.electricity", bind: true, hang: true });
    const { server, port } = await listen(app);
    try {
      const body = { amount: 1000, target: "meter-1" };
      await postThenAbort(port, body, 400);
      expect(debits()).toBe(1);

      const retry = await post(port, body);

      expect(retry.status).toBe(409);
      expect(debits()).toBe(1);
    } finally {
      server.close();
    }
  });

  it("does not leave the parked key sweepable, because it is an unreconciled payment", async () => {
    const { purgeExpiredIdempotencyKeys } = await import("../idempotency.js");
    const { app } = buildApp({ scope: "bill.airtime", bind: true, hang: true });
    const { server, port } = await listen(app);
    try {
      await postThenAbort(port, { amount: 500, target: "0803" }, 400);
      await client.exec(`UPDATE idempotency_keys SET created_at = now() - interval '400 days'`);

      await purgeExpiredIdempotencyKeys();

      const rows = await keys();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.state).toBe("indeterminate");
    } finally {
      server.close();
    }
  });

  it("surfaces the parked key to whoever reconciles it", async () => {
    const { app } = buildApp({ scope: "bill.cable", bind: true, hang: true });
    const { server, port } = await listen(app);
    try {
      expect(await countIndeterminateKeys()).toBe(0);
      await postThenAbort(port, { amount: 19000, target: "smartcard-1" }, 400);
      expect(await countIndeterminateKeys()).toBe(1);
    } finally {
      server.close();
    }
  });
});

describe("an unbound key keeps the previous behaviour exactly", () => {
  it("is released on close, so a request that moved nothing can be retried", async () => {
    const { app } = buildApp({ scope: "vault.deposit", bind: false, hang: true });
    const { server, port } = await listen(app);
    try {
      await postThenAbort(port, { amount: 100, target: "vault-1" }, 400);

      expect(await keys()).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it("lets the customer retry and succeed after the release", async () => {
    const { app, debits } = buildApp({ scope: "vault.deposit", bind: false, hang: false });
    const { server, port } = await listen(app);
    try {
      const body = { amount: 100, target: "vault-1" };
      const first = await post(port, body);
      expect(first.status).toBe(201);
      const replay = await post(port, body);
      expect(replay.status).toBe(201);
      expect(debits()).toBe(1);
    } finally {
      server.close();
    }
  });
});

describe("the happy path is unchanged", () => {
  it("completes and replays a bound request that did answer", async () => {
    const { app, debits } = buildApp({ scope: "bill.data", bind: true, hang: false });
    const { server, port } = await listen(app);
    try {
      const body = { amount: 1000, target: "0803" };
      const first = await post(port, body);
      expect(first.status).toBe(201);

      const rows = await keys();
      expect(rows[0]!.state).toBe("completed");
      expect(rows[0]!.money_ref).toBe("bill.data:tx=1");

      const replay = await post(port, body);
      expect(replay.status).toBe(201);
      expect(debits()).toBe(1);
    } finally {
      server.close();
    }
  });
});

describe("bindMoneyInFlight is safe to call anywhere", () => {
  it("is a no-op when no idempotency claim is active", async () => {
    await expect(bindMoneyInFlight({}, "bill.airtime:tx=1")).resolves.toBeUndefined();
    expect(await keys()).toHaveLength(0);
  });

  it("cannot be driven from a request body", async () => {
    const forged: any = { "pulsepay.idempotencyClaim": { rowId: 1, scope: "x", moneyRef: null } };
    await bindMoneyInFlight(forged, "bill.airtime:tx=999");
    expect(await keys()).toHaveLength(0);
  });
});
