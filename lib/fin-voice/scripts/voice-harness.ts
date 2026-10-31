/*
 * Live test of Fin's voice pipeline against the dev environment, through a simulated mobile network.
 *
 * Real server, real model, real Polly. The network between this script and CloudFront is shaped in
 * process: a fixed round-trip latency before the first byte, the response body released at the
 * profile's bandwidth, and (for the unstable profiles) connections dropped part-way or a period with
 * no connectivity at all. The client code under test is the shared pipeline both apps use
 * (lib/fin-voice): askFin for the question and SpeechSession for the voice. Playback is simulated by
 * waiting for each clip's real duration, read from its MP3 frames.
 *
 *   FIN_COOKIE_JAR=<curl cookie jar of a signed-in dev customer> npx tsx lib/fin-voice/scripts/voice-harness.ts <scenario> [--json out.json]
 */
import { readFileSync, writeFileSync } from "node:fs";

import { askFin, SpeechSession, FinRequestError, kindForStatus, speakable, splitSentences, takeClip, remainderToSpeak, type FinVoice, type SpeechQuality } from "../src/index";

const BASE = process.env.FIN_BASE ?? "https://dqs6jqyai0e11.cloudfront.net";

function cookieHeader(): string {
  const jar = readFileSync(process.env.FIN_COOKIE_JAR ?? "cookies.txt", "utf8");
  return jar
    .split("\n")
    .filter((l) => l && (!l.startsWith("#") || l.startsWith("#HttpOnly_")))
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 7)
    .map((p) => `${p[5]}=${p[6]}`)
    .join("; ");
}
const COOKIE = cookieHeader();

export interface NetProfile {
  name: string;
  rttMs: number;
  kbps: number;
  /** Probability that a response is cut after a random number of bytes. */
  dropRate?: number;
  /** [startMs, endMs] since the scenario began during which every request fails. */
  offline?: [number, number];
}

export const PROFILES: Record<string, NetProfile> = {
  wifi: { name: "Wi-Fi / 4G (20 Mbit/s, 40 ms)", rttMs: 40, kbps: 20_000 },
  "4g": { name: "4G (8 Mbit/s, 70 ms)", rttMs: 70, kbps: 8_000 },
  "3g": { name: "3G (1 Mbit/s, 250 ms)", rttMs: 250, kbps: 1_000 },
  "2g": { name: "2G EDGE (120 kbit/s, 650 ms)", rttMs: 650, kbps: 120 },
  "3g-unstable": { name: "unstable 3G (1 Mbit/s, 300 ms, 25% of responses cut)", rttMs: 300, kbps: 1_000, dropRate: 0.25 },
  "4g-outage": { name: "4G with an 8 s outage", rttMs: 70, kbps: 8_000, offline: [1_500, 9_500] },
};

let scenarioStart = Date.now();
let rng = 42;
function random(): number {
  rng = (rng * 1103515245 + 12345) % 2 ** 31;
  return rng / 2 ** 31;
}
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new FinRequestError("aborted", "aborted"));
    });
  });

/** fetch through the simulated network. */
async function shapedFetch(profile: NetProfile, url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  const now = Date.now() - scenarioStart;
  if (profile.offline && now >= profile.offline[0] && now < profile.offline[1]) {
    await sleep(Math.min(profile.rttMs * 2, 1500));
    throw new TypeError("Network request failed");
  }
  await sleep(profile.rttMs / 2, init.signal ?? undefined);
  const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Cookie: COOKIE, Origin: BASE } });
  await sleep(profile.rttMs / 2, init.signal ?? undefined);
  const drop = profile.dropRate && random() < profile.dropRate ? 200 + Math.floor(random() * 3000) : null;
  const upstream = res.body!.getReader();
  const bytesPerMs = (profile.kbps * 1000) / 8 / 1000;
  let sent = 0;
  const shaped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await upstream.read();
      if (done) return controller.close();
      for (let i = 0; i < value.length; i += 512) {
        const piece = value.slice(i, i + 512);
        if (drop !== null && sent + piece.length > drop) {
          controller.error(new TypeError("Network request failed"));
          void upstream.cancel();
          return;
        }
        await sleep(piece.length / bytesPerMs);
        sent += piece.length;
        controller.enqueue(piece);
      }
    },
    cancel() {
      void upstream.cancel();
    },
  });
  return new Response(shaped, { status: res.status, headers: res.headers });
}

/** Duration of an MP3 from its frame headers (Polly: MPEG-2 Layer III at 24/16 kHz). */
export function mp3DurationMs(bytes: Uint8Array): number {
  const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let i = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) i = 10 + ((bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!);
  let ms = 0;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff || (bytes[i + 1]! & 0xe0) !== 0xe0) {
      i++;
      continue;
    }
    const version = (bytes[i + 1]! >> 3) & 3;
    const bIdx = bytes[i + 2]! >> 4;
    const sIdx = (bytes[i + 2]! >> 2) & 3;
    const pad = (bytes[i + 2]! >> 1) & 1;
    if (version === 1 || bIdx === 0 || bIdx === 15 || sIdx === 3) {
      i++;
      continue;
    }
    const rate = RATES[version]![sIdx]!;
    const kbps = (version === 3 ? BITRATES_V1 : BITRATES_V2)[bIdx]!;
    const samples = version === 3 ? 1152 : 576;
    const len = Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / rate) + pad;
    ms += (samples / rate) * 1000;
    i += Math.max(len, 1);
  }
  return ms;
}

interface Clip {
  bytes: Uint8Array;
  durationMs: number;
  voiceId: string | null;
}

export interface AnswerMetrics {
  question: string;
  profile: string;
  ok: boolean;
  failure: string | null;
  attempts: number;
  firstSentenceMs: number | null;
  finalMs: number;
  firstAudioMs: number | null;
  gapsMs: number[];
  speechRetries: number;
  clips: number;
  voiceIds: string[];
  voiceRequested: FinVoice;
  quality: SpeechQuality;
  completed: boolean;
  spokenSeconds: number;
  reply: string;
}

/** Ask one question the new way and speak the answer, measuring everything. */
export async function askAndSpeak(profile: NetProfile, question: string, voice: FinVoice, opts: { cancelAfterMs?: number } = {}): Promise<AnswerMetrics> {
  const started = Date.now();
  const voiceIds: string[] = [];
  let spokenMs = 0;
  const session = new SpeechSession<Clip, Clip>(
    {
      async synthesize(text, v, quality, signal) {
        const t0 = Date.now();
        let res: Response;
        try {
          res = await shapedFetch(profile, `${BASE}/api/ai/fin/speech`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, voice: v, quality }),
            signal,
          });
        } catch (e) {
          if (signal.aborted) throw new FinRequestError("aborted", "aborted");
          throw new FinRequestError("offline", String((e as Error).message));
        }
        if (!res.ok) throw new FinRequestError(kindForStatus(res.status, null), `HTTP ${res.status}`, res.status);
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await res.arrayBuffer());
        } catch {
          throw new FinRequestError("stalled", "download cut");
        }
        const voiceId = res.headers.get("x-fin-voice");
        return { clip: { bytes, durationMs: mp3DurationMs(bytes), voiceId }, bytes: bytes.length, ms: Date.now() - t0 };
      },
      async prepare(clip) {
        return clip;
      },
      async play(clip, signal) {
        voiceIds.push(clip.voiceId ?? "none");
        const t = Date.now();
        await sleep(clip.durationMs, signal).catch(() => {});
        spokenMs += Date.now() - t;
      },
      dispose() {},
      random,
    },
    { voice },
  );
  const controller = new AbortController();
  if (opts.cancelAfterMs) setTimeout(() => {
    controller.abort();
    session.cancel();
  }, opts.cancelAfterMs);
  let firstSentenceMs: number | null = null;
  const spoken: string[] = [];
  const result = await askFin(
    {
      async post(body, signal) {
        const res = await shapedFetch(profile, `${BASE}/api/ai/money-chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        return {
          status: res.status,
          contentType: res.headers.get("content-type") ?? "",
          chunks: (async function* () {
            while (true) {
              const { done, value } = await reader.read();
              if (done) return;
              yield dec.decode(value, { stream: true });
            }
          })(),
        };
      },
      async probe(signal) {
        try {
          const r = await shapedFetch(profile, `${BASE}/api/health`, { signal });
          await r.arrayBuffer();
          return r.ok;
        } catch {
          return false;
        }
      },
      random,
    },
    // A fresh id per question: the seeded random above would repeat ids across runs, and the server
    // would (correctly) replay the earlier run's stored answer.
    { message: question, voice: true, requestId: `fr_h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}` },
    {
      onSentence: (s) => {
        firstSentenceMs ??= Date.now() - started;
        spoken.push(s);
        session.push(speakable(s));
      },
    },
    { signal: controller.signal, probeIntervalMs: 1_000 },
  );
  if (!controller.signal.aborted) {
    for (const s of remainderToSpeak(spoken, result).sentences) session.push(speakable(s));
  }
  const finalMs = Date.now() - started;
  session.end();
  const r = await session.done;
  return {
    question,
    profile: profile.name,
    ok: result.ok,
    failure: result.failure,
    attempts: result.attempts,
    firstSentenceMs,
    finalMs,
    firstAudioMs: r.firstAudioMs === null ? null : r.firstAudioMs,
    gapsMs: r.gapsMs,
    speechRetries: r.retries,
    clips: r.clips.length,
    voiceIds,
    voiceRequested: voice,
    quality: r.quality,
    completed: r.completed,
    spokenSeconds: Math.round(spokenMs / 100) / 10,
    reply: result.reply.slice(0, 200),
  };
}

/** The pipeline as it was: whole JSON answer, then parts of 160 then 600 characters, one prefetched, buffered audio. */
export async function oldPipeline(profile: NetProfile, question: string, voice: FinVoice) {
  const started = Date.now();
  const res = await shapedFetch(profile, `${BASE}/api/ai/money-chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: question, voice: true }),
  });
  const data = (await res.json()) as { reply?: string };
  const replyMs = Date.now() - started;
  // speechParts() as it was in lib/finVoice.ts before this change.
  const clean = speakable(String(data.reply ?? "")).slice(0, 1500);
  const sentences = splitSentences(clean);
  const parts: string[] = [];
  let cur = "";
  for (const s of sentences) {
    const limit = parts.length === 0 ? 160 : 600;
    if (cur && cur.length + 1 + s.length > limit) {
      parts.push(cur);
      cur = s;
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) parts.push(cur);
  const fetchPart = async (text: string) => {
    const r = await shapedFetch(profile, `${BASE}/api/ai/fin/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice }),
    });
    const b = new Uint8Array(await r.arrayBuffer());
    return mp3DurationMs(b);
  };
  let firstAudioMs: number | null = null;
  const gaps: number[] = [];
  let next: Promise<number> | null = parts.length ? fetchPart(parts[0]!) : null;
  let lastEnd: number | null = null;
  for (let i = 0; i < parts.length; i++) {
    const dur = await next!;
    next = i + 1 < parts.length ? fetchPart(parts[i + 1]!) : null;
    const t = Date.now();
    if (i === 0) firstAudioMs = t - started;
    else if (lastEnd !== null) gaps.push(t - lastEnd);
    await sleep(dur + 150); // + creating a new player and its 500 ms status tick (average half of it)
    lastEnd = Date.now();
  }
  return { profile: profile.name, question, replyMs, firstAudioMs, gapsMs: gaps, parts: parts.length };
}

/* ── Scenarios ──────────────────────────────────────────────────────────────────────────────── */

const QUESTIONS = [
  "How much can I spend until my next salary?",
  "What bills do I have coming up?",
  "I owe Carbon ₦150,000 at 5% a month and Fairmoney ₦80,000 at 10% a month. I can pay ₦40,000 a month. Which should I clear first?",
  "If I save ₦20,000 every month for 2 years, how much will I have?",
  "How much did I spend last month?",
  "Can I afford a ₦450,000 phone?",
];

function summary(rows: AnswerMetrics[]) {
  const vals = (f: (r: AnswerMetrics) => number | null) => rows.map(f).filter((x): x is number => x !== null).sort((a, b) => a - b);
  const p = (a: number[], q: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : null);
  const gaps = rows.flatMap((r) => r.gapsMs).sort((a, b) => a - b);
  return {
    answers: rows.length,
    ok: rows.filter((r) => r.ok).length,
    spokenCompletely: rows.filter((r) => r.completed).length,
    firstSentenceP50: p(vals((r) => r.firstSentenceMs), 0.5),
    firstAudioP50: p(vals((r) => r.firstAudioMs), 0.5),
    firstAudioP90: p(vals((r) => r.firstAudioMs), 0.9),
    gapP50: p(gaps, 0.5),
    gapP90: p(gaps, 0.9),
    gapMax: gaps.at(-1) ?? null,
    boundaries: gaps.length,
    retries: rows.reduce((s, r) => s + r.speechRetries + (r.attempts - 1), 0),
    voiceMismatches: rows.reduce((s, r) => s + r.voiceIds.filter((v) => v !== (r.voiceRequested === "male" ? "Matthew" : "Ruth")).length, 0),
    lowQualityAnswers: rows.filter((r) => r.quality === "low").length,
  };
}

async function main() {
  const which = process.argv[2] ?? "profiles";
  const out: Record<string, unknown> = {};
  if (which === "profiles") {
    for (const key of (process.argv[3] ?? "wifi,4g,3g,2g,3g-unstable,4g-outage").split(",")) {
      const profile = PROFILES[key]!;
      const rows: AnswerMetrics[] = [];
      for (const [i, q] of QUESTIONS.slice(0, Number(process.env.N ?? 3)).entries()) {
        scenarioStart = Date.now();
        rows.push(await askAndSpeak(profile, q, i % 2 ? "female" : "male"));
        await sleep(4_500); // stay inside the 15-questions-a-minute limit
      }
      out[key] = { profile: profile.name, summary: summary(rows), rows };
      console.log(key, JSON.stringify(summary(rows)));
    }
  } else if (which === "old-vs-new") {
    for (const key of (process.argv[3] ?? "4g,3g,2g").split(",")) {
      const profile = PROFILES[key]!;
      const q = QUESTIONS[2]!;
      scenarioStart = Date.now();
      const old = await oldPipeline(profile, q, "male");
      await sleep(4_500);
      scenarioStart = Date.now();
      const neu = await askAndSpeak(profile, q, "male");
      await sleep(4_500);
      out[key] = { old, new: { firstAudioMs: neu.firstAudioMs, firstSentenceMs: neu.firstSentenceMs, gapsMs: neu.gapsMs, clips: neu.clips } };
      console.log(key, JSON.stringify(out[key]));
    }
  } else if (which === "long") {
    const profile = PROFILES[process.argv[3] ?? "3g"]!;
    const rows: AnswerMetrics[] = [];
    for (let i = 0; i < 12; i++) {
      scenarioStart = Date.now();
      rows.push(await askAndSpeak(profile, QUESTIONS[i % QUESTIONS.length]!, "male"));
      await sleep(4_500);
    }
    out.long = { summary: summary(rows), rows };
    console.log("long", JSON.stringify(summary(rows)));
  } else if (which === "interrupt") {
    const profile = PROFILES["4g"]!;
    scenarioStart = Date.now();
    const r = await askAndSpeak(profile, QUESTIONS[2]!, "male", { cancelAfterMs: 6_000 });
    out.interrupt = r;
    console.log("interrupt", JSON.stringify({ completed: r.completed, failure: r.failure, spokenSeconds: r.spokenSeconds, clipsPlanned: r.clips, played: r.voiceIds.length }));
  }
  const i = process.argv.indexOf("--json");
  if (i > 0) writeFileSync(process.argv[i + 1]!, JSON.stringify(out, null, 2));
}

void main();
void takeClip;
