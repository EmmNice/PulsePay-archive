import type { Express, RequestHandler } from "express";
import {
  ALL_EMAIL_CATEGORIES,
  EMAIL_CATEGORY_CONSENT_NOTE,
  EMAIL_CATEGORY_DESCRIPTIONS,
  EMAIL_CATEGORY_LABELS,
  OPTIONAL_EMAIL_CATEGORIES,
  REQUIRED_EMAIL_CATEGORIES,
  isEmailCategory,
  type EmailCategory,
} from "./categories.js";
import { excludedTotal, resolveEmailAudience, sampleRecipients } from "./audience.js";
import {
  campaignDetail,
  createCampaign,
  listCampaigns,
  previewCampaign,
  renderCampaign,
  validateCampaign,
  CAMPAIGN_CATEGORY,
  CAMPAIGN_PREHEADER_MAX,
} from "./campaigns.js";
import { MERGE_TAGS, MERGE_TAG_FALLBACKS, PREVIEW_MERGE_VALUES } from "./mergeTags.js";
import { listSuppressions, suppressAddress, suppressionCountsByReason, unsuppressAddress } from "./suppression.js";
import {
  explicitOptInCountsByCategory,
  optOutCountsByCategory,
  searchSubscribers,
} from "./preferences.js";
import { inboundEmailCounts, listInboundEmails } from "./inboundLog.js";
import { queueEmail } from "./outbox.js";
import { activeEmailProvider, activeEmailProviderProblem } from "./registry.js";
import { emailConfig } from "./config.js";

export interface EmailAdminGates {
  isAdmin: RequestHandler[];
  requirePermission: (permission: string) => RequestHandler;
  actor: (req: any) => Promise<{ id: string; email: string | null }>;
}

function internalError(res: any, err: any): void {
  console.error("[email:admin]", err?.message ?? err);
  res.status(500).json({ message: "Something went wrong." });
}

export function registerEmailAdminRoutes(app: Express, gates: EmailAdminGates): void {
  const { isAdmin, requirePermission, actor } = gates;

  const canRead = [...isAdmin, requirePermission("email.campaigns.read")];
  const canSend = [...isAdmin, requirePermission("email.campaigns.send")];
  const canManageSubscribers = [...isAdmin, requirePermission("email.subscribers.manage")];
  const canReadInbound = [...isAdmin, requirePermission("email.inbound.read")];

  app.get("/api/admin/email/categories", ...canRead, (_req, res) => {
    res.json({
      optional: OPTIONAL_EMAIL_CATEGORIES,
      required: REQUIRED_EMAIL_CATEGORIES,
      categories: ALL_EMAIL_CATEGORIES.map((c) => ({
        category: c,
        label: EMAIL_CATEGORY_LABELS[c],
        description: EMAIL_CATEGORY_DESCRIPTIONS[c],
        consentNote: EMAIL_CATEGORY_CONSENT_NOTE[c],
        optional: (OPTIONAL_EMAIL_CATEGORIES as readonly string[]).includes(c),
      })),
      mergeTags: MERGE_TAGS.map((tag) => ({
        tag: `{{${tag}}}`,
        fallback: MERGE_TAG_FALLBACKS[tag] || null,
        sample: (PREVIEW_MERGE_VALUES as any)[
          tag === "first_name" ? "firstName" : tag === "last_name" ? "lastName" : "email"
        ],
      })),
      limits: { preheaderMax: CAMPAIGN_PREHEADER_MAX },
    });
  });

  app.get("/api/admin/email/provider", ...canRead, (_req, res) => {
    const active = activeEmailProvider();
    res.json({
      configured: !!active,
      problem: activeEmailProviderProblem(),
      provider: active
        ? {
            name: active.name,
            canSend: active.enabled,
            canReceiveMail: active.inboundEnabled && active.capabilities.inboundEmail,
            reportsDeliveryEvents: active.capabilities.deliveryEvents,
          }
        : null,
      sesEventsConfigured: emailConfig.ses.eventsConfigured,
      sesConfigurationSet: emailConfig.ses.configurationSet ?? null,
    });
  });

  app.get("/api/admin/email/audiences/:category", ...canRead, async (req, res) => {
    try {
      const category = String(req.params.category ?? "");
      if (!isEmailCategory(category)) {
        res.status(400).json({ message: `Unknown email category: ${category}` });
        return;
      }
      const audience = await resolveEmailAudience(category as EmailCategory);
      const excluded = excludedTotal(audience.breakdown);
      res.json({
        ...audience,
        excluded,
        breakdownSumsToMatched: audience.recipientCount + excluded === audience.matched,
        label: EMAIL_CATEGORY_LABELS[category as EmailCategory],
        consentNote: EMAIL_CATEGORY_CONSENT_NOTE[category as EmailCategory],
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/audiences", ...canRead, async (_req, res) => {
    try {
      const rows = [];
      for (const category of ALL_EMAIL_CATEGORIES) {
        const audience = await resolveEmailAudience(category);
        rows.push({
          category,
          label: EMAIL_CATEGORY_LABELS[category],
          optional: (OPTIONAL_EMAIL_CATEGORIES as readonly string[]).includes(category),
          recipientCount: audience.recipientCount,
          matched: audience.matched,
          breakdown: audience.breakdown,
          description: EMAIL_CATEGORY_DESCRIPTIONS[category],
        });
      }
      res.json(rows);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/campaigns", ...canRead, async (req, res) => {
    try {
      const workspaceId = req.query.workspaceId ? String(req.query.workspaceId) : null;
      res.json(await listCampaigns({ workspaceId }));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/campaigns/:id", ...canRead, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ message: "A numeric campaign id is required." });
        return;
      }
      const detail = await campaignDetail(id, { limit: Number(req.query.limit ?? 200) });
      if (!detail) {
        res.status(404).json({ message: "Campaign not found." });
        return;
      }
      res.json(detail);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/audiences/:category/sample", ...canRead, async (req, res) => {
    try {
      const category = String(req.params.category ?? "");
      if (!isEmailCategory(category)) {
        res.status(400).json({ message: `Unknown email category: ${category}` });
        return;
      }
      res.json({ recipients: await sampleRecipients(category as EmailCategory, 5) });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email/campaigns/preview", ...canSend, async (req, res) => {
    try {
      const draft = {
        category: String(req.body?.category ?? ""),
        subject: String(req.body?.subject ?? ""),
        preheader: req.body?.preheader ? String(req.body.preheader) : null,
        body: String(req.body?.body ?? ""),
        workspaceId: req.body?.workspaceId ?? null,
        scope: req.body?.scope === "tenant" ? ("tenant" as const) : ("platform" as const),
      };
      const invalid = validateCampaign(draft);
      if (invalid) {
        res.status(400).json({ message: invalid });
        return;
      }
      res.json(await previewCampaign(draft));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email/campaigns/test", ...canSend, async (req, res) => {
    try {
      const to = String(req.body?.to ?? "").trim();
      const draft = {
        category: String(req.body?.category ?? ""),
        subject: String(req.body?.subject ?? ""),
        body: String(req.body?.body ?? ""),
      };
      if (!to || !to.includes("@")) {
        res.status(400).json({ message: "A test needs a valid recipient address." });
        return;
      }
      const invalid = validateCampaign(draft);
      if (invalid) {
        res.status(400).json({ message: invalid });
        return;
      }

      const outcome = await queueEmail({
        dedupeKey: `email_test:${to}:${hashForDedupe(draft.subject + "\u0000" + draft.body)}`,
        to,
        subject: `[TEST] ${draft.subject}`,
        html: renderCampaign(draft),
        category: CAMPAIGN_CATEGORY,
      });

      if (outcome.queued) {
        res.json({ ok: true, queued: true, message: `Test queued to ${to}.` });
        return;
      }
      if (outcome.duplicate) {
        res.json({
          ok: true,
          queued: false,
          duplicate: true,
          message: `An identical test to ${to} is already queued. Change the subject or body to send another.`,
        });
        return;
      }
      res.status(500).json({ message: outcome.error ?? "Could not queue the test." });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email/campaigns", ...canSend, async (req, res) => {
    try {
      const draft = {
        category: String(req.body?.category ?? ""),
        subject: String(req.body?.subject ?? ""),
        preheader: req.body?.preheader ? String(req.body.preheader) : null,
        body: String(req.body?.body ?? ""),
        workspaceId: req.body?.workspaceId ?? null,
        scope: req.body?.scope === "tenant" ? ("tenant" as const) : ("platform" as const),
        idempotencyKey: req.body?.idempotencyKey ? String(req.body.idempotencyKey) : undefined,
      };
      const invalid = validateCampaign(draft);
      if (invalid) {
        res.status(400).json({ message: invalid });
        return;
      }
      const result = await createCampaign(draft, await actor(req));
      res.status(result.deduplicated ? 200 : 201).json({
        ...result,
        idempotencyProtected: !!draft.idempotencyKey,
      });
    } catch (e: any) {
      if (/resolves to more than/.test(String(e?.message))) {
        res.status(400).json({ message: e.message });
        return;
      }
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/subscribers", ...canRead, async (_req, res) => {
    try {
      const [optOuts, optIns, suppressionCounts] = await Promise.all([
        optOutCountsByCategory(),
        explicitOptInCountsByCategory(),
        suppressionCountsByReason(),
      ]);
      res.json({
        optOutsByCategory: optOuts,
        explicitOptInsByCategory: optIns,
        suppressionsByReason: suppressionCounts,
        suppressionTotal: Object.values(suppressionCounts).reduce((a, b) => a + b, 0),
        note: "No preference row means subscribed. These counts are decisions customers made, not the subscriber base.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/subscribers/search", ...canRead, async (req, res) => {
    try {
      const q = String(req.query.q ?? "").trim();
      if (q.length < 2) {
        res.json({ rows: [], query: q, hint: "Type at least two characters to search." });
        return;
      }
      const rows = await searchSubscribers(q, Number(req.query.limit ?? 50));
      res.json({ rows, query: q, hint: null });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/suppressions", ...canRead, async (req, res) => {
    try {
      const limit = Number(req.query.limit ?? 200);
      const offset = Number(req.query.offset ?? 0);
      res.json(await listSuppressions(limit, offset));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email/suppressions", ...canManageSubscribers, async (req, res) => {
    try {
      const email = String(req.body?.email ?? "");
      if (!email.includes("@")) {
        res.status(400).json({ message: "A valid address is required." });
        return;
      }
      const result = await suppressAddress(email, "manual", String(req.body?.detail ?? "") || null);
      res.json({ ok: true, ...result });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.delete("/api/admin/email/suppressions/:email", ...canManageSubscribers, async (req, res) => {
    try {
      const result = await unsuppressAddress(String(req.params.email ?? ""));
      res.json({ ok: true, ...result });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email/inbound", ...canReadInbound, async (req, res) => {
    try {
      const filterRaw = String(req.query.filter ?? "all");
      const filter: "all" | "unmatched" | "errors" =
        filterRaw === "unmatched" ? "unmatched" : filterRaw === "errors" ? "errors" : "all";
      const [rows, counts] = await Promise.all([
        listInboundEmails({
          filter,
          limit: Number(req.query.limit ?? 100),
          offset: Number(req.query.offset ?? 0),
        }),
        inboundEmailCounts(),
      ]);
      res.json({ rows, counts, filter });
    } catch (e: any) {
      internalError(res, e);
    }
  });
}

function hashForDedupe(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}
