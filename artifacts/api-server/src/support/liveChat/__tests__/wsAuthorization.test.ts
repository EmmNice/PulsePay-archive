import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import WebSocket from "ws";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "ws-authorization-test-secret";
const pg = new PGlite();
const pool = {
  query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
  connect: async () => ({ query: (text: string, params?: unknown[]) => pg.query(text, params as any[]), release: () => {}, on: () => {} }),
};
let staffAccount: any = { status: "ACTIVE", roles: ["support"] };
vi.mock("../../../db.js", () => ({ pool, db: {} }));
vi.mock("../../../db", () => ({ pool, db: {} }));
vi.mock("../../../staff/staffAccounts.js", () => ({
  getStaffAccountById: async () => staffAccount,
  staffConsoleAccess: (account: any) => ({ ok: account?.status === "ACTIVE" }),
}));

const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const store = await import("../store.js");
const { mintQueueTicket, mintTicket } = await import("../ticket.js");
const { attachLiveChatSockets, hasSupportChatAccess } = await import("../wsServer.js");
const { stopChatListener } = await import("../hub.js");
let server: Server;
let socketBase = "";
let sessionId = 0;

function openSocket(ticket: string): Promise<{ ws: WebSocket; frame: any }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${socketBase}?ticket=${encodeURIComponent(ticket)}`);
    ws.once("message", (raw) => resolve({ ws, frame: JSON.parse(String(raw)) }));
    ws.once("unexpected-response", (_req, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    ws.once("error", reject);
  });
}

function rejectedStatus(ticket: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${socketBase}?ticket=${encodeURIComponent(ticket)}`);
    ws.once("unexpected-response", (_req, response) => resolve(response.statusCode ?? 0));
    ws.once("open", () => { ws.close(); reject(new Error("socket unexpectedly opened")); });
    ws.once("error", () => {});
  });
}

beforeAll(async () => {
  for (const command of supportAiCommands()) await pg.query(command);
  sessionId = (await store.openSessionFor("customer-1")).id;
  server = createServer();
  attachLiveChatSockets(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  socketBase = `ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/support/chat/socket`;
}, 60_000);

afterAll(async () => {
  await stopChatListener();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pg.close();
});

describe("live-chat websocket authorization", () => {
  it("allows only active support or super-admin staff", () => {
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["support"] })).toBe(true);
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["super_admin"] })).toBe(true);
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["finance"] })).toBe(false);
    expect(hasSupportChatAccess({ status: "SUSPENDED", roles: ["support"] })).toBe(false);
  });

  it("performs a real upgrade with the additive customer state contract and rejects replay", async () => {
    const ticket = mintTicket("customer", "customer-1", sessionId)!;
    const first = await openSocket(ticket);
    expect(first.frame).toMatchObject({
      t: "hello", sessionId, status: "AI", state: "AI_ACTIVE", contractVersion: 2,
    });
    first.ws.close();
    await expect(rejectedStatus(ticket)).resolves.toBe(401);
  });

  it("rejects wrong customer ownership and revoked staff at upgrade time", async () => {
    await expect(rejectedStatus(mintTicket("customer", "customer-2", sessionId)!)).resolves.toBe(401);
    staffAccount = { status: "SUSPENDED", roles: ["support"] };
    await expect(rejectedStatus(mintQueueTicket("staff-1")!)).resolves.toBe(401);
    staffAccount = { status: "ACTIVE", roles: ["support"] };
  });

  it("keeps queue tickets audience-scoped and single-use", async () => {
    const ticket = mintQueueTicket("staff-1")!;
    const first = await openSocket(ticket);
    expect(first.frame).toMatchObject({ t: "queue_hello" });
    first.ws.close();
    await expect(rejectedStatus(ticket)).resolves.toBe(401);
  });
});
