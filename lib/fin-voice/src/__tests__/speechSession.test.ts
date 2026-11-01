import { describe, expect, it } from "vitest";

import { FinRequestError } from "../network";
import { SpeechSession, type FinVoice, type SpeechDeps, type SpeechQuality } from "../speechSession";

/*
 * A simulated phone: synthesis takes `latencyMs` plus the time to download the clip at `kbps`, and
 * playing a clip takes as long as its speech (about 14 characters a second, scaled down by
 * `timeScale` so the suite runs in milliseconds). Every event is recorded.
 */
interface Clip {
  id: number;
  text: string;
  voice: FinVoice;
  quality: SpeechQuality;
}

function phone(opts: {
  latencyMs?: number;
  kbps?: number;
  failures?: Array<(call: number, text: string) => Error | null>;
  timeScale?: number;
  prepareMs?: number;
} = {}) {
  const scale = opts.timeScale ?? 0.01;
  const log: string[] = [];
  let calls = 0;
  let ids = 0;
  const disposed = new Set<number>();
  const prepared = new Set<number>();
  const played: Clip[] = [];
  const wait = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new FinRequestError("aborted", "aborted"));
      });
    });
  const deps: SpeechDeps<Clip, Clip> = {
    async synthesize(text, voice, quality, signal) {
      const call = ++calls;
      const started = Date.now();
      const failure = opts.failures?.map((f) => f(call, text)).find(Boolean);
      const audioSeconds = text.length / 14;
      const bytes = Math.round(((quality === "low" ? 32 : 48) * 1000 * audioSeconds) / 8);
      const downloadMs = ((bytes * 8) / ((opts.kbps ?? 2000) * 1000)) * 1000;
      await wait(((opts.latencyMs ?? 300) + downloadMs) * scale, signal);
      if (failure) throw failure;
      log.push(`synth:${call}:${voice}:${quality}`);
      // Report the simulated (unscaled) time so throughput adaptation sees the real link speed.
      void started;
      return { clip: { id: ++ids, text, voice, quality }, bytes, ms: (opts.latencyMs ?? 300) + downloadMs };
    },
    async prepare(clip) {
      await wait((opts.prepareMs ?? 20) * scale);
      prepared.add(clip.id);
      return clip;
    },
    async play(clip, signal) {
      log.push(`play:${clip.id}`);
      played.push(clip);
      await wait((clip.text.length / 14) * 1000 * scale, signal).catch(() => {});
    },
    dispose(clip) {
      if (disposed.has(clip.id)) throw new Error(`disposed twice: ${clip.id}`);
      disposed.add(clip.id);
    },
    random: () => 0.5,
  };
  return { deps, log, played, disposed, prepared, calls: () => calls };
}

const ANSWER = [
  "You can spend ₦199,600 until 30 November.",
  "That works out to about ₦6,600 a day.",
  "Your DStv of ₦15,700 is due today and school fees of ₦450,000 on 5 November.",
  "Both are already taken out of that figure.",
  "If you want, I can help you set a budget for food.",
];

async function streamIn(s: SpeechSession<Clip, Clip>, sentences: string[], everyMs: number) {
  for (const x of sentences) {
    s.push(x);
    await new Promise((r) => setTimeout(r, everyMs));
  }
  s.end();
}

describe("SpeechSession", () => {
  it("starts speaking after the first sentence, not after the whole answer", async () => {
    const p = phone({ latencyMs: 400 });
    const s = new SpeechSession(p.deps, { voice: "male" });
    // Sentences arrive 300 ms apart (scaled): the whole answer takes 1.5 s to stream.
    void streamIn(s, ANSWER, 3);
    const r = await s.done;
    expect(r.completed).toBe(true);
    expect(r.clips[0]).toBe(ANSWER[0]);
    // First audio after one synthesis (≈ 4 ms scaled), long before the 15 ms the text took.
    expect(r.firstAudioMs!).toBeLessThan(15);
    expect(p.played.map((c) => c.text).join(" ")).toBe(ANSWER.join(" "));
  });

  it("uses the chosen voice for every clip, through failures and retries", async () => {
    const p = phone({
      failures: [(call) => (call === 2 || call === 3 ? new TypeError("Network request failed") : null)],
    });
    const s = new SpeechSession(p.deps, { voice: "male" });
    ANSWER.forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.completed).toBe(true);
    expect(r.retries).toBe(2);
    expect(new Set(r.voicesRequested)).toEqual(new Set(["male"]));
    expect(p.played.every((c) => c.voice === "male")).toBe(true);
  });

  it("stops and reports when Fin's voice cannot continue, and never switches voice", async () => {
    const p = phone({ failures: [(call) => (call >= 2 ? new FinRequestError("gateway", "504", 504) : null)] });
    let lost: string | null = null;
    const s = new SpeechSession(p.deps, { voice: "male", clipStallBudgetMs: 60 }, { onVoiceLost: (k) => (lost = k) });
    ANSWER.forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.completed).toBe(false);
    expect(r.failure).toBe("gateway");
    expect(lost).toBe("gateway");
    expect(r.spokenClips).toBe(1);
    expect(new Set(r.voicesRequested)).toEqual(new Set(["male"]));
  });

  it("does not retry what a retry cannot fix", async () => {
    const p = phone({ failures: [() => new FinRequestError("auth", "401", 401)] });
    const s = new SpeechSession(p.deps, { voice: "female" });
    s.push(ANSWER[0]!);
    s.end();
    const r = await s.done;
    expect(r.failure).toBe("auth");
    expect(p.calls()).toBe(1);
  });

  it("keeps the gaps between clips short on 3G, because the next clip is ready in time", async () => {
    // 3G: 300 ms latency, 1 Mbit/s.
    const p = phone({ latencyMs: 300, kbps: 1000 });
    const s = new SpeechSession(p.deps, { voice: "female" });
    ANSWER.forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.completed).toBe(true);
    expect(r.gapsMs.length).toBeGreaterThan(0);
    // Each gap is only the hand-over between two prepared players (a few ms here).
    expect(Math.max(...r.gapsMs)).toBeLessThan(10);
  });

  it("switches to smaller audio on 2G and keeps the same voice", async () => {
    // EDGE: 600 ms latency, 60 kbit/s, below the 62 kbit/s needed to stay ahead at standard quality.
    const p = phone({ latencyMs: 600, kbps: 60 });
    const s = new SpeechSession(p.deps, { voice: "male" });
    [...ANSWER, ...ANSWER, ...ANSWER].forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.completed).toBe(true);
    expect(r.quality).toBe("low");
    expect(p.log.filter((l) => l.startsWith("synth")).at(-1)).toMatch(/:male:low$/);
    expect(p.played.every((c) => c.voice === "male")).toBe(true);
  });

  it("makes later clips smaller on a slow link so each arrives before the previous one ends", async () => {
    const p = phone({ latencyMs: 650, kbps: 120 });
    const s = new SpeechSession(p.deps, { voice: "male" });
    [...ANSWER, ...ANSWER].forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.completed).toBe(true);
    expect(r.clips.slice(1).every((c) => c.length <= 150)).toBe(true);
  });

  it("keeps clips large on a good link, so there are few boundaries", async () => {
    const p = phone({ latencyMs: 60, kbps: 8000 });
    const s = new SpeechSession(p.deps, { voice: "male" });
    [...ANSWER, ...ANSWER].forEach((x) => s.push(x));
    s.end();
    const r = await s.done;
    expect(r.clips.slice(1).some((c) => c.length > 150)).toBe(true);
  });

  it("stops at once when interrupted, and releases every clip exactly once", async () => {
    const p = phone({ latencyMs: 200 });
    const s = new SpeechSession(p.deps, { voice: "female" });
    ANSWER.forEach((x) => s.push(x));
    s.end();
    await new Promise((r) => setTimeout(r, 8));
    s.cancel();
    const r = await s.done;
    expect(r.cancelled).toBe(true);
    expect(r.completed).toBe(false);
    // Let in-flight fetches settle, then every clip made has been released once (dispose throws otherwise).
    await new Promise((r) => setTimeout(r, 60));
    expect(p.disposed.size).toBe(p.log.filter((l) => l.startsWith("synth")).length);
    expect(p.played.length).toBeLessThan(ANSWER.length);
  });

  it("speaks a long conversation of many answers without leaking clips", async () => {
    const p = phone({ latencyMs: 100 });
    for (let turn = 0; turn < 12; turn++) {
      const s = new SpeechSession(p.deps, { voice: turn % 2 ? "male" : "female" });
      void streamIn(s, ANSWER.slice(0, 2 + (turn % 4)), 1);
      const r = await s.done;
      expect(r.completed).toBe(true);
      expect(new Set(r.voicesRequested).size).toBe(1);
    }
    expect(p.disposed.size).toBe(p.log.filter((l) => l.startsWith("synth")).length);
  });

  it("waits briefly for a companion to a short first fragment", async () => {
    const p = phone();
    const s = new SpeechSession(p.deps, { voice: "female", firstFragmentWaitMs: 50 });
    s.push("Yes.");
    setTimeout(() => {
      s.push("You can afford the ₦30,000 shoes and keep ₦55,000.");
      s.end();
    }, 10);
    const r = await s.done;
    expect(r.clips[0]).toBe("Yes. You can afford the ₦30,000 shoes and keep ₦55,000.");
  });
});
