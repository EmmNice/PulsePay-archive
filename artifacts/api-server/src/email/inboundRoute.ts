/**
 * The inbound-email webhook. One route, any provider.
 * ─────────────────────────────────────────────────────────────────────────────
 *   POST /api/webhooks/email/:provider
 *
 * The `:provider` slug must match the CONFIGURED provider. It is in the path so
 * that during a switch both endpoints can be registered at the provider end and
 * the one that is no longer active is refused rather than quietly accepted — an
 * old provider still holding a valid signing secret must not keep injecting mail
 * into the ticket system after cutover.
 *
 * Pipeline, in this order and for these reasons:
 *
 *   1. resolve provider   — unknown/misconfigured → 503, nothing is trusted yet
 *   2. verify signature   — BEFORE parsing, so unauthenticated bodies are never
 *                           interpreted, and fails CLOSED when unconfigured
 *   3. dedupe             — the provider's event id, unique-indexed at the message
 *   4. normalise          — adapter turns vendor payload into our shape
 *   5. process            — TicketService, i.e. the one existing ticket system
 *   6. ack 200            — always, once authenticated
 *
 * Step 6 matters: after a valid signature, a non-2xx makes the provider retry, and
 * retrying a message that failed for a deterministic reason just repeats the
 * failure on a schedule. Authentication failures DO return 401, because those must
 * not be retried and must be visible.
 */

import type { Express, Request, Response } from "express";

import { logSecurityEvent } from "../securityTelemetry.js";
import { processInboundEmail } from "../support/inboundEmail.js";
import { emailConfig } from "./config.js";
import { activeEmailProvider, activeEmailProviderProblem, getEmailProvider } from "./registry.js";
import type { InboundEmailContext } from "./types.js";

function lowerCaseHeaders(req: Request): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) out[k.toLowerCase()] = v as any;
  return out;
}

export function registerInboundEmailRoutes(app: Express): void {
  /**
   * Unauthenticated probe, mirroring the money webhooks' /ping.
   *
   * Reports only whether the endpoint is wired and whether a signing secret exists.
   * Never the secret, never the API key, and never the provider's credentials —
   * this is reachable by anyone.
   */
  app.get("/api/webhooks/email/:provider/ping", (req: Request, res: Response) => {
    const slug = String(req.params.provider ?? "").toLowerCase();
    const provider = getEmailProvider(slug);
    res.json({
      provider: slug,
      known: !!provider,
      active: emailConfig.providerName === slug,
      inboundConfigured: provider?.inboundEnabled ?? false,
      supportsInbound: provider?.capabilities.inboundEmail ?? false,
    });
  });

  app.post("/api/webhooks/email/:provider", async (req: Request, res: Response) => {
    const slug = String(req.params.provider ?? "").toLowerCase();

    const active = activeEmailProvider();
    if (!active) {
      const problem = activeEmailProviderProblem();
      console.error(`[InboundEmail] refusing webhook — ${problem}`);
      res.status(503).json({ message: "Email provider is not configured." });
      return;
    }

    /*
     * A webhook from a provider that is not the active one is refused, not merely
     * ignored, and the refusal is logged as a security event. The likely causes are
     * a stale endpoint left registered at a decommissioned provider or someone
     * probing — both are worth seeing.
     */
    if (slug !== active.name) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "medium",
        details: `Inbound email webhook for "${slug}" but the active provider is "${active.name}"`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      res.status(409).json({ message: "This email provider is not active." });
      return;
    }

    if (!active.capabilities.inboundEmail) {
      res.status(501).json({ message: "This email provider does not support inbound email." });
      return;
    }

    const ctx: InboundEmailContext = {
      headers: lowerCaseHeaders(req),
      body: (req.body ?? {}) as Record<string, any>,
      rawBody: (req as any).rawBody as Buffer | undefined,
      query: (req.query ?? {}) as Record<string, any>,
    };

    // ── Authenticate BEFORE parsing ──────────────────────────────────────────
    const verdict = active.verifyInbound(ctx);
    if (!verdict.valid) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "high",
        details: `Inbound email signature rejected (${active.name}): ${verdict.reason ?? "unknown"}`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      // Deliberately terse. Telling a caller which part of the signature failed
      // helps them iterate towards a forgery.
      res.status(401).json({ message: "Invalid signature." });
      return;
    }

    try {
      const mail = await active.parseInbound(ctx);
      if (!mail) {
        // A delivery/bounce/complaint event, not an inbound email. Acknowledge so
        // the provider stops, and do nothing.
        res.status(200).json(active.ack());
        return;
      }

      /*
       * ── Persist BEFORE threading ───────────────────────────────────────────
       *
       * The raw message is stored first, so a message that cannot be threaded — or that throws while
       * being threaded — is still a visible row in the inbound log rather than a silence. Before this,
       * an unmatched email was discarded and "I emailed you last week" was not an answerable question.
       *
       * Failure to persist does NOT stop the ticket work: `persistInboundEmail` logs and returns a null
       * id. Losing the audit copy is bad; losing the customer's actual message because the audit copy
       * failed would be worse.
       */
      const { persistInboundEmail, recordThreadingOutcome, threadedByFromVia } = await import(
        "./inboundLog.js"
      );
      const stored = await persistInboundEmail(mail);

      const outcome = await processInboundEmail(mail);

      if (stored.id !== null) {
        await recordThreadingOutcome(stored.id, {
          ticketId: outcome.ticketId,
          threadedBy: threadedByFromVia(outcome.via),
          /*
           * `ignored` carries a reason — no sender, a loop-guard, an error. Recorded as the processing
           * error so the log explains why a stored message never reached a case, instead of showing an
           * unmatched row with no cause.
           */
          error: outcome.action === "ignored" ? (outcome.reason ?? "ignored") : null,
        });
      }

      res.status(200).json({
        ...active.ack(),
        outcome: outcome.action,
        duplicate: outcome.duplicate,
        logged: stored.id !== null,
      });
    } catch (err: any) {
      /*
       * Acknowledge even on an unexpected failure. The signature was valid, so this
       * is our bug, and a retry storm on top of a bug makes it worse — the same
       * deterministic error simply recurs while flooding the log. The event is
       * logged loudly instead.
       */
      console.error(`[InboundEmail] handler error (${active.name}):`, err?.message);
      res.status(200).json({ ...active.ack(), error: "processing_failed" });
    }
  });

  /**
   * POST /api/webhooks/email/:provider/events — delivery, bounce and complaint notifications.
   *
   * ── WHY THIS IS A SECOND ROUTE AND NOT THE SAME ONE ──────────────────────────
   *
   * The two payloads are verified differently and mean different things. Resend signs both with Svix,
   * but SES delivery events arrive through SNS with an RSA signature over a canonical string — and SES
   * cannot deliver inbound MAIL here at all. Sharing one route would force `capabilities.inboundEmail`
   * to gate both, so switching to SES would either refuse the bounce notifications that are the only
   * source of suppressions, or claim an inbound path that silently drops every customer reply.
   *
   * Same pipeline discipline as the inbound route: verify before parsing, fail closed, 401 on a bad
   * signature so it is visible and not retried, 200 afterwards so our own bugs do not trigger a retry
   * storm.
   */
  app.post("/api/webhooks/email/:provider/events", async (req: Request, res: Response) => {
    const slug = String(req.params.provider ?? "").toLowerCase();

    const active = activeEmailProvider();
    if (!active) {
      res.status(503).json({ message: "Email provider is not configured." });
      return;
    }

    if (slug !== active.name) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "medium",
        details: `Email event webhook for "${slug}" but the active provider is "${active.name}"`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      res.status(409).json({ message: "This email provider is not active." });
      return;
    }

    if (!active.capabilities.deliveryEvents) {
      res.status(501).json({ message: "This email provider does not report delivery events." });
      return;
    }

    const ctx: InboundEmailContext = {
      headers: lowerCaseHeaders(req),
      body: (req.body ?? {}) as Record<string, any>,
      rawBody: (req as any).rawBody as Buffer | undefined,
      query: (req.query ?? {}) as Record<string, any>,
    };

    // Authenticate BEFORE parsing — an unverified body must never be interpreted.
    const verdict = await active.verifyEvents(ctx);
    if (!verdict.valid) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "high",
        details: `Email event signature rejected (${active.name}): ${verdict.reason ?? "unknown"}`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      /*
       * Terse, deliberately. A forged bounce would suppress a customer's address and stop their
       * security mail, so this endpoint is worth attacking — and naming the failing field helps an
       * attacker iterate towards a valid forgery.
       */
      res.status(401).json({ message: "Invalid signature." });
      return;
    }

    try {
      const events = await active.parseDeliveryEvents(ctx);
      if (events.length === 0) {
        res.status(200).json(active.ack());
        return;
      }
      const { handleDeliveryEvents } = await import("./deliveryEvents.js");
      const outcome = await handleDeliveryEvents(events);
      res.status(200).json({ ...active.ack(), ...outcome });
    } catch (err: any) {
      console.error(`[EmailEvents] handler error (${active.name}):`, err?.message);
      res.status(200).json({ ...active.ack(), error: "processing_failed" });
    }
  });
}
