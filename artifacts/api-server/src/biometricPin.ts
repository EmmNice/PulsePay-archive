/**
 * Face ID / fingerprint in place of the transaction PIN — and the two credentials
 * that make it something other than a bypass.
 *
 * ## The problem this has to solve
 *
 * `pinGate.ts` is the only gate on money leaving a wallet, and it works by
 * verifying a 4-digit PIN that the client submits. A biometric check cannot
 * produce that PIN. `expo-local-authentication` returns a boolean, and a boolean
 * from a client is a claim about what happened on a device we do not control, not
 * evidence of it. `lib/appLock.ts` on the mobile side is explicit that its
 * biometric gate is a privacy gate over an already-open session and NOT an
 * authorisation boundary — that is exactly right, and exactly why it cannot be
 * promoted into permission to spend.
 *
 * Storing the PIN on the device to replay it later is not an option either.
 * `lib/secureStorage.ts` forbids holding the raw PIN and is right to: the PIN is
 * reusable at every money-out endpoint forever, and a copy of it on disk is the
 * whole gate sitting next to the lock it opens.
 *
 * So the biometric has to release a REAL credential that this server can verify.
 *
 * ## Why there are two credentials, not one
 *
 * The obvious shortcut is one long-lived device token that the app sends with each
 * debit instead of the PIN. That is rejected for three concrete reasons:
 *
 *  1. It would put a 30-day money-out credential in the request body of every
 *     payment endpoint — transfers, airtime, data, electricity, cable, card
 *     funding, card reveal, card termination. Every one of those is a place it can
 *     be logged, and request-body logging is the normal thing to add while
 *     debugging a payment.
 *  2. Rotation is what makes a captured token unreplayable, and rotating inside a
 *     debit means every one of those endpoints has to carry the replacement token
 *     back in its response. An endpoint that forgets silently breaks the feature.
 *     Worse, a token consumed by a debit that then fails at the provider is a
 *     credential spent on nothing.
 *  3. A single token cannot express "the customer authorised THIS payment". It
 *     only ever says "this handset is enrolled".
 *
 * Therefore:
 *
 *   **The device token** (`txn_biometric_token_*`, 30 days) lives in the
 *   Keychain / Android Keystore behind `requireAuthentication: true` and is sent
 *   to exactly ONE endpoint: `POST /api/auth/biometric/pin/authorize`. That
 *   endpoint rotates it and returns a replacement, so a copy captured in transit
 *   is already dead, and one endpoint is the only place that has to handle the
 *   replacement.
 *
 *   **The grant** is what travels with the payment: a single-use 90-second nonce.
 *   Only its hash is kept, in the caller's own session, so the nonce exists in
 *   exactly two places — the response the real client received, and the request it
 *   sends next. Someone holding a stolen session cookie has neither: they never
 *   saw the response body, and they cannot mint a new nonce because that needs the
 *   Keychain token, which needs the OS biometric.
 *
 * ## What the grant deliberately does NOT do
 *
 * It does not skip the lockout. It does not skip the "no PIN configured" refusal.
 * `checkPinForDebit` runs both before it will look at a grant, so a biometric
 * cannot get round a 24-hour money-out pause — which would make the pause
 * meaningless for exactly the customer most likely to have biometrics on.
 *
 * It is also scoped. A grant minted for `transfer` will not authorise
 * `card_terminate`. The client knows what it is about to do, so there is no reason
 * to hand it a general-purpose one, and scoping bounds what a grant leaked in the
 * 90-second window could do to the class of action the customer was already
 * performing.
 *
 * ## Enrolment requires the PIN
 *
 * A biometric shortcut to the PIN must be created by somebody who knows the PIN.
 * Enrolment therefore runs the full `checkPinForDebit`, including the attempt
 * counter and the lockout — so guessing at the enrolment endpoint is not cheaper
 * than guessing at a transfer.
 */
import { createHash, randomBytes } from "crypto";
import { eq, and, isNotNull } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db.js";
import { hashBiometricToken, safeHashEquals } from "./biometricAuth.js";

/**
 * 30 days, against 90 for quick sign-in.
 *
 * Shorter on purpose. A transaction PIN that is never typed is a transaction PIN
 * that is forgotten, and the remedy — a PIN reset — applies a 12-hour money-out
 * hold, so forgetting it costs the customer access to their own funds. Bringing
 * the PIN back into use monthly keeps it in memory. The sign-in token has no
 * equivalent problem: the password is also in a password manager.
 */
export const TXN_BIOMETRIC_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 90 seconds for the grant.
 *
 * Long enough to cover the round trip from "Face ID succeeded" to the debit
 * landing, including a slow network and a confirmation sheet. Short enough that a
 * grant is not something anyone waits around for. It is single-use as well, so
 * this ceiling only matters for a grant that was minted and then abandoned.
 */
export const TXN_BIOMETRIC_GRANT_TTL_MS = 90 * 1000;

/** 32 bytes of CSPRNG output, hex-encoded — same as the sign-in token. */
const TOKEN_BYTES = 32;

/**
 * What a grant may authorise.
 *
 * Named after the customer-facing action rather than the endpoint, because the
 * scope is what the customer was shown when they authenticated. `transfer` covers
 * every wallet debit that sends value out — internal, external and bill payments
 * — because the app words all of them the same way to the customer ("send" /
 * "pay") and splitting them would mean the mobile client guessing which internal
 * category a bill falls into.
 */
export const TXN_BIOMETRIC_SCOPES = [
  "transfer",
  "card_fund",
  /*
   * Draining a card back to the wallet, and deliberately NOT folded into `card_fund`.
   *
   * A grant is what the customer authorised, and these two are opposite directions of
   * money across the same boundary. A grant minted to put ₦50,000 ONTO a card must not
   * silently authorise taking it off again — the whole reason scopes exist is that the
   * customer saw one action described and agreed to that one.
   *
   * It is also not `transfer`, even though the note above says `transfer` covers "every
   * wallet debit that sends value out". A card withdrawal is the opposite: it moves value
   * INTO the wallet. It needs authorising because it is a money movement with an FX leg
   * and a fee, not because the wallet is being emptied.
   */
  "card_withdraw",
  /*
   * Issuing a card, which is a wallet debit before it is anything else.
   *
   * `POST /api/cards/create` charges a non-refundable issuance fee and, for a dollar card,
   * starts a recurring monthly maintenance charge. It was the last money-out route in the
   * product with no PIN on it — a live session could spend from the wallet and commit the
   * customer to a subscription without proving anything.
   *
   * Its own scope rather than `card_fund`. Funding moves the customer's own money onto a card
   * they already hold; this one buys a card and signs them up to a recurring fee. A grant
   * minted for topping up must not silently authorise that.
   */
  "card_create",
  "card_reveal",
  "card_terminate",
  /*
   * Buying a gift card. A wallet debit that buys a bearer instrument.
   *
   * Not folded into `transfer` even though that scope covers "every wallet debit that sends value
   * out", for the reason the card scopes above are split: a grant is what the customer SAW and
   * agreed to. Somebody authorising a transfer to a friend has not authorised converting their
   * balance into a voucher code, and the two are not recoverable in the same way — a mistaken
   * transfer can be asked back from a person, while a minted voucher is spendable by whoever
   * holds it.
   */
  "voucher_purchase",
  /*
   * Showing a stored voucher code and PIN — the exact analogue of `card_reveal`.
   *
   * Separate from `voucher_purchase` because these are different acts on different days: buying
   * is a debit the customer initiates, revealing is handing over a spendable credential, and the
   * reveal often happens long after. A grant minted at purchase must not still authorise a reveal
   * weeks later.
   */
  "voucher_reveal",
] as const;

export type TxnBiometricScope = (typeof TXN_BIOMETRIC_SCOPES)[number];

export function isTxnBiometricScope(value: unknown): value is TxnBiometricScope {
  return typeof value === "string" && (TXN_BIOMETRIC_SCOPES as readonly string[]).includes(value);
}

export interface IssuedTxnBiometricToken {
  /** The raw token. Returned ONCE, never stored, never logged. */
  token: string;
  expiresAt: Date;
}

/**
 * Issue (or replace) the payment-authorisation token for a user + device.
 *
 * Overwrites any existing one unconditionally, for the same reason quick sign-in
 * does: the account is permitted one bound device, so a second live token would
 * quietly contradict that rule.
 *
 * The caller MUST have verified the transaction PIN first. That is enforced at the
 * route, not here, because this function is also what rotation calls.
 */
export async function issueTxnBiometricToken(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedTxnBiometricToken> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + TXN_BIOMETRIC_TOKEN_TTL_MS);

  await db
    .update(users)
    .set({
      txnBiometricTokenHash: hashBiometricToken(token),
      txnBiometricTokenDeviceId: deviceId,
      txnBiometricTokenExpiresAt: expiresAt,
      txnBiometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { token, expiresAt };
}

export type TxnBiometricRedemption =
  | { ok: true; userId: string; rotated: IssuedTxnBiometricToken }
  /**
   * Every failure is the same shape, and the route answers all of them
   * identically. Telling a caller apart "unknown token" from "wrong device" from
   * "expired" says which half of a guess was right, and reveals whether a given
   * device has ever enrolled.
   */
  | { ok: false; reason: "invalid" | "expired" | "device_mismatch" };

/**
 * Verify a presented payment token and rotate it.
 *
 * Looks the token up by its HASH — never by user id, because the client presents
 * only the token and its device, which is what keeps the credential from being
 * something a session alone can use.
 *
 * A sign-in token presented here will not be found: it lives in
 * `biometric_token_hash`, and this query reads `txn_biometric_token_hash`. That
 * is the mechanical form of "a login credential must never authorise a payment",
 * and there is a test that presents one to prove it.
 */
export async function redeemTxnBiometricToken(
  presentedToken: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<TxnBiometricRedemption> {
  if (!presentedToken || !deviceId) return { ok: false, reason: "invalid" };

  const presentedHash = hashBiometricToken(presentedToken);

  const [row] = await db
    .select({
      id: users.id,
      hash: users.txnBiometricTokenHash,
      deviceId: users.txnBiometricTokenDeviceId,
      expiresAt: users.txnBiometricTokenExpiresAt,
    })
    .from(users)
    .where(
      and(
        eq(users.txnBiometricTokenHash, presentedHash),
        isNotNull(users.txnBiometricTokenHash),
      ),
    );

  if (!row || !row.hash) return { ok: false, reason: "invalid" };

  // Constant-time over the SQL equality, so nothing about the stored hash is
  // recoverable from how long this took.
  if (!safeHashEquals(row.hash, presentedHash)) return { ok: false, reason: "invalid" };

  if (!row.deviceId || row.deviceId !== deviceId) {
    /*
     * Right token, wrong device — treated as compromise, not mistake. A legitimate
     * handset never presents another handset's token. Destroying the credential
     * costs the real customer one PIN entry and costs the attacker everything.
     */
    await revokeTxnBiometricToken(row.id, now);
    return { ok: false, reason: "device_mismatch" };
  }

  if (!row.expiresAt || row.expiresAt.getTime() <= now.getTime()) {
    await revokeTxnBiometricToken(row.id, now);
    return { ok: false, reason: "expired" };
  }

  /*
   * Consume and replace in ONE conditional update, predicated on the hash still
   * being the one just verified. Two concurrent redemptions therefore cannot both
   * succeed — checking and then writing would let both pass the check before
   * either wrote, and both would be handed a payment grant.
   */
  const nextToken = randomBytes(TOKEN_BYTES).toString("hex");
  const nextExpiry = new Date(now.getTime() + TXN_BIOMETRIC_TOKEN_TTL_MS);

  const updated = await db
    .update(users)
    .set({
      txnBiometricTokenHash: hashBiometricToken(nextToken),
      txnBiometricTokenExpiresAt: nextExpiry,
      txnBiometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(and(eq(users.id, row.id), eq(users.txnBiometricTokenHash, presentedHash)))
    .returning({ id: users.id });

  if (updated.length === 0) return { ok: false, reason: "invalid" };

  return { ok: true, userId: row.id, rotated: { token: nextToken, expiresAt: nextExpiry } };
}

/**
 * Destroy the payment credential.
 *
 * Called on explicit opt-out, on a device mismatch, and — via
 * `applyTransferHold` — on every credential change. Idempotent and safe for a
 * user who never enrolled.
 */
export async function revokeTxnBiometricToken(
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(users)
    .set({
      txnBiometricTokenHash: null,
      txnBiometricTokenDeviceId: null,
      txnBiometricTokenExpiresAt: null,
      txnBiometricTokenIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

/** Whether biometric payment authorisation is live, for the security screen. */
export async function txnBiometricEnrolmentStatus(
  userId: string,
  now: Date = new Date(),
): Promise<{ enrolled: boolean; expiresAt: Date | null }> {
  const [row] = await db
    .select({
      hash: users.txnBiometricTokenHash,
      expiresAt: users.txnBiometricTokenExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const live = !!row?.hash && !!row.expiresAt && row.expiresAt.getTime() > now.getTime();
  return { enrolled: live, expiresAt: live ? (row?.expiresAt ?? null) : null };
}

/* ── The grant ───────────────────────────────────────────────────────────────
 *
 * Deliberately pure: these take a plain object standing in for `req.session` and
 * touch no database. That is what lets the whole authorise-then-spend sequence be
 * tested — including the replay, the wrong scope and the expiry — without an HTTP
 * server or a Postgres instance. The gate on money leaving a wallet should not
 * have branches that are only exercised in production.
 */

export interface TxnBiometricGrantRecord {
  /** SHA-256 of the nonce. The nonce itself is never stored, not even in session. */
  hash: string;
  scope: TxnBiometricScope;
  /** The device that authorised. Re-checked at spend time. */
  deviceId: string;
  /** Epoch ms. */
  expiresAt: number;
  /**
   * The amount the customer was shown when they authorised, in major units.
   *
   * ## Why the scope was not enough
   *
   * A grant used to authorise an ACTION — "a transfer" — and any transfer would then
   * satisfy it. So the value the customer approved with their face and the value that
   * actually left the wallet were two different facts, and nothing compared them. A
   * request that reached the debit route with the amount altered between the
   * authorisation and the spend would be honoured, because from the gate's point of
   * view a transfer had been authorised and a transfer is what arrived.
   *
   * That is a narrow window — the grant is single-use and lives 90 seconds — but it is
   * the window in which the amount is the only thing the customer actually verified.
   * Face ID proves presence; it does not prove consent to a number the customer never
   * saw. Binding the amount is what makes the grant mean "this payment" instead of
   * "some payment of this kind".
   *
   * `null` means the grant was minted without an amount, in which case the amount is
   * not checked at spend time. That is required for compatibility rather than
   * desirable: `card_reveal` and `card_terminate` have no amount at all, and a shipped
   * app build that authorises without sending one must keep working rather than lose
   * biometric payments to a server deploy. New grants for value-moving scopes carry
   * one, and when one is present it is enforced strictly.
   */
  amount?: number | null;
}

/** The shape of the session slice this module owns. */
export interface TxnBiometricGrantHolder {
  txnBiometricGrant?: TxnBiometricGrantRecord | null;
}

export const TXN_BIOMETRIC_GRANT_SESSION_KEY = "txnBiometricGrant" as const;

export function hashTxnBiometricGrant(nonce: string): string {
  return createHash("sha256").update(nonce, "utf8").digest("hex");
}

/**
 * Mint a grant into the session and return the nonce for the response body.
 *
 * Any previous grant is replaced. Holding more than one would mean an abandoned
 * authorisation staying spendable while the customer went on to do something
 * else, and there is never a reason for a client to have two in flight.
 */
export function issueTxnBiometricGrant(
  session: TxnBiometricGrantHolder,
  scope: TxnBiometricScope,
  deviceId: string,
  now: Date = new Date(),
  amount: number | null = null,
): { nonce: string; expiresAt: Date } {
  const nonce = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + TXN_BIOMETRIC_GRANT_TTL_MS);
  session.txnBiometricGrant = {
    hash: hashTxnBiometricGrant(nonce),
    scope,
    deviceId,
    expiresAt: expiresAt.getTime(),
    amount: normaliseGrantAmount(amount),
  };
  return { nonce, expiresAt };
}

/**
 * Reduce an amount to the value that will be compared, or null if there is nothing
 * comparable.
 *
 * Rounded to whole kobo because the two sides arrive by different routes — the
 * authorisation body and the debit body — and floating point makes 1000.1 + 0.2 a
 * different number depending on how it was reached. Comparing raw doubles would fail
 * a legitimate payment for a reason no log would ever explain. Kobo is the smallest
 * unit any of these routes can actually move, so rounding to it loses nothing real.
 */
function normaliseGrantAmount(amount: unknown): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

export type GrantConsumption =
  | { ok: true; scope: TxnBiometricScope }
  | { ok: false; reason: "absent" | "expired" | "mismatch" | "scope" | "amount" };

/**
 * Spend a grant.
 *
 * ALWAYS clears the stored grant, on success and on every failure. That is what
 * makes it single-use, and it also means a wrong nonce cannot be guessed at
 * repeatedly against a live grant — one attempt and the grant is gone, which is a
 * far tighter ceiling than any rate limiter.
 *
 * The scope must match what was authorised. The device must match too: the grant
 * is only as device-bound as the token that produced it, and re-checking here
 * means a grant cannot be carried to a request claiming a different handset.
 */
export function consumeTxnBiometricGrant(
  session: TxnBiometricGrantHolder | undefined,
  presentedNonce: unknown,
  requiredScope: TxnBiometricScope,
  deviceId: string | undefined,
  now: Date = new Date(),
  presentedAmount: number | null = null,
): GrantConsumption {
  const record = session?.txnBiometricGrant ?? null;
  // Burn it whatever happens. Assigned before any comparison so an early return
  // cannot leave it live.
  if (session) session.txnBiometricGrant = null;

  if (!record || !record.hash) return { ok: false, reason: "absent" };

  const nonce = typeof presentedNonce === "string" ? presentedNonce.trim() : "";
  if (!nonce) return { ok: false, reason: "absent" };

  if (record.expiresAt <= now.getTime()) return { ok: false, reason: "expired" };

  if (!safeHashEquals(record.hash, hashTxnBiometricGrant(nonce))) {
    return { ok: false, reason: "mismatch" };
  }

  /*
   * Device re-check.
   *
   * Skipped only when the caller cannot supply a device id at all, because
   * refusing in that case would mean a client that does not send one silently
   * loses biometric payments with no diagnosable reason. When one IS supplied it
   * must agree — a grant authorised on one handset is not usable from another.
   */
  if (deviceId && record.deviceId && record.deviceId !== deviceId) {
    return { ok: false, reason: "mismatch" };
  }

  if (record.scope !== requiredScope) return { ok: false, reason: "scope" };

  /*
   * Amount re-check.
   *
   * Only when the grant carries one — see the note on `TxnBiometricGrantRecord.amount`
   * for why a null is not treated as a failure. When it does carry one, the request
   * must present the same value: a grant minted for ₦100 does not authorise ₦500,000,
   * and a request that omits the amount entirely does not get to skip the comparison
   * by leaving it out.
   */
  const bound = record.amount ?? null;
  if (bound !== null) {
    const presented = normaliseGrantAmount(presentedAmount);
    if (presented === null || presented !== bound) return { ok: false, reason: "amount" };
  }

  return { ok: true, scope: record.scope };
}
