import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(__dirname, "..", "routes.ts"), "utf8");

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

  it("creates the escalation only from a successful persisted assistant turn", () => {
    const messages = routes.slice(routes.indexOf('"/api/support/chat/sessions/:id/messages"'));
    const block = messages.slice(0, messages.indexOf('"/api/support/chat/sessions/:id/request-agent"'));
    expect(block).toMatch(/if \(outcome\.handover && replyPersisted\)/);
    expect(block).toMatch(/store\.createEscalation/);
    expect(block).not.toMatch(/autoAssign/);
  });

  it("runs AI only for AI_ACTIVE sessions", () => {
    expect(routes).toMatch(/current\.status !== "AI_ACTIVE"/);
    expect(routes).toMatch(/author: "assistant"/);
  });
});
