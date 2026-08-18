/**
 * API key issuance and verification.
 *
 * VERIFICATION IS INHERENTLY CROSS-TENANT, which is why it runs under the service
 * scope. We are trying to discover *which* merchant is calling; there is no tenant
 * to scope to until the key has been identified. This is the case the
 * `collect_service` role exists for, and it is why it exists as a distinct role
 * rather than as a flag on the tenant one.
 *
 * THE ORDER OF CHECKS IS DELIBERATE
 *
 *   Shape is checked before the database is touched at all. An unauthenticated
 *   endpoint receives a steady trickle of scanner traffic carrying `Bearer null`,
 *   `Bearer undefined` and assorted rubbish; none of it should cost a query. Only
 *   something that could plausibly be one of our keys gets looked up.
 *
 * WHAT IS DELIBERATELY DISTINGUISHED, AND WHAT IS NOT
 *
 *   `revoked` and `expired` are reported separately from `unknown`. That leaks
 *   nothing an attacker does not already have — whoever presents a revoked key
 *   necessarily knows it once existed — and it is the difference between an
 *   integrator seeing "rotate your key" and seeing "unauthorized" with no idea
 *   why.
 *
 *   An `environment_mismatch` is reported as its own reason because it is the one
 *   failure that means "your integration is pointed at the wrong deployment",
 *   which no amount of key-checking will fix.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { hashApiKeySecret, secretsMatch } from "../crypto/secrets.js";
import type { CollectDatabase } from "../db/client.js";
import { newApiKeySecret, newPublicId, last4 as tail } from "../db/ids.js";
import { apiKeys } from "../db/schema/index.js";
import type { DataEnvironment } from "../config/env.js";
import {
  API_KEY_SCOPES,
  type ApiKeyActor,
  type ApiKeyScope,
  isApiKeyScope,
} from "../rbac/permissions.js";

/**
 * Shape of every key we issue: `pp_{sk|pk}_{test|live}_{32 chars}`.
 *
 * The environment is in the plaintext so a key pasted into the wrong deployment
 * is identifiable before it is used, and so a leaked string in a log or a
 * screenshot is recognisable as a credential rather than an opaque id.
 */
const KEY_PATTERN = /^pp_(sk|pk)_(test|live)_[0-9A-HJKMNP-TV-Z]{32}$/;

export type ApiKeyFailure =
  | "missing"
  | "malformed"
  | "unknown"
  | "revoked"
  | "expired"
  | "environment_mismatch";

export interface ApiKeyVerification {
  readonly ok: boolean;
}

export interface ApiKeySuccess extends ApiKeyVerification {
  readonly ok: true;
  readonly actor: ApiKeyActor;
  readonly apiKeyId: number;
  /** Public id, safe to log. The secret never is. */
  readonly publicId: string;
}

export interface ApiKeyRejection extends ApiKeyVerification {
  readonly ok: false;
  readonly reason: ApiKeyFailure;
  readonly message: string;
  /**
   * Set when a key was identified but refused, so the caller can record a
   * compliance event naming the business. Absent for unknown keys, where there is
   * no business to name.
   */
  readonly businessId?: number;
  readonly apiKeyId?: number;
}

export type ApiKeyResult = ApiKeySuccess | ApiKeyRejection;

function reject(
  reason: ApiKeyFailure,
  message: string,
  extra: { businessId?: number; apiKeyId?: number } = {},
): ApiKeyRejection {
  return { ok: false, reason, message, ...extra };
}

/**
 * Extract the credential from an `Authorization` header.
 *
 * Returns null rather than throwing: a missing or malformed header is ordinary
 * traffic, not an exceptional condition.
 */
export function parseBearerToken(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

/** Whether a string could be one of our keys. Cheap, and runs before any query. */
export function looksLikeApiKey(candidate: string): boolean {
  return KEY_PATTERN.test(candidate);
}

/** The environment a key claims, read from its plaintext prefix. */
export function environmentFromKey(secret: string): DataEnvironment | null {
  const match = KEY_PATTERN.exec(secret);
  if (!match) return null;
  return match[2] === "live" ? "production" : "sandbox";
}

interface StoredKey {
  id: number;
  public_id: string;
  business_id: number;
  environment: DataEnvironment;
  key_type: "secret" | "public";
  secret_hash: string;
  scopes: string[];
  revoked_at: string | null;
  expires_at: string | null;
  live_enabled: boolean;
  onboarding_state: string;
}

export interface VerifyApiKeyOptions {
  readonly secret: string;
  /** The environment this deployment serves. Never inferred from the key. */
  readonly deploymentEnvironment: DataEnvironment;
  readonly pepper: string;
  readonly now?: Date;
}

/**
 * Verify a presented key.
 *
 * Does NOT update `last_used_at`. That write is deliberately left to the caller to
 * perform outside the request's critical path: an UPDATE on every authenticated
 * call would serialise on the row under load and add latency to every request for
 * a field nothing depends on being current.
 */
export async function verifyApiKey(
  db: CollectDatabase,
  options: VerifyApiKeyOptions,
): Promise<ApiKeyResult> {
  const { secret, deploymentEnvironment, pepper } = options;
  const now = options.now ?? new Date();

  if (!secret) return reject("missing", "No API key was provided.");

  // Shape first, before any database work.
  if (!looksLikeApiKey(secret)) {
    return reject(
      "malformed",
      "The API key is not in the expected format. Keys look like pp_sk_test_… or pp_sk_live_….",
    );
  }

  // Reject a live key on a sandbox deployment, and vice versa, from the plaintext
  // prefix alone — no lookup required. This is the common integration mistake and
  // catching it here means it costs nothing and gives a precise answer.
  const claimed = environmentFromKey(secret);
  if (claimed !== deploymentEnvironment) {
    return reject(
      "environment_mismatch",
      `This is a ${claimed === "production" ? "live" : "test"} key, but this endpoint serves ` +
        `${deploymentEnvironment === "production" ? "live" : "test"} traffic. ` +
        `Use the key that matches the environment you are calling.`,
    );
  }

  const secretHash = hashApiKeySecret(secret, pepper);

  const found = await db.withService(async (scope) => {
    const result = await scope.tx.execute(sql`
      SELECT k.id, k.public_id, k.business_id, k.environment::text AS environment,
             k.key_type::text AS key_type, k.secret_hash, k.scopes,
             k.revoked_at, k.expires_at,
             b.live_enabled, b.onboarding_state::text AS onboarding_state
        FROM collect.api_keys k
        JOIN collect.businesses b ON b.id = k.business_id
       WHERE k.secret_hash = ${secretHash}
       LIMIT 1
    `);
    return (result as unknown as { rows: StoredKey[] }).rows[0] ?? null;
  });

  if (!found) {
    return reject("unknown", "The API key is not recognised.");
  }

  // The lookup already matched on the hash, so this is belt-and-braces — but it
  // is a constant-time comparison rather than the implicit equality the index
  // performed, and it costs nothing.
  if (!secretsMatch(found.secret_hash, secretHash)) {
    return reject("unknown", "The API key is not recognised.");
  }

  if (found.revoked_at) {
    return reject("revoked", "This API key has been revoked. Issue a new one.", {
      businessId: found.business_id,
      apiKeyId: found.id,
    });
  }

  if (found.expires_at && new Date(found.expires_at).getTime() <= now.getTime()) {
    return reject("expired", "This API key has expired. Issue a new one.", {
      businessId: found.business_id,
      apiKeyId: found.id,
    });
  }

  // Defence in depth: the stored environment must agree with the prefix. A
  // disagreement means a row was written by something that did not go through
  // `issueApiKey`, and the safe response is to refuse rather than pick one.
  if (found.environment !== deploymentEnvironment) {
    return reject(
      "environment_mismatch",
      "This API key is registered for a different environment.",
      { businessId: found.business_id, apiKeyId: found.id },
    );
  }

  // A production key is inert until the business has actually been approved for
  // live access, so an approval later revoked cannot leave working credentials
  // behind.
  if (deploymentEnvironment === "production" && !found.live_enabled) {
    return reject(
      "environment_mismatch",
      "This business is not enabled for live access. Complete verification first.",
      { businessId: found.business_id, apiKeyId: found.id },
    );
  }

  return {
    ok: true,
    apiKeyId: found.id,
    publicId: found.public_id,
    actor: {
      kind: "api_key",
      businessId: found.business_id,
      apiKeyId: found.id,
      scopes: found.scopes ?? [],
      environment: found.environment,
    },
  };
}

/**
 * Record that a key was used.
 *
 * Separate from verification and safe to call without awaiting. Failure is
 * ignored on purpose: a telemetry field must never be able to fail a payment.
 */
export async function touchApiKey(db: CollectDatabase, apiKeyId: number): Promise<void> {
  try {
    await db.withService((scope) =>
      scope.tx.execute(
        sql`UPDATE collect.api_keys SET last_used_at = now() WHERE id = ${apiKeyId}`,
      ),
    );
  } catch {
    // Deliberately swallowed.
  }
}

export interface IssuedApiKey {
  readonly publicId: string;
  readonly apiKeyId: number;
  /** Shown ONCE. Never stored, never recoverable, never returned again. */
  readonly secret: string;
  readonly last4: string;
}

/**
 * Issue a key.
 *
 * Returns the plaintext secret exactly once. Only its hash is persisted, so this
 * value cannot be recovered afterwards by us or by anyone who reads the database.
 */
export async function issueApiKey(
  db: CollectDatabase,
  params: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly keyType: "secret" | "public";
    readonly scopes: readonly ApiKeyScope[];
    readonly label?: string;
    readonly createdBy?: number;
    readonly expiresAt?: Date;
    readonly pepper: string;
  },
): Promise<IssuedApiKey> {
  // Every scope is checked against the closed set. An unrecognised scope cannot
  // be enforced, so storing one would create a key that appears to grant
  // something and grants nothing.
  for (const scope of params.scopes) {
    if (!isApiKeyScope(scope)) {
      throw new Error(
        `"${scope}" is not a valid API key scope. Valid scopes: ${API_KEY_SCOPES.join(", ")}.`,
      );
    }
  }

  const secret = newApiKeySecret(params.environment, params.keyType);
  const secretHash = hashApiKeySecret(secret, params.pepper);
  /*
   * The public id is generated INDEPENDENTLY of the secret.
   *
   * Deriving it from the secret would be a serious mistake: `public_id` is
   * designed to be safe to log, put in a dashboard and quote in a support
   * ticket, so any part of the secret embedded in it would be published
   * everywhere the id goes.
   */
  const publicId = newPublicId("apiKey");

  const inserted = await db.withTenant(
    { businessId: params.businessId, environment: params.environment },
    async (scope) => {
      // The query builder rather than raw SQL, so the scopes array is bound as a
      // parameter instead of being assembled into a string.
      const rows = await scope.tx
        .insert(apiKeys)
        .values({
          publicId,
          businessId: params.businessId,
          environment: params.environment,
          keyType: params.keyType,
          secretHash,
          last4: tail(secret),
          scopes: [...params.scopes],
          label: params.label ?? null,
          createdBy: params.createdBy ?? null,
          expiresAt: params.expiresAt ?? null,
        })
        .returning({ id: apiKeys.id });
      return rows[0]!;
    },
  );

  return { publicId, apiKeyId: inserted.id, secret, last4: tail(secret) };
}

/** Revoke a key. Takes effect on the next request; there is no cache to expire. */
export async function revokeApiKey(
  db: CollectDatabase,
  params: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly apiKeyId: number;
    readonly revokedBy: string;
    readonly reason?: string;
  },
): Promise<boolean> {
  return db.withTenant(
    { businessId: params.businessId, environment: params.environment },
    async (scope) => {
      // `isNull(revokedAt)` makes this idempotent: revoking twice reports false
      // the second time rather than moving the timestamp, so the audit trail keeps
      // the moment access actually ended.
      const rows = await scope.tx
        .update(apiKeys)
        .set({
          revokedAt: new Date(),
          revokedBy: params.revokedBy,
          revokedReason: params.reason ?? null,
        })
        .where(and(eq(apiKeys.id, params.apiKeyId), isNull(apiKeys.revokedAt)))
        .returning({ id: apiKeys.id });
      return rows.length > 0;
    },
  );
}
