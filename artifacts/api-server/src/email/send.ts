import { activeEmailProvider, activeEmailProviderProblem } from "./registry.js";
import { recordProviderFailure } from "../providerDiag.js";
import { emailConfig } from "./config.js";
import { resolveDeliveryFromConfig, sandboxSubject } from "./delivery.js";
import { htmlToPlainText } from "./plainText.js";
import type { OutboundEmail, SendResult } from "./types.js";

export function emailDeliverable(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.enabled;
}

export function emailAttachmentsSupported(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.enabled && provider.capabilities.outboundAttachments;
}

export function inboundEmailEnabled(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.inboundEnabled && provider.capabilities.inboundEmail;
}

export function activeEmailProviderName(): string | null {
  return activeEmailProvider()?.name ?? null;
}

export async function sendEmail(message: OutboundEmail): Promise<SendResult> {
  if (message.from === undefined) {
    message = { ...message, from: emailConfig.transactionalFrom };
  }

  if (message.text === undefined) {
    try {
      const derived = htmlToPlainText(message.html);
      if (derived) message = { ...message, text: derived };
    } catch (err) {
      console.warn(
        `[email] could not derive a plain-text part for "${message.subject}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const provider = activeEmailProvider();
  if (!provider) {
    const problem = activeEmailProviderProblem();
    console.error(`[email] not sending "${message.subject}" — ${problem}`);
    return {
      ok: false,
      providerMessageId: null,
      provider: "none",
      skipped: "unsupported_provider",
      error: problem ?? "no email provider configured",
    };
  }

  if (message.attachments?.length && !provider.capabilities.outboundAttachments) {
    console.warn(
      `[email] provider "${provider.name}" does not support attachments — sending "${message.subject}" without ${message.attachments.length} file(s).`,
    );
    message = { ...message, attachments: undefined };
  }

  if (message.headers && !provider.capabilities.threadingHeaders) {
    message = { ...message, headers: undefined };
  }

  const delivery = resolveDeliveryFromConfig(message.to);
  if (delivery.action === "block") {
    console.warn(`[email] blocked "${message.subject}" to ${message.to} — ${delivery.reason}`);
    return {
      ok: false,
      providerMessageId: null,
      provider: provider.name,
      skipped: message.to?.trim() ? "sandbox_blocked" : "no_recipient",
      error: delivery.reason,
    };
  }
  if (delivery.action === "redirect") {
    console.log(
      `[email] sandbox redirect: "${message.subject}" for ${delivery.originalTo} → ${delivery.to}`,
    );
    message = {
      ...message,
      to: delivery.to,
      subject: sandboxSubject(message.subject, delivery.originalTo),
    };
  }

  try {
    const result = await provider.send(message);
    if (!result.ok) {
      recordProviderFailure("email", `send:${message.subject}`.slice(0, 80), {
        message: result.error ?? result.skipped ?? "provider reported failure",
        code: result.skipped,
      });
    }
    return result;
  } catch (err: any) {
    const safe = err?.message ? String(err.message).slice(0, 300) : "unknown error";
    console.error(`[email] provider "${provider.name}" threw — ${safe}`);
    return { ok: false, providerMessageId: null, provider: provider.name, error: safe };
  }
}

export function sendEmailAsync(to: string, subject: string, html: string): void {
  setImmediate(() => {
    sendEmail({ to, subject, html }).catch((err: any) => {
      console.error(`[email] async send failed to ${to}: ${err?.message || err}`);
    });
  });
}
