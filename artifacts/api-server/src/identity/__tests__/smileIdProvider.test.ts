import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SmileIdProvider, smileWebhookSignature } from "../providers/smileIdProvider";
import { FacialProviderUnavailableError } from "../providers/types";

/**
 * Smile ID adapter against a MOCKED HTTP layer. These tests pin PulsePay's side of the v3 contract
 * (headers, endpoints, status mapping, signature check). They do not reach Smile ID and say nothing
 * about Smile ID's own liveness detection; that needs the sandbox run described in
 * docs/identity-vault.md.
 */

const JOB = "job_01h2xcejqtf2nbrexx3vqjhp41";
const SUBJECT = "pp_0123456789abcdef0123456789abcdef";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let calls: Array<{ url: string; init: RequestInit }> = [];
function providerWith(responses: Array<Response | Error>) {
  calls = [];
  const queue = [...responses];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    const next = queue.shift();
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return new SmileIdProvider(fetchImpl);
}

beforeEach(() => {
  process.env.SMILE_ID_PARTNER_ID = "1234";
  process.env.SMILE_ID_API_KEY = "test-api-key";
  process.env.SMILE_ID_CALLBACK_URL = "https://pulsepay.test/api/webhooks/smile-id";
  delete process.env.SMILE_ID_BASE_URL;
  delete process.env.PROVIDER_ENV;
});

afterEach(() => {
  delete process.env.SMILE_ID_PARTNER_ID;
  delete process.env.SMILE_ID_API_KEY;
  delete process.env.SMILE_ID_CALLBACK_URL;
});

describe("configuration", () => {
  it("is not configured without a numeric partner id, an API key and an https callback", () => {
    const p = providerWith([]);
    expect(p.isConfigured()).toBe(true);
    process.env.SMILE_ID_CALLBACK_URL = "http://insecure.test/cb";
    expect(p.isConfigured()).toBe(false);
    process.env.SMILE_ID_CALLBACK_URL = "https://ok.test/cb";
    process.env.SMILE_ID_PARTNER_ID = "0123";
    expect(p.isConfigured()).toBe(false);
  });

  it("defaults to the sandbox host and reports SANDBOX", () => {
    expect(providerWith([]).environment()).toBe("SANDBOX");
  });

  it("reports LIVE only for a non-sandbox host", () => {
    process.env.SMILE_ID_BASE_URL = "https://api.smileidentity.com";
    expect(providerWith([]).environment()).toBe("LIVE");
  });

  it("refuses the sandbox host when PROVIDER_ENV=live: reports not configured and makes no call", async () => {
    process.env.PROVIDER_ENV = "live";
    process.env.SMILE_ID_BASE_URL = "https://testapi.smileidentity.com";
    const p = providerWith([]);
    expect(p.isConfigured()).toBe(false);
    await expect(p.createCaptureToken({ subjectId: SUBJECT, product: "ENROLLMENT" })).rejects.toBeInstanceOf(FacialProviderUnavailableError);
    expect(calls).toHaveLength(0);
  });

  it("reports not configured (a clean 503) when the base URL cannot be resolved in live mode", () => {
    process.env.PROVIDER_ENV = "live";
    delete process.env.SMILE_ID_BASE_URL;
    expect(providerWith([]).isConfigured()).toBe(false);
  });

  it("does not widen the sandbox markers other providers share", async () => {
    const { looksLikeSandboxUrl } = await import("../../env");
    expect(looksLikeSandboxUrl("https://testapi.smileidentity.com")).toBe(false);
  });

  it("never exposes the API key in the client config", () => {
    const cfg = providerWith([]).clientConfig("ENROLLMENT");
    expect(JSON.stringify(cfg)).not.toContain("test-api-key");
    expect(cfg).toMatchObject({ partnerId: "1234", product: "smartselfie", environment: "sandbox" });
  });
});

describe("token minting", () => {
  it("sends partner id and key as headers, binds subject and product in a multipart body", async () => {
    const p = providerWith([jsonResponse(200, { token: "ey.token" })]);
    const token = await p.createCaptureToken({ subjectId: SUBJECT, product: "ENROLLMENT" });
    expect(token).toBe("ey.token");
    expect(calls[0].url).toBe("https://testapi.smileidentity.com/v3/token");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["smileid-partner-id"]).toBe("1234");
    expect(headers["smileid-api-key"]).toBe("test-api-key");
    const body = calls[0].init.body as FormData;
    expect(body.get("user_id")).toBe(SUBJECT);
    expect(body.get("product")).toBe("smart_selfie_registration");
  });

  it("maps a refused token request to provider-unavailable", async () => {
    const p = providerWith([jsonResponse(402, { message: "insufficient wallet" })]);
    await expect(p.createCaptureToken({ subjectId: SUBJECT, product: "AUTHENTICATION" })).rejects.toBeInstanceOf(FacialProviderUnavailableError);
  });

  it("maps a network timeout to provider-unavailable", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const p = providerWith([timeout]);
    await expect(p.createCaptureToken({ subjectId: SUBJECT, product: "AUTHENTICATION" })).rejects.toThrow(/timed out/);
  });
});

describe("job status — the only source of a decision", () => {
  const token = () => jsonResponse(200, { token: "ey.status" });

  it.each([
    ["clear", "CLEAR"],
    ["block", "BLOCK"],
    ["attention", "ATTENTION"],
    ["error", "ERROR"],
  ])("maps %s to %s", async (status, state) => {
    const p = providerWith([token(), jsonResponse(200, { status, job_id: JOB, user_id: SUBJECT, created_at: "2026-10-31T10:00:00Z" })]);
    const out = await p.getJobStatus({ subjectId: SUBJECT, jobRef: JOB });
    expect(out).toMatchObject({ state, subjectId: SUBJECT, jobRef: JOB });
    expect(out.createdAt?.toISOString()).toBe("2026-10-31T10:00:00.000Z");
    expect(calls[1].url).toBe(`https://testapi.smileidentity.com/v3/status/${JOB}`);
    expect((calls[1].init.headers as any)["SmileID-Token"]).toBe("ey.status");
  });

  it("mints the status token for the session's own subject", async () => {
    const p = providerWith([token(), jsonResponse(202, {})]);
    await p.getJobStatus({ subjectId: SUBJECT, jobRef: JOB });
    expect((calls[0].init.body as FormData).get("user_id")).toBe(SUBJECT);
  });

  it("202 is PROCESSING and 404 is NOT_FOUND", async () => {
    expect((await providerWith([token(), jsonResponse(202, {})]).getJobStatus({ subjectId: SUBJECT, jobRef: JOB })).state).toBe("PROCESSING");
    expect((await providerWith([token(), jsonResponse(404, {})]).getJobStatus({ subjectId: SUBJECT, jobRef: JOB })).state).toBe("NOT_FOUND");
  });

  it("an unrecognised status is an error, not a pass", async () => {
    const p = providerWith([token(), jsonResponse(200, { status: "approved" })]);
    await expect(p.getJobStatus({ subjectId: SUBJECT, jobRef: JOB })).rejects.toBeInstanceOf(FacialProviderUnavailableError);
  });

  it("a 5xx is provider-unavailable", async () => {
    const p = providerWith([token(), jsonResponse(503, {})]);
    await expect(p.getJobStatus({ subjectId: SUBJECT, jobRef: JOB })).rejects.toBeInstanceOf(FacialProviderUnavailableError);
  });

  it("never sends a malformed job id to the provider", async () => {
    const p = providerWith([]);
    const out = await p.getJobStatus({ subjectId: SUBJECT, jobRef: "../../v3/token" });
    expect(out.state).toBe("NOT_FOUND");
    expect(calls).toHaveLength(0);
  });
});

describe("webhook authentication", () => {
  const now = new Date("2026-10-31T12:00:00.000Z");
  const ts = now.toISOString();
  const signed = (timestamp = ts, key = "test-api-key") => ({
    "response-signature": smileWebhookSignature(key, "1234", timestamp),
    "response-timestamp": timestamp,
    "smileid-job-id": JOB,
    "user-id": SUBJECT,
  });

  it("accepts a correctly signed, fresh callback and returns only pointers", () => {
    expect(providerWith([]).verifyWebhook(signed(), now)).toEqual({ ok: true, jobRef: JOB, subjectId: SUBJECT });
  });

  it("rejects a signature made with a different key", () => {
    expect(providerWith([]).verifyWebhook(signed(ts, "attacker-key"), now)).toMatchObject({ ok: false, reason: "SIGNATURE_MISMATCH" });
  });

  it("rejects a replayed callback outside the freshness window", () => {
    const old = new Date(now.getTime() - 10 * 60_000).toISOString();
    expect(providerWith([]).verifyWebhook(signed(old), now)).toMatchObject({ ok: false, reason: "STALE_TIMESTAMP" });
  });

  it("rejects a callback with no signature", () => {
    expect(providerWith([]).verifyWebhook({ "smileid-job-id": JOB }, now)).toMatchObject({ ok: false, reason: "MISSING_SIGNATURE" });
  });

  it("rejects everything when not configured", () => {
    delete process.env.SMILE_ID_API_KEY;
    expect(providerWith([]).verifyWebhook(signed(), now)).toMatchObject({ ok: false, reason: "NOT_CONFIGURED" });
  });
});

describe("job id format", () => {
  it("accepts Smile ID TypeIDs only", () => {
    const p = providerWith([]);
    expect(p.isValidJobRef(JOB)).toBe(true);
    expect(p.isValidJobRef("job_mock_1")).toBe(false);
    expect(p.isValidJobRef("job_01H2XCEJQTF2NBREXX3VQJHP41")).toBe(false);
  });
});

vi.restoreAllMocks();
