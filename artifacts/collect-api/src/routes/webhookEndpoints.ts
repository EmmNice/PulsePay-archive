/**
 * Webhook endpoint management.
 *
 * A merchant registers where they want to receive events, and gets a signing secret they
 * use to verify what we send. The secret is the sensitive part, and it is treated the way
 * an API key is: shown ONCE at creation, stored encrypted, never returned again, and
 * rotatable.
 */
import { desc, eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import * as schema from "../db/schema/index.js";
import { newPublicId } from "../db/ids.js";
import { encryptSecret } from "../crypto/secrets.js";
import { WEBHOOK_EVENT_TYPES, WILDCARD_EVENT } from "../webhooks/events.js";
import { newSigningSecret } from "../webhooks/signing.js";
import { assertSafeWebhookUrl } from "../webhooks/transport.js";
import { ConfigError } from "../config/env.js";
import { errors } from "../http/errors.js";
import { type RequestContext, created, ok, requireActor } from "../http/pipeline.js";
import { auditFromRequest } from "../audit/context.js";
import type { RouteDefinition } from "../http/router.js";

const eventTypeSchema = z.enum([WEBHOOK_EVENT_TYPES[0], ...WEBHOOK_EVENT_TYPES.slice(1)]);

export const createEndpointSchema = z
  .object({
    url: z.string().trim().url().max(2048),
    // A subscription to specific events, or the wildcard. Defaults to the wildcard so a
    // merchant who just wants "everything" need not enumerate — and enumerating is how a
    // merchant accidentally forgets to subscribe to the one event they cared about.
    events: z
      .array(z.union([eventTypeSchema, z.literal(WILDCARD_EVENT)]))
      .min(1)
      .max(50)
      .optional(),
    description: z.string().trim().max(500).optional(),
  })
  .strict();

interface EndpointResource {
  readonly id: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly description: string | null;
  readonly isActive: boolean;
  readonly secretLast4: string;
  readonly disabledReason: string | null;
  readonly createdAt: string;
}

function serialise(row: typeof schema.webhookEndpoints.$inferSelect): EndpointResource {
  return {
    id: row.publicId,
    url: row.url,
    events: row.enabledEvents,
    description: row.description,
    isActive: row.isActive,
    // The last four characters of the secret, so a merchant can tell which secret an
    // endpoint holds without the secret being retrievable.
    secretLast4: row.secretLast4,
    disabledReason: row.disabledReason,
    createdAt: row.createdAt.toISOString(),
  };
}

function requireEncryptionKey(context: RequestContext): Buffer {
  if (!context.deps.encryptionKey) {
    throw errors.notImplemented(
      "Webhook endpoints require COLLECT_ENCRYPTION_KEY, which is not configured.",
    );
  }
  return context.deps.encryptionKey;
}

export const createEndpointRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/webhook_endpoints",
  permission: "webhooks:write",
  idempotency: { scope: "webhook_endpoints.create" },
  async handler(context) {
    const { tenant, actor } = requireActor(context);
    const input = context.body as z.infer<typeof createEndpointSchema>;
    const key = requireEncryptionKey(context);

    // SSRF check at registration: refuse a URL pointing at an internal or reserved
    // address before it is ever stored, with a message the merchant can act on.
    try {
      assertSafeWebhookUrl(input.url, context.deps.appEnvironment === "development");
    } catch (error) {
      throw error instanceof ConfigError ? errors.validation(error.message) : error;
    }

    const secret = newSigningSecret(randomBytes(24).toString("hex"));
    const events = input.events ?? [WILDCARD_EVENT];
    const createdBy = actor.kind === "business_user" ? actor.businessUserId : null;

    const endpoint = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const inserted = await tx
        .insert(schema.webhookEndpoints)
        .values({
          publicId: newPublicId("webhookEndpoint"),
          businessId: tenant.businessId,
          environment: tenant.environment,
          url: input.url,
          signingSecretEnc: encryptSecret(secret, "webhook_signing_secret", key),
          secretLast4: secret.slice(-4),
          enabledEvents: events,
          description: input.description ?? null,
          isActive: true,
          createdBy,
        })
        .returning();
      return inserted[0]!;
    });

    auditFromRequest(context, {
      action: "webhook.endpoint_created",
      targetType: "webhook_endpoint",
      targetId: endpoint.publicId,
      after: { url: endpoint.url, events: endpoint.enabledEvents },
    });

    /*
     * The secret is in the response body EXACTLY here and nowhere else. A merchant copies
     * it now to verify signatures; if they lose it they rotate rather than retrieve, the
     * same contract as an API key.
     */
    return created({ webhookEndpoint: serialise(endpoint), signingSecret: secret });
  },
};

export const listEndpointsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/webhook_endpoints",
  permission: "webhooks:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const endpoints = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.webhookEndpoints)
        .orderBy(desc(schema.webhookEndpoints.id))
        .limit(100);
      return rows.map(serialise);
    });
    return ok({ webhookEndpoints: endpoints });
  },
};

export const rotateEndpointSecretRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/webhook_endpoints/:endpointId/rotate_secret",
  permission: "webhooks:write",
  idempotency: { scope: "webhook_endpoints.rotate_secret" },
  async handler(context) {
    const { tenant } = requireActor(context);
    const key = requireEncryptionKey(context);
    const secret = newSigningSecret(randomBytes(24).toString("hex"));

    const rotated = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .update(schema.webhookEndpoints)
        .set({
          signingSecretEnc: encryptSecret(secret, "webhook_signing_secret", key),
          secretLast4: secret.slice(-4),
          updatedAt: context.deps.now(),
        })
        .where(eq(schema.webhookEndpoints.publicId, context.params.endpointId!))
        .returning();
      return rows[0] ?? null;
    });

    if (!rotated) throw errors.notFound("Webhook endpoint");

    auditFromRequest(context, {
      action: "webhook.endpoint_updated",
      targetType: "webhook_endpoint",
      targetId: rotated.publicId,
      after: { rotated: "signing_secret", secretLast4: rotated.secretLast4 },
    });

    return ok({ webhookEndpoint: serialise(rotated), signingSecret: secret });
  },
};

export const deleteEndpointRoute: RouteDefinition<RequestContext> = {
  method: "DELETE",
  path: "/v1/webhook_endpoints/:endpointId",
  permission: "webhooks:write",
  async handler(context) {
    const { tenant } = requireActor(context);
    /*
     * Deactivated, not deleted. The delivery history for past events references this
     * endpoint, and a hard delete would either cascade that history away or fail on the
     * foreign key. Deactivating stops future fan-out — `emitWebhookEvent` only considers
     * active endpoints — while preserving the record of what was sent.
     */
    const deactivated = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .update(schema.webhookEndpoints)
        .set({
          isActive: false,
          disabledAt: context.deps.now(),
          disabledReason: "Deleted by the merchant.",
          updatedAt: context.deps.now(),
        })
        .where(eq(schema.webhookEndpoints.publicId, context.params.endpointId!))
        .returning({ publicId: schema.webhookEndpoints.publicId });
      return rows[0] ?? null;
    });

    if (!deactivated) throw errors.notFound("Webhook endpoint");

    auditFromRequest(context, {
      action: "webhook.endpoint_deleted",
      targetType: "webhook_endpoint",
      targetId: deactivated.publicId,
    });

    return { status: 204, headers: {}, body: undefined };
  },
};
