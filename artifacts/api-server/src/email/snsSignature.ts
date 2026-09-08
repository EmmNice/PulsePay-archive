/**
 * Amazon SNS message signature verification.
 * ─────────────────────────────────────────────────────────────────────────────
 * SES publishes bounce and complaint notifications through SNS, and an SNS HTTPS endpoint is a
 * PUBLIC URL. Anyone who finds it can POST to it. Since a bounce notification causes PulsePay to stop
 * sending mail to an address, an unverified endpoint is a denial-of-service primitive: forge a bounce
 * for a customer's address and they stop receiving password resets and debit alerts.
 *
 * So this fails closed, in four independent ways, and each one is worth keeping:
 *
 *   1. **No topic ARN configured → refuse.** Not "accept anything"; refuse. An unconfigured verifier
 *      that accepts is the failure mode that makes the other three pointless.
 *   2. **The topic ARN must match.** A signature only proves AWS sent it — and anybody with an AWS
 *      account can make AWS send things. Without an ARN check, an attacker's own SNS topic produces a
 *      perfectly valid signature. This is the control people skip, and it is the one that matters most.
 *   3. **The signing certificate URL must be an AWS host over HTTPS.** `SigningCertURL` is supplied by
 *      the caller, so without this check an attacker points it at their own certificate and signs the
 *      payload themselves.
 *   4. **The RSA signature must verify** over the canonical string AWS documents.
 *
 * ── WHY THE CANONICAL STRING IS BUILT BY HAND ────────────────────────────────
 *
 * AWS signs a specific concatenation of specific fields in a specific order — not the raw body. So
 * this cannot reuse the raw-body HMAC approach the Resend/Svix path uses; the fields have to be
 * assembled exactly, and a field present in the payload but absent from the canonical string (or
 * vice versa) fails with no indication of which. The orders below are from the AWS documentation and
 * are alphabetical by field name for each message type.
 */
import crypto from "node:crypto";

/** Which fields are signed, in order, per message type. `Subject` is included only when present. */
const SIGNED_FIELDS: Record<string, readonly string[]> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
  UnsubscribeConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
};

/**
 * Certificates, cached by URL.
 *
 * Fetched once per URL per process. AWS rotates the signing certificate, so this cannot be a build-time
 * constant — but re-fetching on every notification would put a network call from AWS's servers to
 * AWS's servers inside our request path, and a slow fetch would make SNS retry a notification we are
 * already processing.
 */
const certCache = new Map<string, string>();

/** Test seam. */
export function __clearSnsCertCache(): void {
  certCache.clear();
}

/** Test seam — inject a certificate without a network call. */
export function __setSnsCertForTests(url: string, pem: string): void {
  certCache.set(url, pem);
}

/**
 * Is this URL one AWS could actually be serving a certificate from?
 *
 * HTTPS, and a host that is exactly `amazonaws.com` or a subdomain of it. The subdomain check is
 * written against the parsed hostname with a leading-dot comparison rather than `endsWith` on the raw
 * string, because `endsWith(".amazonaws.com")` also accepts
 * `https://evil-amazonaws.com` and `https://attacker.com/x#.amazonaws.com` depending on where it is
 * applied. Parsing first and comparing the hostname is what makes it a real check.
 */
export function isAwsCertUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return host === "amazonaws.com" || host.endsWith(".amazonaws.com");
}

async function fetchCertificate(url: string): Promise<string | null> {
  const cached = certCache.get(url);
  if (cached) return cached;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const pem = await response.text();
    if (!pem.includes("BEGIN CERTIFICATE")) return null;
    certCache.set(url, pem);
    return pem;
  } catch {
    return null;
  }
}

/**
 * The exact bytes AWS signed.
 *
 * Every included field contributes `Name\nValue\n`. A field listed for the type but absent from the
 * payload is SKIPPED entirely rather than emitted with an empty value — that is what the documentation
 * specifies for `Subject`, and emitting `Subject\n\n` for a notification without one produces a
 * mismatch that looks like a wrong certificate.
 */
export function snsCanonicalString(message: Record<string, any>): string | null {
  const type = String(message?.Type ?? "");
  const fields = SIGNED_FIELDS[type];
  if (!fields) return null;

  let canonical = "";
  for (const field of fields) {
    const value = message[field];
    if (value === undefined || value === null) continue;
    canonical += `${field}\n${String(value)}\n`;
  }
  return canonical;
}

export interface SnsVerification {
  valid: boolean;
  reason?: string;
}

/**
 * Verify an SNS message.
 *
 * `expectedTopicArn` is required, not optional. See reason 2 in the file header: a valid signature
 * proves AWS sent the message, not that OUR topic sent it, and anybody with an AWS account can get
 * AWS to sign a payload for them.
 */
export async function verifySnsMessage(
  message: Record<string, any>,
  expectedTopicArn: string | undefined,
): Promise<SnsVerification> {
  if (!expectedTopicArn) {
    /*
     * Fails closed. An SNS endpoint that accepts unverified notifications lets anyone suppress any
     * customer's address, which stops their security mail — so "not configured" must mean "refuse",
     * never "allow".
     */
    return { valid: false, reason: "no_expected_topic_arn_configured" };
  }

  const topicArn = String(message?.TopicArn ?? "");
  if (!topicArn || topicArn !== expectedTopicArn) {
    return { valid: false, reason: "topic_arn_mismatch" };
  }

  const signature = String(message?.Signature ?? "");
  const certUrl = String(message?.SigningCertURL ?? message?.SigningCertUrl ?? "");
  if (!signature || !certUrl) return { valid: false, reason: "missing_signature_fields" };

  if (!isAwsCertUrl(certUrl)) {
    /*
     * The URL comes from the payload, so without this an attacker points it at a certificate they
     * hold and signs the message themselves. The signature would verify perfectly.
     */
    return { valid: false, reason: "signing_cert_url_not_aws" };
  }

  const canonical = snsCanonicalString(message);
  if (canonical === null) return { valid: false, reason: "unknown_message_type" };

  const pem = await fetchCertificate(certUrl);
  if (!pem) return { valid: false, reason: "signing_cert_unavailable" };

  /*
   * SignatureVersion 1 is RSA-SHA1; 2 is RSA-SHA256. AWS still emits 1 for many topics, so both are
   * accepted — but ONLY these two, because an unrecognised version must not fall through to a default
   * that might be weaker than what the sender used.
   */
  const version = String(message?.SignatureVersion ?? "1");
  const algorithm = version === "2" ? "RSA-SHA256" : version === "1" ? "RSA-SHA1" : null;
  if (!algorithm) return { valid: false, reason: "unknown_signature_version" };

  try {
    const verifier = crypto.createVerify(algorithm);
    verifier.update(canonical, "utf8");
    const ok = verifier.verify(pem, signature, "base64");
    return ok ? { valid: true } : { valid: false, reason: "signature_mismatch" };
  } catch {
    return { valid: false, reason: "signature_verification_error" };
  }
}
