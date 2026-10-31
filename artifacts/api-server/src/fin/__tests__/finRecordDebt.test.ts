import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
  return { rows: [] as any[], dropWrites: false };
});

vi.mock("../debts.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../debts.js")>();
  return {
    ...real,
    upsertDebt: vi.fn(async (_userId: string, input: any) => {
      const d = real.validateDebt(input);
      const row = { id: store.rows.length + 1, ...d, updatedAt: "" };
      if (!store.dropWrites) {
        store.rows = store.rows.filter((r) => r.name.toLowerCase() !== d.name.toLowerCase());
        store.rows.push(row);
      }
      return row;
    }),
    listDebts: vi.fn(async () => store.rows),
  };
});

import { executeFinAction } from "../actionExecutor.js";

const ctx = { userId: "u1" };

beforeEach(() => {
  store.rows = [];
  store.dropWrites = false;
});

describe("record_debt", () => {
  it("saves the debts and reports success only after reading them back", async () => {
    const out = await executeFinAction({
      kind: "record_debt",
      payload: { debts: [{ name: "Carbon", balance: 150_000, monthlyRatePct: 5, minimumPayment: 0 }] },
      ctx,
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toContain("Carbon (₦150,000.00)");
    expect(out.message).toContain("nothing was paid");
    expect(store.rows).toHaveLength(1);
  });

  it("reports a failure when the write did not land, never a success", async () => {
    store.dropWrites = true;
    const out = await executeFinAction({
      kind: "record_debt",
      payload: { debts: [{ name: "Carbon", balance: 150_000 }] },
      ctx,
    });
    expect(out).toMatchObject({ ok: false, status: 500 });
  });

  it("refuses an invalid debt with the customer's message and writes nothing", async () => {
    const out = await executeFinAction({
      kind: "record_debt",
      payload: { debts: [{ name: "Carbon", balance: 150_000 }, { name: "", balance: 5 }] },
      ctx,
    });
    expect(out).toMatchObject({ ok: false, status: 400 });
    expect(store.rows).toEqual([]);
  });

  it("refuses an empty or oversized payload", async () => {
    expect((await executeFinAction({ kind: "record_debt", payload: {}, ctx })).ok).toBe(false);
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `L${i}`, balance: 1000 }));
    expect((await executeFinAction({ kind: "record_debt", payload: { debts: six }, ctx })).ok).toBe(false);
  });
});
