/*
 * Speaking one Fin answer: sentences in, continuous speech out.
 *
 * Sentences are pushed as the server streams them. The session groups them into clips (chunks.ts),
 * fetches each clip's audio IN ORDER while the previous one plays, prepares the next player before
 * the current one ends, and plays them back to back.
 *
 * What it guarantees, each covered by a test:
 *
 *   ONE VOICE. The voice is fixed when the session is created and every clip is requested in it. If
 *   Fin's voice cannot be fetched after retries, the session stops and reports it. It never hands the
 *   rest of the answer to the phone's built-in voice, which is what turned a chosen male voice into a
 *   female one half-way through a sentence. The text is on screen either way.
 *
 *   RETRIES, NOT GIVING UP. A clip that fails for a reason a retry can fix (dropped connection, stall,
 *   gateway, throttling) is retried with backoff for up to `clipStallBudgetMs` before the session
 *   gives up.
 *
 *   SHORT GAPS. Audio for the next clip is fetched and its player prepared while the current clip
 *   plays. The gap between clips is measured and returned.
 *
 *   SMALLER AUDIO ON SLOW LINKS. If a clip downloads slower than about 1.3× real time, later clips are
 *   requested at the lower sample rate (same voice, roughly two-thirds the bytes).
 *
 *   PROMPT CANCELLATION. `cancel()` stops playback, aborts every request in flight and releases every
 *   prepared clip.
 */

import { SLOW_LINK_MAX_CHARS, takeClip } from "./chunks";
import { backoffMs, FinRequestError, isRetryable, kindForError, type FailureKind } from "./network";

export type FinVoice = "female" | "male";
export type SpeechQuality = "standard" | "low";

export interface SynthResult<C> {
  clip: C;
  /** Size of the audio, for measuring the connection. */
  bytes: number;
  /** How long the request took, end to end. */
  ms: number;
}

export interface SpeechDeps<C, P> {
  synthesize(text: string, voice: FinVoice, quality: SpeechQuality, signal: AbortSignal): Promise<SynthResult<C>>;
  /** Make a player for the clip, loaded and paused, so starting it is instant. */
  prepare(clip: C): Promise<P>;
  /** Play from the start; resolve when it ends. Must stop and resolve promptly when `signal` aborts. */
  play(player: P, signal: AbortSignal): Promise<void>;
  /** Release the clip and its player. Called exactly once per synthesised clip. */
  dispose(clip: C, player: P | null): void;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
  random?(): number;
}

export interface SpeechEvents {
  /** Sound has started. */
  onFirstAudio?(): void;
  onClipStart?(index: number, text: string): void;
  /** The next clip is late (slow network); Fin is silent until it arrives. */
  onWaiting?(): void;
  /** Fin's voice could not continue; the session has stopped. */
  onVoiceLost?(kind: FailureKind): void;
}

export interface SpeechOptions {
  voice: FinVoice;
  quality?: SpeechQuality;
  /** Clips fetched ahead of the one playing. */
  lookahead?: number;
  clipStallBudgetMs?: number;
  /** How long a short first fragment ("Yes.") waits for the next sentence. */
  firstFragmentWaitMs?: number;
  /** Audio bitrate at standard quality, in kbit/s (Polly mp3 at 24 kHz). */
  standardKbps?: number;
}

export interface SpeechResult {
  completed: boolean;
  cancelled: boolean;
  failure: FailureKind | null;
  voice: FinVoice;
  /** The voice requested for every clip. Always a single value. */
  voicesRequested: FinVoice[];
  clips: string[];
  spokenClips: number;
  firstAudioMs: number | null;
  /** Silence between one clip ending and the next starting, per boundary. */
  gapsMs: number[];
  retries: number;
  quality: SpeechQuality;
}

interface PlannedClip<C, P> {
  text: string;
  ready: Promise<{ clip: C; player: P } | { failure: FailureKind }>;
}

function sleepDefault(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new FinRequestError("aborted", "aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new FinRequestError("aborted", "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SpeechSession<C, P> {
  readonly done: Promise<SpeechResult>;
  private readonly queue: string[] = [];
  private ended = false;
  private readonly controller = new AbortController();
  private wake: (() => void) | null = null;
  private readonly planned: PlannedClip<C, P>[] = [];
  private readonly voice: FinVoice;
  private quality: SpeechQuality;
  private readonly startedAt: number;
  private readonly result: SpeechResult;
  private readonly live = new Set<{ clip: C; player: P | null }>();
  private fetchChain: Promise<unknown> = Promise.resolve();
  private firstWaitStarted: number | null = null;
  /** Download time ÷ audio length, smoothed. Above 1 the connection cannot keep up with speech. */
  private linkRatio: number | null = null;

  constructor(
    private readonly deps: SpeechDeps<C, P>,
    private readonly options: SpeechOptions,
    private readonly events: SpeechEvents = {},
  ) {
    this.voice = options.voice;
    this.quality = options.quality ?? "standard";
    this.startedAt = this.now();
    this.result = {
      completed: false,
      cancelled: false,
      failure: null,
      voice: this.voice,
      voicesRequested: [],
      clips: [],
      spokenClips: 0,
      firstAudioMs: null,
      gapsMs: [],
      retries: 0,
      quality: this.quality,
    };
    this.done = this.run();
  }

  /** Add a sentence to be spoken. */
  push(sentence: string): void {
    const s = String(sentence ?? "").trim();
    if (!s || this.ended || this.controller.signal.aborted) return;
    this.queue.push(s);
    this.kick();
  }

  /** No more sentences will come. */
  end(): void {
    this.ended = true;
    this.kick();
  }

  /** Stop now: interrupt playback and drop everything in flight. */
  cancel(): void {
    if (this.controller.signal.aborted) return;
    this.result.cancelled = true;
    this.controller.abort();
    this.kick();
  }

  get currentQuality(): SpeechQuality {
    return this.quality;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? sleepDefault)(ms, this.controller.signal);
  }

  private kick(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private waitForChange(timeoutMs?: number): Promise<void> {
    return new Promise((resolve) => {
      let t: ReturnType<typeof setTimeout> | null = null;
      this.wake = () => {
        if (t) clearTimeout(t);
        resolve();
      };
      if (timeoutMs !== undefined) {
        t = setTimeout(() => {
          this.wake = null;
          resolve();
        }, timeoutMs);
      }
    });
  }

  /** Plan clips from waiting sentences, keeping `lookahead` clips beyond the one playing. */
  private plan(playing: number): void {
    // Until the first clip has arrived nothing is known about the connection, so later clips are not
    // sized yet. Fetches run one at a time anyway, so this costs nothing.
    const lookahead = this.linkRatio === null ? 0 : this.options.lookahead ?? 2;
    while (this.planned.length <= playing + lookahead) {
      const first = this.planned.length === 0;
      let waited = false;
      if (first && this.firstWaitStarted !== null) {
        waited = this.now() - this.firstWaitStarted >= (this.options.firstFragmentWaitMs ?? 350);
      }
      const slow = this.linkRatio !== null && this.linkRatio > 0.35;
      const text = takeClip(this.queue, { first, ended: this.ended, waitedForMore: waited, ...(slow && !first ? { maxChars: SLOW_LINK_MAX_CHARS } : {}) });
      if (text === null) {
        if (first && this.queue.length && this.firstWaitStarted === null) this.firstWaitStarted = this.now();
        return;
      }
      this.result.clips.push(text);
      // Fetches run one after another, in order: on a thin connection two parallel downloads would
      // each take twice as long, and the clip needed next would arrive later.
      const ready = this.fetchChain.then(() => this.fetchClip(text));
      this.fetchChain = ready.catch(() => undefined);
      this.planned.push({ text, ready });
    }
  }

  private async fetchClip(text: string): Promise<{ clip: C; player: P } | { failure: FailureKind }> {
    const budget = this.options.clipStallBudgetMs ?? 25_000;
    const began = this.now();
    let attempt = 0;
    while (true) {
      if (this.controller.signal.aborted) return { failure: "aborted" };
      attempt++;
      try {
        this.result.voicesRequested.push(this.voice);
        const s = await this.deps.synthesize(text, this.voice, this.quality, this.controller.signal);
        this.adapt(s, text);
        if (this.controller.signal.aborted) {
          this.deps.dispose(s.clip, null);
          return { failure: "aborted" };
        }
        const entry: { clip: C; player: P | null } = { clip: s.clip, player: null };
        this.live.add(entry);
        try {
          entry.player = await this.deps.prepare(s.clip);
        } catch (e) {
          this.live.delete(entry);
          this.deps.dispose(s.clip, null);
          throw e;
        }
        if (this.controller.signal.aborted) {
          this.release(entry);
          return { failure: "aborted" };
        }
        return { clip: s.clip, player: entry.player };
      } catch (e) {
        const kind = this.controller.signal.aborted ? "aborted" : kindForError(e);
        if (kind === "aborted") return { failure: "aborted" };
        const retryable = isRetryable(kind) || kind === "rate_limited";
        const elapsed = this.now() - began;
        if (!retryable || elapsed >= budget) return { failure: kind };
        this.result.retries++;
        const wait = Math.min(backoffMs(attempt, { baseMs: kind === "rate_limited" ? 1_500 : 500, maxMs: 6_000, random: this.deps.random }), Math.max(0, budget - elapsed));
        try {
          await this.sleep(wait);
        } catch {
          return { failure: "aborted" };
        }
      }
    }
  }

  /**
   * Measure the connection against speech itself: how long this clip took to arrive compared with
   * how long it plays. Polly makes audio about five times faster than real time, so on a good link
   * the ratio is around 0.2. Above 0.35 later clips are made smaller, so each one arrives while the
   * previous is still playing; above 0.55 they are also requested at the lower sample rate (same
   * voice, about two-thirds the bytes).
   */
  private adapt(s: SynthResult<C>, _text: string): void {
    if (s.ms <= 0 || s.bytes <= 0) return;
    const kbps = this.quality === "low" ? 32 : this.options.standardKbps ?? 48;
    const audioMs = (s.bytes * 8) / kbps; // bits ÷ kbit/s = ms
    if (audioMs <= 0) return;
    const ratio = s.ms / audioMs;
    this.linkRatio = this.linkRatio === null ? ratio : this.linkRatio * 0.5 + ratio * 0.5;
    if (this.quality !== "low" && this.linkRatio > 0.55) {
      this.quality = "low";
      this.result.quality = "low";
    }
  }

  private release(entry: { clip: C; player: P | null }): void {
    if (!this.live.has(entry)) return;
    this.live.delete(entry);
    try {
      this.deps.dispose(entry.clip, entry.player);
    } catch {}
  }

  private async run(): Promise<SpeechResult> {
    let index = 0;
    let lastEnded: number | null = null;
    try {
      while (true) {
        if (this.controller.signal.aborted) break;
        this.plan(index);
        const next = this.planned[index];
        if (!next) {
          if (this.ended && !this.queue.length) {
            this.result.completed = true;
            break;
          }
          // Waiting for text (or for a short first fragment's companion).
          await this.waitForChange(this.firstWaitStarted !== null && index === 0 ? this.options.firstFragmentWaitMs ?? 350 : undefined);
          continue;
        }
        let late = false;
        const settled = await Promise.race([
          next.ready,
          new Promise<"late">((r) => setTimeout(() => r("late"), 150)),
        ]);
        let got = settled;
        if (settled === "late") {
          late = true;
          if (index > 0) this.events.onWaiting?.();
          got = await next.ready;
        }
        void late;
        if (this.controller.signal.aborted) {
          if (got !== "late" && "clip" in got) this.releaseByClip(got.clip, got.player);
          break;
        }
        if (got === "late" || "failure" in got) {
          const kind = got === "late" ? "timeout" : got.failure;
          if (kind !== "aborted") {
            this.result.failure = kind;
            this.events.onVoiceLost?.(kind);
          }
          break;
        }
        const startAt = this.now();
        if (index === 0) {
          this.result.firstAudioMs = startAt - this.startedAt;
          this.events.onFirstAudio?.();
        } else if (lastEnded !== null) {
          this.result.gapsMs.push(Math.max(0, startAt - lastEnded));
        }
        this.events.onClipStart?.(index, next.text);
        // Plan further ahead before playing, so the next fetch starts now.
        this.plan(index + 1);
        try {
          await this.deps.play(got.player, this.controller.signal);
        } finally {
          this.releaseByClip(got.clip, got.player);
        }
        lastEnded = this.now();
        if (this.controller.signal.aborted) break;
        this.result.spokenClips++;
        index++;
      }
    } finally {
      this.controller.abort();
      for (const entry of [...this.live]) this.release(entry);
      // Clips still being fetched release themselves when their request ends.
      for (const p of this.planned.slice(index)) {
        void p.ready.then((r) => {
          if ("clip" in r) this.releaseByClip(r.clip, r.player);
        });
      }
    }
    return this.result;
  }

  private releaseByClip(clip: C, player: P | null): void {
    for (const entry of this.live) {
      if (entry.clip === clip) {
        entry.player = entry.player ?? player;
        this.release(entry);
        return;
      }
    }
  }
}
