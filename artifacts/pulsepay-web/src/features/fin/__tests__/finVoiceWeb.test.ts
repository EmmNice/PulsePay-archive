import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { askFinInBrowser, readWebFinVoice, webVoiceAvailable, writeWebFinVoice } from "../finVoiceWeb";

/** A streamed Fin answer, delivered in awkward pieces, optionally cut off part-way. */
function ndjsonResponse(events: object[], cutAfter?: number): Response {
  const text = events.map((e) => `${JSON.stringify(e)}\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const cut = cutAfter ?? bytes.length;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= cut) {
        if (cutAfter !== undefined) controller.error(new TypeError("network error"));
        else controller.close();
        return;
      }
      // 7-byte chunks split "₦" (3 bytes) and JSON lines across reads.
      const next = bytes.slice(sent, Math.min(sent + 7, cut));
      sent += next.length;
      controller.enqueue(next);
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
}

const EVENTS = [
  { type: "start" },
  { type: "sentence", index: 0, text: "You can spend ₦199,600 until 30 November." },
  { type: "ping" },
  { type: "sentence", index: 1, text: "That is about ₦6,600 a day." },
  { type: "final", status: 200, reply: "You can spend ₦199,600 until 30 November. That is about ₦6,600 a day.", sentences: [] },
];

afterEach(() => vi.unstubAllGlobals());

describe("Fin in the browser", () => {
  it("streams sentences, decoding ₦ correctly across chunk boundaries", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      expect(init.credentials).toBe("include");
      return ndjsonResponse(EVENTS);
    }));
    const heard: string[] = [];
    const r = await askFinInBrowser("How much can I spend?", { voice: true, onSentence: (s) => heard.push(s) });
    expect(r.ok).toBe(true);
    expect(heard).toEqual(["You can spend ₦199,600 until 30 November.", "That is about ₦6,600 a day."]);
    expect(bodies[0]).toMatchObject({ stream: true, voice: true });
  });

  it("resumes with the same request id after the connection drops mid-answer", async () => {
    const ids: string[] = [];
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/health")) return new Response("{}", { status: 200 });
      ids.push(JSON.parse(String(init!.body)).requestId);
      return n++ === 0 ? ndjsonResponse(EVENTS, 120) : ndjsonResponse(EVENTS);
    }));
    const heard: string[] = [];
    const r = await askFinInBrowser("q", { onSentence: (s) => heard.push(s) });
    expect(r.ok).toBe(true);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(heard).toHaveLength(2);
  });

  it("remembers the chosen voice", () => {
    // The suite's setup provides a localStorage stub.
    writeWebFinVoice("male");
    expect(globalThis.localStorage.getItem("pulsepay.finVoice")).toBe("male");
    expect(readWebFinVoice()).toBe("male");
  });

  it("offers voice only where the browser can listen", () => {
    expect(webVoiceAvailable()).toBe(false);
  });

  it("has no browser-voice fallback, so the chosen voice is the only one heard", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "finVoiceWeb.ts"), "utf8");
    expect(src).not.toContain("speechSynthesis");
    expect(src).toContain("if (served && served !== SERVER_VOICE_ID[voice])");
  });
});
