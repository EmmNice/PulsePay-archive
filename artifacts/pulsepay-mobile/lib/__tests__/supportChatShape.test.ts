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
const contract = readFileSync(join(__dirname, "..", "liveChatContract.ts"), "utf8");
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

describe("the server-authoritative support lifecycle", () => {
  it("prefers the additive v2 state while accepting released status strings", () => {
    for (const status of ["AI_ACTIVE", "ESCALATION_PENDING", "HUMAN_ACTIVE", "RESOLVED"]) {
      expect(contract).toContain(`'${status}'`);
    }
    for (const status of ["AI", "WAITING_AGENT", "WITH_AGENT", "CLOSED"]) {
      expect(contract).toContain(`${status}:`);
    }
    expect(hook).toContain("normaliseLiveChatSession as normaliseSession");
    expect(hook).toContain("parseLiveChatState as parseState");
  });

  it("separates pending from a connected agent", () => {
    expect(hook).toMatch(/waiting: session\?\.status === 'ESCALATION_PENDING'/);
    expect(hook).toMatch(/connected: session\?\.status === 'HUMAN_ACTIVE'/);
    expect(chat).toContain("Waiting for a support agent");
    expect(chat).toMatch(/session\.agentName \|\| 'A support agent'/);
    expect(chat).not.toContain("Bringing in a member of our team");
  });

  it("uses the required header title and honest status subtitles", () => {
    expect(chat).toContain('title="PulsePay Support"');
    expect(chat).toContain("'Usually replies in a few minutes'");
    expect(chat).toContain("'Waiting for a support agent'");
    expect(chat).toContain("'This chat has been resolved'");
  });

  it("resumes with REST deltas whenever realtime is disconnected", () => {
    expect(hook).toMatch(/if \(live \|\| !session\?\.id \|\| session\.status === 'RESOLVED'\) return;/);
    expect(hook).toContain("?sinceSeq=${lastSeq.current}");
    expect(hook).toMatch(/void tick\(\);[\s\S]*setInterval/);
  });

  it("shows load/send errors and does not clear a failed draft", () => {
    expect(chat).toContain('testID="chat-error"');
    const sendHandler = chat.slice(chat.indexOf("const onSend"), chat.indexOf("const onStartNew"));
    expect(sendHandler).toMatch(/await send\(text\);[\s\S]*draftVersion\.current === submittedVersion[\s\S]*setInput\(''\)/);
    expect(sendHandler).toMatch(/catch \(error\)[\s\S]*setSendError/);
    expect(sendHandler).not.toMatch(/catch \(error\)[\s\S]*setInput\(text\)/);
  });
});

describe("support delivery ordering and retry identity", () => {
  it("ignores obsolete REST responses after a newer socket event", () => {
    expect(hook).toContain("const syncVersion = useRef(0)");
    expect(hook).toMatch(/syncVersion\.current !== version/);
    expect(hook).toMatch(/frame\.t === 'hello'[\s\S]*\+\+syncVersion\.current/);
    expect(hook).toContain("frameSessionId !== id");
  });

  it("reuses one client token after an ambiguous failed send", () => {
    expect(hook).toContain("pendingSend.current?.text === body");
    expect(hook).toContain("clientToken: logicalSend.token");
    expect(hook).toContain("noteDraftChanged");
    expect(hook).toContain("pendingSend.current = null");
  });
});
