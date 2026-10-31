import { requireOptionalNativeModule } from 'expo';
import { askFin, type FinChatResult, type FinChatStatus, type StreamingResponse } from '@workspace/fin-voice';

import { API_BASE, apiFetchWithRefresh } from '@/lib/api';
import { FIN_REQUEST_TIMEOUT_MS } from '@/lib/apiTimeouts';

/**
 * Asking Fin from the phone, with the answer streamed sentence by sentence.
 *
 * Streaming needs a fetch whose response body can be read as it arrives. React Native's built-in
 * fetch cannot do that; `expo/fetch` can, and it is part of Expo itself, so every current build has
 * it. It is still probed first, the same way the speech modules are, so an over-the-air update can
 * never crash a build that lacks it. Without it the same request is made with the built-in fetch:
 * the answer arrives whole at the end, and everything else (retries, resume, honest errors) still
 * applies.
 */
const expoFetchNative = requireOptionalNativeModule('ExpoFetchModule');
type ExpoFetch = (input: string, init: RequestInit) => Promise<Response>;
let expoFetch: ExpoFetch | null = null;
function streamingFetch(): ExpoFetch | null {
  if (!expoFetchNative) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expoFetch ??= (require('expo/fetch') as { fetch: ExpoFetch }).fetch;
    return expoFetch;
  } catch {
    return null;
  }
}

export function canStreamFin(): boolean {
  return streamingFetch() !== null;
}

/** UTF-8 bytes to text across chunk boundaries (a ₦ sign is three bytes and can be split). */
export function utf8Decoder(): (bytes: Uint8Array, final?: boolean) => string {
  const TD = (globalThis as { TextDecoder?: typeof TextDecoder }).TextDecoder;
  if (TD) {
    const d = new TD('utf-8');
    return (bytes, final) => d.decode(bytes, { stream: !final });
  }
  let carry: number[] = [];
  return (bytes) => {
    const all = carry.length ? Uint8Array.from([...carry, ...bytes]) : bytes;
    // Hold back an incomplete trailing sequence.
    let end = all.length;
    for (let back = 1; back <= 3 && back <= all.length; back++) {
      const b = all[all.length - back]!;
      if ((b & 0xc0) === 0x80) continue;
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      if (need > back) end = all.length - back;
      break;
    }
    carry = Array.from(all.slice(end));
    let out = '';
    for (let i = 0; i < end; ) {
      const b = all[i]!;
      let cp: number;
      if (b < 0x80) {
        cp = b;
        i += 1;
      } else if (b < 0xe0) {
        cp = ((b & 0x1f) << 6) | (all[i + 1]! & 0x3f);
        i += 2;
      } else if (b < 0xf0) {
        cp = ((b & 0x0f) << 12) | ((all[i + 1]! & 0x3f) << 6) | (all[i + 2]! & 0x3f);
        i += 3;
      } else {
        cp = ((b & 0x07) << 18) | ((all[i + 1]! & 0x3f) << 12) | ((all[i + 2]! & 0x3f) << 6) | (all[i + 3]! & 0x3f);
        i += 4;
      }
      out += String.fromCodePoint(cp);
    }
    return out;
  };
}

async function* bodyChunks(res: Response): AsyncGenerator<string> {
  const reader = (res.body as ReadableStream<Uint8Array> | null)?.getReader?.();
  if (!reader) {
    // No readable body (built-in fetch): the whole text at once.
    yield await res.text();
    return;
  }
  const decode = utf8Decoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) yield decode(value);
    }
    const tail = decode(new Uint8Array(0), true);
    if (tail) yield tail;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

async function post(body: Record<string, unknown>, signal: AbortSignal): Promise<StreamingResponse> {
  const fetchImpl = streamingFetch() ?? undefined;
  const res = await apiFetchWithRefresh('/api/ai/money-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson, application/json' },
    body: JSON.stringify(body),
    signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return { status: res.status, contentType: res.headers.get('content-type') ?? '', chunks: bodyChunks(res) };
}

async function probe(signal: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/health`, { signal, headers: { 'Cache-Control': 'no-cache' } });
    return res.ok;
  } catch {
    return false;
  }
}

export interface AskHandlers {
  onSentence?: (text: string, index: number) => void;
  onStatus?: (status: FinChatStatus) => void;
}

export function askFinFromPhone(
  message: string,
  opts: { voice?: boolean; signal?: AbortSignal } & AskHandlers = {},
): Promise<FinChatResult> {
  return askFin(
    { post, probe },
    { message, voice: opts.voice },
    {
      onSentence: opts.onSentence,
      onStatus: (s) => opts.onStatus?.(s),
    },
    // The same overall budget as before; within it, a stalled connection is noticed in 25 s, not 120.
    { signal: opts.signal, totalTimeoutMs: FIN_REQUEST_TIMEOUT_MS },
  );
}

/**
 * The line under "Fin is thinking" while the connection is struggling. Failures are classified in
 * lib/fin-voice (network.ts): a request that failed while PulsePay was still reachable is retried
 * quietly, and only a phone that cannot reach PulsePay at all is told it is offline.
 */
export function finStatusLine(status: FinChatStatus | null): string {
  switch (status) {
    case 'waiting':
    case 'retrying':
      return 'Slow connection, still getting your answer…';
    case 'offline':
      return 'You seem to be offline. I’ll answer as soon as you’re back.';
    case 'recovered':
      return 'Back online, getting your answer…';
    default:
      return 'Reading your transactions…';
  }
}

