import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(__dirname, "..", "components", "admin", "SupportLiveChat.tsx"),
  "utf8",
);
const DESK = readFileSync(
  join(__dirname, "..", "components", "admin", "SupportDesk.tsx"),
  "utf8",
);
const ADMIN = readFileSync(join(__dirname, "..", "pages", "Admin.tsx"), "utf8");
const code = SRC.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the detail socket is not torn down by parent renders", () => {
  it("keeps changing callbacks out of effect dependencies", () => {
    const deps = [...code.matchAll(/\}, \[([^\]]*)\]\);/g)].map((match) => match[1].trim());
    for (const dependency of deps) {
      expect(dependency, `an effect depends on ${dependency}`).not.toMatch(/onChanged|absorb|toast/);
    }
  });

  it("reaches current callbacks through refs", () => {
    expect(code).toContain("absorbRef.current");
    expect(code).toContain("onChangedRef.current");
    expect(code).toContain("loadDetailRef.current");
  });
});

describe("realtime is the fast path and persisted REST is recovery", () => {
  it("polls detail immediately while the socket is disconnected", () => {
    expect(code).toMatch(/if \(live \|\| loadingDetail\) return;/);
    expect(code).toContain("lastSeq.current");
    expect(code).toMatch(/void tick\(\);[\s\S]*setInterval/);
  });

  it("consumes the existing queue ticket and queue events", () => {
    expect(code).toContain('"/api/admin/support/live/ticket"');
    expect(code).toMatch(/frame\.t === "queue"/);
    expect(code).toContain('invalidateQueries({ queryKey: ["/api/admin/support/live"] })');
  });

  it("refreshes authoritative assignment details after a status event", () => {
    const status = code.slice(code.indexOf('frame.t === "status"'));
    expect(status.slice(0, 1_200)).toContain("loadDetailRef.current(lastSeq.current)");
  });
});

describe("the current queue is primary and cannot fail as false-empty", () => {
  it("uses the current pending count and faster recovery while customers wait", () => {
    expect(code).toContain("counts?.ESCALATION_PENDING");
    expect(code).not.toContain("WAITING_AGENT");
    expect(code).toContain("5_000");
    expect(code).toContain("12_000");
    expect(code).toContain("live-chat-waiting-banner");
  });

  it("renders queue and detail errors separately from empty state", () => {
    expect(SRC).toContain('data-testid="live-chat-queue-error"');
    expect(SRC).toContain('data-testid="live-chat-empty"');
    expect(SRC).toContain('data-testid="live-chat-detail-error"');
  });

  it("badges waiting live chats on the desk, and calls them out from any other tab", () => {
    expect(DESK).toContain("counts?.ESCALATION_PENDING");
    expect(DESK).toContain('label: "Live chat"');
    expect(DESK).toContain('data-testid="desk-live-waiting"');
  });

  it("old links to the AI support tab open the desk on live chat", () => {
    expect(ADMIN).toContain('initialTab={tab === "support-ai" ? "live" : "cases"}');
  });
});

describe("takeover and owner-only controls follow the backend", () => {
  it("uses explicit takeover and reports success only in onSuccess", () => {
    expect(code).toContain("/takeover");
    expect(code).not.toContain("/claim");
    expect(SRC).toContain("Take Over Chat");
    const mutation = code.slice(code.indexOf("const takeover = useMutation"), code.indexOf("const send = useMutation"));
    expect(mutation).toMatch(/onSuccess:[\s\S]*Chat taken over/);
    expect(mutation).toMatch(/onError:[\s\S]*setActionError/);
    expect(mutation).toContain("TAKEOVER_CONFLICT");
  });

  it("enables reply and resolve only for the authenticated owner", () => {
    expect(code).toMatch(/session\.agentStaffId === adminUserId/);
    expect(code).toMatch(/const canControl = session\?\.status === "HUMAN_ACTIVE" && mine/);
    expect(SRC).toMatch(/disabled=\{!canControl \|\| resolve\.isPending\}/);
    expect(SRC).toMatch(/disabled=\{!canControl \|\| !draft\.trim\(\) \|\| send\.isPending\}/);
    expect(SRC).toContain("Only ${session?.agentName");
  });

  it("reuses one staff reply token until the logical draft succeeds or changes", () => {
    expect(code).toContain("tokenForStaffDraft");
    expect(code).toContain("clientToken: logicalSend.token");
    expect(code).toContain("pendingSend.current = null");
    expect(code).toContain("staffDraftAfterEdit");
  });

  it("displays actual takeover, send and resolve errors", () => {
    expect(SRC).toContain('data-testid="live-chat-action-error"');
    expect(code).toMatch(/Could not take over[\s\S]*description: message/);
    expect(code).toMatch(/Could not send[\s\S]*description: message/);
    expect(code).toMatch(/Could not resolve[\s\S]*description: message/);
  });
});

describe("operators see the persisted dossier before acceptance", () => {
  it("renders masked identity and all handover context", () => {
    expect(SRC).toContain('data-testid="live-chat-dossier"');
    for (const label of [
      "Masked customer ID",
      "Masked account email",
      "Reference disposition",
      "Reference details",
      "Deterministic summary",
      "Issue description",
      "Troubleshooting already attempted",
      "Missing fields / information",
      "Escalation reason",
      "Recent transcript",
    ]) {
      expect(SRC).toContain(label);
    }
    expect(code).toContain("••••${id.slice(-4)}");
  });

  it("uses only backend agent names and never accepts a local identity", () => {
    expect(code).toContain("session?.agentName");
    expect(code).toContain("message.authorName");
    expect(code).not.toContain("agentRealName");
    expect(code).not.toMatch(/setAgentName|agentNameInput/);
  });
});

describe("detail responses cannot cross conversation boundaries", () => {
  it("guards every detail response by session and request generation", () => {
    expect(code).toContain("activeSessionId.current !== requestedSessionId");
    expect(code).toContain("detailVersion.current !== version");
    expect(code).toMatch(/frame\.t === "status"[\s\S]*\+\+detailVersion\.current/);
    expect(code).toContain("frameSessionId !== sessionId");
    expect(code).toMatch(/frame\.t === "hello"[\s\S]*setLive\(true\)/);
  });

  it("does not open realtime or polling before the initial detail is authoritative", () => {
    expect(code).toMatch(/if \(!session\) return;/);
    expect(code).toMatch(/if \(live \|\| loadingDetail\) return;/);
  });
});
