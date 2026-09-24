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

    const verdict = active.verifyInbound(ctx);
    if (!verdict.valid) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "high",
        details: `Inbound email signature rejected (${active.name}): ${verdict.reason ?? "unknown"}`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
      res.status(401).json({ message: "Invalid signature." });
      return;
    }

    try {
      const mail = await active.parseInbound(ctx);
      if (!mail) {
        res.status(200).json(active.ack());
        return;
      }

      const { persistInboundEmail, recordThreadingOutcome, threadedByFromVia } = await import(
        "./inboundLog.js"
      );
      const stored = await persistInboundEmail(mail);

      const outcome = await processInboundEmail(mail);

      if (stored.id !== null) {
        await recordThreadingOutcome(stored.id, {
          ticketId: outcome.ticketId,
          threadedBy: threadedByFromVia(outcome.via),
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
      console.error(`[InboundEmail] handler error (${active.name}):`, err?.message);
      res.status(200).json({ ...active.ack(), error: "processing_failed" });
    }
  });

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

    const verdict = await active.verifyEvents(ctx);
    if (!verdict.valid) {
      logSecurityEvent("webhook_signature_fail", {
        severity: "high",
        details: `Email event signature rejected (${active.name}): ${verdict.reason ?? "unknown"}`,
        endpoint: req.originalUrl,
        ipAddress: req.ip ?? null,
      }).catch(() => {});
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
