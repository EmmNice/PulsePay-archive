/**
 * Swerv webhook authentication and event identity.
 *
 * Standard events (`card.created`, `card.transaction`, `card.updated`, ...) carry a static shared
 * secret in `X-SWERV-SECRET`, with no signature or timestamp. `card.contactless.activation` is
 * signed instead: `X-SWERV-Signature: t=<timestamp>,v1=<hex HMAC-SHA256>` over
 * `<timestamp>.<raw-body>`, keyed by the webhook signing key.
 *
 * Standard events have no unique event id, and a shared-secret header is replayable, so each
 * delivery gets a derived key. Swerv specified `event + transaction_id + status` for
 * `card.transaction` and `card.charges` (confirmed 2026-08-31). Other events key on their state
 * fields (including `status` and `updated_at`) or a hash of the raw body. The key goes into
 * `card_webhook_events.event_key`, whose UNIQUE constraint makes deduplication race-free.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isFundingCategory } from "./status.js";
import type { SwervWebhookEnvelope } from "./types.js";

/** How much clock skew to tolerate on a signed delivery, in seconds. */
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Compare two strings in constant time. Both are hashed to 32 bytes first because
 * `timingSafeEqual` throws on a length mismatch.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/** Case-insensitive header lookup. Express lowercases, but callers may not. */
function header(headers: Record<string, unknown>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() !== target) continue;
    if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : undefined;
    if (typeof v === "string") return v;
  }
  return undefined;
}

export type SwervWebhookAuthResult =
  | { ok: true; scheme: "shared_secret" | "hmac" }
  | { ok: false; reason: string; code: SwervAuthFailure };

/**
 * Why authentication failed, as a code; callers must not match on `reason`.
 *
 * `NOT_CONFIGURED` is an operations problem and Swerv retries, so it must not raise a security alert
 * per delivery. `MISMATCH` and `MISSING_HEADER` look like probes and do warrant an alert.
 */
export type SwervAuthFailure =
  | "NOT_CONFIGURED"
  | "MISSING_HEADER"
  | "MISMATCH"
  | "STALE_TIMESTAMP"
  | "MALFORMED";

/**
 * Authenticate a standard (shared-secret) Swerv webhook delivery. Fails closed when no secret is
 * configured.
 *
 * Swerv confirmed (2026-08-31) that financial webhooks are not HMAC-signed and are authenticated by
 * the static `X-SWERV-SECRET` header, with no release date for signing. Requiring a signature would
 * reject every real delivery. The comparison is constant-time because the header is a secret.
 */
export function verifySharedSecret(
  headers: Record<string, unknown>,
  configuredSecret: string,
): SwervWebhookAuthResult {
  if (!configuredSecret) {
    return {
      ok: false,
      reason: "SWERV_WEBHOOK_SECRET is not configured",
      code: "NOT_CONFIGURED",
    };
  }
  const supplied = header(headers, "x-swerv-secret");
  if (!supplied) {
    return { ok: false, reason: "missing X-SWERV-SECRET header", code: "MISSING_HEADER" };
  }
  if (!constantTimeEquals(supplied, configuredSecret)) {
    return { ok: false, reason: "X-SWERV-SECRET did not match", code: "MISMATCH" };
  }
  return { ok: true, scheme: "shared_secret" };
}

/**
 * Authenticate the confidential `card.contactless.activation` delivery, following Swerv's documented
 * HMAC procedure. The signature is verified before the body is parsed, and the timestamp is checked
 * for freshness so a captured body cannot be replayed.
 */
export function verifyContactlessSignature(
  rawBody: Buffer | string | undefined,
  headers: Record<string, unknown>,
  signingKey: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SwervWebhookAuthResult {
  if (!signingKey) {
    return {
      ok: false,
      reason: "SWERV_WEBHOOK_SIGNING_KEY is not configured",
      code: "NOT_CONFIGURED",
    };
  }

  const timestamp = header(headers, "x-swerv-timestamp");
  const supplied = header(headers, "x-swerv-signature");
  if (!timestamp) return { ok: false, reason: "missing X-SWERV-Timestamp header", code: "MISSING_HEADER" };
  if (!supplied) return { ok: false, reason: "missing X-SWERV-Signature header", code: "MISSING_HEADER" };

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: "X-SWERV-Timestamp is not numeric", code: "MALFORMED" };
  }
  if (Math.abs(nowSeconds - ts) > SIGNATURE_TOLERANCE_SECONDS) {
    return {
      ok: false,
      reason: `X-SWERV-Timestamp is outside the ${SIGNATURE_TOLERANCE_SECONDS}s tolerance`,
      code: "STALE_TIMESTAMP",
    };
  }

  // A missing raw body must fail, not verify as empty, or the check fails open (see app.ts rawBody).
  if (rawBody === undefined || rawBody === null) {
    return { ok: false, reason: "raw request body unavailable — cannot verify signature", code: "MALFORMED" };
  }

  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const digest = createHmac("sha256", signingKey).update(`${timestamp}.${body}`).digest("hex");
  const expected = `t=${timestamp},v1=${digest}`;

  if (!constantTimeEquals(supplied, expected)) {
    return { ok: false, reason: "X-SWERV-Signature did not match", code: "MISMATCH" };
  }
  return { ok: true, scheme: "hmac" };
}

/**
 * Authenticate any Swerv webhook, choosing the scheme from the event name in the `X-SWERV-Event`
 * header or the parsed body. Reading the body is safe because the choice only makes verification
 * stricter.
 */
export function verifySwervWebhook(args: {
  headers: Record<string, unknown>;
  rawBody: Buffer | string | undefined;
  eventName: string | undefined;
  sharedSecret: string;
  signingKey: string;
}): SwervWebhookAuthResult {
  // The handler dispatches on the body's event, so check both: a header naming a different event
  // must not let a contactless body through on the shared secret alone.
  const contactless = "card.contactless.activation";
  if (header(args.headers, "x-swerv-event") === contactless || args.eventName === contactless) {
    return verifyContactlessSignature(args.rawBody, args.headers, args.signingKey);
  }
  return verifySharedSecret(args.headers, args.sharedSecret);
}

/** A stable, collision-resistant key for one Swerv state change. */
export interface SwervEventIdentity {
  /** Value for `card_webhook_events.event_key` (UNIQUE). */
  eventKey: string;
  /** Swerv card id this event concerns, when the payload names one. */
  cardId?: string;
  /** How the key was derived, recorded so ambiguous cases are auditable. */
  source: "provider_event_id" | "envelope_id" | "payload_fields" | "body_hash";
}

function str(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;

  const object = value as Record<string, unknown>;
  const fields = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${fields.join(",")}}`;
}

function canonicalWebhookBody(
  rawBody: Buffer | string | undefined,
  envelope: SwervWebhookEnvelope,
): string {
  if (rawBody !== undefined) {
    const text = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
    try {
      return canonicalJson(JSON.parse(text));
    } catch {
      return text;
    }
  }
  return canonicalJson(envelope);
}

/**
 * Derive a deduplication key for a Swerv webhook delivery.
 *
 * Preference order for non-money events:
 *   1. `X-SWERV-Event-Id`, when Swerv sends one.
 *   2. the envelope's top-level `id` (contactless activation).
 *   3. the identifying fields of the specific event type.
 *   4. a hash of the raw body.
 *
 * The identity is hashed so the key has bounded length and no payload content, with the event name
 * left in cleartext as a prefix for debugging.
 */
export function deriveSwervEventKey(args: {
  envelope: SwervWebhookEnvelope;
  headers: Record<string, unknown>;
  rawBody: Buffer | string | undefined;
}): SwervEventIdentity {
  const { envelope, headers, rawBody } = args;
  const event = str(envelope?.event) || "unknown";
  const data = (envelope?.data ?? {}) as Record<string, unknown>;

  const cardId =
    str(data.card_id) || (event.startsWith("card.") ? str(data.id) : "") || undefined;

  /*
   * `card.transaction` and `card.charges` use Swerv's specified key, ahead of any event id or
   * envelope id. Those ids have unknown semantics: one unique per delivery would double-process a
   * redelivery, and one stable across PENDING -> COMPLETED would discard the settlement. Either is a
   * ledger error on a money event.
   */
  const MONEY_EVENTS = new Set(["card.transaction", "card.charges"]);

  if (event === "card.transaction") {
    const transactionId = str(data.transaction_id);
    if (transactionId) {
      return {
        eventKey: compose(event, ["txn", transactionId, str(data.status)].join("|")),
        cardId,
        source: "payload_fields",
      };
    }

    if (isFundingCategory(data.category)) {
      /*
       * A funding reference is not an event identity. Use a provider event id if present, otherwise
       * a canonical body digest, so two distinct deliveries sharing a reference both survive while an
       * equivalent redelivery collides.
       */
      const providerEventId = header(headers, "x-swerv-event-id");
      if (providerEventId) {
        return {
          eventKey: compose(event, providerEventId),
          cardId,
          source: "provider_event_id",
        };
      }
      return {
        eventKey: compose(event, `body:${canonicalWebhookBody(rawBody, envelope)}`),
        cardId,
        source: "body_hash",
      };
    }

    const specified = identifyingFields(event, data);
    if (specified) {
      return { eventKey: compose(event, specified), cardId, source: "payload_fields" };
    }
  }

  if (event === "card.charges") {
    const specified = identifyingFields(event, data);
    if (specified) {
      return { eventKey: compose(event, specified), cardId, source: "payload_fields" };
    }
    // No undocumented id fallback for charges, because they move money.
  }

  const providerEventId = MONEY_EVENTS.has(event) ? "" : header(headers, "x-swerv-event-id");
  if (providerEventId) {
    return {
      eventKey: compose(event, providerEventId),
      cardId,
      source: "provider_event_id",
    };
  }

  if (envelope?.id && !MONEY_EVENTS.has(event)) {
    return { eventKey: compose(event, str(envelope.id)), cardId, source: "envelope_id" };
  }

  const parts = identifyingFields(event, data);
  if (parts) {
    return { eventKey: compose(event, parts), cardId, source: "payload_fields" };
  }

  const body = rawBody === undefined || rawBody === null
    ? ""
    : Buffer.isBuffer(rawBody)
      ? rawBody.toString("utf8")
      : rawBody;
  return { eventKey: compose(event, `body:${body}`), cardId, source: "body_hash" };
}

/**
 * The fields that identify a particular state change, per event type. Returns null when the payload
 * has nothing usable, which sends the caller to the body-hash fallback.
 */
function identifyingFields(event: string, data: Record<string, unknown>): string | null {
  switch (event) {
    case "card.transaction": {
      /*
       * `event + transaction_id + status`, as Swerv specified. `status` is included because one
       * transaction arrives as PENDING, COMPLETED and possibly REVERSE, and each must be processed.
       * Add nothing else: extra fields such as `amount` or `updated_at` would let a redelivery derive
       * a new key and credit a wallet twice.
       */
      const txnId = str(data.transaction_id) || str(data.reference) || str(data.id);
      if (!txnId) return null;
      return ["txn", txnId, str(data.status)].join("|");
    }

    case "card.charges": {
      /*
       * `transaction_id` is preferred so a decline fee keys off its transaction; `reference` is the
       * documented fallback. `charge_type` is included because one transaction can carry several.
       */
      const ref = str(data.transaction_id) || str(data.reference) || str(data.id);
      if (!ref) return null;
      return ["charge", ref, str(data.charge_type), str(data.status)].join("|");
    }

    case "card.updated": {
      const id = str(data.id);
      if (!id) return null;
      // card.updated fires on funding, so balance separates two fundings whose
      // second-granularity updated_at collides.
      return ["updated", id, str(data.balance), str(data.status), str(data.updated_at)].join("|");
    }

    case "card.created":
    case "card.terminated":
    case "card.freezed":
    case "card.unfreezed": {
      const id = str(data.id);
      if (!id) return null;
      return ["state", event, id, str(data.status), str(data.updated_at)].join("|");
    }

    default: {
      // Unknown event type: use whatever identity it exposes so new Swerv events still dedupe.
      const id = str(data.id) || str(data.card_id) || str(data.reference);
      if (!id) return null;
      return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");
    }
  }
}

function compose(event: string, identity: string): string {
  const digest = createHash("sha256").update(`${event}::${identity}`, "utf8").digest("hex");
  // `swerv:` namespaces the key against other issuers' keys in card_webhook_events.
  return `swerv:${event}:${digest.slice(0, 40)}`;
}

/**
 * Redact a Swerv webhook payload for storage and logging.
 *
 * `card.contactless.activation` carries `activation_code`, a bearer credential that Swerv redacts
 * from its own logs. Everything else is kept as the audit and reconciliation record.
 */
export function redactSwervPayload(payload: unknown): unknown {
  return redactByKey(payload, 0);
}

/**
 * Field names that must never be stored in cleartext, whatever event carries them. Redaction is by
 * key rather than by event because `claimEvent` stores `raw_payload` for every authenticated
 * delivery, including event types this integration does not handle.
 */
const SENSITIVE_KEYS = new Set([
  "activation_code",
  "card_number",
  "cardnumber",
  "pan",
  "cvv",
  "cvv2",
  "encrypted_details",
  "secret",
  "access_token",
]);

/** Recursively replace sensitive values, preserving structure for audit. */
function redactByKey(value: unknown, depth: number): unknown {
  // Bounded so a hostile or malformed payload cannot cause unbounded recursion.
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((v) => redactByKey(v, depth + 1));
  if (!value || typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase())) {
      // Keep the fact the field was present, which matters for audit, but drop the value.
      out[k] = v === undefined || v === null ? v : "[redacted]";
    } else {
      out[k] = redactByKey(v, depth + 1);
    }
  }
  return out;
}
