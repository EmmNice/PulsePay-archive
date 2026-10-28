import type { OutboundSms, SmsProvider, SmsSendResult } from "../types.js";
import { smsConfig } from "../config.js";
import { recordProviderFailure } from "../../providerDiag.js";
import { maskPhoneForLog, normaliseNigerianMsisdn } from "../phone.js";

const SMS_SEND_TIMEOUT_MS = 10_000;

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
          api_key: apiKey,
        }),
        // OTP SMS is sent on the request path; a stalled Termii socket must not hang sign-in.
        signal: AbortSignal.timeout(SMS_SEND_TIMEOUT_MS),
      });
      const data = (await res.json().catch(() => ({}))) as any;

      if (res.ok && (data.code === "ok" || data.message_id)) {
        console.log(`[SMS:termii] sent to ${maskPhoneForLog(to)} (${message.body.length} chars)`);
        return { ok: true, provider: this.name };
      }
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
