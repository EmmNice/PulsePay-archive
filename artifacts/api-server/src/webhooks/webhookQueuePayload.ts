/**
 * The durable replay record for an inbound webhook.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * `handleInboundWebhook` acks the provider with HTTP 200 and then does the money
 * work. Between those two points the process can die — a redeploy, an OOM kill, a
 * dropped database connection. The provider has already been told "delivered and
 * understood", so it will NOT retry, and `reclaimAbandonedMutex` never gets the
 * second delivery it needs in order to recover. That window is the one way a real
 * 9PSB settlement can leave the sender's account and never reach a customer.
 *
 * `webhook_queue` is what survives that window, so its payload has to contain
 * everything a later replay needs. It previously stored only
 * `{ ref, kind, amount, accountNumber }`, which was the right instinct — the raw
 * body is full of third-party PII and nothing read the row — but it was written
 * when nothing consumed the table. Now that a replayer does, the row has to be
 * sufficient, and "sufficient" includes fields that are genuinely sensitive.
 *
 * ── WHAT IS AND IS NOT STORED ────────────────────────────────────────────────
 *
 * Plainly stored: the provider reference, the event kind, the claimed amount, the
 * destination account number, our merchant reference, the upgrade status, the
 * reversal's original reference, the meter and biller ids. None of these are worth
 * anything to somebody who reads the row, and every one of them is needed to
 * re-drive the pipeline.
 *
 * Encrypted (AES-256-GCM, via `piiCrypto`): the sender's name, account number and
 * bank; the narration; the meter token; the name on the meter. Two different
 * reasons, both real:
 *
 *   • Sender details are third-party PII. They are also the ONLY way an operator
 *     can return an unattributable credit to whoever sent it, so a replayed
 *     quarantine row that lacks them is a row nobody can action. Dropping them
 *     protected privacy by destroying the recovery path; encrypting them keeps
 *     both.
 *
 *   • The meter token is bearer value. It is the number a customer types into
 *     their prepaid meter, so anybody who can read it can spend it. It must never
 *     sit in plaintext in a table, a log line, a diagnostic response or an error
 *     message.
 *
 * The claimed `amount` is stored for telemetry and triage ONLY. Replay re-confirms
 * against the provider and credits the provider's figure, never this one — see
 * `processInboundEvent`. Storing it is what lets an operator see at a glance that a
 * stuck row is worth ₦2,000 rather than ₦2,000,000; it is never authority to pay.
 *
 * ── FAILING CLOSED ───────────────────────────────────────────────────────────
 *
 * `encryptPii` throws in production when `KYC_ENCRYPTION_KEY` is missing. That
 * propagates deliberately: the caller refuses to ack, so the provider retries, and
 * we neither lose the notification nor write a token we cannot protect. The one
 * outcome not available here is storing it in the clear.
 */
import { encryptPii, decryptPii } from "../piiCrypto";
import crypto from "crypto";
import type { NormalizedInboundEvent } from "./InboundWebhookProvider";

/**
 * Payload schema version.
 *
 * v1 was `{ ref, kind, amount, accountNumber }` with no encrypted section. Rows
 * written by the old code are still in the table and still replayable — every v1
 * field survives in v2 under the same name — so `decodeQueuePayload` accepts both
 * and simply reports no sensitive section for v1. A v1 `meter_token` row therefore
 * cannot be replayed, which is correct: its token was never stored, so there is
 * nothing to replay it with.
 */
export const QUEUE_PAYLOAD_VERSION = 2;

/** The sensitive fields, held only inside the encrypted blob. */
interface SensitiveSection {
  senderName?: string | null;
  senderAccountNumber?: string | null;
  senderBank?: string | null;
  narration?: string | null;
  meterToken?: string | null;
  meterCustomerName?: string | null;
}

/** The decoded, replay-sufficient record. */
export interface DecodedQueuePayload {
  version: number;
  ref: string;
  kind: NormalizedInboundEvent["kind"];
  /** Webhook-claimed amount. Telemetry only — NEVER authority to credit. */
  claimedAmount: string | null;
  accountNumber: string | null;
  merchantRef: string | null;
  upgradeStatus: string | null;
  reversalOriginalRef: string | null;
  meterCustomerId: string | null;
  meterBillerId: string | null;
  /**
   * True when an encrypted section is PRESENT. Says nothing about whether it can be read.
   *
   * The distinction matters and an earlier version of this comment blurred it by claiming
   * "present and decryptable". After a `KYC_ENCRYPTION_KEY` rotation the blob is still
   * there and `revealSensitiveSection` returns `{}`, so a caller trusting this flag would
   * replay a quarantine row with no sender identity — losing the very thing encrypting it
   * rather than dropping it was meant to preserve.
   *
   * Use `sensitiveReadable` when the question is "can I actually get the values".
   */
  hasSensitive: boolean;
  /**
   * True when the encrypted section is present AND decrypts to something.
   *
   * Distinct from `hasSensitive` so a key rotation is visible as a key rotation rather
   * than as data that was never stored.
   */
  sensitiveReadable: boolean;
}

/**
 * A non-reversible, correlatable fingerprint of a meter token.
 *
 * Logs need to be able to say "this is the same token as the one in that other
 * line" without ever carrying the value. A truncated SHA-256 does that: two log
 * lines about one token match, and the token cannot be recovered from the digest.
 *
 * The length is included because a length mismatch is the cheapest signal that two
 * notifications carry genuinely different tokens rather than one token logged
 * twice.
 *
 * This replaces the previous `token=${token}` in `applyMeterToken`'s error paths.
 * That was a deliberate choice by the original author — with no durable copy
 * anywhere, the log line was the token's only home, and losing it to a redaction
 * rule would have been worse than logging it. That trade-off is now gone: the token
 * is persisted encrypted before the ack, so an operator can recover it through an
 * audited path, and the log only has to be able to point at it.
 */
export function meterTokenFingerprint(token: string | null | undefined): string {
  const t = String(token ?? "");
  if (!t) return "none";
  const digest = crypto.createHash("sha256").update(t, "utf8").digest("hex").slice(0, 12);
  return `sha256:${digest}/${t.length}c`;
}

/**
 * Build the durable replay record for an event.
 *
 * Throws only when encryption is unavailable, which the caller must treat as
 * "refuse to ack" rather than "store less".
 */
export function encodeQueuePayload(evt: NormalizedInboundEvent): string {
  const sensitive: SensitiveSection = {
    senderName: evt.senderName ?? null,
    senderAccountNumber: evt.senderAccountNumber ?? null,
    senderBank: evt.senderBank ?? null,
    narration: evt.narration ?? null,
    meterToken: evt.meterToken ?? null,
    meterCustomerName: evt.meterCustomerName ?? null,
  };

  // Only pay the encryption cost when there is genuinely something to protect.
  const anySensitive = Object.values(sensitive).some((v) => v !== null && v !== undefined && v !== "");

  return JSON.stringify({
    v: QUEUE_PAYLOAD_VERSION,
    ref: evt.providerRef,
    kind: evt.kind,
    amount: evt.amount ?? null,
    accountNumber: evt.accountNumber ?? null,
    merchantRef: evt.merchantRef ?? null,
    upgradeStatus: evt.upgradeStatus ?? null,
    reversalOriginalRef: evt.reversalOriginalRef ?? null,
    meterCustomerId: evt.meterCustomerId ?? null,
    meterBillerId: evt.meterBillerId ?? null,
    sensEnc: anySensitive ? encryptPii(JSON.stringify(sensitive)) : null,
  });
}

/** Read a stored row back. Returns null for anything unparseable. */
export function decodeQueuePayload(raw: string | null | undefined): DecodedQueuePayload | null {
  if (!raw) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const ref = String(obj?.ref ?? "").trim();
  const kind = String(obj?.kind ?? "").trim();
  if (!ref || !kind) return null;

  const hasSensitive = typeof obj?.sensEnc === "string" && obj.sensEnc.length > 0;

  return {
    version: Number(obj?.v ?? 1),
    ref,
    kind: kind as NormalizedInboundEvent["kind"],
    claimedAmount: obj?.amount ?? null,
    accountNumber: obj?.accountNumber ?? null,
    merchantRef: obj?.merchantRef ?? null,
    upgradeStatus: obj?.upgradeStatus ?? null,
    reversalOriginalRef: obj?.reversalOriginalRef ?? null,
    meterCustomerId: obj?.meterCustomerId ?? null,
    meterBillerId: obj?.meterBillerId ?? null,
    hasSensitive,
    sensitiveReadable: hasSensitive && Object.keys(revealSensitiveSection(raw)).length > 0,
  };
}

/**
 * Decrypt the sensitive section. Call this ONLY at the point a provider operation
 * or a suspense record genuinely needs the values, and never to log them.
 *
 * A decryption failure returns an empty section rather than throwing, because the
 * caller's alternative to "no sender name" is "abandon a real credit". The failure
 * is the caller's to report; losing the credit is not an acceptable response to a
 * key rotation.
 */
export function revealSensitiveSection(raw: string | null | undefined): SensitiveSection {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (typeof obj?.sensEnc !== "string" || !obj.sensEnc) return {};
    return JSON.parse(decryptPii(obj.sensEnc)) as SensitiveSection;
  } catch {
    return {};
  }
}

/**
 * Rebuild the event a replay should re-drive.
 *
 * `raw` is deliberately the decoded record rather than the provider's original
 * body: the body is not stored, and re-parsing it would reintroduce the habit of
 * trusting webhook-supplied values. Everything financial is re-established from the
 * provider during `processInboundEvent`.
 */
export function queuePayloadToEvent(decoded: DecodedQueuePayload, storedRaw: string): NormalizedInboundEvent {
  const sensitive = revealSensitiveSection(storedRaw);
  return {
    kind: decoded.kind,
    providerRef: decoded.ref,
    merchantRef: decoded.merchantRef ?? undefined,
    accountNumber: decoded.accountNumber ?? undefined,
    amount: decoded.claimedAmount ?? undefined,
    senderName: sensitive.senderName ?? undefined,
    senderAccountNumber: sensitive.senderAccountNumber ?? undefined,
    senderBank: sensitive.senderBank ?? undefined,
    narration: sensitive.narration ?? undefined,
    upgradeStatus: decoded.upgradeStatus ?? undefined,
    reversalOriginalRef: decoded.reversalOriginalRef ?? undefined,
    meterToken: sensitive.meterToken ?? undefined,
    meterCustomerId: decoded.meterCustomerId ?? undefined,
    meterCustomerName: sensitive.meterCustomerName ?? undefined,
    meterBillerId: decoded.meterBillerId ?? undefined,
    raw: { replayedFrom: "webhook_queue", ref: decoded.ref },
  };
}
