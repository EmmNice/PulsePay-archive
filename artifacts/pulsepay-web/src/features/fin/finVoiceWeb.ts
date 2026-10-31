/*
 * Fin's voice in the browser: the same pipeline as the phone (lib/fin-voice), with the browser's
 * own pieces underneath.
 *
 *   listening   the Web Speech API (Chrome, Edge, Safari). Where the browser has none, the mic is
 *               simply not offered; typing works as before.
 *   asking      a streamed POST /api/ai/money-chat with retries and resume (askFin).
 *   speaking    Fin's server voice (Amazon Polly) clip by clip through a SpeechSession. There is no
 *               browser-voice fallback at all, so the chosen voice is the only voice ever heard.
 *
 * Browsers only let audio play after the person has interacted with the page, and Safari applies
 * that to each audio element separately. `unlockAudio()` is called from the mic click itself and
 * primes a small pool of elements, which the clips then reuse.
 */

import {
  askFin,
  FinRequestError,
  kindForError,
  kindForStatus,
  SpeechSession,
  speakable,
  type FinChatResult,
  type FinChatStatus,
  type FinVoice,
  type SpeechQuality,
  type StreamingResponse,
  type SynthResult,
} from "@workspace/fin-voice";

import { API_BASE } from "@/lib/apiBase";

export type { FinVoice };

const VOICE_KEY = "pulsepay.finVoice";
const SERVER_VOICE_ID: Record<FinVoice, string> = { female: "Ruth", male: "Matthew" };

let cachedVoice: FinVoice | null = null;

export function readWebFinVoice(): FinVoice {
  try {
    const v = globalThis.localStorage?.getItem(VOICE_KEY);
    if (v === "male" || v === "female") cachedVoice = v;
  } catch {
    // Storage blocked: keep what we last knew.
  }
  return cachedVoice ?? "female";
}

export function writeWebFinVoice(v: FinVoice): void {
  cachedVoice = v;
  try {
    globalThis.localStorage?.setItem(VOICE_KEY, v);
  } catch {}
}

/* ── Listening ──────────────────────────────────────────────────────────────────────────────── */

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};

function recognitionCtor(): (new () => Recognition) | null {
  const w = globalThis as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function webVoiceAvailable(): boolean {
  return Boolean(recognitionCtor()) && typeof globalThis.Audio !== "undefined" && typeof globalThis.fetch === "function";
}

export function describeWebRecognitionError(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "PulsePay needs microphone access to hear you. Allow the microphone for this site and try again.";
    case "network":
      return "Your browser's speech service could not be reached. You can type your question instead.";
    case "audio-capture":
      return "No microphone was found. Check that one is connected.";
    case "language-not-supported":
      return "Your browser's speech service isn't available. You can type instead.";
    default:
      return "Sorry, I didn't catch that. Please try again.";
  }
}

export function listenInBrowser(
  handlers: { onStart?: () => void; onPartial: (t: string) => void; onFinal: (t: string) => void; onError: (m: string) => void },
  lang = "en-NG",
): () => void {
  const Ctor = recognitionCtor();
  if (!Ctor) {
    handlers.onError("Voice isn't supported in this browser. You can type instead.");
    return () => {};
  }
  const rec = new Ctor();
  rec.lang = lang;
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let latest = "";
  let finished = false;
  let restarted: (() => void) | null = null;
  const finish = (t: string) => {
    if (finished) return;
    finished = true;
    handlers.onFinal(t.trim());
  };
  rec.onstart = () => handlers.onStart?.();
  rec.onresult = (e) => {
    let text = "";
    let final = false;
    for (let i = 0; i < e.results.length; i++) {
      text += e.results[i]![0]!.transcript;
      if (e.results[i]!.isFinal) final = true;
    }
    latest = text;
    handlers.onPartial(latest);
    if (final) finish(latest);
  };
  rec.onerror = (e) => {
    if (finished) return;
    if (e.error === "no-speech" || e.error === "aborted") return finish(latest);
    if (e.error === "language-not-supported" && lang !== "en-US") {
      finished = true;
      restarted = listenInBrowser(handlers, "en-US");
      return;
    }
    finished = true;
    handlers.onError(describeWebRecognitionError(e.error));
  };
  rec.onend = () => finish(latest);
  try {
    rec.start();
  } catch {
    finished = true;
    handlers.onError(describeWebRecognitionError("start-failed"));
  }
  return () => {
    if (restarted) return restarted();
    try {
      rec.stop();
    } catch {}
  };
}

/* ── Asking ─────────────────────────────────────────────────────────────────────────────────── */

async function* chunksOf(res: Response): AsyncGenerator<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    yield await res.text();
    return;
  }
  const decoder = new TextDecoder("utf-8");
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) yield decoder.decode(value, { stream: true });
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

export function askFinInBrowser(
  message: string,
  opts: { voice?: boolean; signal?: AbortSignal; onSentence?: (s: string, i: number) => void; onStatus?: (s: FinChatStatus) => void } = {},
): Promise<FinChatResult> {
  return askFin(
    {
      async post(body, signal) {
        const res = await fetch(`${API_BASE}/api/ai/money-chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/x-ndjson, application/json" },
          body: JSON.stringify(body),
          credentials: "include",
          signal,
        });
        return { status: res.status, contentType: res.headers.get("content-type") ?? "", chunks: chunksOf(res) } satisfies StreamingResponse;
      },
      async probe(signal) {
        try {
          const res = await fetch(`${API_BASE}/api/health`, { signal, cache: "no-store" });
          return res.ok;
        } catch {
          return false;
        }
      },
    },
    { message, voice: opts.voice },
    { onSentence: opts.onSentence, onStatus: (s) => opts.onStatus?.(s) },
    { signal: opts.signal, totalTimeoutMs: 120_000 },
  );
}

/* ── Speaking ───────────────────────────────────────────────────────────────────────────────── */

interface Clip {
  url: string;
}

const POOL_SIZE = 3;
/** 50 ms of silence as a valid WAV, built here rather than pasted in, for priming audio elements. */
function silentWav(): string {
  const samples = 400; // 50 ms at 8 kHz, 8-bit mono
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, "data");
  view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return `data:audio/wav;base64,${btoa(bin)}`;
}
let SILENCE = "";
let pool: HTMLAudioElement[] = [];
const busy = new Set<HTMLAudioElement>();

/** Call from a click or key handler, before anything is spoken. */
export function unlockAudio(): void {
  if (typeof globalThis.Audio === "undefined") return;
  while (pool.length < POOL_SIZE) pool.push(new Audio());
  for (const el of pool) {
    if (busy.has(el)) continue;
    try {
      SILENCE ||= silentWav();
      el.muted = true;
      el.src = SILENCE;
      void el.play().then(
        () => {
          el.pause();
          el.muted = false;
        },
        () => {
          el.muted = false;
        },
      );
    } catch {}
  }
}

function freeElement(): HTMLAudioElement {
  if (!pool.length) unlockAudio();
  const el = pool.find((e) => !busy.has(e)) ?? new Audio();
  if (!pool.includes(el)) pool.push(el);
  busy.add(el);
  return el;
}

async function synthesize(text: string, voice: FinVoice, quality: SpeechQuality, signal: AbortSignal): Promise<SynthResult<Clip>> {
  const started = performance.now();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), quality === "low" ? 30_000 : 20_000);
  try {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/api/ai/fin/speech`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice, quality }),
        credentials: "include",
        signal: controller.signal,
      });
    } catch (e) {
      if (signal.aborted) throw new FinRequestError("aborted", "aborted");
      if (controller.signal.aborted) throw new FinRequestError("timeout", "speech request timed out");
      throw new FinRequestError(kindForError(e), String((e as Error)?.message ?? e));
    }
    if (!res.ok) {
      let body: Record<string, unknown> | null = null;
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {}
      throw new FinRequestError(kindForStatus(res.status, body), `speech HTTP ${res.status}`, res.status, body);
    }
    const served = res.headers.get("x-fin-voice");
    if (served && served !== SERVER_VOICE_ID[voice]) throw new FinRequestError("client", `wrong voice ${served}`);
    let blob: Blob;
    try {
      blob = await res.blob();
    } catch (e) {
      if (signal.aborted) throw new FinRequestError("aborted", "aborted");
      throw new FinRequestError(controller.signal.aborted ? "stalled" : kindForError(e), "speech download failed");
    }
    if (blob.size < 100) throw new FinRequestError("server", "empty clip");
    return { clip: { url: URL.createObjectURL(blob) }, bytes: blob.size, ms: performance.now() - started };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function prepare(clip: Clip): Promise<HTMLAudioElement> {
  const el = freeElement();
  el.preload = "auto";
  el.src = clip.url;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      el.removeEventListener("canplaythrough", done);
      resolve(el);
    };
    const t = setTimeout(done, 1_500);
    el.addEventListener("canplaythrough", done, { once: true });
    el.load();
  });
}

function play(el: HTMLAudioElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      el.removeEventListener("ended", finish);
      el.removeEventListener("error", finish);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      el.pause();
      finish();
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    el.addEventListener("ended", finish);
    el.addEventListener("error", finish);
    el.currentTime = 0;
    void el.play().catch(finish);
  });
}

function dispose(clip: Clip, el: HTMLAudioElement | null): void {
  if (el) {
    el.pause();
    el.removeAttribute("src");
    busy.delete(el);
  }
  URL.revokeObjectURL(clip.url);
}

export interface WebUtterance {
  push(sentence: string): void;
  end(): void;
  cancel(): void;
  done: Promise<{ completed: boolean; voiceLost: boolean; voice: FinVoice }>;
}

let current: WebUtterance | null = null;
let rememberedQuality: SpeechQuality = "standard";

export function startWebUtterance(opts: { onStart?: () => void; onVoiceLost?: () => void } = {}): WebUtterance {
  current?.cancel();
  const voice = readWebFinVoice();
  let lost = false;
  const session = new SpeechSession<Clip, HTMLAudioElement>(
    { synthesize, prepare: (c) => prepare(c), play, dispose },
    { voice, quality: rememberedQuality },
    {
      onFirstAudio: () => opts.onStart?.(),
      onVoiceLost: () => {
        lost = true;
        opts.onVoiceLost?.();
      },
    },
  );
  const done = session.done.then((r) => {
    rememberedQuality = r.quality;
    return { completed: r.completed, voiceLost: lost, voice };
  });
  const u: WebUtterance = {
    push: (s) => {
      const t = speakable(s);
      if (t) session.push(t);
    },
    end: () => session.end(),
    cancel: () => session.cancel(),
    done,
  };
  current = u;
  void done.finally(() => {
    if (current === u) current = null;
  });
  return u;
}

export function stopWebSpeaking(): void {
  current?.cancel();
  current = null;
}
