/**
 * The idempotency stage.
 *
 * Phase 5 decided what to do; this carries the decision to the HTTP edge and persists
 * the record. Nothing here re-litigates the rules — in particular it does not decide
 * when a key may be released, because that decision is exactly the one that must not
 * be duplicated.
 *
 * WHY THE RECORD IS CLAIMED BEFORE THE HANDLER RUNS
 *
 *   The INSERT is the mutex. `(business_id, environment, scope, request_key)` is
 *   unique, so two concurrent requests on one key cannot both create the row: one
 *   inserts and proceeds, the other gets a conflict and is told the work is in
 *   progress. A read-then-write would let both pass the check and both charge.
 *
 * WHY A FAILURE DEFAULTS TO `indeterminate`
 *
 *   If the handler throws something we do not recognise, the operation is not known to
 *   have failed — only known not to have reported success. The key is HELD and the
 *   caller gets a 202 saying the outcome is being verified. Releasing it would be the
 *   friendlier-looking behaviour and is how one payment becomes two.
 *
 *   The exception is a failure that provably happened before anything left the
 *   process: a validation error, an authorization denial. Those release the key,
 *   because holding it would strand a merchant on a key they can never reuse for a
 *   request that demonstrably did nothing.
 */
import { and, eq } from "drizzle-orm";
import { ApiError, errors } from "../errors.js";
import {
  type IdempotencyRecord,
  classifyFailure,
  decideIdempotency,
  fingerprintRequest,
  idempotencyError,
} from "../../payments/idempotency.js";
import * as schema from "../../db/schema/index.js";
import type { Middleware, Next, RequestContext } from "../pipeline.js";
import { type HttpResponse, header, headerRepeated, parseJsonBody } from "../request.js";

export const IDEMPOTENCY_HEADER = "x-idempotency-key";

/** How long a completed record is replayable before its key may be reused. */
const RETENTION_MS = 24 * 60 * 60 * 1000;

const MIN_KEY_LENGTH = 8;
const MAX_KEY_LENGTH = 255;

/**
 * Which HTTP failures prove nothing left the process.
 *
 * Deliberately a short, closed list. Anything not on it is treated as possibly having
 * reached the provider, which is the safe default — so adding a code here is a
 * decision to say "this definitely did nothing", and it should be hard to do casually.
 */
const SAFE_TO_RETRY_CODES = new Set([
  "validation_error",
  "authentication_error",
  "authorization_error",
  "mfa_required",
  "not_found",
  "rate_limited",
  "environment_mismatch",
  "not_implemented",
]);

export const idempotency: Middleware = {
  name: "idempotency",
  async run(context: RequestContext, next: Next) {
    const declared = context.route.idempotency;
    if (!declared) return next(context);

    const { request, deps } = context;

    if (headerRepeated(request, IDEMPOTENCY_HEADER)) {
      throw errors.validation(`Only one ${IDEMPOTENCY_HEADER} header may be sent.`);
    }

    const requestKey = header(request, IDEMPOTENCY_HEADER)?.trim() ?? "";
    if (requestKey.length === 0) {
      /*
       * REQUIRED, not optional, on a route that declares it.
       *
       * A route reaching this stage creates or moves money. Treating a missing key as
       * "no idempotency wanted" would mean the protection is opt-in exactly where it
       * matters, and the caller who most needs it is the one who did not know to ask.
       */
      throw errors.validation(
        `${IDEMPOTENCY_HEADER} is required on this endpoint. Send a unique value per ` +
          "distinct request — a UUID is fine — and reuse it when retrying that same request.",
      );
    }
    if (requestKey.length < MIN_KEY_LENGTH || requestKey.length > MAX_KEY_LENGTH) {
      throw errors.validation(
        `${IDEMPOTENCY_HEADER} must be between ${MIN_KEY_LENGTH} and ${MAX_KEY_LENGTH} ` +
          "characters. A short key collides between unrelated requests.",
      );
    }

    const tenant = context.tenant;
    if (!tenant) {
      throw errors.internal("The idempotency stage ran before the tenant was bound.");
    }

    // Parsed here as well as in validation, because the fingerprint must cover the body
    // the caller actually sent. `canonicalJson` makes key order irrelevant so a client
    // that reserialises a retry is not punished for it.
    const body = parseJsonBody(request);
    const fingerprint = fingerprintRequest(request.method, request.path, body);
    const now = deps.now();

    const existing = await readRecord(context, declared.scope, requestKey);
    const decision = decideIdempotency(existing, fingerprint, now);

    if (decision.kind === "replay") {
      /*
       * Replayed verbatim, with a header saying so.
       *
       * The header is not decoration: without it a client cannot tell a fresh 201 from
       * a replayed one, and "did my retry create a second payment" is precisely the
       * question idempotency exists to answer.
       */
      return {
        status: decision.status,
        headers: { "x-idempotent-replay": "true" },
        body: decision.body,
      };
    }

    if (decision.kind !== "execute") {
      // `in_progress`, `fingerprint_conflict` and `indeterminate` all become errors,
      // and the mapping — including 202 for indeterminate — belongs to Phase 5.
      throw idempotencyError(decision);
    }

    await claimRecord(context, declared.scope, requestKey, fingerprint, now, decision.reclaiming);

    let response: HttpResponse;
    try {
      response = await next({ ...context, body });
    } catch (thrown) {
      const safeToRetry = thrown instanceof ApiError && SAFE_TO_RETRY_CODES.has(thrown.code);
      const outcome = classifyFailure(thrown, safeToRetry);

      if (outcome.kind === "release") {
        await releaseRecord(context, declared.scope, requestKey);
      } else {
        await markIndeterminate(context, declared.scope, requestKey, outcome.reason);
      }
      throw thrown;
    }

    await completeRecord(context, declared.scope, requestKey, response);
    return response;
  },
};

async function readRecord(
  context: RequestContext,
  scope: string,
  requestKey: string,
): Promise<IdempotencyRecord | null> {
  const tenant = context.tenant!;
  return context.deps.db.withTenant(tenant, async ({ tx }) => {
    const rows = await tx
      .select()
      .from(schema.idempotencyKeys)
      .where(
        and(
          eq(schema.idempotencyKeys.scope, scope),
          eq(schema.idempotencyKeys.requestKey, requestKey),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      scope: row.scope,
      requestKey: row.requestKey,
      requestFingerprint: row.requestFingerprint,
      state: row.state,
      responseStatus: row.responseStatus,
      responseBody: row.responseBody,
      indeterminateReason: row.indeterminateReason,
      lockedAt: row.lockedAt,
      expiresAt: row.expiresAt,
    };
  });
}

async function claimRecord(
  context: RequestContext,
  scope: string,
  requestKey: string,
  fingerprint: string,
  now: Date,
  reclaiming: boolean,
): Promise<void> {
  const tenant = context.tenant!;
  await context.deps.db.withTenant(tenant, async ({ tx }) => {
    if (reclaiming) {
      /*
       * An expired record with a matching fingerprint. Reset rather than deleted and
       * reinserted, because a DELETE on `idempotency_keys` is refused by migration
       * 0005's trigger when the row is indeterminate — and `decideIdempotency` has
       * already established this one is not, so an UPDATE is both permitted and the
       * smaller operation.
       */
      await tx
        .update(schema.idempotencyKeys)
        .set({
          state: "in_progress",
          requestFingerprint: fingerprint,
          responseStatus: null,
          responseBody: null,
          indeterminateReason: null,
          lockedAt: now,
          settledAt: null,
          expiresAt: new Date(now.getTime() + RETENTION_MS),
        })
        .where(
          and(
            eq(schema.idempotencyKeys.scope, scope),
            eq(schema.idempotencyKeys.requestKey, requestKey),
          ),
        );
      return;
    }

    try {
      await tx.insert(schema.idempotencyKeys).values({
        businessId: tenant.businessId,
        environment: tenant.environment,
        scope,
        requestKey,
        requestFingerprint: fingerprint,
        state: "in_progress",
        lockedAt: now,
        expiresAt: new Date(now.getTime() + RETENTION_MS),
      });
    } catch (thrown) {
      /*
       * A unique violation here means another request claimed the key between our read
       * and our insert. That is the race the constraint exists to settle, and the loser
       * must NOT proceed — it is told the work is in progress, exactly as if it had lost
       * the read.
       */
      if (isUniqueViolation(thrown)) {
        throw idempotencyError({ kind: "in_progress" });
      }
      throw thrown;
    }
  });
}

async function completeRecord(
  context: RequestContext,
  scope: string,
  requestKey: string,
  response: HttpResponse,
): Promise<void> {
  const tenant = context.tenant!;
  await context.deps.db.withTenant(tenant, async ({ tx }) => {
    await tx
      .update(schema.idempotencyKeys)
      .set({
        state: "completed",
        // `idempotency_keys_completed_has_response` requires the status. A completed
        // record with nothing to replay is neither replayable nor re-executable.
        responseStatus: response.status,
        responseBody: (response.body ?? null) as Record<string, unknown> | null,
        settledAt: context.deps.now(),
      })
      .where(
        and(
          eq(schema.idempotencyKeys.scope, scope),
          eq(schema.idempotencyKeys.requestKey, requestKey),
        ),
      );
  });
}

async function markIndeterminate(
  context: RequestContext,
  scope: string,
  requestKey: string,
  reason: string,
): Promise<void> {
  const tenant = context.tenant!;
  await context.deps.db.withTenant(tenant, async ({ tx }) => {
    await tx
      .update(schema.idempotencyKeys)
      .set({
        state: "indeterminate",
        // `idempotency_keys_indeterminate_has_reason` requires this, and a human
        // resolving the record needs it.
        indeterminateReason: reason,
        settledAt: context.deps.now(),
      })
      .where(
        and(
          eq(schema.idempotencyKeys.scope, scope),
          eq(schema.idempotencyKeys.requestKey, requestKey),
        ),
      );
  });
}

/**
 * Release a key whose request provably did nothing.
 *
 * A DELETE, so the key is genuinely reusable. Safe only because the caller has
 * established the failure happened before anything left the process — and safe from
 * misuse because migration 0005's trigger refuses to delete an `indeterminate` row, so
 * a future edit that called this on the wrong path would fail rather than quietly
 * releasing a held key.
 */
async function releaseRecord(
  context: RequestContext,
  scope: string,
  requestKey: string,
): Promise<void> {
  const tenant = context.tenant!;
  await context.deps.db.withTenant(tenant, async ({ tx }) => {
    await tx
      .delete(schema.idempotencyKeys)
      .where(
        and(
          eq(schema.idempotencyKeys.scope, scope),
          eq(schema.idempotencyKeys.requestKey, requestKey),
        ),
      );
  });
}

function isUniqueViolation(thrown: unknown): boolean {
  let current: unknown = thrown;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const link = current as { code?: string; cause?: unknown };
    if (link.code === "23505") return true;
    current = link.cause;
  }
  return false;
}
