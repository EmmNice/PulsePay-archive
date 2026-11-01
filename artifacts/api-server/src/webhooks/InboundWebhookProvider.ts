export interface InboundWebhookContext {
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, any>;
  rawBody?: Buffer | string;
  query: Record<string, any>;
}

export interface NormalizedInboundEvent {
  kind:
    | "bank_credit"
    | "card_credit"
    | "account_upgrade"
    | "reversal"
    | "meter_token"
    | "ignored"
    | "unrecognised";

  providerRef: string;

  merchantRef?: string;

  accountNumber?: string;

  amount?: string;

  currency?: string;

  senderName?: string;
  senderAccountNumber?: string;
  senderBank?: string;
  narration?: string;

  upgradeStatus?: string;
  upgradeMessage?: string;

  merchant?: string;

  reversalOriginalRef?: string;

  meterToken?: string;
  meterCustomerId?: string;
  meterCustomerName?: string;
  meterBillerId?: string;

  raw: unknown;
}

export interface InboundConfirmation {
  confirmed: boolean;
  amount?: string;
  message?: string;
  upgradeStatus?: string;
  beneficiaryUserId?: string | null;
  merchantRef?: string | null;
  raw?: unknown;
}

export interface InboundWebhookProvider {
  readonly name: string;

  readonly enabled: boolean;

  authenticate(ctx: InboundWebhookContext): boolean;

  /**
   * A secret-free reason why `authenticate` refused, for the audit trail.
   *
   * Optional, since not every provider can give one. Without it a wrong password, username or auth
   * scheme all record as "authentication failed" and cannot be told apart when settling with 9PSB.
   * Must be pure: it runs on the same context right after a failure and must never log a secret.
   */
  describeAuthFailure?(ctx: InboundWebhookContext): string;

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent;

  confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation>;

  ack(evt?: NormalizedInboundEvent): Record<string, unknown>;
}
