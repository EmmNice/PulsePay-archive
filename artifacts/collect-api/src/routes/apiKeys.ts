/**
 * API key management, for the developer dashboard.
 *
 * These routes are reachable ONLY by a signed-in user, never by an API key — managing
 * keys is `api_keys:write`, which is deliberately absent from the set an API key can hold
 * (Phase 3). So a leaked secret key cannot mint itself more keys: the authorize stage
 * refuses `api_keys:*` for an API-key actor automatically, and this file relies on that
 * rather than re-checking it.
 *
 * The secret is shown ONCE, at creation, exactly as `issueApiKey` returns it. It is stored
 * hashed and is never retrievable — a lost key is rotated, not recovered.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { API_KEY_SCOPES, type ApiKeyScope } from "../rbac/permissions.js";
import { issueApiKey, revokeApiKey } from "../auth/apiKeys.js";
import * as schema from "../db/schema/index.js";
import { errors } from "../http/errors.js";
import { type RequestContext, created, ok, requireActor } from "../http/pipeline.js";
import { auditFromRequest } from "../audit/context.js";
import type { RouteDefinition } from "../http/router.js";

const scopeSchema = z.enum([API_KEY_SCOPES[0], ...API_KEY_SCOPES.slice(1)]);

export const createApiKeySchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    // A key's scopes must be a subset of the API-key-permissible set. zod rejects anything
    // outside it, so a dashboard bug cannot request a scope a key may never hold.
    scopes: z.array(scopeSchema).min(1).max(API_KEY_SCOPES.length),
    expiresInDays: z.number().int().min(1).max(3650).optional(),
  })
  .strict();

interface ApiKeyResource {
  readonly id: string;
  readonly label: string | null;
  readonly keyType: string;
  readonly scopes: readonly string[];
  readonly last4: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

function serialise(row: typeof schema.apiKeys.$inferSelect): ApiKeyResource {
  return {
    id: row.publicId,
    label: row.label,
    keyType: row.keyType,
    scopes: row.scopes,
    // Only the last four characters are ever exposed; the secret itself is unrecoverable.
    last4: row.last4,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

export const createApiKeyRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/api_keys",
  permission: "api_keys:write",
  idempotency: { scope: "api_keys.create" },
  async handler(context) {
    const { tenant, actor } = requireActor(context);
    const input = context.body as z.infer<typeof createApiKeySchema>;

    const issued = await issueApiKey(context.deps.db, {
      businessId: tenant.businessId,
      environment: tenant.environment,
      keyType: "secret",
      scopes: input.scopes as ApiKeyScope[],
      label: input.label,
      createdBy: actor.kind === "business_user" ? actor.businessUserId : undefined,
      expiresAt: input.expiresInDays
        ? new Date(context.deps.now().getTime() + input.expiresInDays * 86_400_000)
        : undefined,
      pepper: context.deps.apiKeyPepper,
    });

    const row = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.id, issued.apiKeyId))
        .limit(1);
      return rows[0]!;
    });

    // The secret is never audited — `after` carries only the non-sensitive descriptor,
    // and `recordAudit` would redact it regardless.
    auditFromRequest(context, {
      action: "api_key.created",
      targetType: "api_key",
      targetId: row.publicId,
      after: { label: row.label, scopes: row.scopes, keyType: row.keyType, last4: row.last4 },
    });

    /*
     * The secret is in the body EXACTLY here. The frontend must surface it as "copy this
     * now, you will not see it again" — the same contract as a webhook signing secret.
     */
    return created({ apiKey: serialise(row), secret: issued.secret });
  },
};

export const listApiKeysRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/api_keys",
  permission: "api_keys:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const keys = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.apiKeys)
        .orderBy(desc(schema.apiKeys.id))
        .limit(100);
      return rows.map(serialise);
    });
    return ok({ apiKeys: keys });
  },
};

export const revokeApiKeyRoute: RouteDefinition<RequestContext> = {
  method: "DELETE",
  path: "/v1/api_keys/:keyId",
  permission: "api_keys:write",
  async handler(context) {
    const { tenant, actor } = requireActor(context);

    // Resolve the public id to the internal id within the tenant scope, so one merchant
    // cannot revoke another's key even by guessing an internal id.
    const found = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select({ id: schema.apiKeys.id })
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.publicId, context.params.keyId!))
        .limit(1);
      return rows[0] ?? null;
    });
    if (!found) throw errors.notFound("API key");

    await revokeApiKey(context.deps.db, {
      businessId: tenant.businessId,
      environment: tenant.environment,
      apiKeyId: found.id,
      revokedBy: actor.kind === "business_user" ? String(actor.businessUserId) : "system",
      reason: "Revoked from the developer dashboard.",
    });

    auditFromRequest(context, {
      action: "api_key.revoked",
      targetType: "api_key",
      targetId: context.params.keyId!,
    });

    return { status: 204, headers: {}, body: undefined };
  },
};

export const listDiscrepanciesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/discrepancies",
  // A discrepancy is a money-handling concern; the finance view sees it.
  permission: "settlements:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const rawLimit = context.request.query.get("limit");
    const limit = rawLimit ? Math.min(Math.max(Number(rawLimit), 1), 100) : 50;
    const state = context.request.query.get("state");

    const discrepancies = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.paymentDiscrepancies)
        .where(
          state
            ? and(
                eq(
                  schema.paymentDiscrepancies.state,
                  state as (typeof schema.unattributedStateEnum.enumValues)[number],
                ),
              )
            : undefined,
        )
        .orderBy(desc(schema.paymentDiscrepancies.id))
        .limit(limit);
      return rows.map((row) => ({
        id: row.publicId,
        kind: row.kind,
        state: row.state,
        detail: row.detail,
        expectedAmount: row.expectedAmountMinor,
        actualAmount: row.actualAmountMinor,
        currency: row.currency,
        createdAt: row.createdAt.toISOString(),
      }));
    });

    return ok({ discrepancies, hasMore: discrepancies.length === limit });
  },
};
