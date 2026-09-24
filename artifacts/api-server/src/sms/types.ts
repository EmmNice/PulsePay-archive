export type SmsSkipReason = "not_configured" | "no_recipient" | "unsupported_provider";

export interface OutboundSms {
  to: string;
  body: string;
}

export interface SmsSendResult {
  ok: boolean;
  provider: string;
  skipped?: SmsSkipReason;
  error?: string;
}

export interface SmsProvider {
  readonly name: string;
  readonly enabled: boolean;
  send(message: OutboundSms): Promise<SmsSendResult>;
}
