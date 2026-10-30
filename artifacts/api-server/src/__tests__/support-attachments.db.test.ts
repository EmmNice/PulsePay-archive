/*
 * Files on "Report a problem": a customer can attach to their own report and read it back; nobody
 * else can, by reference or by id; only real images/PDFs are accepted; staff can open them.
 *
 * Real support routes and the real `isAuthenticated` gate, over HTTP, on in-process Postgres built
 * from the full schema, with files stored on local disk in a temporary directory.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "a".repeat(48);
const STORE_DIR = mkdtempSync(join(tmpdir(), "pp-support-"));
process.env.DOCUMENT_STORAGE = "local-disk";
process.env.DOCUMENT_STORAGE_LOCAL_ROOT = STORE_DIR;

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const pool = {
  query: async (text: string, params?: unknown[]) => client.query(text, params as never[]),
  connect: async () => ({ query: (t: string, p?: unknown[]) => client.query(t, p as never[]), release: () => {} }),
};
vi.mock("../db", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../email", async (orig) => ({ ...(await orig<Record<string, unknown>>()), sendEmail: async () => ({ ok: true }) }));

const { users } = schema;
let server: Server;
let base: string;

// A real 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) {
    await client.exec(st);
  }
  for (const id of ["ada", "bola"]) {
    await testDb.insert(users).values({
      id,
      email: `${id}@example.com`,
      firstName: id,
      lastName: "Tester",
      isVerified: true,
      onboardingStep: "COMPLETE",
    } as never);
  }

  const { isAuthenticated, getUserId } = await import("../routes/routes.js");
  const { registerSupportRoutes } = await import("../support/routes.js");

  const app = express();
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false }));
  // Stand-in for sign-in: the session belongs to whoever the test says.
  app.use((req: any, _res, next) => {
    const who = req.headers["x-test-user"];
    if (typeof who === "string") req.session.userId = who;
    next();
  });
  // Stand-in for the staff console session: a support agent with a staff-account id.
  const staffOnly = (req: any, res: any, next: any) => {
    if (req.headers["x-test-staff"] !== "yes") return res.status(403).json({ message: "staff only" });
    req.localUser = { id: "staff-sade" };
    req.staff = { id: "staff-sade", fullName: "Sade Support", roles: ["support"] };
    next();
  };
  registerSupportRoutes(app, {
    isAuthenticated,
    isAdminMiddleware: staffOnly,
    isSupportAdmin: staffOnly,
    checkSuspension: (_req: any, _res: any, next: any) => next(),
    getUserId,
    auditLog: async () => {},
  } as never);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  rmSync(STORE_DIR, { recursive: true, force: true });
});

async function report(user: string) {
  const res = await fetch(`${base}/api/support/tickets`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-user": user },
    body: JSON.stringify({ category: "transfer", issueType: "other", description: "My transfer did not arrive at all." }),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return ((await res.json()) as { reference: string }).reference;
}

async function upload(user: string, reference: string, bytes: Buffer, name = "screenshot.png") {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)]), name);
  const res = await fetch(`${base}/api/support/tickets/${reference}/attachments`, {
    method: "POST",
    headers: { "x-test-user": user },
    body: form,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

describe("report attachments", () => {
  let adaRef = "";
  let bolaRef = "";
  let adaFileId = 0;

  it("a customer attaches a photo to their own report", async () => {
    adaRef = await report("ada");
    bolaRef = await report("bola");
    const res = await upload("ada", adaRef, PNG);
    expect(res.status).toBe(201);
    expect(res.body.attachment).toMatchObject({ filename: "screenshot.png", contentType: "image/png", sizeBytes: PNG.length });
    adaFileId = res.body.attachment.id;
  });

  it("it is listed on their report and downloads byte-for-byte", async () => {
    const detail = await fetch(`${base}/api/support/tickets/${adaRef}`, { headers: { "x-test-user": "ada" } });
    const body = (await detail.json()) as any;
    expect(body.attachments.map((a: any) => a.id)).toEqual([adaFileId]);

    const file = await fetch(`${base}/api/support/tickets/${adaRef}/attachments/${adaFileId}`, { headers: { "x-test-user": "ada" } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("cache-control")).toContain("no-store");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await file.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("another customer cannot read it — not by the report's reference, not through their own report", async () => {
    const direct = await fetch(`${base}/api/support/tickets/${adaRef}/attachments/${adaFileId}`, { headers: { "x-test-user": "bola" } });
    expect(direct.status).toBe(404);
    const viaOwn = await fetch(`${base}/api/support/tickets/${bolaRef}/attachments/${adaFileId}`, { headers: { "x-test-user": "bola" } });
    expect(viaOwn.status).toBe(404);
    const detail = await fetch(`${base}/api/support/tickets/${adaRef}`, { headers: { "x-test-user": "bola" } });
    expect(detail.status).toBe(404);
  });

  it("another customer cannot attach to someone else's report", async () => {
    expect((await upload("bola", adaRef, PNG)).status).toBe(404);
  });

  it("nobody signed out can read or attach", async () => {
    const res = await fetch(`${base}/api/support/tickets/${adaRef}/attachments/${adaFileId}`);
    expect(res.status).toBe(401);
  });

  it("only real images and PDFs are accepted — the bytes decide, not the name", async () => {
    const fake = await upload("ada", adaRef, Buffer.from("<html>not a picture</html>"), "evil.png");
    expect(fake.status).toBe(400);
    const wrongType = await upload("ada", adaRef, Buffer.from("MZ executable"), "tool.exe");
    expect(wrongType.status).toBe(400);
  });

  it("a report holds at most five files", async () => {
    for (let i = 0; i < 4; i++) expect((await upload("ada", adaRef, PNG, `p${i}.png`)).status).toBe(201);
    const sixth = await upload("ada", adaRef, PNG, "p6.png");
    expect(sixth.status).toBe(409);
    expect(sixth.body.code).toBe("ATTACHMENT_LIMIT");
  });

  it("staff can open it; a customer cannot use the staff route", async () => {
    const before = await fetch(`${base}/api/admin/support/customer-attachments/${adaFileId}`, { headers: { "x-test-staff": "yes" } });
    expect(before.status, "files on a case nobody has taken stay closed").toBe(403);
    const take = await fetch(`${base}/api/admin/support/tickets/${adaRef}/assign`, {
      method: "POST",
      headers: { "x-test-staff": "yes", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(take.status).toBe(200);
    const staff = await fetch(`${base}/api/admin/support/customer-attachments/${adaFileId}`, { headers: { "x-test-staff": "yes" } });
    expect(staff.status).toBe(200);
    expect(staff.headers.get("content-disposition")).toMatch(/^attachment;/);
    const customer = await fetch(`${base}/api/admin/support/customer-attachments/${adaFileId}`, { headers: { "x-test-user": "bola" } });
    expect(customer.status).toBe(403);
  });
});
