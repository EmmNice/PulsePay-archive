// The customer cannot summon a human; only the assistant escalates.
//
// The second screenshot showed the failure: the customer was handed to the team right after asking
// "Did I ask you to hand me over?" — the AI escalated on insistence rather than on the matter. On the
// server, the customer-facing request-agent endpoint must no longer flip a session to WAITING_AGENT;
// the only path there is the [HANDOVER] sentinel inside the messages handler.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(__dirname, "..", "routes.ts"), "utf8");

describe("the customer request-agent endpoint no longer escalates", () => {
  const handler = (() => {
    const at = routes.indexOf('"/api/support/chat/sessions/:id/request-agent"');
    expect(at).toBeGreaterThan(-1);
    // To the end of that app.post block.
    const end = routes.indexOf("app.post(", at + 1);
    return routes.slice(at, end > at ? end : undefined);
  })();

  it("returns a clear 'assistant-led' answer instead of flipping the status", () => {
    expect(handler).toMatch(/HANDOFF_IS_ASSISTANT_LED/);
    expect(handler).toMatch(/res\.status\(409\)/);
  });

  it("does not call requestAgent from the customer endpoint", () => {
    expect(handler).not.toMatch(/store\.requestAgent/);
    expect(handler).not.toMatch(/autoAssign/);
    expect(handler).not.toMatch(/publishStatus/);
  });

  it("still escalates from the assistant's [HANDOVER] inside the messages handler", () => {
    // The path that must survive: the model's sentinel is the only route to a human.
    const messages = routes.slice(routes.indexOf('"/api/support/chat/sessions/:id/messages"'));
    const block = messages.slice(0, messages.indexOf('"/api/support/chat/sessions/:id/request-agent"'));
    expect(block).toMatch(/if \(outcome\.handover\)/);
    expect(block).toMatch(/store\.requestAgent\(session\.id\)/);
  });
});
