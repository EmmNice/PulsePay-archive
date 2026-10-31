/*
 * Asking Fin over a connection that may be slow, may stall and may drop.
 *
 * The server streams the reply as newline-delimited JSON (POST /api/ai/money-chat with
 * `stream: true`):
 *
 *   {"type":"start","requestId":"…"}
 *   {"type":"ping"}                               every few seconds while Fin is working
 *   {"type":"sentence","index":0,"text":"…"}      as soon as each sentence is written and checked
 *   {"type":"final","status":200,"reply":"…", "sentences":[…], "actions":[…], …}
 *
 * Every attempt carries the same `requestId`. The server keeps the run for ten minutes, so a retry
 * after a dropped connection re-attaches to the same answer (sentences already sent are replayed and
 * de-duplicated here by index) instead of asking the model again and writing the question into the
 * conversation twice.
 *
 * Retries: only for failures that a second try can fix (see network.ts). Before retrying a network
 * failure, a small health check decides between "the internet is working, the request just failed"
 * (retry straight away) and "the phone is offline" (wait for the connection to come back, then
 * retry). That is the difference between a false "check your connection" and an honest one.
 */

import { NdjsonDecoder } from "./ndjson";
import { backoffMs, FinRequestError, finFailureMessage, isRetryable, kindForError, kindForStatus, type FailureKind } from "./network";

export interface StreamingResponse {
  status: number;
  contentType: string;
  /** Yields decoded text as it arrives. */
  chunks: AsyncIterable<string>;
}

export interface FinChatDeps {
  /** POST the body. Must honour `signal`. */
  post(body: Record<string, unknown>, signal: AbortSignal): Promise<StreamingResponse>;
  /** A cheap reachability check (GET /api/health). True when PulsePay answered. */
  probe(signal: AbortSignal): Promise<boolean>;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
  random?(): number;
}

export type FinChatStatus = "connecting" | "waiting" | "retrying" | "offline" | "recovered";

export interface FinChatHandlers {
  onSentence?(text: string, index: number): void;
  onStatus?(status: FinChatStatus, detail: { attempt: number; kind?: FailureKind }): void;
}

export interface FinChatOptions {
  /** No bytes for this long (the server pings every 8 s) means the connection has stalled. */
  idleTimeoutMs?: number;
  /** Ceiling for the whole question, across every attempt. */
  totalTimeoutMs?: number;
  maxAttempts?: number;
  /** How long to wait for a lost connection to come back before giving up. */
  offlineWaitMs?: number;
  probeIntervalMs?: number;
  signal?: AbortSignal;
}

export interface FinChatResult {
  ok: boolean;
  reply: string;
  /** The reply's sentences as the server finally settled them. */
  sentences: string[];
  degraded: boolean;
  status: number | null;
  failure: FailureKind | null;
  attempts: number;
  /** Everything else the final event carried (actions, destinations, reason…). */
  data: Record<string, unknown>;
}

const DEFAULTS = {
  idleTimeoutMs: 25_000,
  totalTimeoutMs: 120_000,
  maxAttempts: 4,
  offlineWaitMs: 45_000,
  probeIntervalMs: 2_500,
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export function newRequestId(random: () => number = Math.random): string {
  let s = "fr_";
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 20; i++) s += chars[Math.floor(random() * chars.length)];
  return s;
}

/** One attempt: resolves with the final event, or throws a FinRequestError. */
async function attemptOnce(
  deps: FinChatDeps,
  body: Record<string, unknown>,
  handlers: FinChatHandlers,
  delivered: Set<number>,
  idleTimeoutMs: number,
  outer: AbortSignal,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const abortFromOuter = () => controller.abort();
  outer.addEventListener("abort", abortFromOuter, { once: true });
  let stalled = false;
  let idle: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  try {
    arm();
    let res: StreamingResponse;
    try {
      res = await deps.post(body, controller.signal);
    } catch (e) {
      if (stalled) throw new FinRequestError("stalled", "no response");
      if (outer.aborted) throw new FinRequestError("aborted", "aborted");
      throw new FinRequestError(kindForError(e), String((e as Error)?.message ?? e));
    }
    const decoder = new NdjsonDecoder();
    let raw = "";
    const isStream = /ndjson/i.test(res.contentType);
    let final: Record<string, unknown> | null = null;
    const handle = (ev: unknown) => {
      const e = ev as Record<string, unknown>;
      if (!e || typeof e !== "object") return;
      if (e.type === "sentence" && typeof e.text === "string" && typeof e.index === "number") {
        if (!delivered.has(e.index)) {
          delivered.add(e.index);
          handlers.onSentence?.(e.text, e.index);
        }
      } else if (e.type === "final") {
        final = e;
      }
    };
    try {
      for await (const chunk of res.chunks) {
        arm();
        if (isStream) decoder.push(chunk).forEach(handle);
        else raw += chunk;
        if (final) break;
      }
      if (isStream && !final) decoder.end().forEach(handle);
    } catch (e) {
      if (stalled) throw new FinRequestError("stalled", "the connection stopped delivering data");
      if (outer.aborted) throw new FinRequestError("aborted", "aborted");
      throw new FinRequestError(kindForError(e), String((e as Error)?.message ?? e));
    }
    if (isStream) {
      if (!final) throw new FinRequestError("stalled", "the stream ended before the answer was complete");
      return final;
    }
    // A plain JSON answer: an older server, an error before streaming began, or the edge.
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (res.status >= 200 && res.status < 300) return { type: "final", status: res.status, ...parsed };
    throw new FinRequestError(kindForStatus(res.status, parsed), `HTTP ${res.status}`, res.status, parsed);
  } finally {
    if (idle) clearTimeout(idle);
    outer.removeEventListener("abort", abortFromOuter);
  }
}

/**
 * Ask Fin, retrying through stalls, drops and short outages. Never throws: a failure comes back as
 * `ok: false` with an honest message in `reply` (empty when the customer cancelled).
 */
export async function askFin(
  deps: FinChatDeps,
  request: { message: string; voice?: boolean; requestId?: string },
  handlers: FinChatHandlers = {},
  options: FinChatOptions = {},
): Promise<FinChatResult> {
  const o = { ...DEFAULTS, ...options };
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const requestId = request.requestId ?? newRequestId(random);
  const startedAt = now();
  const outer = options.signal ?? new AbortController().signal;
  const delivered = new Set<number>();
  const body = { message: request.message, stream: true, requestId, ...(request.voice ? { voice: true } : {}) };

  let attempt = 0;
  let lastKind: FailureKind | null = null;
  let lastStatus: number | null = null;
  let lastBody: Record<string, unknown> | null = null;
  let serverRetries = 0;

  const fail = (kind: FailureKind): FinChatResult => {
    const serverReply = typeof lastBody?.reply === "string" ? (lastBody.reply as string) : null;
    // A gateway page is never shown; the API's own reply (rate limit, session) is.
    const reply = kind === "gateway" ? finFailureMessage(kind) : finFailureMessage(kind, serverReply);
    return { ok: false, reply, sentences: [], degraded: true, status: lastStatus, failure: kind, attempts: attempt, data: lastBody ?? {} };
  };

  while (true) {
    if (outer.aborted) return fail("aborted");
    attempt++;
    handlers.onStatus?.(attempt === 1 ? "connecting" : "retrying", { attempt, ...(lastKind ? { kind: lastKind } : {}) });
    const remaining = o.totalTimeoutMs - (now() - startedAt);
    if (remaining <= 0) return fail(lastKind === "offline" ? "offline" : "timeout");
    try {
      const final = await attemptOnce(deps, body, handlers, delivered, Math.min(o.idleTimeoutMs, remaining), outer);
      const sentences = Array.isArray(final.sentences) ? (final.sentences as unknown[]).filter((s): s is string => typeof s === "string") : [];
      const status = typeof final.status === "number" ? final.status : 200;
      const reply = typeof final.reply === "string" ? final.reply : "";
      const { type: _t, status: _s, reply: _r, sentences: _ss, ...data } = final;
      if (status >= 400) {
        // The API answered with an error inside the stream (for example its own data error).
        lastStatus = status;
        lastBody = final;
        const kind = kindForStatus(status, final);
        if (kind === "server" && serverRetries < 1 && attempt < o.maxAttempts) {
          serverRetries++;
          lastKind = kind;
          await sleep(backoffMs(attempt, { random }), outer).catch(() => {});
          continue;
        }
        return { ok: false, reply: reply || finFailureMessage(kind), sentences, degraded: true, status, failure: kind, attempts: attempt, data };
      }
      return { ok: true, reply, sentences, degraded: Boolean(final.degraded), status, failure: null, attempts: attempt, data };
    } catch (e) {
      const err = e instanceof FinRequestError ? e : new FinRequestError(kindForError(e), String(e));
      lastKind = err.kind;
      lastStatus = err.status;
      lastBody = err.body;
      if (err.kind === "aborted") return fail("aborted");
      if (!isRetryable(err.kind) || attempt >= o.maxAttempts) return fail(err.kind);
      if (err.kind === "server") {
        if (serverRetries >= 1) return fail(err.kind);
        serverRetries++;
      }
      // Is the internet there at all? A failed request on a working connection is retried at once;
      // an offline phone waits for the connection to return.
      let reachable = false;
      try {
        const pc = new AbortController();
        const t = setTimeout(() => pc.abort(), 6_000);
        reachable = await deps.probe(pc.signal).finally(() => clearTimeout(t));
      } catch {
        reachable = false;
      }
      if (!reachable) {
        handlers.onStatus?.("offline", { attempt, kind: err.kind });
        const waitUntil = Math.min(now() + o.offlineWaitMs, startedAt + o.totalTimeoutMs);
        while (!reachable && now() < waitUntil) {
          try {
            await sleep(o.probeIntervalMs, outer);
          } catch {
            return fail("aborted");
          }
          try {
            const pc = new AbortController();
            const t = setTimeout(() => pc.abort(), 6_000);
            reachable = await deps.probe(pc.signal).finally(() => clearTimeout(t));
          } catch {
            reachable = false;
          }
        }
        if (!reachable) return fail("offline");
        handlers.onStatus?.("recovered", { attempt });
      } else {
        handlers.onStatus?.("waiting", { attempt, kind: err.kind });
        try {
          await sleep(backoffMs(attempt, { random, baseMs: 600 }), outer);
        } catch {
          return fail("aborted");
        }
      }
    }
  }
}
