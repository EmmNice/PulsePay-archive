import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(__dirname, "..", "features", "support", "SupportChat.tsx"), "utf8");
const contract = readFileSync(join(__dirname, "..", "features", "support", "liveChatContract.ts"), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("customer web support uses persisted live sessions", () => {
  it("hydrates the current session and sends through the session API", () => {
    expect(code).toContain('"/api/support/chat/sessions"');
    expect(code).toContain("/api/support/chat/sessions/${id}");
    expect(code).toContain("/api/support/chat/sessions/${id}/messages");
    expect(code).not.toMatch(/"\/api\/support\/chat"\s*,\s*\{\s*message/);
    expect(code).not.toContain("history }");
  });

  it("models the authoritative lifecycle and honest subtitles", () => {
    for (const status of ["AI_ACTIVE", "ESCALATION_PENDING", "HUMAN_ACTIVE", "RESOLVED"]) {
      expect(`${code}\n${contract}`).toContain(`"${status}"`);
    }
    expect(source).toContain("AI Assistant Active");
    expect(source).toContain("Waiting for a support agent");
    expect(source).toContain("is on this chat");
    expect(source).toContain("This chat has been resolved");
  });

  it("prefers the additive v2 state and falls back to released status strings", () => {
    expect(code).toContain("normaliseLiveChatSession as normaliseSession");
    expect(code).toContain("parseLiveChatState as parseState");
    for (const legacy of ["WAITING_AGENT", "WITH_AGENT", "CLOSED"]) expect(contract).toContain(legacy);
  });

  it("renders customer, assistant, agent and persisted system messages without null bubbles", () => {
    expect(code).toContain('"customer" | "assistant" | "agent" | "system"');
    expect(code).toContain('message.author === "system"');
    expect(code).toContain('message.author === "agent"');
    expect(code).toContain("typeof message.text === \"string\"");
    expect(code).not.toContain("data.reply}");
  });

  it("uses ticketed realtime with a disconnected REST delta fallback", () => {
    expect(code).toContain("/ticket");
    expect(code).toContain("/api/support/chat/socket");
    expect(code).toContain("sinceSeq=${lastSeq.current}");
    expect(code).toMatch(/if \(live \|\| !session\?\.id \|\| session\.status === "RESOLVED"\) return;/);
    expect(code).toMatch(/void tick\(\);[\s\S]*setInterval/);
  });

  it("never invents a case and keeps failed drafts visible", () => {
    expect(source).not.toMatch(/created a support case|View case|ticketReference/i);
    const send = code.slice(code.indexOf("const send = useCallback"), code.indexOf("const closed"));
    expect(send).toMatch(/await reload\(\)\.catch\(\(\) => undefined\);[\s\S]*draftVersion\.current === submittedVersion[\s\S]*setInput\(""\)/);
    expect(send).toMatch(/catch \(error\)[\s\S]*setSendError/);
    expect(send).not.toMatch(/catch \(error\)[\s\S]*setInput\(""\)/);
    expect(source).toContain('data-testid="support-chat-error"');
  });
});

describe("customer web delivery ordering and retry identity", () => {
  it("ignores REST responses made obsolete by newer realtime state", () => {
    expect(code).toContain("const syncVersion = useRef(0)");
    expect(code).toMatch(/syncVersion\.current !== version/);
    expect(code).toMatch(/frame\.t === "hello"[\s\S]*\+\+syncVersion\.current/);
    expect(code).toContain("frameSessionId !== id");
  });

  it("keeps the same dedupe token until a logical send is confirmed or edited", () => {
    expect(code).toContain("pendingSend.current?.text === text");
    expect(code).toContain("clientToken: logicalSend.token");
    expect(code).toContain("pendingSend.current.text !== next.trim()");
    expect(code).toContain("draftVersion.current === submittedVersion");
  });
});
