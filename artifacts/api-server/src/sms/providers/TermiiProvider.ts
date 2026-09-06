/**
 * Termii — PulsePay's SMS courier.
 * ─────────────────────────────────────────────────────────────────────────────
 * Docs: https://developers.termii.com
 *
 * Lifted from the old `sms.ts` with its behaviour and — more importantly — its hard-won logging
 * rules intact. Two of them were bug fixes and are restated here because they are easy to
 * reintroduce:
 *
 *   1. **The message body never reaches a log.** The original logged `message.slice(0, 50)`, and
 *      `smsOtp()` renders "Your PulsePay verification code is: 123456. Valid for…" — a 35-character
 *      prefix, so the slice contained the COMPLETE six-digit code, printed next to the phone number
 *      it was issued for. Only `body.length` is logged now, which is enough to tell a truncated
 *      template from a missing one.
 *   2. **The HTTP status is checked as well as the body.** This tested only
 *      `data.code === "ok" || data.message_id`, so a non-2xx Termii response whose body happened to
 *      carry a `message_id` was reported as delivered — and `sendVerificationCode` believes the
 *      return value.
 */

import type { OutboundSms, SmsProvider, SmsSendResult } from "../types.js";
import { smsConfig } from "../config.js";
import { recordProviderFailure } from "../../providerDiag.js";
import { maskPhoneForLog, normaliseNigerianMsisdn } from "../phone.js";

export class TermiiProvider implements SmsProvider {
  readonly name = "termii";

  get enabled(): boolean {
    return smsConfig.termii.configured;
  }

  async send(message: OutboundSms): Promise<SmsSendResult> {
    const apiKey = smsConfig.termii.apiKey;
    if (!apiKey) {
      console.log(
        `[SMS:termii] not configured — skipping SMS to ${maskPhoneForLog(message.to)} ` +
          `(${message.body.length} chars)`,
      );
      return { ok: false, provider: this.name, skipped: "not_configured" };
    }
    if (!message.to?.trim()) {
      return { ok: false, provider: this.name, skipped: "no_recipient" };
    }

    const to = normaliseNigerianMsisdn(message.to);

    try {
      const res = await fetch(`${smsConfig.termii.baseUrl}/api/sms/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to,
          from: smsConfig.senderId,
          sms: message.body,
          type: "plain",
          channel: "generic",
          // Termii takes the key in the BODY rather than a header, which is why it must never be
          // logged as part of a request dump.
          api_key: apiKey,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;

      if (res.ok && (data.code === "ok" || data.message_id)) {
        console.log(`[SMS:termii] sent to ${maskPhoneForLog(to)} (${message.body.length} chars)`);
        return { ok: true, provider: this.name };
      }
      // The RESPONSE is summarised, never the request — the request contains both the API key and
      // the message.
      const detail = JSON.stringify(data).slice(0, 300);
      console.error(`[SMS:termii] rejected the message: ${detail}`);
      recordProviderFailure("sms", "sendSms", { message: `Termii rejected the message: ${detail}` });
      return { ok: false, provider: this.name, error: detail };
    } catch (err: any) {
      console.error(`[SMS:termii] transport failure: ${String(err?.message ?? err)}`);
      recordProviderFailure("sms", "sendSms", err);
      return { ok: false, provider: this.name, error: err?.message ?? "unknown SMS transport error" };
    }
  }
}
