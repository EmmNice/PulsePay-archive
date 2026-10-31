/*
 * One Fin question, kept long enough to survive a dropped connection.
 *
 * A phone on 2G or 3G loses its connection mid-answer often enough that the old behaviour (the
 * answer is lost, the customer asks again, the question is written into the conversation twice and
 * the model is paid for twice) was a real cost. Every attempt now carries the same `requestId`:
 *
 *   - the first attempt creates a run and does the work;
 *   - a retry while the work is in progress attaches to the same run: sentences already produced are
 *     replayed, then it follows along;
 *   - a retry after it finished gets the stored final answer at once.
 *
 * Runs are per user (a request id from another account finds nothing), kept for ten minutes after
 * they finish, and capped in number. They live in this process: the API runs one task per
 * environment, and a run lost to a restart only means the retry does the work again, which is
 * what happened on every retry before.
 */

import { splitSentences } from "@workspace/fin-voice";
import { FIN_STREAM_PING_MS } from "../ai/finTimeouts.js";

export interface FinChatFinal {
  status: number;
  body: Record<string, unknown>;
}

type Listener = { sentence(text: string, index: number): void; final(f: FinChatFinal): void };

export class FinChatRun {
  readonly sentences: string[] = [];
  final: FinChatFinal | null = null;
  finishedAt: number | null = null;
  private readonly listeners = new Set<Listener>();

  constructor(readonly key: string | null) {}

  sentence(text: string): void {
    if (this.final) return;
    const index = this.sentences.length;
    this.sentences.push(text);
    for (const l of this.listeners) {
      try {
        l.sentence(text, index);
      } catch {}
    }
  }

  finish(status: number, body: Record<string, unknown>): void {
    if (this.final) return;
    this.final = { status, body };
    this.finishedAt = Date.now();
    for (const l of [...this.listeners]) {
      try {
        l.final(this.final);
      } catch {}
    }
    this.listeners.clear();
  }

  /** Replays what is already known, then follows. Returns an unsubscribe function. */
  subscribe(l: Listener): () => void {
    this.sentences.forEach((s, i) => l.sentence(s, i));
    if (this.final) {
      l.final(this.final);
      return () => {};
    }
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /**
   * The `res`-shaped object the money-chat handler writes its answer to. `headersSent` turns true
   * once an answer exists, which is what the handler's watchdog and late-path checks look for.
   */
  responder() {
    const run = this;
    return {
      get headersSent() {
        return run.final !== null;
      },
      json(body: Record<string, unknown>) {
        run.finish(200, body);
      },
      status(code: number) {
        return {
          json(body: Record<string, unknown>) {
            run.finish(code, body);
          },
        };
      },
    };
  }
}

export type FinChatResponder = ReturnType<FinChatRun["responder"]>;

const RUN_TTL_MS = 10 * 60_000;
const MAX_RUNS = 2_000;
const runs = new Map<string, FinChatRun>();

/** A client-chosen id: letters, digits, "_" and "-", 8 to 64 long. Anything else is ignored. */
export function cleanRequestId(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
}

function prune(now: number): void {
  for (const [k, r] of runs) {
    if (r.finishedAt !== null && now - r.finishedAt > RUN_TTL_MS) runs.delete(k);
  }
  // Oldest first; a Map iterates in insertion order.
  while (runs.size > MAX_RUNS) {
    const oldest = runs.keys().next().value;
    if (oldest === undefined) break;
    runs.delete(oldest);
  }
}

/** The existing run for this user and request id, or a new one (registered when it has an id). */
export function runFor(userId: string, requestId: string | null): { run: FinChatRun; existing: boolean } {
  const now = Date.now();
  prune(now);
  if (!requestId) return { run: new FinChatRun(null), existing: false };
  const key = `${userId}:${requestId}`;
  const found = runs.get(key);
  if (found) return { run: found, existing: true };
  const run = new FinChatRun(key);
  runs.set(key, run);
  return { run, existing: false };
}

/** For tests. */
export function clearRuns(): void {
  runs.clear();
}

/* ── Writing a run to the HTTP response ─────────────────────────────────────────────────── */

export function sendFinRunAsJson(res: any, run: FinChatRun): void {
  run.subscribe({
    sentence: () => {},
    final: (f) => {
      if (!res.headersSent) res.status(f.status).json(f.body);
    },
  });
}

export function streamFinRun(res: any, run: FinChatRun, pingMs: number = FIN_STREAM_PING_MS): void {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  // no-transform keeps the compression middleware from buffering the stream.
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const write = (event: Record<string, unknown>) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
    res.flush?.();
  };
  write({ type: "start" });
  const ping = setInterval(() => write({ type: "ping" }), pingMs);
  ping.unref?.();
  const unsubscribe = run.subscribe({
    sentence: (text, index) => write({ type: "sentence", index, text }),
    final: (f) => {
      clearInterval(ping);
      const reply = typeof f.body.reply === "string" ? f.body.reply : "";
      write({ type: "final", ...f.body, status: f.status, sentences: reply ? splitSentences(reply) : [] });
      if (!res.writableEnded) res.end();
    },
  });
  res.on("close", () => {
    clearInterval(ping);
    unsubscribe();
  });
}
