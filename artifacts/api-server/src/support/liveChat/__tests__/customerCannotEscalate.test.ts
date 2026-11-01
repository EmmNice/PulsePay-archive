import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(__dirname, "..", "routes.ts"), "utf8");
const workflow = readFileSync(join(__dirname, "..", "workflow.ts"), "utf8");
const store = readFileSync(join(__dirname, "..", "store.ts"), "utf8");

describe("backend-led professional support escalation", () => {
  const requestAgentHandler = (() => {
    const at = routes.indexOf('"/api/support/chat/sessions/:id/request-agent"');
    const end = routes.indexOf("app.post(", at + 1);
    return routes.slice(at, end > at ? end : undefined);
  })();

  it("keeps the legacy customer endpoint harmless", () => {
    expect(requestAgentHandler).toMatch(/HANDOFF_IS_ASSISTANT_LED/);
    expect(requestAgentHandler).not.toMatch(/createEscalation|takeOverSession/);
  });

  it("creates escalation only through shared deterministic policy", () => {
    expect(workflow).toContain("readyForStandardEscalation");
    expect(workflow).toMatch(/if \(shouldEscalate && !degraded\)/);
    expect(workflow).toContain("store.createEscalation");
    expect(store).toContain("escalationSnapshot(current.triageState)");
    expect(workflow).not.toMatch(/autoAssign/);
  });

  it("makes staff takeover and staff transfer the only HUMAN_ACTIVE transitions", () => {
    const takeoverStart = store.indexOf("export async function takeOverSession");
    const takeoverEnd = store.indexOf("export async function releaseSession", takeoverStart);
    const transferStart = store.indexOf("export async function transferSession");
    const takeover = store.slice(takeoverStart, takeoverEnd);
    const transfer = store.slice(transferStart);
    const elsewhere = store.slice(0, takeoverStart) + store.slice(takeoverEnd, transferStart);
    expect(takeover).toContain("SET status = 'HUMAN_ACTIVE'");
    // Passing a chat to a named person is a staff action too, and only the agent in the chat can do it.
    expect(transfer).toContain("SET status = 'HUMAN_ACTIVE'");
    expect(transfer).toContain('"NOT_CHAT_OWNER"');
    expect(elsewhere).not.toContain("SET status = 'HUMAN_ACTIVE'");
  });
});
