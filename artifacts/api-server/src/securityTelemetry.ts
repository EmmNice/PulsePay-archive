/**
 * Records security events to the security_events table. Calls are non-blocking, so telemetry
 * never crashes the app. Critical/high events are also logged to the console and may be
 * emailed if the configured email provider can deliver.
 */

import { db } from "./db";
import { securityEvents } from "@workspace/db";

export type SecurityEventType =
  | "failed_login"
  | "login_blocked"
  | "login_unverified"
  | "signup_otp_sent"
  | "signup_verified"
  | "phone_verified"
  | "onboarding_step_completed"
  | "unauthorized_access"
  | "forbidden_access"
  | "webhook_signature_fail"
  | "webhook_replay_attempt"
  /** A background job marked `critical` (money or compliance work) has failed repeatedly. A stalled reconciler is otherwise silent. */
  | "scheduled_job_failing"
  /** The issuer declined an authorisation for a fraud reason. Kept apart from ordinary declines; the card is frozen immediately. */
  | "card_fraud_decline"
  | "card_repeated_decline_review"
  | "api_abuse"
  /**
   * A client's cable package price differs from the provider catalogue. The purchase proceeds at the
   * catalogue price. A burst across unrelated accounts suggests a tampered client rather than a stale build.
   */
  | "cable_price_mismatch"
  /**
   * A bill was refused and the wallet refunded automatically. `low` because the outcome is complete;
   * the pattern across accounts (provider outage, emptied float) is what matters. `reportRefundedBill`
   * raises it to `high` when the refund itself fails. The per-payment reason lives on the transaction
   * row (`bills/outcomeRecord.ts`).
   */
  | "bill_auto_refunded"
  /** A gift-card voucher code was shown to its owner. Records the fact of the reveal, never the code or PIN. */
  | "voucher_code_revealed"
  /** A voucher purchase was reversed automatically. The caller raises it to `high` if the refund failed. */
  | "voucher_auto_refunded"
  /** Our prepaid gift-card float is empty, so every voucher purchase fails until it is topped up. */
  | "voucher_float_exhausted"
  /** A voucher order has been pending too long. The customer is debited and holds nothing, so a person must resolve it. */
  | "voucher_order_unresolved"
  /** An inbound gift-card webhook failed signature verification. An accepted forgery could mark an order issued or trigger a refund. */
  | "voucher_webhook_rejected"
  /** The gift-card float is low but not empty. `high` so it stays distinct from `voucher_float_exhausted`. */
  | "voucher_float_low"
  | "admin_suspicious"
  | "admin_forbidden"
  /** A Super Admin approved their own, or an expired, manual balance adjustment. Kept distinct from a two-person approval for audit. */
  | "admin_balance_override"
  /** A test/developer staff account tried to approve a real balance adjustment and was refused. No role overrides this. */
  | "admin_test_actor_blocked"
  /** An admin action completed but its audit record could not be written. The action cannot be rolled back, so someone must be told. */
  | "admin_audit_write_failed"
  /*
   * A customer requested a name or date-of-birth correction, and an admin decided it.
   * Both are `low`: recorded for the trail, not for alerting.
   */
  | "profile_change_requested"
  | "profile_change_approved"
  /*
   * The wallet was debited and the card funding outcome at the issuer is unknown (timeout, 5xx,
   * PENDING or an unrecognised status). Not refunded: Swerv funding is synchronous, so the money
   * may have moved and a refund could double-pay.
   */
  | "card_funding_indeterminate"
  /** Card creation may have happened, but the issuer supplies no safe customer-scoped lookup. */
  | "card_issuance_outcome_unknown"
  /**
   * The issuer's record shows a funding did not happen, so the customer is owed. The wallet is not
   * credited automatically; the money goes back through an approved refund.
   */
  | "card_funding_refund_required"
  /*
   * A failed card funding was refunded to the wallet automatically by `cards/fundingReconciler.ts`,
   * because the issuer identified the transaction and stated it FAILED. This also marks an earlier
   * `card_funding_refund_required` on the same row as discharged.
   */
  | "card_funding_auto_refunded"
  /*
   * The automatic refund failed and the customer is still out of pocket. The row is released back to
   * `REFUND_REQUIRED` for retry; repeated firing means a person must refund by hand.
   */
  | "card_funding_auto_refund_failed"
  /*
   * The refund was paid but recording it failed. The row may still read `REFUND_REQUIRED`, so check
   * the wallet transaction id in the event before refunding again.
   */
  | "card_funding_auto_refund_bookkeeping_failed"
  /** A ledger-derived reversal has been proposed. No money moves until a finance admin approves. */
  /** No usable FX rate is configured, so card conversion refuses to quote rather than misprice. */
  | "card_fx_unconfigured"
  | "card_ledger_reversal_proposed"
  /**
   * A ledger reversal has executed and credited a wallet. The details carry the amount, wallet
   * transaction id, approver, executor and the reversed ledger rows.
   */
  | "card_ledger_reversal_executed"
  /** A provider event named a card we do not have yet (webhook ahead of our INSERT) and was parked for retry. */
  | "card_webhook_deferred"
  /** A deferred provider event ran out of retries. The details carry the provider reference for manual follow-up. */
  | "card_webhook_deferred_expired"
  /**
   * An unresolved funding passed its reconciliation SLA with no issuer verdict. Nothing is
   * established, so no money moves. Raised once per row.
   */
  | "card_funding_reconciliation_sla_breached"
  /**
   * The issuer and PulsePay disagree about a card balance. `cards/balanceDrift.ts` raises `critical`
   * only for `STORED_ABOVE_PROVIDER` (spendable value we do not have), otherwise `high`.
   * Raised once per incident.
   */
  | "card_balance_drift"
  /*
   * A wallet's stored balance disagrees with its own ledger (a break in the running-balance chain).
   * `critical` when the wallet shows more than its records justify, otherwise `high`. Raised once
   * per incident.
   */
  | "wallet_balance_drift"
  /*
   * The NSF cron refused to terminate a card that still holds a balance. Someone must refund the
   * residual or take the arrears from it before the card can close.
   */
  | "card_termination_blocked_balance"
  /*
   * An admin revealed a customer's full contact details in the console. Kept separate so PII access
   * can be reviewed on its own; volume is the signal.
   */
  | "admin_pii_unmask"
  /**
   * Identity Vault: a verified BVN/NIN on one PulsePay account matches another live account.
   * Facial enrollment is blocked for the account until a person reviews it.
   */
  | "identity_duplicate_detected"
  /** 9PSB confirmed an identity number different from the one the customer submitted. */
  | "identity_number_mismatch"
  /** A customer enrolled a face. Recorded so an enrollment from a hijacked session is visible. */
  | "facial_enrollment_completed"
  /**
   * A facial enrollment or selfie verification was rejected by the biometric provider (spoof,
   * replay, not live, no match), or the account hit its consecutive-failure lock.
   */
  | "facial_biometric_rejected"
  /** A biometric-provider callback failed authentication (bad or stale signature). */
  | "facial_webhook_rejected"
  /**
   * A facial session was given a provider job that is not its own (another subject's, older than
   * the session, or already used). Treated as a replay attempt.
   */
  | "facial_job_replay_attempt"
  /**
   * A staff member opened a full identity record. Medium so it shows in the security log
   * without paging anyone; the reason they gave is in identity_access_logs.
   */
  | "identity_record_viewed"
  /**
   * An admin resolved an account number to a customer at the customer-controls desk. The lookup
   * rate distinguishes ordinary support calls from a stolen session enumerating accounts.
   */
  | "admin_customer_lookup"
  /**
   * A customer was registered as a QR merchant at 9PSB. This links a TIN to a settlement account
   * and cannot be undone, as 9PSB has no delete-merchant endpoint.
   */
  | "qr_merchant_registered"
  /**
   * A provider payload we could not classify stated an amount. The webhook is not acked, so a
   * handler must ship within the provider's retry budget. Check the logged payload keys.
   */
  | "webhook_unrecognised_money"
  /**
   * The replay record for an inbound webhook could not be written, so the delivery was refused with
   * a 500. Nothing is credited; 9PSB's retry (10 attempts, WaaS v3.1 §9) is the recovery path.
   */
  | "webhook_queue_unavailable"
  /**
   * A reversal notification was refused because the provider would not confirm it: their TSQ says
   * the payout succeeded, or no verifiable reference was given. 9PSB's reversal callback has only a
   * shared Basic Auth credential (no signature, timestamp or nonce), so this may be an attack.
   */
  | "transfer_reversal_unconfirmed"
  /**
   * The provider confirmed a payout failed, but the reversal matches no `bank_transfer`. No customer
   * is credited, since guessing could refund the wrong person.
   */
  | "transfer_reversal_unmatched"
  /**
   * A wallet was credited but the inbound fee's `platform_revenue` row was not written. Do not
   * re-credit the customer; only the revenue record is missing. Critical because the gap is silent
   * and accumulates.
   */
  | "inbound_fee_unrecorded"
  /**
   * An admin released a parked idempotency key by hand. This permits a retry that could debit the
   * customer twice; the automatic reconciler only releases a key once its transaction is terminal.
   */
  | "admin_idempotency_key_released"
  /**
   * Automatic replay of a stored inbound webhook has given up: after ten attempts (matching 9PSB's
   * retry budget), or at once when the row cannot be replayed (undecodable payload, unknown provider,
   * or a pre-encryption meter_token row with no stored token). The provider will not redeliver, so a
   * person must settle it. The alert never carries the payload's sensitive section.
   */
  | "webhook_replay_exhausted"
  /** An admin provisioned a virtual account for a verified customer who had none. The tier-1 gate still applies. */
  | "admin_virtual_account_repair"
  /*
   * The ADMIN_USER_ID environment identity satisfied a role check. It acts as super-admin regardless
   * of the database and cannot be revoked in the product, so each use is recorded.
   */
  | "admin_bootstrap_role_use"
  /*
   * An admin request came from an address outside ADMIN_ALLOWED_IPS. This should be rare; if it is
   * noisy, the allowlist is wrong.
   */
  | "admin_ip_refused"
  /*
   * A dual-control execution or approval was refused: an approval used for the wrong action, or an
   * admin approving their own request.
   */
  | "admin_dual_control_refused"
  /*
   * A dual-control action was attempted when the deployment has only one administrator, so no
   * second approver exists. Stops occurring once a second administrator account exists.
   */
  | "admin_dual_control_sole_administrator"
  /**
   * A critical action executed on one admin's authority, with the override acknowledged, because no
   * second approver existed. Kept separate from `admin_dual_control_sole_administrator` (the refusal).
   */
  | "admin_emergency_override"
  /*
   * A date of birth was read from a row that projected neither `date_of_birth_encrypted` nor
   * `date_of_birth`. A missing property reads as a missing value, so an onboarded customer would be
   * asked for it again. Do not fix this by reading the plaintext column.
   */
  | "pii_date_of_birth_not_projected"
  /*
   * `date_of_birth_encrypted` did not decrypt, meaning KYC_ENCRYPTION_KEY has changed. The data is
   * intact once the right key is restored. Kept separate from "absent" so the fix is clear.
   */
  | "pii_date_of_birth_undecryptable"
  /*
   * An admin session was used from a different address than it was issued to, and allowed. Common on
   * mobile networks; alternating drift between two countries suggests a stolen cookie.
   */
  | "admin_session_ip_drift"
  /*
   * Admin passkey lifecycle. `admin_otp_refused_passkey_required` fires when a passkey holder tries
   * the weaker OTP route instead.
   */
  | "admin_webauthn_register_fail"
  | "admin_webauthn_auth_fail"
  | "admin_webauthn_auth_ok"
  | "admin_otp_refused_passkey_required"
  | "admin_lock_unlocked"
  | "privilege_escalation"
  | "session_expired"
  | "idor_attempt"
  | "password_policy_violation"
  | "terminal_state_violation"
  | "session_revoked"
  /** Duress PIN entered or Emergency Lock applied (security/restriction.ts). Internal alert only. */
  | "security_restriction_activated"
  /** A security restriction was lifted after recovery (security/recovery.ts). */
  | "security_restriction_lifted"
  | "identity_verification_required"
  | "phone_changed"
  | "identity_verification_passed"
  | "identity_verification_failed"
  | "identity_verification_repeated_failures"
  | "kyc_bypass_attempt"
  // A KYC tier granted without provider verification. Only reachable in a
  // non-production sandbox with ALLOW_TEST_MODE=true, and recorded so an auditor
  // can find every tier that has no identity check behind it.
  | "kyc_simulated_grant"
  /*
   * 9PSB reported an upgrade outcome we do not recognise, so KYC state was left unchanged.
   * `applyAccountUpgrade` accepts Completed / Complete / Approved; new wording would leave every
   * approved customer on Tier 1, so this alerts on the first occurrence.
   */
  | "kyc_upgrade_status_unrecognised"
  /*
   * The scheduled reconciler completed a Tier 2 upgrade because no `account_upgrade` webhook was
   * processed for it. A pattern means webhook delivery is dropping messages.
   */
  /*
   * `PSB_UPGRADE_APPROVAL_STATUS` (9PSB's sandbox approval switch) was set in production and
   * ignored. Its presence means sandbox configuration has reached a live environment.
   */
  | "kyc_upgrade_self_approval_blocked"
  | "kyc_upgrade_reconciled"
  /*
   * A Tier 2 upgrade has been pending at 9PSB for weeks. The customer cannot resubmit and the Tier 3
   * admin queue cannot see them, so this is the only signal.
   */
  | "kyc_upgrade_stuck_pending"
  /*
   * A provider webhook was rejected because no secret is configured for it. Kept separate from
   * `webhook_signature_fail` (a wrong secret, likely a probe) so it can use a long coalescing window.
   */
  | "webhook_secret_missing"
  /*
   * 9PSB's upgrade webhook and their upgrade_status API disagree for an account. The status API wins
   * and no tier is granted, since a signature proves the caller, not the content. Nothing polls
   * upgrade_status on a schedule, so if the webhook was right the customer is left on their old tier.
   */
  | "kyc_upgrade_status_disagreement"
  /*
   * A customer revealed their own full PAN and CVV. The credentials are never logged (PCI); the event
   * records the fact for disputes and session-theft investigations.
   */
  | "card_credentials_revealed"
  | "card_pin_set"
  /**
   * A card PIN was refused because it matched the transaction PIN. A spike suggests the UI does not
   * distinguish the two PINs clearly enough.
   */
  | "card_pin_rejected_same_as_transfer_pin"
  | "card_controls_updated"
  | "card_token_revoked"
  // Card termination is irreversible at the issuer, so both the successful action
  // and a failed PIN step-up against it are worth recording.
  | "card_terminated"
  | "card_terminate_bad_pin"
  | "admin_card_view"
  // Account closure is irreversible after the cancellation window and a common takeover goal, so
  // the request and its cancellation are both recorded.
  | "account_deletion_requested"
  | "account_deletion_cancelled"
  | "account_restricted"
  | "pin_set"
  /** A wrong password while setting a PIN with no current PIN to prove. Repeats mean someone is guessing. */
  | "pin_set_password_rejected"
  | "pin_reset_otp_sent"
  | "pin_change_codes_sent"
  | "pin_reset"
  | "compliance_override"
  | "str_export"
  // A payment refused by the fraud engine. Used both to investigate fraud and to spot misfiring rules.
  | "fraud_block"
  // The fraud engine itself failed. It fails open, so this is the only signal that payments are
  // going through unscored.
  | "fraud_engine_error"
  /*
   * Provisioning was given an account number that another active account already holds, and refused
   * it. The provider has reissued a live NUBAN, so someone must find out why.
   */
  | "virtual_account_number_collision"
  /*
   * The unique index on account numbers is missing because conflicting rows block its creation.
   * Application guards still hold, but the database is not enforcing uniqueness.
   */
  | "account_uniqueness_unenforced"
  /*
   * Real money arrived that cannot be attributed to one customer and was placed in suspense. Raised
   * on the first quarantine only, not on provider redeliveries.
   */
  | "inbound_credit_quarantined"
  // A card freeze/unfreeze/terminate could not be confirmed with the issuer. The card is left
  // pending locally but may still be live at the issuer.
  | "card_provider_sync_failed"
  // PulsePay and the issuer disagreed about a card's state and the local record was
  // corrected to match the issuer. Worth knowing about: it means an earlier action
  // silently did not land, or the issuer acted on its own.
  | "card_state_diverged"
  // A card was frozen automatically to protect the customer.
  | "card_auto_frozen"
  // Lost/compromised device reported: cards frozen and sessions revoked.
  | "device_compromise_reported"
  // An admin froze / unfroze every one of a customer's cards from the control desk.
  // Freeze is `high` (money-out blocked on the whole account's cards); unfreeze is
  // `medium` and only lifts admin-risk holds, never a fraud/PND/device freeze.
  | "admin_cards_frozen"
  | "admin_cards_unfrozen"
  // Break-glass admin password reset (see /api/admin/force-reset).
  | "admin_force_reset_used"
  | "admin_force_reset_fail"
  | "admin_force_reset_blocked"
  // An account was granted isAdmin+isSuperAdmin because it matched ADMIN_EMAIL.
  // Recorded because this is the highest privilege in the system.
  | "admin_privilege_bootstrapped"
  /*
   * A staff member's own name was changed after review. `high` on approval, because a renamed staff
   * account changes what every past audit line resolves to. See `admin_name_change_requests`.
   */
  | "admin_staff_name_reviewed"
  /*
   * A phone number was verified with the sandbox code instead of a real SMS. This is a verification
   * bypass, active on production while Termii is unconfigured.
   */
  | "phone_verified_via_sandbox_code"
  /*
   * Operational alerts, recorded here rather than emailed from the reconcilers so they get coalescing
   * and the severity threshold, and show in `SecurityEventLog.tsx` via `GET /api/admin/security-events`.
   * `transfer_refund_awaiting_approval` is critical because only a person can move the money; the
   * rest are high.
   */
  | "transfer_stuck_pending"
  | "transfer_refund_awaiting_approval"
  | "provider_float_low"
  | "reconciliation_mismatch"
  /*
   * The double-entry journal failed an invariant (`ledgerVerifySweep.ts` explains each kind). The
   * sweep passes severity per finding: `critical` for a corrupt trial balance, a one-legged transfer,
   * a negative derived position or an unaccounted wallet; `high` for a stale balance cache or an
   * unplaceable row. The map default is `critical` so an omitted severity is never too quiet.
   */
  | "ledger_verification_failed"
  /*
   * A prepaid provider's float reconciliation found something. Raised while VTpass was in the chain;
   * kept so historical events still render. `critical` when a failed vend was still charged or a
   * refund left the provider cost standing; `high` otherwise. Never raised for the absolute float
   * level against the provider balance, since manual top-ups are not recorded.
   */
  | "vas_prepaid_reconciliation_failed"
  /*
   * A float's opening position was pinned automatically from the provider's reported balance at the
   * sandbox-to-production cutover (`vas/openingPosition.ts`), once per float per environment.
   * Recorded because the figure becomes financial evidence with no human entry. A refused cutover
   * shows as the reconciliation still reporting no anchor.
   */
  | "vas_float_cutover_captured"
  /*
   * A float's balance rose between two snapshots by more than the attested top-ups. Recorded as a
   * finding, not a correction: someone must supply the bank reference before it becomes an entry.
   */
  | "vas_float_unattested_increase"
  /*
   * 9PSB posted what looks like a §9b account-upgrade notification that we could not parse
   * (`webhooks/PsbInboundWebhook.ts`). The delivery is acked, since a retry will not parse either,
   * so this is the only signal that approvals are being dropped.
   */
  | "kyc_upgrade_webhook_unparsed"
  /*
   * A provider credit carried an amount but no reference to deduplicate or requery against
   * (`webhooks/handleInboundWebhook.ts`). It is refused with a 503 so it stays in the provider's
   * retry queue; an empty-string reference must never be treated as "nothing to do".
   */
  | "webhook_money_without_reference"
  /*
   * An authenticated Swerv webhook had no `event` field to dispatch on (`webhooks/swervWebhook.ts`),
   * so the provider has probably changed its payload. The delivery is acked, so this is the only signal.
   */
  | "webhook_authenticated_but_unhandled"
  /*
   * A provider's verification response lacked the metadata we attached. Card funding falls back to
   * the account fingerprint in our reference to check ownership, but the contract has changed.
   */
  | "provider_metadata_missing"
  /*
   * Facial verification outcomes. Passes are recorded too, at high severity, because a pass can
   * restore access to a locked account.
   */
  | "facial_verification_passed"
  | "facial_verification_failed"
  /*
   * A lockout expired but the account now needs a facial check as well as the password. Recorded so
   * support can see customers stuck at this step.
   */
  | "facial_verification_required"
  /* A login arrived from a device or network we have not seen for this account. */
  | "device_step_up_required"
  /* A recognised device was added to the account's known set after a step-up. */
  | "device_recognised"
  /**
   * A caller tried to bind a device id no client could produce, and it was refused. Accepting one
   * overwrites the customer's `bound_device_id` and evicts their sessions. A run from one IP suggests
   * someone pinning accounts to a device id they chose.
   */
  | "suspicious_device_binding"
  /*
   * Biometric quick sign-in (see biometricAuth.ts). The token stands in for the password factor, so
   * these events track a credential's lifecycle.
   */
  | "biometric_login_enrolled"
  /*
   * A presented token was refused. The caller raises a device mismatch to "high": a legitimate
   * device never presents another device's token.
   */
  | "biometric_login_refused"
  /* A session was created from a biometric token rather than a password. */
  | "biometric_login_success"
  /* The customer turned quick sign-in off, or a credential change revoked it. */
  | "biometric_login_revoked"
  /*
   * A sign-in carried another account's bearer token, so that account's token family was revoked.
   * Expected on app builds without the client-side fix; a steady stream after that suggests a bug.
   */
  | "bearer_family_retired_on_account_switch"
  /*
   * Biometric approval of the transaction PIN (see biometricPin.ts). A separate credential from quick
   * sign-in that bypasses the money-out PIN, so it has its own event types.
   */
  | "txn_biometric_enrolled"
  /*
   * A presented payment token was refused. The caller escalates: "high" for a device mismatch,
   * "critical" when the session belongs to a different account.
   */
  | "txn_biometric_refused"
  /* A biometric approval grant was minted for a specific action. */
  | "txn_biometric_authorized"
  /* The customer turned biometric approval off, or a PIN change revoked it. */
  | "txn_biometric_revoked"
  /* WebAuthn/passkey step-up for the transaction PIN on web, the equivalent of txn_biometric_* (see webauthn.ts). */
  | "webauthn_registered"
  /* A presented assertion or grant nonce was refused. */
  | "webauthn_refused"
  /* A WebAuthn grant was minted for a specific action, after a verified assertion. */
  | "webauthn_authorized"
  /* The customer turned passkey step-up off, or a PIN change revoked it. */
  | "webauthn_revoked"
  /*
   * A money-moving request's signature did not verify against the enrolled device secret (see
   * requestSigning.ts). Not fired for accounts with no secret enrolled.
   */
  | "request_signature_rejected"
  /*
   * Outgoing transfers were held after a sensitive credential change, to break the
   * change-credential-then-drain sequence.
   */
  | "transfer_hold_applied"
  /* A money-out request was refused because a hold was in force. */
  | "transfer_hold_enforced"
  /* A money-out request was refused by a velocity cap (count or volume). */
  | "velocity_limit_enforced"
  /**
   * An admin applied or lifted Post No Debit. Kept separate from the refusals it causes so "who
   * restricted this account" is easy to find.
   */
  | "pnd_applied"
  | "pnd_lifted"
  /**
   * An admin marked a stuck pending transfer as failed and already refunded elsewhere. It moves no
   * money but removes the transfer from review on the admin's word, so every use is recorded at `high`.
   */
  | "transfer_resolved_externally"
  /** A money-out request was refused because Post No Debit is in force. Not filed as `velocity_limit_enforced`. */
  | "pnd_enforced"
  /*
   * A money-out request was refused because the session had been idle too long to
   * authorise a payment without re-entering the PIN.
   */
  | "step_up_idle_reauth_required"
  /**
   * A customer's browser hit an unrecoverable render error and showed the fallback screen.
   * Stored here because this table is append-only, bounded and already visible to operators.
   * `low` and in NEVER_EMAIL, because the endpoint is unauthenticated and must not spend email quota.
   */
  | "client_error"
  /**
   * A customer confirmed an action in Fin and it was carried out. Recorded so a disputed budget,
   * goal, Auto Fund schedule or bill can be traced to Fin. Financial detail stays in the record's own
   * table (`vault_auto_fund_config_versions` for a schedule).
   */
  | "fin_action_executed"
  /** A confirmed Fin action did not complete. Kept separate so repeated failures are visible. */
  | "fin_action_failed"
  /**
   * An action kind not on Fin's allowlist was submitted. The server writes the kind when it offers
   * an action, so this means a crafted request or a bug.
   */
  | "fin_action_forbidden";

export type Severity = "low" | "medium" | "high" | "critical";

export const SEVERITY_MAP: Record<SecurityEventType, Severity> = {
  security_restriction_activated: "critical",
  security_restriction_lifted: "high",
  identity_verification_required: "medium",
  phone_changed: "high",
  identity_verification_passed: "low",
  identity_verification_failed: "medium",
  identity_verification_repeated_failures: "critical",
  identity_duplicate_detected: "high",
  identity_number_mismatch: "high",
  facial_enrollment_completed: "low",
  facial_biometric_rejected: "medium",
  facial_webhook_rejected: "medium",
  facial_job_replay_attempt: "high",
  identity_record_viewed: "medium",
  failed_login: "low",
  login_blocked: "high",
  login_unverified: "low",
  signup_otp_sent: "low",
  signup_verified: "low",
  phone_verified: "low",
  onboarding_step_completed: "low",
  unauthorized_access: "medium",
  forbidden_access: "medium",
  webhook_signature_fail: "high",
  webhook_replay_attempt: "high",
  /* High: a stalled reconciler lets money or compliance state drift with nothing else reporting it. */
  scheduled_job_failing: "high",
  // The issuer's risk system flagged an attempted transaction on a live card.
  card_fraud_decline: "high",
  /*
   * Medium: the card is already frozen, and a person decides whether more is needed. High would put
   * it alongside fraud in the queue.
   */
  card_repeated_decline_review: "medium",
  api_abuse: "high",
  /*
   * `medium`: the catalogue price is what gets debited, so no money moves at the wrong price. A stale
   * build and a probing client look the same in one event.
   */
  cable_price_mismatch: "medium",
  /* `low`: a refunded bill is self-correcting. `reportRefundedBill` raises it to `high` if the refund failed. */
  bill_auto_refunded: "low",
  /* Normal and expected; recorded so a bearer credential's access history exists. */
  voucher_code_revealed: "low",
  /* Self-correcting, like a refunded bill. The caller raises it to `high` if the refund failed. */
  voucher_auto_refunded: "low",
  /* Not about one customer: the product is down for everybody until the float is topped up. */
  voucher_float_exhausted: "critical",
  /* Debited, holding nothing, and unsafe to guess either way. A human has to decide. */
  voucher_order_unresolved: "high",
  /* Either a misconfiguration or somebody probing an endpoint that can mark vouchers issued. */
  voucher_webhook_rejected: "high",
  /* Still selling. Kept below critical so it stays distinct from an empty float. */
  voucher_float_low: "high",
  admin_suspicious: "critical",
  admin_forbidden: "critical",
  /* Legitimate authority, but the event an auditor will look for. */
  admin_balance_override: "high",
  admin_test_actor_blocked: "high",
  admin_audit_write_failed: "critical",
  profile_change_requested: "low",
  profile_change_approved: "low",
  card_funding_indeterminate: "critical",
  card_issuance_outcome_unknown: "critical",
  card_funding_refund_required: "critical",
  // Money returned automatically on the issuer's own FAILED verdict. See the union members.
  card_funding_auto_refunded: "high",
  card_funding_auto_refund_failed: "critical",
  // The money is back; only the row update failed. Do not refund again. See the union member.
  card_funding_auto_refund_bookkeeping_failed: "critical",
  card_fx_unconfigured: "critical",
  card_ledger_reversal_proposed: "high",
  card_ledger_reversal_executed: "critical",
  card_webhook_deferred: "low",
  card_webhook_deferred_expired: "high",
  card_funding_reconciliation_sla_breached: "high",
  /* Default only. `cards/driftSweep.ts` passes `critical` when the stored balance exceeds the issuer's, otherwise `high`. */
  card_balance_drift: "high",
  wallet_balance_drift: "high",
  card_termination_blocked_balance: "high",
  /* Medium: reveals are normal support work. Recorded so a spike stands out on review. */
  admin_pii_unmask: "medium",
  /* Low: lookups are routine and expose nothing new. The rate is what matters. */
  admin_customer_lookup: "low",
  /* Low: happens once per merchant. Recorded so the TIN-to-account link can be traced later. */
  qr_merchant_registered: "low",
  webhook_unrecognised_money: "critical",
  webhook_queue_unavailable: "critical",
  webhook_replay_exhausted: "critical",
  transfer_reversal_unconfirmed: "critical",
  transfer_reversal_unmatched: "critical",
  inbound_fee_unrecorded: "critical",
  admin_idempotency_key_released: "high",
  admin_virtual_account_repair: "medium",
  /*
   * Medium: on installations that use ADMIN_USER_ID day to day this fires on every request. Moving
   * the operator to a database super-admin flag makes it rare enough to alert on.
   */
  admin_bootstrap_role_use: "medium",
  admin_ip_refused: "high",
  admin_dual_control_refused: "high",
  // The refusal of a critical action with no second approver. Medium because it only prompts the
  // operator to add a second admin; an executed override is `admin_emergency_override`.
  admin_dual_control_sole_administrator: "medium",
  admin_emergency_override: "critical",
  // A projection bug that blanks encrypted PII for every customer that call site serves.
  pii_date_of_birth_not_projected: "medium",
  // The key is wrong. Every affected customer looks like they have no date of birth.
  pii_date_of_birth_undecryptable: "high",
  /*
   * "low" by default; the caller raises it to "high" when the address moves to a different network.
   * Carrier NAT changes mobile addresses every few minutes, so per-request high alerts were noise.
   * Every drift is still recorded. See `sameAdminNetwork`.
   */
  admin_session_ip_drift: "low",
  admin_webauthn_register_fail: "medium",
  // A failed assertion is a wrong key or a forgery attempt. The caller is told nothing, so only the
  // log shows which.
  admin_webauthn_auth_fail: "high",
  // Low: the expected path, recorded to answer "which key signed in, from where" after a device is lost.
  admin_webauthn_auth_ok: "low",
  admin_otp_refused_passkey_required: "high",
  admin_lock_unlocked: "medium",
  privilege_escalation: "critical",
  session_expired: "low",
  idor_attempt: "critical",
  password_policy_violation: "low",
  terminal_state_violation: "high",
  session_revoked: "low",
  kyc_bypass_attempt: "high",
  kyc_simulated_grant: "high",
  // Approved customers stay on Tier 1 until someone acts on this.
  kyc_upgrade_status_unrecognised: "high",
  /* Medium: the customer is already fixed, but a webhook was lost on the path that also carries credits. */
  // Sandbox KYC self-approval config found in a live environment.
  kyc_upgrade_self_approval_blocked: "critical",
  kyc_upgrade_reconciled: "medium",
  // A customer stuck in KYC review for weeks, invisible to staff.
  kyc_upgrade_stuck_pending: "high",
  // A possibly approved customer left on their old tier.
  kyc_upgrade_status_disagreement: "high",
  card_credentials_revealed: "low",
  card_pin_set: "low",
  // Medium: the refusal worked, but the customer tried to reuse their money-moving PIN on the card.
  card_pin_rejected_same_as_transfer_pin: "medium",
  card_controls_updated: "low",
  card_token_revoked: "medium",
  card_terminated: "low",
  // A wrong PIN against an irreversible action may be someone else holding the phone.
  card_terminate_bad_pin: "medium",
  admin_card_view: "low",
  account_deletion_requested: "high",
  account_deletion_cancelled: "medium",
  account_restricted: "medium",
  pin_set: "low",
  pin_set_password_rejected: "medium",
  pin_reset_otp_sent: "low",
  pin_change_codes_sent: "low",
  pin_reset: "low",
  compliance_override: "high",
  str_export: "medium",
  fraud_block: "critical",
  fraud_engine_error: "high",
  // All three mean the one-number-one-owner invariant is in question, and each needs a person the
  // same day.
  virtual_account_number_collision: "critical",
  account_uniqueness_unenforced: "critical",
  inbound_credit_quarantined: "critical",
  card_provider_sync_failed: "critical",
  card_state_diverged: "high",
  card_auto_frozen: "high",
  device_compromise_reported: "critical",
  admin_cards_frozen: "high",
  admin_cards_unfrozen: "medium",
  // A successful break-glass reset must page a human.
  admin_force_reset_used: "critical",
  // A failed attempt means someone is probing the break-glass secret.
  admin_force_reset_fail: "critical",
  // Someone hit the endpoint while it was disabled/misconfigured.
  admin_privilege_bootstrapped: "critical",
  /* A renamed staff account changes what every past audit line resolves to. */
  admin_staff_name_reviewed: "high",
  // Operational alerts shown on the admin panel. See the type declarations.
  transfer_stuck_pending: "high",
  transfer_refund_awaiting_approval: "critical",
  provider_float_low: "high",
  reconciliation_mismatch: "high",
  // Default only. The sweep passes an explicit severity per finding; see the union member.
  ledger_verification_failed: "critical",
  vas_prepaid_reconciliation_failed: "high",
  // The intended production cutover, recorded for audit. Not a fault.
  vas_float_cutover_captured: "high",
  vas_float_unattested_increase: "high",
  // Approvals are being silently dropped while this fires. See the union member.
  kyc_upgrade_webhook_unparsed: "high",
  // A real inflow with no reference to key on. See the union member.
  webhook_money_without_reference: "critical",
  // An authenticated provider delivery we could not dispatch. See the union member.
  webhook_authenticated_but_unhandled: "high",
  phone_verified_via_sandbox_code: "high",
  provider_metadata_missing: "medium",
  // A facial pass can restore access to a locked account, so it is as
  // investigation-worthy as a failure.
  facial_verification_passed: "high",
  facial_verification_failed: "medium",
  facial_verification_required: "medium",
  /*
   * Enrolling and revoking are the customer's own choices. A refusal is usually a stale token; the
   * caller raises a device mismatch to "high".
   */
  biometric_login_enrolled: "low",
  biometric_login_refused: "low",
  biometric_login_success: "low",
  biometric_login_revoked: "low",
  bearer_family_retired_on_account_switch: "low",
  /*
   * Transaction-PIN biometrics. Enrolling and revoking are "medium" because they change what can
   * move money without the PIN. Refusals and grants are routine, so "low"; the caller escalates
   * refusals.
   */
  txn_biometric_enrolled: "medium",
  txn_biometric_refused: "low",
  txn_biometric_authorized: "low",
  txn_biometric_revoked: "medium",
  /*
   * "low" by default: usually clock skew or a rollout edge. The caller raises a device mismatch to
   * "high", as a legitimate device never presents another device's secret.
   */
  request_signature_rejected: "low",
  /* WebAuthn step-up (see webauthn.ts). Same severities as txn_biometric_*. */
  webauthn_registered: "medium",
  webauthn_refused: "low",
  webauthn_authorized: "low",
  webauthn_revoked: "medium",
  device_step_up_required: "medium",
  device_recognised: "low",
  // A caller sending a device id no client can emit. Our bug or somebody's script, not a customer.
  suspicious_device_binding: "medium",
  transfer_hold_applied: "medium",
  transfer_hold_enforced: "medium",
  // An investigator's decision about a specific account, and the refusals that follow.
  pnd_applied: "high",
  pnd_lifted: "high",
  transfer_resolved_externally: "high",
  pnd_enforced: "medium",
  velocity_limit_enforced: "medium",
  step_up_idle_reauth_required: "low",
  // Low keeps this off the email channel. See the union member.
  client_error: "low",
  /*
   * Fin action outcomes are `low` and recorded for audit. `fin_action_forbidden` is `high` because
   * it should be unreachable.
   */
  fin_action_executed: "low",
  fin_action_failed: "low",
  fin_action_forbidden: "high",
  admin_force_reset_blocked: "high",
  /*
   * High: while this holds, every event from the provider is rejected, so card settlements and
   * status changes are not arriving.
   */
  webhook_secret_missing: "high",
};

/**
 * How long one alert subject stays coalesced. Long enough that a per-request condition sends one
 * email, short enough not to delay a new incident.
 */
const ALERT_COALESCE_WINDOW_MS = 30 * 60 * 1000;

/**
 * Longer windows for conditions that persist for days and are re-detected on a schedule. Use only
 * where a second email would not change what anyone does.
 */
const ALERT_COALESCE_WINDOW_OVERRIDES: Partial<Record<SecurityEventType, number>> = {
  /*
   * Re-detected hourly by `cron:kyc-upgrade-reconcile` until someone chases 9PSB or clears
   * `identityStatus`.
   */
  kyc_upgrade_stuck_pending: 24 * 60 * 60 * 1000,
  /* The provider sets the retry cadence. Daily keeps an unset secret visible. */
  webhook_secret_missing: 24 * 60 * 60 * 1000,
};

/** The coalescing window for one event type. */
function coalesceWindowFor(type: SecurityEventType): number {
  return ALERT_COALESCE_WINDOW_OVERRIDES[type] ?? ALERT_COALESCE_WINDOW_MS;
}

/**
 * Highest number of distinct alert subjects tracked. The key includes the user id, so without a cap
 * an attacker could grow the map until memory runs out. The oldest entries are dropped first.
 */
const ALERT_COALESCE_MAX_KEYS = 500;

interface CoalescedAlert {
  /** When the email that represents this window was sent. */
  sentAt: number;
  /** Occurrences since then that did NOT send an email. */
  suppressed: number;
}

const recentAlerts = new Map<string, CoalescedAlert>();

/**
 * Whether this occurrence should send an email, and how many were suppressed since the last one.
 *
 * Email quota is shared and rate-limited, so a repeating condition must not flood it. The key is
 * (type, user); IP and endpoint are left out because carrier NAT and console browsing change them
 * constantly.
 */
export function alertCoalescing(
  type: SecurityEventType,
  userId: string | null | undefined,
  now: number = Date.now(),
): { send: boolean; suppressedSincePrevious: number } {
  const key = `${type}:${userId ?? "-"}`;
  const existing = recentAlerts.get(key);

  if (existing && now - existing.sentAt < coalesceWindowFor(type)) {
    existing.suppressed += 1;
    return { send: false, suppressedSincePrevious: existing.suppressed };
  }

  // Window expired (or first ever). This occurrence emails, and reports what was
  // swallowed while the previous window was open so the volume is never invisible.
  const suppressed = existing?.suppressed ?? 0;
  if (recentAlerts.size >= ALERT_COALESCE_MAX_KEYS && !existing) {
    // Map preserves insertion order, so the first key is the oldest.
    const oldest = recentAlerts.keys().next().value;
    if (oldest !== undefined) recentAlerts.delete(oldest);
  }
  recentAlerts.set(key, { sentAt: now, suppressed: 0 });
  return { send: true, suppressedSincePrevious: suppressed };
}

/** Test seam: the coalescing cache is process-global and would leak between tests. */
export function __resetAlertCoalescingForTests(): void {
  recentAlerts.clear();
}

/**
 * Event types that are recorded but never emailed, whatever their severity. Only add a type when
 * nobody could act on the email.
 */
const NEVER_EMAIL: ReadonlySet<SecurityEventType> = new Set([
  /*
   * The session was honoured, so the email would report a decision already taken. To block on an
   * address change, set ADMIN_SESSION_IP_BINDING=strict.
   */
  "admin_session_ip_drift",
  /*
   * Raised from an unauthenticated, client-supplied endpoint, so it must never reach email whatever
   * severity a caller passes.
   */
  "client_error",
  /*
   * Routine Fin action outcomes; they stay queryable in `security_events`. `fin_action_forbidden` is
   * not listed, as it should never fire.
   */
  "fin_action_executed",
  "fin_action_failed",
]);

/** Severities in order, so a threshold can be compared numerically. */
const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * The lowest severity that may reach the email channel.
 *
 * `SECURITY_ALERT_EMAIL_MIN_SEVERITY` takes a severity name, or `none` to disable security email.
 * Unset means `none`. A set but unrecognised value falls back to `critical` and logs an error, so a
 * typo cannot silently disable alerts.
 */
export function securityEmailThreshold(
  raw: string | undefined = process.env.SECURITY_ALERT_EMAIL_MIN_SEVERITY,
): Severity | "none" {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "none" || value === "off" || value === "disabled") return "none";
  if (value === "low" || value === "medium" || value === "high" || value === "critical") {
    return value;
  }

  /*
   * Set but unrecognised: fall back to `critical`, since a mistyped `none` would look exactly like a
   * working one.
   */
  if (value !== "") {
    console.error(
      `[SECURITY CONFIG] SECURITY_ALERT_EMAIL_MIN_SEVERITY="${raw}" is not a recognised value. ` +
        `Expected one of: low, medium, high, critical, none. ` +
        `Falling back to "critical" rather than "none", so a typo cannot silently disable ` +
        `security email — set it to "none" if switching the channel off was the intent.`,
    );
    return "critical";
  }

  /*
   * Unset defaults to "none": staff alerts belong in the admin panel. The Resend quota is shared with
   * customer mail (password resets, OTPs, debit alerts). Every event is still written to
   * `security_events` first. Set this to `critical` to restore email paging.
   */
  return "none";
}

/** Whether an event at this severity is allowed to send an email. */
export function emailWorthy(
  severity: Severity,
  threshold: Severity | "none" = securityEmailThreshold(),
): boolean {
  if (threshold === "none") return false;
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold];
}

async function sendCriticalAlert(type: SecurityEventType, severity: Severity, options: {
  userId?: string | null;
  ipAddress?: string | null;
  details?: string;
  endpoint?: string;
}) {
  // First, and unconditionally: see NEVER_EMAIL above.
  if (NEVER_EMAIL.has(type)) return;

  /* Second: the severity threshold. The database record is already written, so this only rations email. */
  if (!emailWorthy(severity)) return;

  /*
   * Third: is there a recipient? Uses `emailConfig.internalAlertEmail`, not `process.env.ADMIN_EMAIL`,
   * so routing is configured in one place and machine alerts do not reach the founder's login mailbox.
   * `undefined` is the default. Imported dynamically to keep the email layer out of the request-path
   * import graph.
   */
  const { emailConfig } = await import("./email/config");
  const alertTo = emailConfig.internalAlertEmail;
  if (!alertTo) return;

  /* Coalesce before any provider work. The database record is always written in full; only email is rationed. */
  const { send, suppressedSincePrevious } = alertCoalescing(type, options.userId);
  if (!send) return;
  // Ask the active provider rather than reading one vendor's key, so alerts survive an
  // EMAIL_PROVIDER change.
  const { emailDeliverable } = await import("./email/send");
  if (!emailDeliverable()) return;
  try {
    const { sendEmail, securityAlertEmailHtml } = await import("./email");
    await sendEmail({
      to: alertTo,
      subject: `[PulsePay ${severity.toUpperCase()}] Security event: ${type}`,
      html: securityAlertEmailHtml({
        type,
        severity,
        ipAddress: options.ipAddress,
        endpoint: options.endpoint,
        userId: options.userId,
        details: options.details,
        suppressedSincePrevious,
        coalesceMinutes: Math.round(ALERT_COALESCE_WINDOW_MS / 60000),
      }),
    });
  } catch (_) {
    // Non-blocking: alert failure must never crash the app.
  }
}

export async function logSecurityEvent(
  type: SecurityEventType,
  options: {
    severity?: Severity;
    userId?: string | null;
    ipAddress?: string | null;
    details?: string;
    endpoint?: string;
  } = {}
): Promise<void> {
  const severity = options.severity ?? SEVERITY_MAP[type] ?? "low";

  try {
    await db.insert(securityEvents).values({
      type,
      severity,
      userId: options.userId ?? null,
      ipAddress: options.ipAddress ?? null,
      details: options.details ?? null,
      endpoint: options.endpoint ?? null,
    });
  } catch (err) {
    console.error("[SecurityTelemetry] Failed to log event:", err);
  }

  // Console output for critical/high events, independent of the email threshold below.
  if (severity === "critical" || severity === "high") {
    console.error(
      `[SECURITY ${severity.toUpperCase()}] ${type}` +
      ` | IP: ${options.ipAddress ?? "?"}` +
      ` | User: ${options.userId ?? "?"}` +
      ` | ${options.details ?? ""}`
    );
  }

  /*
   * The email decision depends only on the threshold, so a `medium` threshold works even though
   * medium events skip the console branch above.
   */
  if (emailWorthy(severity)) {
    // Non-blocking: telemetry must never crash the app.
    sendCriticalAlert(type, severity, options).catch(() => {});
  }
}

/**
 * The visitor's address: `req.ip`, which clientAddress.ts resolves through Cloudflare. The
 * X-Forwarded-For header is only a fallback for hand-built request objects with no `ip`.
 */
export function getClientIp(req: any): string {
  if (typeof req?.ip === "string" && req.ip) return req.ip;
  const forwarded = req?.headers?.["x-forwarded-for"] as string | undefined;
  return forwarded?.split(",")[0]?.trim() || "unknown";
}
