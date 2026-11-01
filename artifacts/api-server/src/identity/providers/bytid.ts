/*
 * bytID (https://www.bytid.com/docs): liveness + face match against the BVN/NIN registry photo.
 *
 * Used by account recovery (security/routes.ts) as the strongest face check PulsePay has:
 *   1. POST /liveness/sessions      a hosted camera check (depth, colour flash, random prompts);
 *   2. GET  /liveness/sessions/{id} the server reads the result itself (never the client);
 *   3. POST /identity/{bvn|nin}/face-match with liveness_session_id: the face that just passed
 *      liveness is compared with the photo on the customer's own BVN/NIN record. Single use.
 *
 * The API key decides the environment (uvk_test_ = sandbox, uvk_live_ = live). A sandbox key
 * answers "matched" for almost any ID, so it is REFUSED in production: there the provider reports
 * itself unconfigured until a live key is set, unless BYTID_ALLOW_SANDBOX_IN_PROD=true is set for
 * pre-launch sandbox testing in production.
 */

const BASE = (process.env.BYTID_BASE_URL || "https://api.bytid.com/v1").replace(/\/+$/, "");
const TIMEOUT_MS = 15_000;

export type BytidEnvironment = "test" | "live";

function key(): string {
  return (process.env.BYTID_API_KEY || "").trim();
}

/** Production (prod deployment, or NODE_ENV=production without a deploy name) must use a live key. */
function deployIsProd(): boolean {
  const name = (process.env.DEPLOY_ENV || "").trim().toLowerCase();
  if (name) return name === "prod" || name === "production";
  return process.env.NODE_ENV === "production";
}

export function bytidEnvironment(): BytidEnvironment | null {
  const k = key();
  if (/^uvk_live_[A-Za-z0-9_-]{8,}$/.test(k)) return "live";
  if (/^uvk_test_[A-Za-z0-9_-]{8,}$/.test(k)) return "test";
  return null;
}

/**
 * Explicit, temporary opt-in to run the SANDBOX key in production while PulsePay is still
 * testing there (BYTID_ALLOW_SANDBOX_IN_PROD=true). While it is on, face checks in production
 * are NOT real (sandbox matches almost any BVN/NIN), so it is logged loudly at start-up.
 */
function sandboxAllowedInProd(): boolean {
  return (process.env.BYTID_ALLOW_SANDBOX_IN_PROD || "").trim().toLowerCase() === "true";
}

let warnedSandboxInProd = false;

export function isBytidConfigured(): boolean {
  const env = bytidEnvironment();
  if (!env) return false;
  if (env === "test" && deployIsProd()) {
    if (!sandboxAllowedInProd()) return false;
    if (!warnedSandboxInProd) {
      warnedSandboxInProd = true;
      console.warn("[bytID] WARNING: SANDBOX key in PRODUCTION (BYTID_ALLOW_SANDBOX_IN_PROD=true). Face checks are simulated and do not prove identity. Set a uvk_live_ key and remove the flag before go-live.");
    }
  }
  return true;
}

export class BytidError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus: number) {
    super(message);
    this.name = "BytidError";
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  if (!isBytidConfigured()) throw new BytidError("not_configured", "bytID is not configured", 0);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key()}`, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const code = json?.error?.code ?? `http_${res.status}`;
      throw new BytidError(code, json?.error?.message ?? `bytID returned ${res.status}`, res.status);
    }
    return json.data as T;
  } catch (err: any) {
    if (err instanceof BytidError) throw err;
    throw new BytidError(err?.name === "AbortError" ? "timeout" : "network", err?.message ?? "bytID unreachable", 0);
  } finally {
    clearTimeout(timer);
  }
}

export interface BytidLivenessSession {
  id: string;
  reference: string;
  environment: BytidEnvironment;
  status: "pending" | "passed" | "failed" | "expired";
  score?: number;
  reasons?: string[];
  usable_for_face_match?: boolean;
  used_by_verification_id?: string | null;
  expires_at?: string;
  url?: string;
}

export interface BytidFaceMatch {
  id: string;
  reference: string;
  status: "verified" | "not_found" | "failed";
  face_match: null | {
    status: "matched" | "not_matched" | "unavailable";
    score: number | null;
    liveness: "passed" | "not_checked" | string;
    liveness_session_id?: string;
    reason?: string;
  };
  duplicate_check?: null | { status: "clear" | "returning" | "other_id" | "flagged" };
}

export const bytid = {
  createLivenessSession(opts: { reference: string; redirectUrl?: string }): Promise<BytidLivenessSession> {
    return call("POST", "/liveness/sessions", {
      reference: opts.reference,
      ...(opts.redirectUrl ? { redirect_url: opts.redirectUrl } : {}),
    });
  },
  getLivenessSession(id: string): Promise<BytidLivenessSession> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BytidError("validation_error", "bad session id", 400);
    return call("GET", `/liveness/sessions/${id}`);
  },
  faceMatch(opts: { kind: "bvn" | "nin"; idNumber: string; livenessSessionId: string; reference: string }): Promise<BytidFaceMatch> {
    return call("POST", `/identity/${opts.kind}/face-match`, {
      id_number: opts.idNumber,
      liveness_session_id: opts.livenessSessionId,
      reference: opts.reference,
    });
  },
  /** Sandbox keys only (tests and the dev smoke test). */
  simulateLiveness(id: string, outcome: "passed" | "failed" | "expired"): Promise<BytidLivenessSession> {
    if (bytidEnvironment() !== "test") throw new BytidError("not_sandbox", "simulate needs a sandbox key", 0);
    return call("POST", `/liveness/sessions/${id}/simulate`, { outcome });
  },
};

/** Minimum face-match score PulsePay accepts (bytID scores 0..100). */
export function bytidMatchThreshold(): number {
  const n = Number(process.env.BYTID_FACE_MATCH_MIN_SCORE);
  return Number.isFinite(n) && n >= 50 && n <= 100 ? n : 80;
}
