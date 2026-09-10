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
import { recordProviderFailure } from "../providerDiag.js";
import { emailConfig } from "./config.js";
import { resolveDeliveryFromConfig, sandboxSubject } from "./delivery.js";
import { htmlToPlainText } from "./plainText.js";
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

/**
 * Whether the active provider can carry file attachments.
 *
 * `sendEmail` deliberately drops attachments and sends anyway when it cannot — the
 * right trade for the thirty alert call sites that must never fail a payment because
 * a logo would not attach. It is the wrong trade for a route whose entire
 * deliverable IS the attachment, so those routes ask first and refuse, rather than
 * emailing a customer "your statement is attached" with nothing attached.
 */
export function emailAttachmentsSupported(): boolean {
  const provider = activeEmailProvider();
  return !!provider && provider.enabled && provider.capabilities.outboundAttachments;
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
  /*
   * The transactional identity is the DEFAULT, and the support identity is the
   * opt-out. This direction is the whole point.
   *
   * The obvious alternative — leave `sendEmail` alone and add
   * `sendTransactionalEmail` for system events — requires every one of the ~30
   * existing call sites to be found and changed, and requires every future one to
   * remember. The failure mode of forgetting is invisible: the email sends, looks
   * right, and lands in the support team's mailbox as a reply nobody expects. There
   * is no test that can catch "the author of a new alert used the wrong function",
   * short of enumerating call sites forever.
   *
   * Inverted, forgetting is harmless. Ticket correspondence, the one category that
   * genuinely needs a replyable human sender, lives in a single module
   * (support/notify.ts) that says so explicitly by passing `from`.
   *
   * ── NO DEFAULT Reply-To. ────────────────────────────────────────────────────
   *
   * `replyTo` used to be defaulted to `emailConfig.transactionalReplyTo` here, which
   * put the support mailbox in the Reply-To of every automated message. A customer
   * looking at an account alert saw a Reply button that worked, so system
   * notifications came back as replies into a queue that expects tickets.
   *
   * `no-reply@` is now the whole identity: From is a mailbox nobody reads, and there
   * is no Reply-To steering the customer around it. The route to a human is the
   * "Email us" link and the Support link in the footer of every branded template,
   * which is a deliberate click rather than a reflex.
   *
   * The cost is real and accepted: a customer who hits Reply anyway is answering a
   * mailbox nobody reads. That is why the footer links exist in the shell rather
   * than per template, and why `no-reply@` should be configured to BOUNCE rather
   * than silently accept — a bounce tells the customer to look for another route,
   * silence does not.
   *
   * `support/notify.ts` still sets `replyTo` explicitly and must keep doing so:
   * ticket correspondence is a conversation, and inbound replies are threaded back
   * onto the case by `support/inboundEmail.ts`.
   */
  if (message.from === undefined) {
    message = { ...message, from: emailConfig.transactionalFrom };
  }

  /*
   * ── THE PLAIN-TEXT ALTERNATIVE, DERIVED HERE AND NOWHERE ELSE ───────────────
   *
   * `OutboundEmail.text` has existed as long as this port has and NO caller has ever set it — not
   * one of the 46 templates, not the broadcaster, not the campaign pipeline. What each provider then
   * did with a missing text part is the actual defect:
   *
   *   • Resend derives its own, so the customer got something.
   *   • SES builds a real `multipart/alternative` and fell back to `stripHtml(message.html)`, a
   *     deliberately crude tag-stripper with break points for `<style>`, `<br>`, `</p>`, `</div>`,
   *     `</tr>` and `</h1-6>` — and NO case for `</td>`. Every PulsePay receipt is a table of
   *     label/value cells, so the text part of a transfer receipt read
   *     "RecipientFATAI GANIURecipient bankGuaranty Trust Bank…". Its own docblock claimed "every
   *     caller that cares about the text part supplies one", which was true of no caller at all.
   *
   * Applied at this single choke point rather than in the templates, for two reasons. One renderer
   * covers every template and both bulk systems at once. More importantly, a hand-maintained text
   * body can DISAGREE with its HTML — and an email whose HTML says ₦1,050 while its text part says
   * ₦1,000 has told the customer two different amounts, with no way to say afterwards which one they
   * read. Deriving the text from the same HTML makes them one statement by construction.
   *
   * `text` is still honoured when a caller supplies it, so a template that one day needs bespoke
   * wording can have it.
   *
   * Guarded, and the guard is not ceremony: this runs on a path that must never throw, and it is
   * pure string work on provider- and customer-derived content. A malformed entity or a pathological
   * body must degrade to "no text part" — which is exactly where we were before — rather than turn a
   * password reset into an exception.
   */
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

  /*
   * The environment guard, applied here rather than in the adapter.
   *
   * In `send` because it is a property of the deployment, not of the courier: a
   * second provider added later must not be able to bypass it by forgetting to
   * implement it, and "which addresses may this box mail" is not something a vendor
   * adapter should have an opinion about.
   */
  const delivery = resolveDeliveryFromConfig(message.to);
  if (delivery.action === "block") {
    console.warn(`[email] blocked "${message.subject}" to ${message.to} — ${delivery.reason}`);
    return {
      ok: false,
      providerMessageId: null,
      provider: provider.name,
      // "no recipient" keeps its own reason so an empty `to` is still distinguishable
      // from the sandbox refusing a real one.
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
    /*
     * Record a failure where an operator can actually see it.
     *
     * Until now a failed send went to `console.error` and nowhere else, so on a
     * hosted deployment "customers stopped receiving OTPs" was undiagnosable
     * without shell access — the readiness report still said `email: configured`,
     * because a present API key is not a working one. This is the same reasoning
     * that put provider refusals behind /api/admin/diag/provider-errors.
     *
     * Deliberately not thrown: the never-throw contract is what ~30 call sites and
     * several in-transaction callers depend on.
     */
    if (!result.ok) {
      recordProviderFailure("email", `send:${message.subject}`.slice(0, 80), {
        message: result.error ?? result.skipped ?? "provider reported failure",
        code: result.skipped,
      });
    }
    return result;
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
