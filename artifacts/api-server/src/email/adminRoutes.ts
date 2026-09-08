/**
 * The Email module's HTTP surface.
 * ─────────────────────────────────────────────────────────────────────────────
 * Its own module rather than another few hundred lines in `routes/routes.ts`, which is already past
 * 22,000. The gates are PASSED IN rather than constructed here: `routes.ts` owns the admin session
 * check, the IP/User-Agent binding, the refusal logging and the uniform 404, and re-deriving any of
 * those here would be a second implementation of an authorization control — the exact shape of bug
 * the consolidation in `requireAdminRole` exists to prevent.
 *
 * ## Authorization: every route names its permission, and sending is not a read
 *
 *   GET  campaigns / audiences        email.campaigns.read
 *   POST campaigns (preview / test / send)  email.campaigns.send
 *   GET  subscribers / suppressions   email.campaigns.read
 *   POST suppress / unsuppress        email.subscribers.manage
 *   GET  inbound log                  email.inbound.read
 *
 * `email.campaigns.send` is held by no role except super_admin. Reading the inbound log is a support
 * capability. The two are separated because bundling them would mean every support agent who needs to
 * see an unmatched customer email could also mail the entire user base.
 *
 * The UI gate is presentation only. Every route below enforces its own permission, so hiding a nav
 * item changes nothing about what the API will accept.
 */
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
  /** The base admin gate: authenticated, admin session, IP-bound. */
  isAdmin: RequestHandler[];
  /** Builds a permission gate. Supplied by routes.ts so the one implementation is reused. */
  requirePermission: (permission: string) => RequestHandler;
  /**
   * Resolves the acting admin.
   *
   * Async because the email is read from storage rather than from the session, matching the existing
   * broadcast route. The address is denormalised onto the campaign row so the archive still names its
   * author after the admin account is removed — which means it has to be the real current address, not
   * whatever a session happened to be minted with.
   */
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

  // ── Reference data ─────────────────────────────────────────────────────────

  /**
   * The category catalogue, with the consent implication for each.
   *
   * Served rather than duplicated in the client so the composer's inline warning cannot drift from
   * what the sender actually does. A UI that says "this ignores opt-outs" about a category the server
   * treats as optional is worse than no warning, because an operator acted on it.
   */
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
      /*
       * Served rather than hard-coded in the client, so the chips the composer offers cannot drift from
       * the tags the renderer actually resolves. A chip for a tag that does not resolve would insert
       * literal `{{nickname}}` into a customer's email.
       */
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

  /**
   * Which provider is active and whether it can actually do the job.
   *
   * Reported to the admin UI so a campaign is not composed against a mailer that cannot send. It names
   * the SPECIFIC gap — no credentials, no configuration set, no SNS topic — because "email is not
   * configured" sends an operator looking through every variable rather than the one that is missing.
   */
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
      /*
       * Named explicitly because without it there is no suppression list at all: SES delivers mail
       * happily while never telling us about a bounce, so the same dead addresses are mailed forever
       * and the sending reputation degrades invisibly.
       */
      sesEventsConfigured: emailConfig.ses.eventsConfigured,
      sesConfigurationSet: emailConfig.ses.configurationSet ?? null,
    });
  });

  // ── Audiences ──────────────────────────────────────────────────────────────

  /**
   * For one category: who receives it, and why everybody else does not.
   *
   * Calls `resolveEmailAudience`, the SAME function the sender uses — never a second query computing
   * the same idea. `breakdownSumsToMatched` is returned so the client can display the reconciliation
   * rather than asking the operator to trust it; if a future exclusion is added without a bucket, this
   * goes false and the screen says so instead of quietly under-reporting.
   */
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

  /** Every category's headline numbers, for the Audiences index. */
  app.get("/api/admin/email/audiences", ...canRead, async (_req, res) => {
    try {
      /*
       * Sequential, not `Promise.all`. Ten categories each running a full-table aggregate in parallel
       * is ten concurrent scans of `users` on an admin page load, which is a self-inflicted load spike
       * on the busiest table in the system. The page can wait.
       */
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

  // ── Campaigns ──────────────────────────────────────────────────────────────

  app.get("/api/admin/email/campaigns", ...canRead, async (req, res) => {
    try {
      const workspaceId = req.query.workspaceId ? String(req.query.workspaceId) : null;
      res.json(await listCampaigns({ workspaceId }));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * One campaign, with its per-recipient delivery record.
   *
   * `email.campaigns.read` rather than send: reading what happened is a different capability from
   * causing it to happen, and support needs the former to answer "did this customer get it?".
   */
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

  /**
   * A few of the people this audience would actually reach.
   *
   * A count is abstract; five real addresses is what catches "this is the wrong audience entirely"
   * before the send. Resolved by `sampleRecipients`, which reads the same predicates as the count and
   * the sender — so a sample can never name somebody the campaign would not reach.
   */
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

  /**
   * Preview: the rendered email and the live recipient count.
   *
   * Requires `email.campaigns.send`, not merely read. A preview resolves a real audience and renders
   * real content — it is the composer, and somebody who cannot send has no reason to be driving it.
   */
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

  /**
   * Send a test to one address.
   *
   * ## It goes through the identical pipeline
   *
   * `queueEmail` with the real rendered HTML, onto the real outbox, drained by the real worker,
   * delivered by the real provider adapter. A test path that called the provider directly — or worse,
   * rendered a preview and reported success — would prove nothing about the thing being tested: the
   * failures worth catching are a broken template, an unverified sending domain, a wrong From, a
   * mail client mangling the layout. Every one of those lives in the parts a shortcut would skip.
   *
   * The ONE difference is `campaignSendId`: a test has no campaign, so there is no `email_sends` row,
   * no consent re-check and no unsubscribe token. That is correct — a test is addressed to an operator
   * who asked for it, not to a customer whose consent is in question, and creating a campaign for it
   * would put a one-recipient row in the archive that nobody sent.
   */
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
        /*
         * Derived from the content and the recipient, not a clock — the same rule every other queue
         * caller follows. It means a double-clicked Test does not send two copies, and re-testing the
         * same draft to the same address within the retention window is a no-op rather than a second
         * email. Changing a word in the subject or body makes it a different test, which is the
         * behaviour an operator iterating on copy expects.
         */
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
        /*
         * Reported honestly as a duplicate rather than as a fresh send. Telling an operator "sent"
         * when nothing was queued would have them waiting for an email that is never coming, and
         * concluding the mailer is broken.
         */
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

  /**
   * Create and fan out a campaign.
   *
   * `idempotencyKey` is expected from the client, derived from the composed content. Without one a
   * double-clicked Send creates two campaigns and mails everybody twice; the server generates a random
   * key when it is absent so the route still works, but that gives the caller no protection and the
   * response says so.
   */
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
      /*
       * The recipient-ceiling refusal is a 400, not a 500: the audience is too large for one campaign
       * and the operator needs to read the message, which names the count. A 500 would present a
       * deliberate refusal as a fault.
       */
      if (/resolves to more than/.test(String(e?.message))) {
        res.status(400).json({ message: e.message });
        return;
      }
      internalError(res, e);
    }
  });

  // ── Subscribers ────────────────────────────────────────────────────────────

  /**
   * Consent and suppression, per category and in aggregate.
   *
   * Reports opt-outs and EXPLICIT opt-ins as separate numbers, and neither is "the subscriber count".
   * The number of subscribers is the user base minus the opt-outs — counting preference rows would
   * report a brand-new product as having zero subscribers when in fact it has all of them. That
   * distinction is the whole reason no row means subscribed, so the API must not undo it by reporting
   * a row count as a subscriber count.
   */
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

  /**
   * Per-person consent state — the "why is this customer not receiving our email?" screen.
   *
   * Requires a search term rather than listing everybody. Two reasons: the whole customer base is not
   * a useful page, and this response carries an address plus a consent history per person, so it should
   * be reached deliberately rather than by opening a tab.
   */
  app.get("/api/admin/email/subscribers/search", ...canRead, async (req, res) => {
    try {
      const q = String(req.query.q ?? "").trim();
      if (q.length < 2) {
        /*
         * Answered as an empty result with a reason, not a 400. The screen calls this as the operator
         * types, and a validation error flashing on the first keystroke reads as a broken screen.
         */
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

  /** Suppress an address by hand. */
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

  /**
   * Remove a suppression.
   *
   * Privileged for a reason worth stating: un-suppressing an address that genuinely rejects mail
   * re-damages the sending reputation, which delays OTPs and debit alerts for every OTHER customer.
   * It is a deliberate decision, not a self-service reset.
   */
  app.delete("/api/admin/email/suppressions/:email", ...canManageSubscribers, async (req, res) => {
    try {
      const result = await unsuppressAddress(String(req.params.email ?? ""));
      res.json({ ok: true, ...result });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Inbound log ────────────────────────────────────────────────────────────

  /**
   * Every inbound email and what it was threaded onto.
   *
   * `email.inbound.read`, which support holds and which does NOT imply the ability to send. The
   * `unmatched` filter is the one that matters operationally: those are customers who wrote in and got
   * nothing, and before this table existed they were invisible.
   */
  app.get("/api/admin/email/inbound", ...canReadInbound, async (req, res) => {
    try {
      const filterRaw = String(req.query.filter ?? "all");
      /*
       * Whitelisted rather than passed through. `filter` selects a WHERE clause, so an unrecognised
       * value must resolve to the safe default instead of reaching the query layer.
       */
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

/**
 * A short, stable hash for a dedupe key.
 *
 * FNV-1a rather than a crypto hash: this is a cache key, not a credential, and the only property
 * required is that the same draft produces the same key. Using SHA-256 here would imply the value is
 * security-relevant and invite someone to treat it as one.
 */
function hashForDedupe(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}
