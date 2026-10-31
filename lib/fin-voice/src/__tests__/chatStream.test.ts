import { describe, expect, it } from "vitest";

import { askFin, type FinChatDeps, type StreamingResponse } from "../chatStream";

/*
 * A scripted server and network. Each attempt follows one script entry:
 *   - "drop-after:N"   stream N events then the connection resets;
 *   - "stall-after:N"  stream N events then go silent;
 *   - "ok"             stream everything;
 *   - "504"            the edge answers with an HTML 504;
 *   - "throw"          the request fails before any response (no route to host);
 *   - "json"           an old server answering with plain JSON.
 * `probe` answers from `online()`.
 */
const EVENTS = [
  { type: "start", requestId: "x" },
  { type: "sentence", index: 0, text: "Clear Fairmoney first." },
  { type: "ping" },
  { type: "sentence", index: 1, text: "It charges 10% a month." },
  { type: "final", status: 200, reply: "Clear Fairmoney first. It charges 10% a month.", sentences: ["Clear Fairmoney first.", "It charges 10% a month."], actions: [{ id: "fa_1" }] },
];

function server(script: string[], opts: { online?: () => boolean } = {}) {
  const bodies: Record<string, unknown>[] = [];
  let attempt = 0;
  let probes = 0;
  const deps: FinChatDeps = {
    async post(body, signal) {
      bodies.push(body);
      const step = script[Math.min(attempt++, script.length - 1)]!;
      if (step === "throw") throw new TypeError("Network request failed");
      if (step === "504") {
        return { status: 504, contentType: "text/html", chunks: (async function* () { yield "<html>504 Gateway Time-out</html>"; })() };
      }
      if (step === "json") {
        return { status: 200, contentType: "application/json", chunks: (async function* () { yield JSON.stringify({ reply: "Old server reply." }); })() };
      }
      const [mode, n] = step.split(":");
      const limit = n ? Number(n) : EVENTS.length;
      async function* chunks(): AsyncGenerator<string> {
        for (let i = 0; i < EVENTS.length; i++) {
          if (i >= limit) {
            if (mode === "drop-after") throw new TypeError("Network request failed");
            if (mode === "stall-after") {
              await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
            }
          }
          const line = `${JSON.stringify(EVENTS[i])}\n`;
          // Split each line in two to exercise reassembly.
          yield line.slice(0, 7);
          yield line.slice(7);
        }
      }
      const res: StreamingResponse = { status: 200, contentType: "application/x-ndjson", chunks: chunks() };
      return res;
    },
    async probe() {
      probes++;
      return (opts.online ?? (() => true))();
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    random: () => 0.5,
  };
  return { deps, bodies, probes: () => probes };
}

describe("askFin over an unreliable connection", () => {
  it("streams sentences as they arrive and returns the final answer", async () => {
    const s = server(["ok"]);
    const heard: string[] = [];
    const r = await askFin(s.deps, { message: "Which debt first?", voice: true }, { onSentence: (t) => heard.push(t) });
    expect(r.ok).toBe(true);
    expect(heard).toEqual(["Clear Fairmoney first.", "It charges 10% a month."]);
    expect(r.data.actions).toEqual([{ id: "fa_1" }]);
    expect(s.bodies[0]).toMatchObject({ stream: true, voice: true, message: "Which debt first?" });
  });

  it("resumes after a dropped connection with the same request id, without repeating a sentence", async () => {
    const s = server(["drop-after:2", "ok"]);
    const heard: string[] = [];
    const r = await askFin(s.deps, { message: "q" }, { onSentence: (t) => heard.push(t) });
    expect(r.ok).toBe(true);
    expect(r.attempts).toBe(2);
    expect(heard).toEqual(["Clear Fairmoney first.", "It charges 10% a month."]);
    expect(s.bodies[0]!.requestId).toBe(s.bodies[1]!.requestId);
  });

  it("detects a stalled stream quickly instead of waiting for the overall timeout", async () => {
    const s = server(["stall-after:2", "ok"]);
    const started = Date.now();
    const r = await askFin(s.deps, { message: "q" }, {}, { idleTimeoutMs: 40 });
    expect(r.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("retries a gateway 504 and never shows the gateway page", async () => {
    const s = server(["504", "ok"]);
    const r = await askFin(s.deps, { message: "q" });
    expect(r.ok).toBe(true);
    const fail = await askFin(server(["504"]).deps, { message: "q" }, {}, { maxAttempts: 2 });
    expect(fail.ok).toBe(false);
    expect(fail.reply).not.toMatch(/html|gateway/i);
    expect(fail.reply).toMatch(/connection is too slow/);
  });

  it("does not call a working connection offline: a failed request with a reachable server is just retried", async () => {
    const s = server(["throw", "ok"], { online: () => true });
    const statuses: string[] = [];
    const r = await askFin(s.deps, { message: "q" }, { onStatus: (st) => statuses.push(st) });
    expect(r.ok).toBe(true);
    expect(statuses).not.toContain("offline");
  });

  it("waits for the connection to come back, then answers", async () => {
    let online = false;
    setTimeout(() => (online = true), 30);
    const s = server(["throw", "ok"], { online: () => online });
    const statuses: string[] = [];
    const r = await askFin(s.deps, { message: "q" }, { onStatus: (st) => statuses.push(st) }, { probeIntervalMs: 5 });
    expect(r.ok).toBe(true);
    expect(statuses).toContain("offline");
    expect(statuses).toContain("recovered");
  });

  it("says honestly that the phone is offline when it stays offline", async () => {
    const s = server(["throw"], { online: () => false });
    const r = await askFin(s.deps, { message: "q" }, {}, { offlineWaitMs: 30, probeIntervalMs: 5 });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("offline");
    expect(r.reply).toMatch(/offline/);
  });

  it("does not retry a rate limit or a dead session, and shows the server's own words", async () => {
    const deps = server(["ok"]).deps;
    deps.post = async () => ({
      status: 429,
      contentType: "application/json",
      chunks: (async function* () { yield JSON.stringify({ reply: "Too many requests. Please wait a moment." }); })(),
    });
    const r = await askFin(deps, { message: "q" });
    expect(r.attempts).toBe(1);
    expect(r.failure).toBe("rate_limited");
    expect(r.reply).toBe("Too many requests. Please wait a moment.");
  });

  it("understands an older server that answers with plain JSON", async () => {
    const r = await askFin(server(["json"]).deps, { message: "q" });
    expect(r).toMatchObject({ ok: true, reply: "Old server reply." });
  });

  it("stops when the customer cancels, and says nothing", async () => {
    const controller = new AbortController();
    const s = server(["stall-after:2"]);
    setTimeout(() => controller.abort(), 10);
    const r = await askFin(s.deps, { message: "q" }, {}, { signal: controller.signal, idleTimeoutMs: 10_000 });
    expect(r.failure).toBe("aborted");
    expect(r.reply).toBe("");
  });
});
