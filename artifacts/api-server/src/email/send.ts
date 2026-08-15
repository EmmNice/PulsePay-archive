/**
 * The one way PulsePay sends email.
 *
 * `sendEmail` keeps the exact signature and the exact never-throw contract it had
 * when it posted to api.resend.com inline, because roughly thirty call sites depend
 * on both — most call it as `void sendEmail(...)` or with `.catch(() => {})`, and
 * several are inside database transactions that must not roll back because a mail
 * host was slow.
 *
 * What changed is only who carries the message.
 */

import { activeEmailProvider, activeEmailProviderProblem } from "./registry.js";
import type { OutboundEmail, SendResult } from "./types.js";

/**
 * Whether email can actually be delivered right now.
 *
 * A getter, not a constant. The old `export const emailConfigured = !!RESEND_API_KEY`
 * was evaluated once at module load, so it could never observe a configuration
 * change and could not be tested without reimporting the module.
 */
export function emailDeliverable(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.enabled;
}

/** Whether inbound email is safe to accept: configured provider AND signing secret. */
export function inboundEmailEnabled(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.inboundEnabled && provider.capabilities.inboundEmail;
}

/** Name of the active provider, or null if misconfigured. Diagnostics only. */
export function activeEmailProviderName(): string | null {
  return activeEmailProvider()?.name ?? null;
}

/**
 * Send one email. Never throws.
 *
 * Returns a `SendResult` so callers that care — the support layer, which stores the
 * provider message id for reply threading — can use it. Callers that do not care
 * ignore it exactly as before.
 */
export async function sendEmail(message: OutboundEmail): Promise<SendResult> {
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
    // Send the message without the files rather than not at all, and say so. A
    // silently attachment-less statement email is the bug this guards against.
    console.warn(
      `[email] provider "${provider.name}" does not support attachments — sending "${message.subject}" without ${message.attachments.length} file(s).`,
    );
    message = { ...message, attachments: undefined };
  }

  if (message.headers && !provider.capabilities.threadingHeaders) {
    message = { ...message, headers: undefined };
  }

  try {
    return await provider.send(message);
  } catch (err: any) {
    // An adapter is contractually forbidden from throwing, but the contract is not
    // enforceable at runtime and a thrown mailer must never surface as a failed
    // transfer.
    const safe = err?.message ? String(err.message).slice(0, 300) : "unknown error";
    console.error(`[email] provider "${provider.name}" threw — ${safe}`);
    return { ok: false, providerMessageId: null, provider: provider.name, error: safe };
  }
}

/** Fire-and-forget email — does not block the caller. */
export function sendEmailAsync(to: string, subject: string, html: string): void {
  setImmediate(() => {
    sendEmail({ to, subject, html }).catch((err: any) => {
      console.error(`[email] async send failed to ${to}: ${err?.message || err}`);
    });
  });
}
