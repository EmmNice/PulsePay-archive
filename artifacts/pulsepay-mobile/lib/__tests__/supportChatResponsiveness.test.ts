import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const CHAT = fs.readFileSync(
  path.join(__dirname, "..", "..", "app", "support", "chat.tsx"),
  "utf8",
);

describe("nothing blocks the first paint", () => {
  it("renders the composer unconditionally", () => {
    const kav = CHAT.indexOf("<KeyboardAvoidingView");
    expect(kav).toBeGreaterThan(-1);
    const before = CHAT.slice(Math.max(0, kav - 200), kav);
    expect(before).not.toMatch(/\?\s*\($/);
    expect(before).not.toMatch(/:\s*\($/);
  });

  it("no longer probes an AI-availability endpoint to gate anything", () => {
    // The old offline banner existed only to offer a customer-initiated handoff. With escalation
    // now the assistant's job, the banner and its probe are gone.
    expect(CHAT).not.toMatch(/aiAvailable/);
    expect(CHAT).not.toMatch(/api\.get.*ai\/status/);
  });
});

describe("escalation is the assistant's, never the customer's", () => {
  it("has no offline banner offering a person", () => {
    expect(CHAT).not.toMatch(/banner-assistant-offline/);
    expect(CHAT).not.toMatch(/button-handoff-from-unavailable/);
  });

  it("has no in-thread 'Talk to a person' button", () => {
    expect(CHAT).not.toMatch(/button-request-agent/);
    expect(CHAT).not.toMatch(/Talk to a person/);
    expect(CHAT).not.toMatch(/withAssistant/);
  });

  it("the send handler only sends", () => {
    const send = CHAT.indexOf("await send(text)");
    expect(send).toBeGreaterThan(-1);
    expect(CHAT).not.toMatch(/wantsHuman/);
    expect(CHAT).not.toMatch(/requestAgent/);
  });

  it("does not raise a form or open a case", () => {
    expect(CHAT).not.toContain("HandoffForm");
    expect(CHAT).not.toContain("ticketReference");
  });

  it("leaves the text box usable whenever the composer is shown", () => {
    expect(CHAT).not.toMatch(/editable=\{/);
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
