/**
 * The server's clock, as this handset best understands it.
 *
 * ## The failure this exists to remove
 *
 * A signed money-moving request carries `X-Signature-Timestamp`, and the server refuses it when
 * that stamp is more than five minutes from its own clock (`SIGNATURE_TIMESTAMP_WINDOW_MS`). The
 * stamp came straight from `Date.now()` — the DEVICE clock.
 *
 * So a phone whose clock is wrong by more than five minutes cannot move money. Every transfer and
 * every card fund or withdrawal is refused with "We could not verify this device. Please sign out
 * and sign in again to re-secure it, then try once more."
 *
 * That advice cannot work. Signing out and back in re-issues the signing secret, which repairs the
 * two OTHER causes of that message — a secret this device failed to persist, and a secret since
 * rebound to another device — but it does not touch the clock, so the next attempt fails
 * identically. It is the same shape as the key-derivation bug recorded in the api-server's
 * `signingKeyFromSecret`: a permanent refusal whose only published remedy reproduces it.
 *
 * A wrong phone clock is not an edge case. It is the normal state of a handset that has been off
 * for a while, has no SIM and so no network time, or sits in a manually-set time zone.
 *
 * ## How the offset is learned
 *
 * Every HTTP response carries a `Date` header — it is mandatory in HTTP/1.1 and our own responses
 * have one — so the correction costs no extra request. `noteServerDate` is called with that header
 * on every response, and the difference against the local clock is the offset.
 *
 * `serverNow()` then returns local time plus that offset: the same instant expressed on the
 * server's clock. On a handset whose clock is already right the offset is a few milliseconds of
 * network delay and nothing changes.
 *
 * ## Why the offset is persisted
 *
 * The offset is learned from a response, so a cold start has none until the first request comes
 * back. In practice the app reads a balance and a card list long before anybody withdraws, so it is
 * known by then — but persisting it means even the very first signed request after a launch is
 * corrected, and the cost is one small write when the offset meaningfully changes.
 *
 * ## Why it is not used for anything the customer reads
 *
 * Deliberately narrow: this exists for the signature window. Receipt timestamps, transaction dates
 * and "2 minutes ago" all come from server-supplied values already, and a clock correction applied
 * to displayed time would be a second source of truth for something we are not confused about.
 */

/*
 * `AsyncStorage` directly, NOT the SecureStore-backed wrapper the device id and the signing secret
 * use.
 *
 * A clock offset is not a secret: it is a number an attacker could compute from any two HTTP
 * responses, and nothing about it is worth protecting. Using the Keystore for it would mean paying
 * that path's known flakiness — the same transient write failure that left accounts enrolled with no
 * local signing secret, which is one of the very failures this module exists to stop confusing
 * people about.
 *
 * It also keeps this module free of a dependency on `lib/api.ts`, which is where that wrapper lives
 * and which imports this one.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

/** Where the last known offset lives, so a cold start does not begin uncorrected. */
const OFFSET_KEY = "pulsepay.server_clock_offset_ms";

/**
 * Ignore an offset this small. Anything under a second is network delay and clock jitter rather
 * than a genuinely wrong clock, and writing it to storage on every response would be churn.
 */
const MIN_MEANINGFUL_OFFSET_MS = 1_000;

/**
 * Refuse an offset this large.
 *
 * A `Date` header a year out is not a clock difference, it is a broken intermediary or a cached
 * response replayed from disk, and trusting it would take a working device and break it. Two days
 * is far beyond any real clock drift and far short of anything that looks like corruption.
 */
const MAX_TRUSTED_OFFSET_MS = 2 * 24 * 60 * 60 * 1000;

let offsetMs = 0;
/** Whether an offset has been learned this process, so a persisted value is not re-written. */
let learned = false;

/**
 * What a response's `Date` header tells us about the two clocks.
 *
 * Three outcomes, and collapsing any two of them is a bug. The first version of this returned
 * `number | null` and `null` meant both "no information" and "the clocks agree" — so a proxy that
 * strips `Date`, or one unparseable header, silently DISCARDED a correction the device was relying
 * on and put it straight back into the failure this module exists to remove. A test caught it.
 *
 *   unknown  — no header, unparseable, or a difference too large to believe. Says nothing, so any
 *              correction already held must be kept.
 *   in-sync  — parsed, and the clocks agree to within a second. This is the one case that clears a
 *              stale correction, because a phone that finds network time fixes itself and keeping
 *              the old offset would then push the stamp out of the window the other way.
 *   offset   — parsed, and the device clock is genuinely wrong by this much.
 */
export type ServerDateReading =
  | { kind: "unknown" }
  | { kind: "in-sync" }
  | { kind: "offset"; ms: number };

/** Pure, and exported for the tests: the whole decision is here, and it is the part worth pinning. */
export function readServerDate(
  header: string | null | undefined,
  localNowMs: number,
): ServerDateReading {
  if (!header) return { kind: "unknown" };
  const serverMs = Date.parse(header);
  if (!Number.isFinite(serverMs)) return { kind: "unknown" };

  const delta = serverMs - localNowMs;
  /*
   * Too far out to be a clock difference: a broken intermediary, or a cached response replayed from
   * disk. Reported as "unknown" rather than ignored-as-in-sync, so it cannot clear a good correction.
   */
  if (Math.abs(delta) > MAX_TRUSTED_OFFSET_MS) return { kind: "unknown" };
  if (Math.abs(delta) < MIN_MEANINGFUL_OFFSET_MS) return { kind: "in-sync" };
  return { kind: "offset", ms: delta };
}

/**
 * The offset worth applying, or null.
 *
 * Kept as a thin reading of `readServerDate` because it is the question the call site asks; the
 * three-way distinction above is what makes answering it correctly possible.
 */
export function offsetFromServerDate(
  header: string | null | undefined,
  localNowMs: number,
): number | null {
  const reading = readServerDate(header, localNowMs);
  return reading.kind === "offset" ? reading.ms : null;
}

/** Load the persisted offset. Called once at start-up; never throws. */
export async function loadServerClockOffset(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(OFFSET_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_TRUSTED_OFFSET_MS) {
      offsetMs = parsed;
    }
  } catch {
    // A clock correction is an improvement, never a requirement. Uncorrected is the old behaviour.
  }
}

/**
 * Record the server's `Date` header from a response.
 *
 * Fire-and-forget on purpose — it sits on the response path of every request, and a storage write
 * must not delay handing a response to the caller.
 */
export function noteServerDate(header: string | null | undefined, localNowMs = Date.now()): void {
  const reading = readServerDate(header, localNowMs);

  /*
   * Nothing learned. Keep whatever correction is already held — a stripped or mangled header is not
   * evidence that the clocks agree, and treating it as such was a real defect in the first version
   * of this file: one proxy without a `Date` header would have undone the fix mid-session.
   */
  if (reading.kind === "unknown") return;

  if (reading.kind === "in-sync") {
    // The device clock is right. Drop any correction, because a phone that finds network time fixes
    // itself and a stale offset would then push the stamp out of the window in the other direction.
    if (offsetMs !== 0) {
      offsetMs = 0;
      learned = true;
      void AsyncStorage.removeItem(OFFSET_KEY).catch(() => {});
    }
    return;
  }

  // Only persist a materially different offset: this runs on every response.
  const changed = !learned || Math.abs(reading.ms - offsetMs) >= MIN_MEANINGFUL_OFFSET_MS;
  offsetMs = reading.ms;
  learned = true;
  if (changed) void AsyncStorage.setItem(OFFSET_KEY, String(reading.ms)).catch(() => {});
}

/** The current correction, in milliseconds. Positive when the device clock is behind the server. */
export function serverClockOffsetMs(): number {
  return offsetMs;
}

/** Now, on the server's clock. This is what a signature timestamp must be stamped with. */
export function serverNow(): number {
  return Date.now() + offsetMs;
}

/** Test seam. Resets the in-memory state without touching storage. */
export function __resetServerClockForTests(): void {
  offsetMs = 0;
  learned = false;
}
