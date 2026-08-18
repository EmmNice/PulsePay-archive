/**
 * Deriving an audit entry from a request.
 *
 * `recordAudit` (log.ts) is the writer; this is the glue that fills the who/where/when
 * fields from a `RequestContext` so a route states only WHAT happened — the action, the
 * target, and the before/after — and cannot forget to record the actor or the request id.
 *
 * The write is dispatched on the BACKGROUND queue, for two reasons: an audit insert must
 * not add latency to the audited action, and `recordAudit` already swallows its own
 * failures, so the request path never depends on it. The background queue is drained at
 * shutdown and in tests, so nothing is lost.
 */
import { recordAudit, type AuditAction, type AuditActorType } from "./log.js";
import type { RequestContext } from "../http/pipeline.js";
import { header } from "../http/request.js";
import { merchantOf } from "../rbac/permissions.js";

export interface AuditDetails {
  readonly action: AuditAction;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly before?: unknown;
  readonly after?: unknown;
  /** Overrides the actor label derived from the context, e.g. an attempted login email. */
  readonly actorLabel?: string | null;
  /** For events with no established actor yet, e.g. a failed login. */
  readonly actorType?: AuditActorType;
  /** Overrides the actor id, e.g. the user a login just authenticated (no actor on the context yet). */
  readonly actorId?: string | null;
  /** For events where the business is known outside the actor, e.g. a fresh login. */
  readonly businessId?: number | null;
}

function actorTypeOf(context: RequestContext): AuditActorType {
  if (context.actor?.kind === "api_key") return "api_key";
  if (context.actor?.kind === "business_user") return "business_user";
  return "system";
}

function actorIdOf(context: RequestContext): string | null {
  if (context.actor?.kind === "api_key") return `api_key:${context.actor.apiKeyId}`;
  if (context.actor?.kind === "business_user") return `business_user:${context.actor.businessUserId}`;
  return null;
}

/**
 * Record an audit event derived from the current request, without blocking it.
 *
 * Fire-and-forget by design: enqueued on the background queue and never awaited by the
 * handler. Fields not supplied are taken from the context — the tenant's business and
 * environment, the actor, the request's IP, user agent and id.
 */
export function auditFromRequest(context: RequestContext, details: AuditDetails): void {
  /*
   * Platform staff belong to no merchant, so `merchantOf` returns null and both
   * columns fall through to null — which the schema permits precisely for this
   * case. An admin action that concerns a specific merchant passes `businessId`
   * explicitly in `details`; one that does not (a currency being enabled, a staff
   * login) is genuinely platform-wide and recording it against some arbitrary
   * business would be a fabrication.
   */
  const merchant = context.actor ? merchantOf(context.actor) : null;
  const entry = {
    businessId: details.businessId ?? context.tenant?.businessId ?? merchant?.businessId ?? null,
    environment: context.tenant?.environment ?? merchant?.environment ?? null,
    actorType: details.actorType ?? actorTypeOf(context),
    actorId: details.actorId ?? actorIdOf(context),
    actorLabel: details.actorLabel ?? null,
    action: details.action,
    targetType: details.targetType ?? null,
    targetId: details.targetId ?? null,
    before: details.before,
    after: details.after,
    ip: context.request.ip,
    userAgent: header(context.request, "user-agent"),
    requestId: context.request.requestId,
  };
  context.deps.background.run(() => recordAudit(context.deps.db, entry));
}
