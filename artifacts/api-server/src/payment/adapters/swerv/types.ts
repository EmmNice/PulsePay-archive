export interface SwervTokenMeta {
  expires_at?: number | null;
  issued_at?: number;
  type?: string;
}

export interface SwervTokenResponse {
  access_token?: string;
  token?: SwervTokenMeta;
}

export interface SwervErrorBody {
  message?: string;
  values?: Record<string, unknown>;
}

export type SwervCardIssuer = "VISA" | "MASTERCARD" | "VERVE";

export type SwervCardType = "DEFAULT" | "LITE" | "COOPERATE";

export interface SwervCreateCardDocument {
  document_number?: string;
  document_type?: string;
}

export interface SwervCreateCardInput {
  amount?: number;
  business_email?: string;
  currency: string;
  customer_id: string;
  director_bvn?: string;
  document?: SwervCreateCardDocument;
  expiry_date?: string;
  issuer: SwervCardIssuer;
  name_on_card?: string;
  phone_number?: string;
  rc_number?: string;
  type: SwervCardType;
}

export interface SwervCardCreationResponse {
  card_id?: string;
  message?: string;
}

export interface SwervVirtualCard {
  address_city?: string;
  address_country?: string;
  address_postal_code?: string;
  address_state?: string;
  address_street?: string;
  balance?: number;
  card_number?: string;
  created_at?: string;
  currency?: string;
  cvv?: string;
  encrypted_details?: string;
  expiry?: string;
  freeze?: boolean;
  id?: string;
  is_physical?: boolean;
  issuer?: string;
  masked_pan?: string;
  name_on_card?: string;
  pending_balance?: number;
  status?: string;
  total_funded?: number;
  type?: string;
  updated_at?: string;
}

export interface SwervCardTransaction {
  amount?: number;
  category?: string;
  charges?: number;
  created_at?: string;
  currency?: string;
  description?: string;
  id?: string;
  merchant_city?: string;
  merchant_country?: string;
  merchant_mcc?: string;
  merchant_mid?: string;
  merchant_name?: string;
  merchant_postal_code?: string;
  merchant_state?: string;
  reference?: string;
  report?: boolean;
  report_message?: string;
  status?: string;
  type?: string;
  updated_at?: string;
}

export interface SwervCardAmountRequest {
  amount: number;
}

export interface SwervSetCardPinRequest {
  pin: string;
}

export interface SwervSuccessResponse {
  message?: string;
}

export interface SwervBusinessTransaction {
  amount?: number;
  category?: string;
  charges?: number;
  created_at?: string;
  detail?: string;
  fiat_rate?: number;
  id?: string;
  payment_method?: string;
  reference?: string;
  report?: boolean;
  report_message?: string;
  session_id?: string;
  status?: string;
  type?: string;
  updated_at?: string;
}

export interface SwervTransactionEnvelope {
  message?: string;
  transaction?: SwervBusinessTransaction;
}

export interface SwervCustomerCreateInput {
  country?: string;
  email?: string;
  firstname?: string;
  lastname?: string;
  middlename?: string;
}

export interface SwervCustomer {
  country?: string;
  created_at?: string;
  email?: string;
  first_name?: string;
  id?: string;
  is_blacklisted?: boolean;
  last_name?: string;
  middle_name?: string;
  phone_number?: string;
  status?: string;
  tier?: string;
  updated_at?: string;
}

export interface SwervTier1Kyc {
  address?: string;
  bvn?: string;
  city?: string;
  country?: string;
  date_of_birth?: string;
  phone_number?: string;
  postal_code?: string;
  ssnit?: string;
  state?: string;
}

export interface SwervTier2Kyc {
  document?: string;
  document_number?: string;
  document_type?: string;
  passport?: string;
}

export interface SwervCustomerKycRequest {
  document?: SwervTier2Kyc;
  information?: SwervTier1Kyc;
  tier?: string;
}

export interface SwervCustomerUpdateRequest {
  email?: string;
  phone_number?: string;
}

export const SWERV_CARD_EVENTS = [
  "card.created",
  "card.terminated",
  "card.freezed",
  "card.unfreezed",
  "card.updated",
  "card.transaction",
  "card.charges",
  "card.contactless.activation",
  "card.created.failed",
  "card.authorization",
] as const;

export type SwervCardEvent = (typeof SWERV_CARD_EVENTS)[number];

export type SwervTransactionCategory = "FUNDING" | "WITHDRAW" | "Transaction";

export type SwervTransactionType = "DEBIT" | "CREDIT";

export type SwervTransactionStatus =
  | "APPROVED"
  | "DECLINED"
  | "COMPLETED"
  | "FAILED"
  | "REVERSE";

export type SwervChargeType = "CARD_DECLINE_FEE" | "CROSS_BORDER_FEE";

export interface SwervWebhookEnvelope<TData = Record<string, unknown>> {
  event?: string;
  id?: string;
  data?: TData;
}

export interface SwervCardStateEventData {
  id?: string;
  business_id?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export interface SwervCardUpdatedEventData extends SwervCardStateEventData {
  balance?: number;
}

export interface SwervCardTransactionEventData {
  id?: string;
  transaction_id?: string;
  card_id?: string;
  business_id?: string;
  reference?: string;
  amount?: number;
  charges?: number;
  status?: string;
  type?: string;
  merchant_name?: string;
  merchant_city?: string;
  merchant_country?: string;
  merchant_postal_code?: string;
  merchant_state?: string;
  merchant_mcc?: string;
  merchant_mid?: string;
  currency?: string;
  category?: string;
  card_balance?: number;
  created_at?: string;
  updated_at?: string;
}

export interface SwervCardChargeEventData {
  id?: string;
  transaction_id?: string;
  card_id?: string;
  business_id?: string;
  reference?: string;
  source_transaction_id?: string;
  origin_transaction_id?: string;
  originating_transaction_id?: string;
  source_reference?: string;
  amount?: number;
  currency?: string;
  charge_type?: string;
  funding_source?: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
  card?: {
    id?: string;
    business_id?: string;
    status?: string;
    balance?: number;
    created_at?: string;
    updated_at?: string;
  };
  detail?: string;
  fiat_rate?: number;
  category?: string;
  type?: string;
  charges?: number;
}

export interface SwervContactlessActivationEventData {
  customer_id?: string;
  email?: string;
  activation_code?: string;
}
