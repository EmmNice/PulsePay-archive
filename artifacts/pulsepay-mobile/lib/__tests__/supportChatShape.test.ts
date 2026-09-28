// The support chat looks and behaves like real support:
//   - closing is terminal and the composer is gone, not merely disabled;
//   - there is always a way to start a new chat — from the closed bar AND from the header;
//   - the customer never summons a person; the assistant decides.
//
// These are source-shape assertions (the screen is a large RN component); they pin the structure the
// screenshots were about so it cannot quietly regress.

import { describe, expect, it } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const chat = readFileSync(join(__dirname, "..", "..", "app", "support", "chat.tsx"), "utf8");
const hook = readFileSync(join(__dirname, "..", "liveChat.ts"), "utf8");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const chatCode = strip(chat);

describe("starting a new chat is always reachable", () => {
  it("offers it in the header once a session exists", () => {
    expect(chat).toMatch(/button-header-new-chat/);
    // The onPress sits a few attributes above the testID on the same element; take a window around it.
    const at = chat.indexOf("button-header-new-chat");
    const around = chat.slice(at - 300, at + 100);
    expect(around).toMatch(/onPress=\{onStartNew\}/);
    // Only shown once a session exists (the header has nothing to reset before then).
    expect(around).toMatch(/!!session &&/);
  });

  it("still offers it from the closed bar", () => {
    expect(chat).toMatch(/button-start-new-chat/);
  });

  it("both point at the same handler", () => {
    expect([...chat.matchAll(/onPress=\{onStartNew\}/g)].length).toBeGreaterThanOrEqual(2);
  });

  it("asks the server for a genuinely fresh thread, not the current one", () => {
    // open(true) -> POST { fresh: true } -> startNewSessionFor. Without the flag the server hands
    // back the still-open session and the button looks dead.
    expect(hook).toMatch(/await open\(true\)/);
    expect(hook).toMatch(/fresh \? \{ fresh: true \} : \{\}/);
  });
});

describe("closing is terminal", () => {
  it("swaps the composer for the closed bar rather than disabling it", () => {
    const closedBranch = chatCode.slice(chatCode.indexOf("{closed ? ("));
    expect(closedBranch.slice(0, 900)).not.toMatch(/<TextInput/);
    expect(chat).toMatch(/chat-closed-bar/);
  });

  it("refuses to send on a closed thread even if a composer were shown", () => {
    expect(chatCode).toMatch(/if \(!text \|\| sending \|\| closed\) return;/);
  });
});

describe("only the assistant escalates", () => {
  it("has no customer-facing way to request a person", () => {
    expect(chat).not.toMatch(/button-request-agent/);
    expect(chat).not.toMatch(/button-handoff-from-unavailable/);
    expect(chat).not.toMatch(/Talk to a person/);
    expect(chatCode).not.toMatch(/requestAgent/);
    expect(chatCode).not.toMatch(/wantsHuman/);
  });

  it("the typed-intent heuristic module is deleted, not merely unused", () => {
    expect(existsSync(join(__dirname, "..", "humanHandoffIntent.ts"))).toBe(false);
  });

  it("the hook exposes no requestAgent", () => {
    expect(hook).not.toMatch(/requestAgent/);
  });
});
