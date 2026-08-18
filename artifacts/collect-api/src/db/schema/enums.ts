/**
 * Drizzle mirrors of the enum types created in migration 0001.
 *
 * These are declarations, not definitions: the migration owns the schema, and
 * `pgEnum` here only tells Drizzle what the database already contains. If the
 * two disagree, the drift test in `schema-drift.test.ts` fails.
 */
import { pgSchema } from "drizzle-orm/pg-core";

export const collect = pgSchema("collect");

export const environmentEnum = collect.enum("environment", ["sandbox", "production"]);

export const businessTypeEnum = collect.enum("business_type", [
  "limited_company",
  "business_name",
  "incorporated_trustees",
  "public_limited",
  "sole_proprietor",
  "other",
]);

export const onboardingStateEnum = collect.enum("onboarding_state", [
  "draft",
  "pending_verification",
  "under_review",
  "more_info_required",
  "approved",
  "rejected",
  "suspended",
]);

export const riskTierEnum = collect.enum("risk_tier", ["low", "standard", "elevated", "high"]);

export const businessRoleEnum = collect.enum("business_role", [
  "owner",
  "admin",
  "developer",
  "finance",
  "support",
  "viewer",
]);

export const memberStatusEnum = collect.enum("member_status", ["invited", "active", "disabled"]);

export const reviewStatusEnum = collect.enum("review_status", ["pending", "approved", "rejected"]);

export const kybDocumentTypeEnum = collect.enum("kyb_document_type", [
  "cac_certificate_of_incorporation",
  "cac_status_report",
  "memart",
  "tin_certificate",
  "proof_of_business_address",
  "pep_declaration",
  "director_id",
  "other",
]);

export const apiKeyTypeEnum = collect.enum("api_key_type", ["secret", "public"]);

export const paymentStatusEnum = collect.enum("payment_status", [
  "initialized",
  "pending",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);

export const transactionStatusEnum = collect.enum("transaction_status", [
  "created",
  "pending",
  "successful",
  "failed",
  "cancelled",
  "expired",
  "reversed",
]);

export const settlementStatusEnum = collect.enum("settlement_status", [
  "not_applicable",
  "awaiting_settlement",
  "settling",
  "settled",
  "flagged",
]);

export const createdViaEnum = collect.enum("created_via", [
  "api",
  "payment_link",
  "dashboard",
  "checkout",
]);

export const merchantStructureEnum = collect.enum("merchant_structure", [
  "collection_subaccount_split",
  "payout_subaccount_wallet",
  "platform_of_record",
]);

export const providerAccountStatusEnum = collect.enum("provider_account_status", [
  "pending",
  "active",
  "failed",
  "unsupported",
  "suspended",
]);

export const virtualAccountKindEnum = collect.enum("virtual_account_kind", ["dynamic", "static"]);

export const virtualAccountStatusEnum = collect.enum("virtual_account_status", [
  "pending",
  "active",
  "expired",
  "closed",
]);

export const ledgerAccountKindEnum = collect.enum("ledger_account_kind", [
  "asset",
  "liability",
  "revenue",
  "expense",
]);

export const ledgerDirectionEnum = collect.enum("ledger_direction", ["debit", "credit"]);

export const ledgerEntryTypeEnum = collect.enum("ledger_entry_type", [
  "collection",
  "provider_fee",
  "platform_fee",
  "stamp_duty",
  "vat",
  "settlement",
  "payout",
  "payout_fee",
  "reversal",
  "refund",
  "dispute_hold",
  "dispute_release",
  "adjustment",
]);

export const payoutStatusEnum = collect.enum("payout_status", [
  "requested",
  "approved",
  "queued",
  "blocked_infrastructure",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
]);

export const refundStatusEnum = collect.enum("refund_status", [
  "requested",
  "pending",
  "succeeded",
  "failed",
  "cancelled",
]);

export const disputeStatusEnum = collect.enum("dispute_status", [
  "open",
  "under_review",
  "won",
  "lost",
  "closed",
]);

export const webhookDeliveryStatusEnum = collect.enum("webhook_delivery_status", [
  "pending",
  "succeeded",
  "failed",
  "exhausted",
]);

export const idempotencyStateEnum = collect.enum("idempotency_state", [
  "in_progress",
  "completed",
  "indeterminate",
]);

export const feeCalculationEnum = collect.enum("fee_calculation", [
  "percentage",
  "flat",
  "percentage_plus_flat",
]);

export const feeBearerEnum = collect.enum("fee_bearer", ["merchant", "customer", "platform"]);

export const feeSourceEnum = collect.enum("fee_source", [
  "provider_reported",
  "platform_calculated",
]);

export const actorTypeEnum = collect.enum("actor_type", [
  "business_user",
  "platform_staff",
  "api_key",
  "system",
]);

export const complianceSeverityEnum = collect.enum("compliance_severity", [
  "info",
  "warning",
  "critical",
]);

export const settlementDestinationEnum = collect.enum("settlement_destination", [
  "wallet",
  "bank_account",
]);

export const unattributedStateEnum = collect.enum("unattributed_state", [
  "open",
  "resolved",
  "returned",
  "written_off",
]);


export const authTokenPurposeEnum = collect.enum("auth_token_purpose", [
  "email_verification",
  "password_reset",
  "mfa_reset",
]);


/**
 * What justifies a status change. Mirrors migration 0005.
 *
 * `provider_accepted` is the one most easily misread: it means the provider
 * acknowledged a request, which is a statement about a request and not about
 * money. Only `provider_verified` and `reconciliation` may reach a success.
 */
export const transitionEvidenceEnum = collect.enum("transition_evidence", [
  "merchant_intent",
  "provider_accepted",
  "provider_verified",
  "reconciliation",
  "expiry_sweep",
  "admin_action",
]);

export const discrepancyKindEnum = collect.enum("discrepancy_kind", [
  "underpaid",
  "overpaid",
  "currency_mismatch",
  "environment_mismatch",
  "webhook_amount_disagrees_with_verify",
  "charged_amount_exceeds_amount",
  "provider_contradiction",
  "duplicate_provider_transaction",
  "missing_locally",
  "missing_at_provider",
]);


/**
 * PulsePay staff roles for the platform admin console.
 *
 * Deliberately a SEPARATE enum from `business_role`, and the matrix that grants
 * permissions to these roles is a separate table from `role_permissions`. That
 * table's loader throws on any role it does not recognise as a `business_role`,
 * so adding a staff role there would break every merchant request in the system.
 *
 * `support` is read-only by policy, enforced as an assertion in migration 0006.
 */
export const platformStaffRoleEnum = collect.enum("platform_staff_role", [
  "super_admin",
  "operations",
  "support",
  "finance",
  "technical",
  "compliance",
]);
