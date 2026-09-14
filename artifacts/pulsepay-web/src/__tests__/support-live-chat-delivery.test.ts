/**
 * The agent console must show a customer's message without being reloaded.
 *
 * ## The bug this file exists to prevent returning
 *
 * The console sat on "Reconnecting…" permanently and delivered nothing. An agent had to reload the
 * page to see anything the customer had typed, and never saw the assistant hand a conversation over,
 * so every handover looked like something they had to do by hand.
 *
 * The cause was a dependency array. The socket effect listed `onChanged`, which the parent creates
 * inline, so it was a new function on every parent render — and the parent re-renders every twelve
 * seconds because the queue beside it polls on that interval.
 *
 * Connecting is asynchronous: it mints a ticket over HTTP first. So the twelve-second teardown
 * frequently arrived BEFORE the socket opened, cleanup set `closing = true`, the pending connect
 * returned early, and `onopen` never ran. `live` never became true. Nothing was ever delivered, and
 * nothing reported a fault — the console looked like it was trying.
 *
 * Asserted against the source because the property is structural: which identities a hook depends
 * on. Rendering the component would prove it connects once, not that it does not reconnect forever.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(
  join(__dirname, "..", "components", "admin", "SupportLiveChat.tsx"),
  "utf8",
);
/** Comments state the rule; only code can break it. */
const code = SRC.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the socket is not torn down by a parent render", () => {
  it("depends on sessionId and nothing else", () => {
    /*
     * The exact shape of the bug. Any callback identity in here — `onChanged`, `absorb`, `toast` —
     * reconnects the socket whenever the parent re-renders.
     */
    const deps = [...code.matchAll(/\}, \[([^\]]*)\]\);/g)].map((m) => m[1].trim());
    for (const d of deps) {
      expect(d, `an effect depends on ${d}`).not.toMatch(/onChanged|absorb|toast/);
    }
  });

  it("reaches the latest callbacks through refs instead", () => {
    expect(code).toContain("absorbRef.current");
    expect(code).toContain("onChangedRef.current");
    expect(code).toContain("toastRef.current");
    // And the refs are kept current on every render, or they would go stale.
    expect(code).toMatch(/absorbRef\.current = absorb/);
    expect(code).toMatch(/onChangedRef\.current = onChanged/);
  });

  it("does not reset the thread on anything but a change of conversation", () => {
    /*
     * The initial read clears `messages` and `lastSeq`. Re-running it for any other reason re-reads
     * the whole thread and flickers a conversation an agent may be mid-reply in.
     */
    const read = code.slice(code.indexOf("setMessages([]);"));
    const depsAt = read.indexOf("}, [");
    expect(read.slice(depsAt, depsAt + 20)).toContain("[sessionId]");
  });
});

describe("the socket is the fast path, not the only path", () => {
  it("polls the conversation while the socket is not connected", () => {
    /*
     * A reconnect loop cannot fix a socket that never connects — a proxy that does not pass an
     * upgrade through, or a ticket endpoint failing closed, leaves the agent watching a conversation
     * that silently stops updating while the customer types into it.
     */
    expect(code).toMatch(/if \(live\) return;/);
    expect(code).toMatch(/setInterval\(tick/);
    expect(code).toContain("sinceSeq=${lastSeq.current}");
  });

  it("stops polling the moment the socket is live", () => {
    // Otherwise every console doubles its own load on the API for no benefit.
    const poll = code.slice(code.indexOf("if (live) return;"));
    const depsAt = poll.indexOf("}, [");
    expect(poll.slice(depsAt, depsAt + 30)).toContain("[sessionId, live]");
  });

  it("keeps the session status current from the poll, not only from the socket", () => {
    /*
     * This is what made a handover look manual: the assistant flips the conversation to waiting, and
     * with no delivery the agent's open pane never showed it — so no Claim button appeared and they
     * concluded nothing had been handed over.
     */
    const poll = code.slice(code.indexOf("if (live) return;"));
    expect(poll.slice(0, 900)).toMatch(/setSession\(data\.session\)/);
  });

  it("does not let one malformed frame silently stop delivery", () => {
    // `onmessage` throwing does not close the socket, so the failure would be invisible.
    const onmessage = code.slice(code.indexOf("socket.onmessage"));
    expect(onmessage.slice(0, 500)).toMatch(/try \{[\s\S]*JSON\.parse/);
  });
});

describe("a waiting customer is impossible to miss", () => {
  it("says so above the list, not only as a badge on a row", () => {
    /*
     * The assistant has just promised the customer that somebody will join shortly. A status badge
     * three items down a list does not carry that.
     */
    expect(SRC).toMatch(/live-chat-waiting-banner/);
    expect(SRC).toMatch(/waiting to be picked up/);
  });

  it("reads the count by its real key", () => {
    /*
     * `queueCounts` groups by `status`, so the key is `WAITING_AGENT`. A friendlier-looking
     * `counts.waiting` reads perfectly and is always undefined — the banner would never appear and
     * the faster poll would never engage, with nothing failing to reveal it had never worked.
     */
    expect(code).toContain("counts?.WAITING_AGENT");
    expect(code).not.toMatch(/counts\?\.waiting\b/);
  });

  it("polls faster while somebody is waiting, and slower when idle", () => {
    // A console left open all day should not poll hard at a queue nobody is in.
    expect(code).toMatch(/refetchInterval: \(q\) =>/);
    expect(code).toContain("5_000");
    expect(code).toContain("12_000");
  });

  it("refreshes when the agent comes back to the tab", () => {
    expect(code).toContain("refetchOnWindowFocus: true");
  });
});
