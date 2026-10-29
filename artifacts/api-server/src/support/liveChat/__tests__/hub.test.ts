import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  messages: [] as any[],
  session: {
    id: 7,
    userId: "customer-1",
    status: "HUMAN_ACTIVE",
    title: null,
    preview: null,
    agentStaffId: "staff-1",
    agentName: "Ada Obi",
    waitingSince: null,
    claimedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
  },
}));

vi.mock("../../../db.js", () => ({
  pool: { query: vi.fn(async () => { throw new Error("listener unavailable"); }) },
}));
vi.mock("../store.js", () => ({
  CHAT_NOTIFY_CHANNEL: "support_chat",
  messagesSince: vi.fn(async (_id: number, since: number, limit: number) =>
    state.messages.filter((m) => m.seq > since).slice(0, limit)),
  sessionById: vi.fn(async () => state.session),
}));

const hub = await import("../hub.js");

function socket(kind: "customer" | "staff", id: string, sessionId = 7) {
  const frames: any[] = [];
  return {
    frames,
    value: {
      id,
      kind,
      sessionId,
      lastSeq: 0,
      send: (frame: any) => frames.push(frame),
      close: () => {},
    },
  };
}

beforeEach(() => {
  hub.resetHub();
  state.messages = [{
    id: 1,
    sessionId: 7,
    seq: 1,
    author: "agent",
    authorStaffId: "staff-1",
    authorName: "Ada Obi",
    text: "Hello",
    createdAt: "2026-01-01T00:00:00.000Z",
  }];
});

describe("live-chat realtime contracts", () => {
  it("removes internal staff ids from customer frames but retains them for authorized staff", async () => {
    const customer = socket("customer", "customer");
    const staff = socket("staff", "staff");
    await hub.pumpSocket(customer.value);
    await hub.pumpSocket(staff.value);
    expect(customer.frames[0].message).toMatchObject({ authorName: "Ada Obi", text: "Hello" });
    expect(customer.frames[0].message.authorStaffId).toBeUndefined();
    expect(staff.frames[0].message.authorStaffId).toBe("staff-1");
  });

  it("publishes persisted status to the customer and a safe queue event to a queue-only staff subscriber", async () => {
    const customer = socket("customer", "customer");
    const staff = socket("staff", "queue-staff", 0);
    hub.subscribe(customer.value);
    hub.subscribe(staff.value);
    await hub.publishStatus(7);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(customer.frames).toContainEqual({
      t: "status", sessionId: 7, status: "WITH_AGENT", state: "HUMAN_ACTIVE",
      contractVersion: 2, agentName: "Ada Obi", agentPhotoUrl: null,
    });
    expect(staff.frames).toContainEqual({
      t: "queue", sessionId: 7, status: "HUMAN_ACTIVE", updatedAt: state.session.updatedAt,
    });
    expect(JSON.stringify(staff.frames)).not.toContain("customer-1");
  });
});
