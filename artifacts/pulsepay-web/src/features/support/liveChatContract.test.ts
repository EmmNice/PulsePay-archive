import { describe, expect, it } from "vitest";
import { normaliseLiveChatSession, parseLiveChatState } from "./liveChatContract";

describe("customer live-chat wire compatibility", () => {
  it.each([
    ["AI", "AI_ACTIVE"],
    ["WAITING_AGENT", "ESCALATION_PENDING"],
    ["WITH_AGENT", "HUMAN_ACTIVE"],
    ["CLOSED", "RESOLVED"],
  ] as const)("maps released %s status to %s", (legacy, expected) => {
    expect(parseLiveChatState(undefined, legacy)).toBe(expected);
  });

  it("prefers explicit v2 state in REST and WebSocket-shaped objects", () => {
    expect(normaliseLiveChatSession({ status: "WITH_AGENT", state: "RESOLVED", agentName: "Ada" }))
      .toEqual({ status: "RESOLVED", state: "RESOLVED", agentName: "Ada" });
    expect(parseLiveChatState("HUMAN_ACTIVE", "WAITING_AGENT")).toBe("HUMAN_ACTIVE");
  });
});
