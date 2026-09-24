import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const CHAT = fs.readFileSync(
  path.join(__dirname, "..", "..", "app", "support", "chat.tsx"),
  "utf8",
);

describe("nothing blocks the first paint", () => {
  it("has no full-screen spinner branch on the status probe", () => {
    expect(CHAT).not.toMatch(/aiAvailable === null \?/);
    expect(CHAT).not.toMatch(/styles\.centered/);
  });

  it("does not replace the screen when the assistant is offline", () => {
    expect(CHAT).not.toMatch(/Support chat is unavailable/);
    expect(CHAT).not.toMatch(/styles\.unavailableTitle/);
  });

  it("renders the composer unconditionally", () => {
    const kav = CHAT.indexOf("<KeyboardAvoidingView");
    expect(kav).toBeGreaterThan(-1);
    const before = CHAT.slice(Math.max(0, kav - 200), kav);
    expect(before).not.toMatch(/\?\s*\($/);
    expect(before).not.toMatch(/:\s*\($/);
  });
});

describe("offline degrades, it does not remove", () => {
  it("shows a banner rather than a page", () => {
    expect(CHAT).toMatch(/banner-assistant-offline/);
    expect(CHAT).toMatch(/aiAvailable === false && !withAgent && !closed && \(/);
  });

  it("keeps the escalation reachable from the banner", () => {
    const banner = CHAT.slice(CHAT.indexOf("banner-assistant-offline"));
    expect(banner.slice(0, 700)).toMatch(/button-handoff-from-unavailable/);
    expect(banner.slice(0, 700)).toMatch(/Talk to a person/);
    expect(banner.slice(0, 700)).toMatch(/onRequestAgent/);
  });

  it("never fabricates a turn nobody said", () => {
    expect(CHAT).not.toMatch(/if \(aiAvailable === false\)/);
    expect(CHAT).not.toMatch(/I'm offline at the moment/);
    expect(CHAT).not.toMatch(/Sorry, I'm having trouble right now/);
    expect([...CHAT.matchAll(/aiAvailable/g)].length).toBeLessThan(8);
  });

  it("leaves the text box usable at all times", () => {
    expect(CHAT).not.toMatch(/editable=\{/);
  });
});

describe("asking for a person fetches a person", () => {
  it("sends the message first, then escalates directly", () => {
    const send = CHAT.indexOf("await send(text)");
    const keyword = CHAT.indexOf("if (wantsHuman(text)) await requestAgent()");
    expect(send).toBeGreaterThan(-1);
    expect(keyword).toBeGreaterThan(send);
  });

  it("does not raise a form or open a case", () => {
    expect(CHAT).not.toContain("HandoffForm");
    expect(CHAT).not.toContain("ticketReference");
  });

  it("offers an explicit way through while the assistant is handling it", () => {
    expect(CHAT).toMatch(/button-request-agent/);
    expect(CHAT).toMatch(/withAssistant && \(/);
  });
});

describe("no dead styles left behind", () => {
  it("every style key defined is referenced", () => {
    const block = CHAT.slice(CHAT.indexOf("StyleSheet.create({"));
    const defined = [...block.matchAll(/^\s{2}([A-Za-z][\w]*):\s/gm)].map((m) => m[1]);
    expect(defined.length).toBeGreaterThan(5);
    const unused = defined.filter((key) => !CHAT.includes(`styles.${key}`));
    expect(unused).toEqual([]);
  });
});
