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
   * A secret-free explanation of why `authenticate` said no, for the audit trail.
   *
   * Optional because not every provider can say anything useful. Where it exists it is the difference
   * between a rejection that can be settled with the provider and one that cannot: seventeen 9PSB
   * deliveries were refused over five weeks and the only record was "authentication failed", so a
   * wrong password, a wrong username and a wrong auth scheme were indistinguishable after the fact.
   *
   * Must be pure — it is called on the same context immediately after a failure, and must never log a
   * secret or mutate anything.
   */
  describeAuthFailure?(ctx: InboundWebhookContext): string;

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent;

  confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation>;

  ack(evt?: NormalizedInboundEvent): Record<string, unknown>;
}
