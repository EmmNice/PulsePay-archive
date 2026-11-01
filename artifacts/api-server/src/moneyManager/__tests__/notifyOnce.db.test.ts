import { describe, it, expect, beforeAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
for (const path of ["../../db", "../../db.js"]) {
  vi.doMock(path, () => ({
    get db() {
      return testDb;
    },
    pool: {},
  }));
}
const notifyUser = vi.fn(async () => ({ inAppWritten: true, queued: true, duplicate: false }));
vi.doMock("../../notifications/notifyUser.js", () => ({ notifyUser }));

const { ensureMoneyManagerSchema } = await import("../schema.js");
const { notifyOnce } = await import("../sweep.js");

beforeAll(async () => {
  await ensureMoneyManagerSchema();
});

describe("Money Manager notifications are sent once", () => {
  it("writes the in-app notice and push once, however many sweeps run", async () => {
    const input = { userId: "u-ada", title: "Bill reminder", body: "DStv is due tomorrow.", dedupeKey: "mm-bill:1:2026-10-31" };
    const results = [];
    for (let run = 0; run < 4; run++) results.push(await notifyOnce(input));
    expect(results).toEqual([true, false, false, false]);
    expect(notifyUser).toHaveBeenCalledTimes(1);
  });

  it("still sends a new reminder for the next due date", async () => {
    expect(await notifyOnce({ userId: "u-ada", title: "Bill reminder", body: "x", dedupeKey: "mm-bill:1:2026-11-30" })).toBe(true);
  });
});
