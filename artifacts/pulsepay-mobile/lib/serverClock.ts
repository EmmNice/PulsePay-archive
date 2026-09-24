import AsyncStorage from "@react-native-async-storage/async-storage";

const OFFSET_KEY = "pulsepay.server_clock_offset_ms";

const MIN_MEANINGFUL_OFFSET_MS = 1_000;

const MAX_TRUSTED_OFFSET_MS = 2 * 24 * 60 * 60 * 1000;

let offsetMs = 0;
let learned = false;

export type ServerDateReading =
  | { kind: "unknown" }
  | { kind: "in-sync" }
  | { kind: "offset"; ms: number };

export function readServerDate(
  header: string | null | undefined,
  localNowMs: number,
): ServerDateReading {
  if (!header) return { kind: "unknown" };
  const serverMs = Date.parse(header);
  if (!Number.isFinite(serverMs)) return { kind: "unknown" };

  const delta = serverMs - localNowMs;
  if (Math.abs(delta) > MAX_TRUSTED_OFFSET_MS) return { kind: "unknown" };
  if (Math.abs(delta) < MIN_MEANINGFUL_OFFSET_MS) return { kind: "in-sync" };
  return { kind: "offset", ms: delta };
}

export function offsetFromServerDate(
  header: string | null | undefined,
  localNowMs: number,
): number | null {
  const reading = readServerDate(header, localNowMs);
  return reading.kind === "offset" ? reading.ms : null;
}

export async function loadServerClockOffset(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(OFFSET_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_TRUSTED_OFFSET_MS) {
      offsetMs = parsed;
    }
  } catch {
  }
}

export function noteServerDate(header: string | null | undefined, localNowMs = Date.now()): void {
  const reading = readServerDate(header, localNowMs);

  if (reading.kind === "unknown") return;

  if (reading.kind === "in-sync") {
    if (offsetMs !== 0) {
      offsetMs = 0;
      learned = true;
      void AsyncStorage.removeItem(OFFSET_KEY).catch(() => {});
    }
    return;
  }

  const changed = !learned || Math.abs(reading.ms - offsetMs) >= MIN_MEANINGFUL_OFFSET_MS;
  offsetMs = reading.ms;
  learned = true;
  if (changed) void AsyncStorage.setItem(OFFSET_KEY, String(reading.ms)).catch(() => {});
}

export function serverClockOffsetMs(): number {
  return offsetMs;
}

export function serverNow(): number {
  return Date.now() + offsetMs;
}

export function __resetServerClockForTests(): void {
  offsetMs = 0;
  learned = false;
}
