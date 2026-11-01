import crypto from "node:crypto";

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

const certCache = new Map<string, string>();

export function __clearSnsCertCache(): void {
  certCache.clear();
}

export function __setSnsCertForTests(url: string, pem: string): void {
  certCache.set(url, pem);
}

export function isAwsCertUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // Only SNS's own hosts. Any *.amazonaws.com would include S3 buckets anyone can create,
  // so a forged message could point at a certificate the sender controls.
  return /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(url.hostname.toLowerCase());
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

export async function verifySnsMessage(
  message: Record<string, any>,
  expectedTopicArn: string | undefined,
): Promise<SnsVerification> {
  if (!expectedTopicArn) {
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
    return { valid: false, reason: "signing_cert_url_not_aws" };
  }

  const canonical = snsCanonicalString(message);
  if (canonical === null) return { valid: false, reason: "unknown_message_type" };

  const pem = await fetchCertificate(certUrl);
  if (!pem) return { valid: false, reason: "signing_cert_unavailable" };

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
