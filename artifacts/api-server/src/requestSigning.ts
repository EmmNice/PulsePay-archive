/**
 * HMAC request signing for money-moving endpoints.
 *
 * ## What this defends against, precisely
 *
 * A valid session cookie is bearer-equivalent — anything that can attach it to
 * a request (a compromised browser extension, a proxy the customer was tricked
 * into trusting, a network intermediary that stripped TLS and is now inside the
 * app's own connection) can already act as the customer for as long as the
 * cookie lives. Certificate pinning (`lib/appHardening.ts` on the mobile side)
 * closes the "network intermediary" half of that. This module closes the other
 * half for the highest-value requests specifically: it means holding the
 * session cookie is not, by itself, sufficient to construct a valid transfer
 * request. The request also has to be signed with a secret that:
 *
 *   - was issued to one specific device, at the moment that device was bound
 *     (login, biometric login, device reactivation) — the same moment the CBN
 *     one-device rule already anchors trust to;
 *   - never travels over the wire itself, only its HMAC output does;
 *   - is bound to a short timestamp window, so a captured signed request cannot
 *     be replayed five minutes, five hours, or five days later.
 *
 * ## What this does NOT defend against, and does not claim to
 *
 * It does not replace the transaction-PIN gate (`pinGate.ts`) or biometric
 * payment authorisation (`biometricPin.ts`) — a correctly signed request still
 * has to carry a correct PIN or a valid biometric grant, because signing proves
 * WHICH DEVICE sent a request, not that the account holder intended THIS
 * request. It does not replace idempotency (`idempotency.ts`) — a signature
 * says a request is authentic, not that it is the first submission of it. It is
 * one more layer, applied to the requests where forging or tampering does the
 * most damage.
 *
 * ## Why HMAC-SHA256 over a raw canonical string, not JWT
 *
 * A JWT would need its own claims, its own expiry semantics, and its own
 * verification library — machinery this problem does not need. What is needed
 * is: prove the sender holds a secret, prove the body was not altered in
 * transit, and prove the request is recent. `HMAC-SHA256(secret, canonical
 * string)` compared with `timingSafeEqual` does exactly those three things with
 * one primitive already used everywhere else in this codebase (see
 * `biometricAuth.ts`, `pinGate.ts`).
 *
 * ## The canonical string
 *
 *     METHOD\nPATH\nTIMESTAMP\nBODY_SHA256_HEX
 *
 * Hashing the body rather than concatenating it directly keeps the string being
 * signed a fixed, bounded size regardless of payload size (a card-funding body
 * is tiny; a future endpoint's body might not be), and hashing is exactly as
 * strong a commitment to the body's exact bytes as including them verbatim
 * would be. The method and path are included so a signature computed for one
 * endpoint cannot be replayed against another that happens to accept the same
 * body shape — `POST /api/transfers/internal` and `POST /api/cards/x/fund`
 * could otherwise both accept `{ amount, pin }`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db.js";
import { encryptPii, decryptPii } from "./kyc.js";

/** 32 bytes of CSPRNG output, hex-encoded — the shared secret itself. */
const SECRET_BYTES = 32;

/**
 * How far a signed request's timestamp may drift from server time before it is
 * refused.
 *
 * Five minutes is generous enough to absorb real clock skew on a customer's
 * handset (phones drift; NTP sync is not instantaneous after being offline) and
 * tight enough that a captured signed request is worthless well within the same
 * sitting — nobody replays a five-minute-old transfer request usefully.
 */
export const SIGNATURE_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

export interface IssuedSigningSecret {
  /** The raw secret. Returned ONCE, at issuance, never logged, never stored raw. */
  secret: string;
  issuedAt: Date;
}

/**
 * Issue (or replace) the signing secret for a user + device.
 *
 * Called from the SAME place device binding happens — login, biometric login,
 * device reactivation — so the signing secret's lifetime always matches the
 * device binding's lifetime. Overwriting unconditionally is deliberate, for the
 * identical reason `issueBiometricToken` does: the CBN rule permits exactly one
 * bound device, so a second live secret would contradict it, and rebinding a
 * device is precisely the moment the OLD device's secret must stop working.
 */
export async function issueSigningSecret(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedSigningSecret> {
  const secret = randomBytes(SECRET_BYTES).toString("hex");

  await db
    .update(users)
    .set({
      reqSigningSecretEncrypted: encryptPii(secret),
      reqSigningSecretDeviceId: deviceId,
      reqSigningSecretIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { secret, issuedAt: now };
}

/** Destroy the signing secret. Called wherever a device is unbound or a session-wide credential change happens. */
export async function revokeSigningSecret(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .update(users)
    .set({
      reqSigningSecretEncrypted: null,
      reqSigningSecretDeviceId: null,
      reqSigningSecretIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

/** SHA-256 of the exact request body bytes, hex-encoded. */
export function hashRequestBody(rawBody: Buffer | string | undefined): string {
  const buf = rawBody === undefined ? Buffer.alloc(0) : Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  return createHash("sha256").update(buf).digest("hex");
}

/** The exact string a signature is computed over. Exported so client and server documentation can point at one definition. */
export function canonicalSigningString(input: {
  method: string;
  path: string;
  timestamp: string;
  bodyHash: string;
}): string {
  return `${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n${input.bodyHash}`;
}

/**
 * The HMAC key derived from a stored secret.
 *
 * `issueSigningSecret` mints the secret as `randomBytes(32).toString("hex")` — a hex
 * TRANSPORT ENCODING of 32 random bytes. The key is those 32 bytes, decoded; not the 64
 * ASCII characters that carry them.
 *
 * ## The bug this fixes
 *
 * This was `createHmac("sha256", secret)` — keying on the hex string itself — while the
 * mobile client keys on `hexToBytes(secret)` (pulsepay-mobile/lib/requestSigningLogic.ts).
 * Same canonical string, different key bytes, so the two digests never matched.
 *
 * Because the middleware only enforces for accounts that HAVE enrolled a secret,
 * **enrolling was the thing that broke you**. Every account that had logged in since
 * request signing shipped was refused on all four signed routes — internal transfer,
 * external transfer, card fund, card withdraw — with "We could not verify this device.
 * Please sign out and sign in again to re-secure it." That advice re-issues a secret and
 * reproduces the failure exactly, so there was no way out of it from the app.
 *
 * ## Why the SERVER moved and not the client
 *
 * Both derivations are equally strong — the hex string carries the same 256 bits — so this
 * was not a security choice, it was a reachability one:
 *
 *   - No enrolled device works today, so there is no working population to preserve and
 *     either side could move.
 *   - Every client binary already installed signs with the decoded bytes. Changing the
 *     server repairs all of them at once, with no app update, including store builds that
 *     will never take an OTA. Changing the client would have left those broken permanently.
 *   - Decoded bytes is also the conventional reading of a hex-encoded key.
 *
 * Returns `null` for a secret that is not 32 hex-encoded bytes. That cannot happen for a
 * secret this server issued, so it means a corrupted row or a `decryptPii` that returned
 * something unexpected — reported as a verification failure rather than silently HMAC-ing
 * whatever bytes arrived, which would produce a digest that fails anyway but says nothing
 * about why.
 */
export function signingKeyFromSecret(secret: string): Buffer | null {
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/i.test(secret)) return null;
  return Buffer.from(secret, "hex");
}

function computeSignature(secret: string, canonical: string): string | null {
  const key = signingKeyFromSecret(secret);
  if (!key) return null;
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

/** Constant-time comparison of two hex signatures. */
function signaturesMatch(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

export type SignatureVerification =
  | { ok: true }
  /**
   * Every failure is reported with a reason for logging/telemetry, but the
   * caller decides how to answer the CLIENT — see `verifyRequestSignature`'s
   * doc for why the HTTP response does not distinguish them.
   */
  | {
      ok: false;
      reason:
        | "not_enrolled"
        | "device_mismatch"
        /**
         * No `x-device-id` header at all. Split out from `device_mismatch` because it is almost
         * always our own client failing to attach one — `apiFetch` swallows a secure-storage failure
         * and sends the request bare — and triaging that as an intrusion wastes an incident.
         */
        | "missing_device_id"
        | "stale_timestamp"
        | "invalid_signature"
        /**
         * The stored secret is not 32 hex-encoded bytes, so no key can be derived from it.
         * Distinct from `invalid_signature` because the cause is ours, not the caller's:
         * a corrupted row or a decryption that returned something unexpected. Kept
         * separate so it is visible in telemetry instead of hiding inside the ordinary
         * mismatch count.
         */
        | "malformed_secret";
    };

/**
 * Verify a presented signature against the account's stored secret.
 *
 * Pure with respect to time — `now` is a parameter — so the timestamp-window
 * check is testable without waiting on a real clock.
 */
export async function verifySignedRequest(input: {
  userId: string;
  deviceId: string | undefined;
  method: string;
  path: string;
  timestamp: string;
  bodyHash: string;
  signature: string;
  now?: Date;
}): Promise<SignatureVerification> {
  const now = input.now ?? new Date();

  const [row] = await db
    .select({
      secretEncrypted: users.reqSigningSecretEncrypted,
      deviceId: users.reqSigningSecretDeviceId,
    })
    .from(users)
    .where(eq(users.id, input.userId));

  /*
   * No secret enrolled for this account.
   *
   * This is the ordinary state for every account today — enrolment happens at
   * the login sites this feature is wired into, and an account signed in before
   * this shipped has no secret until its next login. Treated as "nothing to
   * verify" rather than "refuse the request": see `requireSignedRequest` below
   * for why that is the fail-open direction this layer deliberately takes.
   */
  if (!row?.secretEncrypted) return { ok: false, reason: "not_enrolled" };

  /*
   * Two different problems, reported separately — and the separation was learned the hard way.
   *
   * This was one branch returning `device_mismatch` for both "the caller sent no device id" and
   * "the caller sent a different one". They are not the same event:
   *
   *   · no device id  — almost always OUR client failing to attach the header. `getOrCreateDeviceId`
   *     reads secure storage, and `apiFetch` swallows a failure there and sends the request without
   *     the header. That is a bug on our side, not an attack, and logging it at `high` next to real
   *     device mismatches is how a customer-facing outage gets triaged as an intrusion.
   *   · a different device id — the secret belongs to another device. Worth `high`.
   *
   * Diagnosing a real report of this cost far more than it should have, because the one line in the
   * log said `device_mismatch` and could not say which. It turned out to be the second, from a
   * diagnostic login run against production with `deviceId: kiro-diagnostic-1` — that login rebound
   * the account and re-issued the signing secret to a device that does not exist, so the customer's
   * real handset failed every signed route from that moment on.
   *
   * The HTTP response is unchanged and still identical for every failure: the client learns nothing
   * new. This is telemetry only.
   */
  if (!input.deviceId) return { ok: false, reason: "missing_device_id" };
  if (row.deviceId !== input.deviceId) return { ok: false, reason: "device_mismatch" };

  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now.getTime() - ts) > SIGNATURE_TIMESTAMP_WINDOW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }

  /*
   * `decryptPii` THROWS. It does not return a garbage string.
   *
   * Both of its failure modes raise: a value that is not `iv:authTag:ciphertext` throws
   * "Invalid PII ciphertext format", and a wrong key fails the GCM auth tag in
   * `decipher.final()`. This call was unguarded, and nothing up the stack catches it —
   * `requireSignedRequestIfEnrolled` awaits this function with no try/catch — so a row that
   * cannot be decrypted answered every money-moving request with a 500 from the generic error
   * handler.
   *
   * Three things were wrong with that, in increasing order of importance:
   *
   *  1. It is not a 500. The request is well-formed and the caller did nothing wrong; the
   *     problem is a value in OUR database. 500 tells the customer to try again, which cannot
   *     help, and tells the client's error classifier to show the generic "something went wrong
   *     on our side" rather than the signature copy.
   *
   *  2. `malformed_secret` was unreachable. It is declared in `SignatureVerification`, logged at
   *     `medium`, and documented as "the cause is ours, not the caller's" — and the one condition
   *     that produces it in the wild threw before it could be returned. The reason code existed
   *     and could never appear in telemetry, so the telemetry said this failure never happened.
   *
   *  3. It made a whole class of outage undiagnosable. If the PII key is ever rotated without
   *     re-issuing these secrets, every enrolled account starts 500-ing on transfers and card
   *     withdrawals, and nothing in `security_events` says why.
   *
   * Now it degrades to the reason that was written for it: 401 with the signature copy, one
   * `medium` security event naming the cause, and a loud server log. The customer's next login
   * re-issues a usable secret, which is the same recovery as the other client-side causes.
   */
  let secret: string;
  try {
    secret = decryptPii(row.secretEncrypted);
  } catch (err: any) {
    console.error(
      `[RequestSigning] the stored signing secret for user ${input.userId} could not be ` +
        `decrypted (${err?.message ?? "unknown error"}). The account cannot sign requests until ` +
        `its next login re-issues one. If this is happening to more than one account, the PII ` +
        `encryption key has changed without these secrets being re-issued.`,
    );
    return { ok: false, reason: "malformed_secret" };
  }

  const canonical = canonicalSigningString({
    method: input.method,
    path: input.path,
    timestamp: input.timestamp,
    bodyHash: input.bodyHash,
  });
  const expected = computeSignature(secret, canonical);
  if (expected === null) {
    /*
     * Loud, because this is a server-side data problem and not something the customer did.
     * The secret is never logged — only the fact that it did not have the expected shape.
     */
    console.error(
      `[RequestSigning] the stored signing secret for user ${input.userId} is not 32 ` +
        `hex-encoded bytes, so no HMAC key can be derived from it. The account cannot ` +
        `sign requests until its next login re-issues one.`,
    );
    return { ok: false, reason: "malformed_secret" };
  }

  if (!signaturesMatch(expected, input.signature)) {
    return { ok: false, reason: "invalid_signature" };
  }

  return { ok: true };
}

/**
 * Express middleware: verify a signed money-moving request, WHEN one was
 * enrolled — otherwise let the request through unsigned.
 *
 * ## Why this fails OPEN rather than closed
 *
 * Enforcing this unconditionally would mean every mobile client build that
 * predates this feature is refused on every transfer the moment it ships,
 * because those installs have never enrolled a signing secret and never will
 * until their next login. Breaking money movement for every customer running
 * an older build is a worse outcome than the gap this middleware closes for
 * everyone else. So: an account with an enrolled secret gets the full
 * signature check, on every request, with no exception; an account with none
 * proceeds exactly as it did before this feature existed — PIN-gated,
 * session-authenticated, idempotency-protected, all unchanged.
 *
 * This is the same "phase in, refuse nothing that already worked" shape the
 * biometric-authorisation and device-recognition features in this codebase
 * both use.
 *
 * ## Why the response never distinguishes failure reasons
 *
 * "Wrong device" vs "signature invalid" vs "stale timestamp" told apart would
 * hand an attacker exactly the diagnostic information needed to iterate toward
 * a forged request. A legitimate client cannot usefully act on the distinction
 * either — its only correct response to any of them is the same: re-derive the
 * signature with the current secret and timestamp, which happens automatically
 * on the next request. So every failure answers identically.
 */
export function requireSignedRequestIfEnrolled(getUserId: (req: any) => string | undefined) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }

    const signature = req.headers["x-signature"];
    const timestamp = req.headers["x-signature-timestamp"];
    const deviceId = req.headers["x-device-id"];

    /*
     * No signature presented at all.
     *
     * Ambiguous between "this client predates the feature" and "this client
     * enrolled but the request was stripped of its header" — and the ambiguity
     * is resolved the same way as an unenrolled account: `verifySignedRequest`
     * itself would answer `not_enrolled` for the first case, so checking the
     * ACCOUNT'S enrolment state (rather than trusting the absence of a header)
     * is what a client cannot spoof its way past by simply omitting the header.
     */
    if (typeof signature !== "string" || typeof timestamp !== "string") {
      const enrolled = await accountHasSigningSecret(userId);
      if (!enrolled) {
        next();
        return;
      }
      logRequestSigningFailure(req, userId, "invalid_signature");
      res.status(401).json({
        code: "SIGNATURE_REQUIRED",
        message: "This request could not be verified. Please try again.",
      });
      return;
    }

    const bodyHash = hashRequestBody(req.rawBody);
    const outcome = await verifySignedRequest({
      userId,
      deviceId: typeof deviceId === "string" ? deviceId : undefined,
      method: req.method,
      path: req.path,
      timestamp,
      bodyHash,
      signature,
    });

    if (outcome.ok) {
      next();
      return;
    }

    if (outcome.reason === "not_enrolled") {
      // Nothing to check against — proceed exactly as before this feature.
      next();
      return;
    }

    logRequestSigningFailure(req, userId, outcome.reason);
    res.status(401).json({
      code: "SIGNATURE_INVALID",
      message: "This request could not be verified. Please try again.",
    });
  };
}

async function accountHasSigningSecret(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ secretEncrypted: users.reqSigningSecretEncrypted })
    .from(users)
    .where(eq(users.id, userId));
  return !!row?.secretEncrypted;
}

function logRequestSigningFailure(req: any, userId: string, reason: string): void {
  // Imported lazily to avoid a require cycle: securityTelemetry does not import
  // this module, but keeping the import local to the one function that needs it
  // documents that this is the only place this module talks to it.
  void import("./securityTelemetry.js").then(({ logSecurityEvent, getClientIp }) => {
    logSecurityEvent("request_signature_rejected", {
      userId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      /*
       * `malformed_secret` is ours to fix, not an attack, but it silently blocks a
       * customer from every signed route — so it is worth more than the `low` that an
       * ordinary mismatch gets, and less than the `high` reserved for a request arriving
       * from a device the secret was not issued to.
       */
      /*
       * `missing_device_id` is deliberately NOT `high`.
       *
       * It sits with `malformed_secret` at `medium`: both mean something on our side is broken
       * rather than something hostile arriving. `high` is reserved for a signature presented from a
       * device the secret was not issued to, which is the only one of these that describes an
       * attacker's shape.
       */
      severity:
        reason === "device_mismatch"
          ? "high"
          : reason === "malformed_secret" || reason === "missing_device_id"
            ? "medium"
            : "low",
      details: `Signed request rejected (${reason})`,
    }).catch(() => {});
  });
}
