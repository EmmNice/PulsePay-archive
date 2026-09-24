import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(__dirname, "..", "components", "admin", "SupportLiveChat.tsx"),
  "utf8",
);
const code = SRC.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the socket is not torn down by a parent render", () => {
  it("depends on sessionId and nothing else", () => {
    const deps = [...code.matchAll(/\}, \[([^\]]*)\]\);/g)].map((m) => m[1].trim());
    for (const d of deps) {
      expect(d, `an effect depends on ${d}`).not.toMatch(/onChanged|absorb|toast/);
    }
  });

  it("reaches the latest callbacks through refs instead", () => {
    expect(code).toContain("absorbRef.current");
    expect(code).toContain("onChangedRef.current");
    expect(code).toContain("toastRef.current");
    expect(code).toMatch(/absorbRef\.current = absorb/);
    expect(code).toMatch(/onChangedRef\.current = onChanged/);
  });

  it("does not reset the thread on anything but a change of conversation", () => {
    const read = code.slice(code.indexOf("setMessages([]);"));
    const depsAt = read.indexOf("}, [");
    expect(read.slice(depsAt, depsAt + 20)).toContain("[sessionId]");
  });
});

describe("the socket is the fast path, not the only path", () => {
  it("polls the conversation while the socket is not connected", () => {
    expect(code).toMatch(/if \(live\) return;/);
    expect(code).toMatch(/setInterval\(tick/);
    expect(code).toContain("sinceSeq=${lastSeq.current}");
  });

  it("stops polling the moment the socket is live", () => {
    const poll = code.slice(code.indexOf("if (live) return;"));
    const depsAt = poll.indexOf("}, [");
    expect(poll.slice(depsAt, depsAt + 30)).toContain("[sessionId, live]");
  });

  it("keeps the session status current from the poll, not only from the socket", () => {
    const poll = code.slice(code.indexOf("if (live) return;"));
    expect(poll.slice(0, 900)).toMatch(/setSession\(data\.session\)/);
  });

  it("does not let one malformed frame silently stop delivery", () => {
    const onmessage = code.slice(code.indexOf("socket.onmessage"));
    expect(onmessage.slice(0, 500)).toMatch(/try \{[\s\S]*JSON\.parse/);
  });
});

describe("a waiting customer is impossible to miss", () => {
  it("says so above the list, not only as a badge on a row", () => {
    expect(SRC).toMatch(/live-chat-waiting-banner/);
    expect(SRC).toMatch(/waiting to be picked up/);
  });

  it("reads the count by its real key", () => {
    expect(code).toContain("counts?.WAITING_AGENT");
    expect(code).not.toMatch(/counts\?\.waiting\b/);
  });

  it("polls faster while somebody is waiting, and slower when idle", () => {
    expect(code).toMatch(/refetchInterval: \(q\) =>/);
    expect(code).toContain("5_000");
    expect(code).toContain("12_000");
  });

  it("refreshes when the agent comes back to the tab", () => {
    expect(code).toContain("refetchOnWindowFocus: true");
  });
});
