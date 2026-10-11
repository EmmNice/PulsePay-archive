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

  it("makes explicit admin takeover the only HUMAN_ACTIVE transition", () => {
    const takeoverStart = store.indexOf("export async function takeOverSession");
    const takeoverEnd = store.indexOf("export async function releaseSession", takeoverStart);
    const takeover = store.slice(takeoverStart, takeoverEnd);
    const outsideTakeover = store.slice(0, takeoverStart) + store.slice(takeoverEnd);
    expect(takeover).toContain("SET status = 'HUMAN_ACTIVE'");
    expect(outsideTakeover).not.toContain("SET status = 'HUMAN_ACTIVE'");
  });
});
