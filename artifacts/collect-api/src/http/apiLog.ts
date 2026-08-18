/**
 * The API request access log.
 *
 * One row per handled request in `api_logs`: who (business / API key), what (method, path,
 * status), how long, and — masked — the error a failing request returned. It complements
 * the audit trail: `audit_logs` records privileged ACTIONS ("who changed this"), this
 * records TRAFFIC ("what was called, and did it work"). Together they answer an incident.
 *
 * WHAT IS NOT LOGGED HERE
 *
 *   Not request bodies, and not success payloads. Both carry payment amounts and customer
 *   details, and an access log is read far more casually than the tables those live in.
 *   Only the error envelope of a FAILING response is kept, and it is run through the same
 *   `redactSecrets` the audit path uses. So this log answers "what failed and why" without
 *   becoming a second copy of everyone's payment data.
 *
 * NEVER THROWS, and is dispatched on the background queue: an access-log write must not add
 * latency to a response or fail the request it is describing.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import { redactSecrets } from "../audit/log.js";
import { merchantOf } from "../rbac/permissions.js";
import type { AppDeps, RequestContext } from "./pipeline.js";
import { type CollectRequest, type HttpResponse, header } from "./request.js";

interface ApiLogEntry {
  readonly businessId: number | null;
  readonly environment: string;
  readonly apiKeyId: number | null;
  readonly requestId: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly latencyMs: number;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly idempotencyKey: string | null;
  readonly responseExcerpt: unknown;
  readonly errorCode: string | null;
}

async function writeApiLog(db: CollectDatabase, entry: ApiLogEntry): Promise<void> {
  try {
    await db.withService((scope) =>
      scope.tx.execute(sql`
        INSERT INTO collect.api_logs
          (business_id, environment, api_key_id, request_id, method, path, status,
           latency_ms, ip, user_agent, idempotency_key, request_excerpt, response_excerpt,
           error_code)
        VALUES (
          ${entry.businessId},
          ${entry.environment}::collect.environment,
          ${entry.apiKeyId},
          ${entry.requestId},
          ${entry.method},
          ${entry.path},
          ${entry.status},
          ${entry.latencyMs},
          ${entry.ip}::inet,
          ${entry.userAgent},
          ${entry.idempotencyKey},
          ${null}::jsonb,
          ${entry.responseExcerpt === undefined ? null : JSON.stringify(redactSecrets(entry.responseExcerpt))}::jsonb,
          ${entry.errorCode}
        )
      `),
    );
  } catch (error) {
    // An access-log write must never fail the request it describes — the row is a record,
    // not a gate. Surfaced on stderr so a broken log is visible rather than silent.
    console.error(
      `[api_log] failed to record ${entry.method} ${entry.path}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Record an access-log row for a completed request, on the background queue.
 *
 * `context` is the most-decorated context the pipeline reached — for a request that made
 * it to a handler it carries the actor and tenant; for one rejected earlier it may not,
 * and the row is still written with whatever is known (method, path, status, ip).
 */
export function recordApiLog(
  deps: AppDeps,
  request: CollectRequest,
  context: RequestContext,
  response: HttpResponse,
  startedAt: Date,
): void {
  if (!deps.requestLog) return;

  const actor = context.actor;
  // Null for platform staff, who belong to no merchant. An admin request is
  // genuinely not "against" a business, and attributing it to one would corrupt
  // per-merchant API traffic figures with platform activity.
  const merchant = actor ? merchantOf(actor) : null;
  const businessId = context.tenant?.businessId ?? merchant?.businessId ?? null;
  // A request with no established tenant (an unauthenticated one) still happened against
  // THIS deployment's environment, which is the honest value for the access log and
  // satisfies the NOT NULL column.
  const environment = context.tenant?.environment ?? merchant?.environment ?? deps.environment;
  const apiKeyId = actor?.kind === "api_key" ? actor.apiKeyId : null;
  const errorEnvelope = (response.body as { error?: { code?: string } } | undefined)?.error;

  const entry: ApiLogEntry = {
    businessId,
    environment,
    apiKeyId,
    requestId: request.requestId,
    method: request.method,
    path: request.path,
    status: response.status,
    latencyMs: Math.max(0, deps.now().getTime() - startedAt.getTime()),
    ip: request.ip,
    userAgent: header(request, "user-agent"),
    idempotencyKey: header(request, "x-idempotency-key"),
    // Only a failing response leaves an excerpt, and only its error envelope — never a
    // success body, which would be a copy of payment data in an access log.
    responseExcerpt: response.status >= 400 && errorEnvelope ? { error: errorEnvelope } : undefined,
    errorCode: errorEnvelope?.code ?? null,
  };

  deps.background.run(() => writeApiLog(deps.db, entry));
}
