import crypto from "node:crypto";

import { looksLikeSandboxUrl, resolveProviderBaseUrl } from "../../env";

import { identityLimits, type IdentityEnvironment } from "../identityConfig";
import { constantTimeEqual } from "../identityCrypto";
import {
  FacialProviderUnavailableError,
  type CaptureClientConfig,
  type FaceEnrollmentProvider,
  type FacialJobProduct,
  type ProviderJobState,
  type ProviderJobStatus,
  type WebhookVerification,
} from "./types";

/**
 * Smile ID SmartSelfie™ Registration / Authentication over the v3 API.
 *
 * Contract used (docs.usesmileid.com, checked 2026-10-31):
 *   POST /v3/token          headers smileid-partner-id + smileid-api-key, multipart body
 *                           { user_id, product } → { token }
 *   GET  /v3/status/{jobId} header SmileID-Token → 200 terminal { status, job_id, user_id,
 *                           created_at } | 202 processing | 404 not this partner's / user's job
 *   Webhook headers         Response-Signature = base64(HMAC-SHA256(api_key,
 *                           Response-Timestamp + partner_id + "sid_request")), smileid-job-id,
 *                           user-id
 *
 * The webhook signature covers only the timestamp and partner id, NOT the body. A signed callback
 * therefore proves "Smile ID says something happened" and nothing about what — which is why every
 * decision is taken from GET /v3/status, never from a callback body.
 *
 * Sandbox: https://testapi.smileidentity.com. Production: https://api.smileidentity.com.
 */

const SANDBOX_BASE = "https://testapi.smileidentity.com";
const SANDBOX_HOST = "testapi.smileidentity.com";
const SCRIPT_URL = "https://cdn.usesmileid.com/inline/v12/js/script.min.js";
const JOB_REF_RE = /^job_[0-9a-hjkmnp-tv-z]{26}$/;
const REQUEST_TIMEOUT_MS = 10_000;

const PRODUCT_TOKEN: Record<FacialJobProduct, string> = {
  ENROLLMENT: "smart_selfie_registration",
  AUTHENTICATION: "smart_selfie_authentication",
};

const STATE_BY_STATUS: Record<string, ProviderJobState> = {
  clear: "CLEAR",
  block: "BLOCK",
  attention: "ATTENTION",
  error: "ERROR",
  processing: "PROCESSING",
};

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
}

export function isSmileSandbox(url: string): boolean {
  try {
    return new URL(url).hostname === SANDBOX_HOST || looksLikeSandboxUrl(url);
  } catch {
    return true;
  }
}

export function smileWebhookSignature(apiKey: string, partnerId: string, timestamp: string): string {
  return crypto.createHmac("sha256", apiKey).update(`${timestamp}${partnerId}sid_request`).digest("base64");
}

export class SmileIdProvider implements FaceEnrollmentProvider {
  readonly name = "smile_id";

  constructor(private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  private baseUrl(): string {
    const url = resolveProviderBaseUrl("SMILE_ID_BASE_URL", process.env.SMILE_ID_BASE_URL, SANDBOX_BASE);
    // Smile ID's sandbox host carries none of the generic sandbox markers, so it is checked by name
    // here rather than by widening the marker list every other provider shares.
    if ((process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live" && isSmileSandbox(url)) {
      throw new FacialProviderUnavailableError(
        `PROVIDER_ENV is "live" but SMILE_ID_BASE_URL points at Smile ID's sandbox (${SANDBOX_HOST}). ` +
          "Refusing: a sandbox verdict must never be recorded as a live biometric check.",
      );
    }
    return url;
  }

  environment(): IdentityEnvironment {
    try {
      return isSmileSandbox(this.baseUrl()) ? "SANDBOX" : "LIVE";
    } catch {
      return "SANDBOX";
    }
  }

  isConfigured(): boolean {
    if (!(/^[1-9]\d*$/.test(env("SMILE_ID_PARTNER_ID")) && env("SMILE_ID_API_KEY").length > 0 &&
      env("SMILE_ID_CALLBACK_URL").startsWith("https://"))) {
      return false;
    }
    // An unresolvable base URL (unset in production, sandbox with PROVIDER_ENV=live) means "not
    // configured" — a clean 503 — rather than a 500 on every call.
    try {
      this.baseUrl();
      return true;
    } catch {
      return false;
    }
  }

  isValidJobRef(jobRef: string): boolean {
    return JOB_REF_RE.test(jobRef);
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    const url = `${this.baseUrl()}${path}`;
    if (!url.startsWith("https://")) {
      throw new FacialProviderUnavailableError("Smile ID base URL must be https");
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err: any) {
      throw new FacialProviderUnavailableError(
        err?.name === "TimeoutError" ? "Smile ID request timed out" : "Smile ID request failed",
      );
    }
  }

  async createCaptureToken(input: { subjectId: string; product: FacialJobProduct }): Promise<string> {
    if (!this.isConfigured()) throw new FacialProviderUnavailableError("Smile ID is not configured");
    const form = new FormData();
    form.set("user_id", input.subjectId);
    form.set("product", PRODUCT_TOKEN[input.product]);
    const res = await this.call("/v3/token", {
      method: "POST",
      headers: {
        "smileid-partner-id": env("SMILE_ID_PARTNER_ID"),
        "smileid-api-key": env("SMILE_ID_API_KEY"),
      },
      body: form,
    });
    if (!res.ok) {
      throw new FacialProviderUnavailableError(`Smile ID token request refused (HTTP ${res.status})`, res.status);
    }
    const body: any = await res.json().catch(() => null);
    const token = typeof body?.token === "string" ? body.token : "";
    if (!token) throw new FacialProviderUnavailableError("Smile ID token response had no token");
    return token;
  }

  async getJobStatus(input: { subjectId: string; jobRef: string }): Promise<ProviderJobStatus> {
    if (!this.isValidJobRef(input.jobRef)) {
      return { state: "NOT_FOUND", jobRef: input.jobRef, subjectId: null, createdAt: null };
    }
    // A token minted FOR THIS SUBJECT: Smile ID answers 404 for a job belonging to anyone else,
    // so a customer cannot settle their session with another person's job id.
    const token = await this.createCaptureToken({ subjectId: input.subjectId, product: "AUTHENTICATION" });
    const res = await this.call(`/v3/status/${encodeURIComponent(input.jobRef)}`, {
      method: "GET",
      headers: { "SmileID-Token": token, Accept: "application/json" },
    });
    if (res.status === 404) {
      return { state: "NOT_FOUND", jobRef: input.jobRef, subjectId: null, createdAt: null };
    }
    if (res.status === 202) {
      return { state: "PROCESSING", jobRef: input.jobRef, subjectId: input.subjectId, createdAt: null };
    }
    if (!res.ok) {
      throw new FacialProviderUnavailableError(`Smile ID status query failed (HTTP ${res.status})`, res.status);
    }
    const body: any = await res.json().catch(() => null);
    const state = STATE_BY_STATUS[String(body?.status ?? "").toLowerCase()];
    if (!state) throw new FacialProviderUnavailableError("Smile ID status response was not recognised");
    const created = body?.created_at ? new Date(String(body.created_at)) : null;
    return {
      state,
      jobRef: String(body?.job_id ?? input.jobRef),
      subjectId: body?.user_id ? String(body.user_id) : null,
      createdAt: created && !Number.isNaN(created.getTime()) ? created : null,
    };
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>, now = new Date()): WebhookVerification {
    if (!this.isConfigured()) return { ok: false, reason: "NOT_CONFIGURED" };
    const signature = header(headers, "response-signature");
    const timestamp = header(headers, "response-timestamp");
    if (!signature || !timestamp) return { ok: false, reason: "MISSING_SIGNATURE" };
    const ts = new Date(timestamp);
    if (Number.isNaN(ts.getTime())) return { ok: false, reason: "BAD_TIMESTAMP" };
    // Without a freshness window a single captured signature would be valid forever, since it
    // does not cover the body.
    if (Math.abs(now.getTime() - ts.getTime()) > identityLimits().webhookSkewSeconds * 1000) {
      return { ok: false, reason: "STALE_TIMESTAMP" };
    }
    const expected = smileWebhookSignature(env("SMILE_ID_API_KEY"), env("SMILE_ID_PARTNER_ID"), timestamp);
    if (!constantTimeEqual(expected, signature)) return { ok: false, reason: "SIGNATURE_MISMATCH" };
    const jobRef = header(headers, "smileid-job-id");
    const subjectId = header(headers, "user-id");
    return { ok: true, jobRef: jobRef || undefined, subjectId: subjectId || undefined };
  }

  clientConfig(product: FacialJobProduct): CaptureClientConfig {
    return {
      provider: this.name,
      environment: this.environment() === "LIVE" ? "production" : "sandbox",
      partnerId: env("SMILE_ID_PARTNER_ID"),
      scriptUrl: SCRIPT_URL,
      product: product === "ENROLLMENT" ? "smartselfie" : "authentication",
      callbackUrl: env("SMILE_ID_CALLBACK_URL"),
      partnerName: "PulsePay",
      logoUrl: env("SMILE_ID_LOGO_URL") || "https://pulsepay.com.ng/favicon.png",
      policyUrl: env("SMILE_ID_POLICY_URL") || "https://pulsepay.com.ng/privacy",
      themeColor: "#0F766E",
      // On by default: active liveness is the stronger defence against photo and replay attacks.
      strictMode: (process.env.SMILE_ID_STRICT_MODE ?? "true").trim().toLowerCase() !== "false",
    };
  }
}
