/**
 * Swerv webhook authentication and event identity.
 *
 * ## Two different authentication schemes
 *
 * Swerv authenticates its webhooks two different ways, and getting them
 * confused would mean either rejecting every real delivery or accepting forged
 * ones:
 *
 * 1. **Standard events** (`card.created`, `card.transaction`, `card.updated`, …)
 *    carry a shared secret in `X-SWERV-SECRET`, which must equal the secret
 *    generated when the webhook was created. There is no signature and no
 *    timestamp.
 *
 * 2. **`card.contactless.activation`** — the one confidential event — is signed
 *    instead: `X-SWERV-Signature: t=<timestamp>,v1=<hex HMAC-SHA256>` over the
 *    message `<timestamp>.<raw-request-body>`, keyed by the webhook signing key.
 *    It also carries `X-SWERV-Event-Id` and a top-level `id`.
 *
 * ## The idempotency problem, stated plainly
 *
 * **Standard Swerv events contain no unique event identifier.** There is no `id`
 * in the envelope and no `X-SWERV-Event-Id` header. The only documented event
 * with a stable id is the contactless one.
 *
 * That matters because a shared-secret header is replayable by construction: it
 * is the same value on every request, so anyone who captures one delivery can
 * resend it indefinitely, and Swerv itself retries failed deliveries (via the
 * dashboard and the Retry API). Without an event id there is nothing from the
 * provider to deduplicate on.
 *
 * **Swerv confirmed the key to use (2026-08-31): `event + transaction_id + status`.**
 * `transaction_id` is the transaction's own unique identifier — `reference` is retained
 * for reconciliation but is not the key, and the sample payload's duplicated
 * `id`/`card_id` was indeed a documentation error. `deriveSwervEventKey` implements that
 * for `card.transaction` and `card.charges`; the remaining event types still have no
 * provider identifier, so they keep a synthesised key:
 *
 *   - identified `card.transaction` and `card.charges` events use Swerv's prescribed
 *     transaction identity and NOTHING more. Adding fields would make the key more unique,
 *     which under-deduplicates a redelivery carrying refreshed metadata.
 *   - a funding `card.transaction` without `transaction_id` must not promote `reference` into
 *     identity. It uses a true provider event id when available, otherwise a canonical body digest.
 *   - the card state events include `status` and `updated_at`, so a genuine
 *     freeze → unfreeze → freeze sequence produces three distinct keys while a
 *     replay of any one of them produces a collision.
 *   - the fallback hashes the raw body, which is the correct key when there is no
 *     structure to key on: a replay is byte-identical, and a genuine repeat from
 *     Swerv always differs somewhere (a timestamp, a status).
 *
 * This is the same reasoning already applied to the card-issuer webhook in
 * `routes/routes.ts`, which fell back to a body hash for exactly this reason.
 *
 * The resulting key is written to `card_webhook_events.event_key`, which carries a
 * UNIQUE constraint — so deduplication is a database constraint violation rather
 * than a read-then-write race between two concurrent deliveries.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isFundingCategory } from "./status.js";
import type { SwervWebhookEnvelope } from "./types.js";

/** How much clock skew to tolerate on a signed delivery, in seconds. */
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Compare two strings without leaking their contents through timing.
 *
 * `timingSafeEqual` throws on length mismatch, which would itself be a timing
 * signal and a crash; both inputs are hashed to a fixed 32 bytes first so the
 * comparison is always well-formed and always constant time.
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
 * Why authentication failed, as a code rather than a sentence.
 *
 * The caller has to treat these differently and must not do it by matching on `reason`.
 * `NOT_CONFIGURED` is an operations task — a secret nobody has set — and Swerv retries, so
 * alerting it as a security event per delivery emailed an operator every few minutes until
 * their monthly quota was gone. `MISMATCH` and `MISSING_HEADER` are what a probe looks
 * like, and those genuinely want a prompt alert.
 */
export type SwervAuthFailure =
  | "NOT_CONFIGURED"
  | "MISSING_HEADER"
  | "MISMATCH"
  | "STALE_TIMESTAMP"
  | "MALFORMED";

/**
 * Authenticate a standard (shared-secret) Swerv webhook delivery.
 *
 * Fails closed when no secret is configured. An unauthenticatable webhook
 * endpoint that accepts anyway is an unauthenticated write path into the card
 * system, so "not configured" must mean "reject", never "allow".
 *
 * ## Confirmed by Swerv on 2026-08-31, not inferred
 *
 * Their words: standard financial webhooks "are not currently HMAC-signed. They are
 * authenticated using the static `X-SWERV-SECRET` header over HTTPS. Validate this header
 * against your configured webhook secret before processing any event."
 *
 * Recorded because the shape of this function invites two plausible-looking "improvements"
 * that would both be wrong:
 *
 *   · Requiring an HMAC signature on financial events. Swerv say HMAC signing is under
 *     consideration with **no committed release date**, so demanding it today would reject
 *     every real delivery — and the failure would look like a Swerv outage.
 *   · Treating the header comparison as trivial enough for `===`. It is a secret comparison,
 *     so it goes through `constantTimeEquals`. A length-independent, constant-time compare is
 *     the only kind that does not leak the secret a byte at a time.
 *
 * When Swerv do ship HMAC for financial events, the mechanism already exists — see
 * `verifyContactlessSignature` — and the change is to route those events to it. Nothing
 * speculative is built for that here, because a verifier for a signature format nobody has
 * published is a verifier nobody can test.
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
 * Authenticate the confidential `card.contactless.activation` delivery.
 *
 * Follows Swerv's documented procedure exactly: recompute
 * HMAC-SHA256(`<timestamp>.<rawBody>`) with the signing key, format it as
 * `t=<timestamp>,v1=<hex>`, and compare against the supplied header. The
 * signature is verified **before** the body is parsed, and the timestamp is
 * checked for freshness so a captured signed body cannot be replayed forever.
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

  // An absent raw body must not verify as an empty one. `createHmac().update(undefined)`
  // throws, and a verifier that treated "no body" as "nothing to check" would
  // fail open — the exact trap app.ts's rawBody comment describes.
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
 * Authenticate any Swerv webhook, choosing the scheme from the event name.
 *
 * The event name is read from the `X-SWERV-Event` header when present and from
 * the parsed body otherwise. Reading it from the body is safe here because the
 * choice only ever makes verification *stricter*: claiming to be the contactless
 * event forces HMAC verification, and claiming not to be still requires the
 * shared secret.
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

// ── Event identity / idempotency ─────────────────────────────────────────────

/** A stable, collision-resistant key for one Swerv state change. */
export interface SwervEventIdentity {
  /** Value for `card_webhook_events.event_key` (UNIQUE). */
  eventKey: string;
  /** Swerv card id this event concerns, when the payload names one. */
  cardId?: string;
  /** How the key was derived — recorded so ambiguous cases are auditable. */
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
 * Preference order:
 *   1. `X-SWERV-Event-Id` — a real provider event id, when Swerv sends one.
 *   2. the envelope's top-level `id` (contactless activation).
 *   3. the identifying fields of the specific event type.
 *   4. a hash of the raw body.
 *
 * The composite identity is hashed so the stored key has bounded length and
 * carries no payload content, with the event name left in cleartext as a prefix
 * so rows remain greppable while debugging.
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
   * ── The money-bearing events use Swerv's specified key, and nothing else ────
   *
   * Swerv's instruction is explicit: "use `event + transaction_id + status` as your
   * idempotency key." For `card.transaction` and `card.charges` that composite is therefore
   * taken FIRST, ahead of any provider event id or envelope id.
   *
   * This ordering used to be the other way round, and both of the ids it preferred carry a
   * risk we cannot rule out without knowing their semantics — while the composite is the one
   * Swerv has told us is correct:
   *
   *   · If `X-SWERV-Event-Id` were unique per DELIVERY rather than per state change, a
   *     redelivery of one event would derive a new key, miss the duplicate check, and be
   *     processed twice. For a WITHDRAW settlement that is a double credit.
   *   · If `envelope.id` were the TRANSACTION id — stable as the transaction advances
   *     PENDING → COMPLETED — the settlement would collide with the pending event and be
   *     discarded as a duplicate. Money moves and the ledger never hears about it, which is
   *     the worst outcome available on this path.
   *
   * Two of the three possibilities are harmful and only one is neutral, so following the
   * provider's stated key is strictly safer than preferring an identifier whose uniqueness
   * guarantee is unknown. The other event families keep the event-id preference, because
   * nothing there credits a customer.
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
       * A funding reconciliation reference is not a transaction or event identity. If Swerv
       * supplies a true delivery/event id, use it; otherwise hash a canonical form of the complete
       * body so two no-ID observations sharing a reference can coexist while an equivalent
       * redelivery still collides. Non-funding correlation keeps its established rules below.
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
    // Keep charge correlation rules unchanged: no undocumented id fallback for money movement.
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
 * The fields that identify a particular state change, per event type.
 *
 * Returns null when the payload carries nothing usable, which sends the caller to
 * the body-hash fallback.
 */
function identifyingFields(event: string, data: Record<string, unknown>): string | null {
  switch (event) {
    case "card.transaction": {
      /*
       * `event + transaction_id + status`, exactly as Swerv specified (2026-08-31).
       *
       * `status` is part of it because one transaction legitimately arrives more than
       * once as its state advances — PENDING, then COMPLETED, then possibly REVERSE — and
       * every one of those is a distinct event that must be processed. Keying on
       * `transaction_id` alone would discard the settlement, which is the single worst
       * outcome available here: money moves and the ledger never hears about it.
       *
       * And nothing MORE than those three fields. An earlier version also hashed `amount`
       * and `updated_at`, which looks harmless but is the dangerous direction: extra
       * fields make the key *more* unique, so a redelivery of one event with a refreshed
       * `updated_at` would derive a NEW key, miss the duplicate check, and be processed
       * twice. Under-deduplicating is worse than over-deduplicating when processing
       * credits a customer's wallet.
       */
      const txnId = str(data.transaction_id) || str(data.reference) || str(data.id);
      if (!txnId) return null;
      return ["txn", txnId, str(data.status)].join("|");
    }

    case "card.charges": {
      /*
       * Same shape. `transaction_id` is preferred where the charge carries one, so a
       * decline fee keys off the transaction it belongs to; `reference` is the documented
       * fallback. `charge_type` is included because a single transaction can attract more
       * than one kind of charge, and those are different events.
       */
      const ref = str(data.transaction_id) || str(data.reference) || str(data.id);
      if (!ref) return null;
      return ["charge", ref, str(data.charge_type), str(data.status)].join("|");
    }

    case "card.updated": {
      const id = str(data.id);
      if (!id) return null;
      // Balance is part of the identity: card.updated fires on funding, so two
      // fundings differ by balance even if updated_at has second-level
      // granularity and collides.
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
      // Unknown event type: use whatever identity it exposes rather than falling
      // straight to a body hash, so a new Swerv event still dedupes sensibly.
      const id = str(data.id) || str(data.card_id) || str(data.reference);
      if (!id) return null;
      return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");
    }
  }
}

function compose(event: string, identity: string): string {
  const digest = createHash("sha256").update(`${event}::${identity}`, "utf8").digest("hex");
  // `swerv:` namespaces the key so it cannot collide with another issuer's keys
  // already in card_webhook_events.
  return `swerv:${event}:${digest.slice(0, 40)}`;
}

/**
 * Redact a Swerv webhook payload for storage and logging.
 *
 * The only documented Swerv card event carrying a secret is
 * `card.contactless.activation`, whose `activation_code` is a bearer credential
 * for provisioning the card into a wallet. Swerv redacts it from their own
 * webhook logs; PulsePay must not undo that by storing the raw body verbatim.
 *
 * Everything else is preserved, because the raw event is the audit and
 * reconciliation record.
 */
export function redactSwervPayload(payload: unknown): unknown {
  return redactByKey(payload, 0);
}

/**
 * Field names that must never be stored in cleartext, whatever event carries them.
 *
 * Keyed on the FIELD, not the event. An earlier version only redacted
 * `card.contactless.activation`, which was correct for every event Swerv documents
 * today — none of the card events declare `card_number`, `cvv` or
 * `encrypted_details`. But `claimEvent` stores `raw_payload` for every
 * authenticated delivery *including event types this integration does not handle*,
 * so that approach depended on Swerv never adding card details to a card event and
 * never introducing an event this code has not seen. Redacting by key costs nothing
 * and removes the dependency on that answer.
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
      // Preserve the fact the field was present — that is audit-relevant — while
      // discarding the value.
      out[k] = v === undefined || v === null ? v : "[redacted]";
    } else {
      out[k] = redactByKey(v, depth + 1);
    }
  }
  return out;
}
