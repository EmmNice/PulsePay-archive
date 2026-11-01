/**
 * PulsePay Security Telemetry
 * Logs security-relevant events to the security_events table.
 * All calls are non-blocking — telemetry must never crash the app.
 *
 * For critical/high severity events:
 *   • Logs prominently to server console
 *   • Sends email alert to ADMIN_EMAIL, if the configured email provider can
 *     deliver. Asks the provider rather than reading one vendor's key, so alerts
 *     keep flowing after an EMAIL_PROVIDER change instead of going quiet at
 *     exactly the moment they matter most.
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
  /**
   * A background job has failed repeatedly in a row.
   *
   * Its own event type because a reconciler that stops running is invisible by nature: nothing
   * complains, no request fails, and the thing it was meant to catch simply stops being caught. A
   * customer's Tier 2 approval sat unapplied for a fortnight because the poll that existed to catch a
   * missed webhook was never running, and there was no signal of any kind. Raised only for jobs marked
   * `critical` — money and compliance work — so it stays a signal rather than noise.
   */
  | "scheduled_job_failing"
  /**
   * A card issuer declined an authorisation for a fraud-related reason.
   *
   * Its own event type rather than a generic card failure, because it is the issuer's own
   * risk system firing on a live card — a different signal from a customer running out of
   * money, and one that should be reviewable on its own without filtering every decline.
   * The card is frozen immediately rather than after a threshold.
   */
  | "card_fraud_decline"
  | "card_repeated_decline_review"
  | "api_abuse"
  /**
   * A client quoted one price for a cable package and the provider's catalogue says another.
   *
   * Recorded rather than refused. The customer chose a PACKAGE, and the provider's price for
   * it is the correct one, so the debit uses the catalogue figure and the purchase proceeds —
   * blocking it would punish a customer for running a stale app build.
   *
   * It is a security event rather than a log line because the two readings of a mismatch are
   * very different. One is benign: an old client build with last season's price list. The
   * other is a tampered client probing whether the server will accept a price it chose. A
   * burst across unrelated accounts distinguishes them, and that is only visible if these are
   * queryable together.
   *
   * `warning`, not `critical`: no money moves at the wrong price, because the catalogue value
   * is what gets debited.
   */
  | "cable_price_mismatch"
  /**
   * A bill was refused and the customer's wallet automatically refunded.
   *
   * ## Why a *security* event for an ordinary failed payment
   *
   * It is here for the same reason `cable_price_mismatch` is: the individual occurrence is
   * usually benign and the PATTERN is what carries the information. One refunded DStv payment is
   * a mistyped smartcard number. Thirty in ten minutes across unrelated accounts is a provider
   * outage, a sandbox base URL in production, or an emptied provider wallet — and none of those
   * are visible from a single transaction row.
   *
   * It also exists because the previous answer to "why did this fail" was nowhere. The provider's
   * message went to `recordBillOutcome`, which holds it in an in-memory circuit-breaker entry and
   * discards it on restart. Two DStv payments were refunded on 2026-09-08 and the reason could
   * not be reconstructed from anything the system had kept. The per-payment reason now lives on
   * the transaction row (`bills/outcomeRecord.ts`); this is the queryable, cross-account view of
   * the same facts.
   *
   * ## `low`, with one exception
   *
   * A refunded bill is a COMPLETE outcome: the vend did not happen and the money is back. Nobody
   * needs to act, and at the volume bills run at, alerting on each one would train an operator to
   * ignore the queue. `reportRefundedBill` raises it to `high` for the single case that is not
   * self-correcting — the refund itself failing — where a customer is genuinely out of pocket.
   */
  | "bill_auto_refunded"
  /**
   * A gift-card voucher code was shown to its owner.
   *
   * `low`, and recorded for the same reason `card_credentials_revealed` is: the event is normal — the
   * customer bought the thing and is entitled to see it — but a voucher code plus PIN is spendable by
   * whoever holds it, so "who saw this, and when" has to be answerable after a dispute. The event
   * records the FACT of the reveal and never the credential.
   */
  | "voucher_code_revealed"
  /**
   * A voucher purchase was reversed automatically.
   *
   * `low` by default, because a refunded purchase is self-correcting. Raised to `high` by the caller
   * when the refund itself failed, which is the only variant where a customer is genuinely out of
   * pocket — the same split `bill_auto_refunded` makes.
   */
  | "voucher_auto_refunded"
  /**
   * OUR prepaid float with the gift-card provider is empty.
   *
   * `critical`, and it is the one voucher event that is not about a single customer. Every purchase
   * fails identically until somebody tops the float up, so the first customer to hit it is the alarm
   * for all the rest. Distinct from a low balance warning: this is the wall, not the approach to it.
   */
  | "voucher_float_exhausted"
  /**
   * A voucher order has been pending too long for the sweep to keep waiting on it.
   *
   * `high`. The customer has been debited and holds nothing, and we are not willing to guess: a refund
   * might return money for a live voucher, and doing nothing leaves them short. That is precisely the
   * situation a human must resolve, so it escalates rather than resolving itself.
   */
  | "voucher_order_unresolved"
  /**
   * An inbound gift-card webhook failed signature verification and was refused.
   *
   * `high`, and it is a security event rather than a log line because of what the endpoint can do: a
   * webhook that were accepted could mark an order issued or trigger a refund. A stream of these is
   * either a misconfigured secret or somebody probing, and an operator should be able to see the
   * difference without reading application logs.
   */
  | "voucher_webhook_rejected"
  /**
   * Our gift-card float is running low, but is not yet empty.
   *
   * `high`, NOT `critical`, and the distinction is the point: `voucher_float_exhausted` means the
   * product is down for everybody, while this means there is still time to act. Making them the same
   * severity would teach an operator to treat both as noise, and the one that matters would arrive
   * already muted.
   */
  | "voucher_float_low"
  | "admin_suspicious"
  | "admin_forbidden"
  /**
   * A Super Admin exercised final financial authority on a manual balance adjustment — approving their
   * own request, or an expired one.
   *
   * High rather than critical: this is a legitimate, deliberate act by the person who holds that
   * authority, not an intrusion. It is a distinct type because "money was created by hand with one
   * pair of eyes" is precisely the event a reviewer or auditor will come looking for, and it must not
   * be indistinguishable from an ordinary two-person approval.
   */
  | "admin_balance_override"
  /**
   * A test/developer staff account tried to approve a real balance adjustment, and was refused.
   *
   * Recorded as a security event rather than a validation error because a test credential reaching for
   * real money is either a seeding mistake with real consequences or somebody probing, and both are
   * worth seeing. The refusal itself is unconditional — no role overrides it.
   */
  | "admin_test_actor_blocked"
  /**
   * An admin action completed but could not be written to the audit trail.
   *
   * Its own event type because under a "every admin action MUST be logged" standard the FAILURE to
   * log is itself the reportable thing. The action has already happened and the response has been
   * flushed by the time this is known, so there is nothing to roll back — the only remaining duty is
   * to make sure somebody finds out, and a container log line does not achieve that. It rotates, and
   * the moment it is needed is precisely the moment somebody is reconstructing events after the fact.
   *
   * Critical: an unrecorded privileged action is a hole in the evidence, and the queue is where an
   * operator looks.
   */
  | "admin_audit_write_failed"
  /*
   * A customer asked to have their name or date of birth corrected, and an administrator
   * decided it. Recorded on both the request and the approval because a change to the name on
   * a bank account is exactly the kind of thing that has to be reconstructible afterwards —
   * and because a burst of requests across unrelated accounts is a signal worth having.
   *
   * Both are `low`: the request grants nothing, and the approval is a deliberate,
   * already-audited administrator action rather than an anomaly. There is nothing to alert on,
   * which is precisely the criterion for recording without emailing.
   */
  | "profile_change_requested"
  | "profile_change_approved"
  /*
   * A card funding whose outcome at the issuer is UNKNOWN.
   *
   * The customer's wallet has been debited and the card has NOT been credited, because the
   * response was a timeout, a 5xx, a `PENDING`, or a status this build does not recognise.
   * Deliberately NOT refunded: Swerv confirmed funding is synchronous, so a non-answer may
   * still mean the money moved, and refunding would double-pay.
   *
   * Critical, and one of the few events that should still reach email under the
   * `critical`-only threshold: a customer is out of pocket until somebody reconciles it against
   * the issuer, and no automated path will resolve it.
   */
  | "card_funding_indeterminate"
  /** Card creation may have happened, but the issuer supplies no safe customer-scoped lookup. */
  | "card_issuance_outcome_unknown"
  /**
   * The reconciler established, from the issuer's own record, that a funding did not happen.
   *
   * The `card_funding_indeterminate` above says "we do not know". This one says "we asked, and
   * it is not there" — the difference between a mystery and a debt. Critical because a
   * customer is provably out of pocket and the wallet is deliberately NOT credited
   * automatically: returning money still goes through an approved refund, for the same reason
   * every other refund in this codebase does.
   */
  | "card_funding_refund_required"
  /*
   * A failed card funding was returned to the customer's wallet AUTOMATICALLY.
   *
   * Raised by `cards/fundingReconciler.ts` when the issuer positively identified the transaction
   * and stated it FAILED — the one case where no human judgement can improve on the evidence.
   *
   * It exists because the alternative was measured and worse: two fundings were correctly flagged
   * `REFUND_REQUIRED` with critical alerts and then sat for hours, because returning the money
   * needed an approval nobody was watching for. The customer was ₦2,500 down while the system
   * behaved exactly as designed.
   *
   * `high`, not `critical`: money moved, which is always worth a trail, but the outcome is the
   * correct one. It is also what tells a reader that the earlier `card_funding_refund_required`
   * on the same row has been discharged rather than ignored.
   */
  | "card_funding_auto_refunded"
  /*
   * The automatic refund itself failed, and the customer is still out of pocket.
   *
   * `critical`. The reconciliation row has been released back to `REFUND_REQUIRED` so a later pass
   * retries it, but if this is firing repeatedly the automation is not working and a person has to
   * return the money by hand.
   */
  | "card_funding_auto_refund_failed"
  /*
   * The refund WAS paid, and only recording it failed.
   *
   * `critical`, and the severity is about a human hazard rather than a lost naira: the money is
   * already back in the customer's wallet, so the danger is that a reconciliation row still reading
   * `REFUND_REQUIRED` invites somebody to refund it a second time. The event carries the wallet
   * transaction id precisely so that can be verified before anyone acts.
   *
   * Distinct from `card_funding_auto_refund_failed`, which is the opposite case — no money moved.
   * Collapsing the two would make "is the customer owed anything?" unanswerable from the alert.
   */
  | "card_funding_auto_refund_bookkeeping_failed"
  /**
   * A ledger-derived reversal has been PROPOSED. No money has moved.
   *
   * High, not critical: proposing is a read plus an INSERT, and the whole point of the two-step
   * is that nothing happens until a finance admin approves. The event exists so that a proposal
   * appearing out of nowhere is visible — a reversal that nobody remembers requesting is
   * exactly as alarming as one that nobody approved.
   */
  /**
   * No usable FX rate is configured, so card conversion is refusing rather than pricing.
   *
   * Critical, and it is a REVENUE-AND-AVAILABILITY alert rather than a loss alert: nothing can be
   * mispriced while this is firing, because quoting throws. It is critical because the previous
   * behaviour was the opposite — an unconfigured rate silently charged ₦1,650/$ against a
   * configured ₦1,500/$, and the only signal was a `source: "fallback"` field nothing read. This
   * exists so that the safe failure is also a visible one.
   */
  | "card_fx_unconfigured"
  | "card_ledger_reversal_proposed"
  /**
   * A reversal has EXECUTED — customer money has moved.
   *
   * Critical, and deliberately louder than the proposal: this is the only card-reconciliation
   * event that credits a wallet. The details carry the amount, the wallet transaction id, both
   * the approver and the executor, and the ledger rows stamped reversed, so the movement can be
   * audited from the alert alone.
   */
  | "card_ledger_reversal_executed"
  /**
   * A provider event named a card PulsePay does not have YET, and has been parked for retry.
   *
   * Low on its own — this is the ordinary outcome of a webhook overtaking our own INSERT by a
   * few milliseconds, and the replay sweep resolves it seconds later. It is recorded because
   * the alternative (silently dropping it) is what lost the USD card's $1.00 creation credit.
   */
  | "card_webhook_deferred"
  /**
   * A deferred provider event has run out of retries and is being abandoned.
   *
   * High: at this point a real provider money movement exists that PulsePay has no record of,
   * and the drift detector is the only thing that will still notice it. The details carry the
   * provider's own reference so the movement can be found by hand.
   */
  | "card_webhook_deferred_expired"
  /**
   * An unresolved funding has outlived its reconciliation SLA with no verdict from the issuer.
   *
   * High rather than critical, and the distinction is the point: nothing has been established.
   * `PROCESSING`, an unreachable issuer and an unclassifiable answer all land here, and none of
   * them authorises moving money — so this is "a person must look", not "a customer is owed".
   * Raised once per row, when the SLA is first breached, so a stuck item cannot page anyone
   * every two minutes forever.
   */
  | "card_funding_reconciliation_sla_breached"
  /**
   * The issuer and PulsePay disagree about what a card holds.
   *
   * Severity is decided per finding rather than fixed here — `cards/balanceDrift.ts` raises
   * `critical` only for `STORED_ABOVE_PROVIDER`, which is spendable value PulsePay does not
   * have and the state a withdrawal would be validated against. Every other disagreement is
   * `high`: wrong, customer-visible, but not a live route to a loss.
   *
   * Raised once per incident, not once per sweep.
   */
  | "card_balance_drift"
  /*
   * WALLET_BALANCE_DRIFT — a wallet's stored balance disagrees with its own ledger: a
   * continuity break in the running-balance snapshots, or a stored figure that is not where
   * the chain ends. The wallet analogue of `card_balance_drift`, raised once per incident.
   * `critical` when the wallet shows more than its records justify (unbacked, spendable),
   * `high` otherwise — the ₦5,000 that vanished from wallet 1 is the high case.
   */
  | "wallet_balance_drift"
  /*
   * The NSF cron refused to terminate a card because it still held a balance.
   *
   * High severity and not a warning: it means a customer is in arrears on a card that has their
   * money on it, and the card cannot be closed until the residual is refunded or the arrears are
   * taken from the balance. Somebody has to act. It exists because the cron previously terminated
   * a funded card and destroyed a $5,000 balance to recover a two-dollar fee.
   */
  | "card_termination_blocked_balance"
  /*
   * An administrator read a customer's full contact details through the console.
   *
   * Its own event type rather than a generic admin action, because "who has looked at
   * whose personal data" is a question a compliance officer has to answer on its own —
   * and finding it inside the general action log means reading everything an admin did
   * that week. Every occurrence is a deliberate, password-checked reveal; the volume is
   * the signal, so a spike is meaningful on its own.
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
   * A facial enrollment or selfie verification was rejected by the biometric provider — spoof,
   * replay, not live, no match — or the account hit its consecutive-failure lock.
   */
  | "facial_biometric_rejected"
  /** A biometric-provider callback failed authentication (bad or stale signature). */
  | "facial_webhook_rejected"
  /**
   * A facial session was presented with a provider job that does not belong to it — another
   * subject's job, a job older than the session, or one already used. Replay attempt.
   */
  | "facial_job_replay_attempt"
  /**
   * A staff member opened a full identity record. Medium so it shows in the security log
   * without paging anyone; the reason they gave is in identity_access_logs.
   */
  | "identity_record_viewed"
  /**
   * An admin resolved an account number to a customer, at the customer-controls desk.
   *
   * Discloses nothing an admin could not already reach by listing customers, so this is
   * not a privilege event. It is recorded because the desk makes account-number entry the
   * primary interaction, and the shape of that traffic is the tell: an agent handling
   * calls looks up a handful, and a stolen session enumerating account numbers looks
   * nothing like that. Without the event the two are indistinguishable.
   */
  | "admin_customer_lookup"
  /**
   * A customer was registered as a QR merchant at 9PSB.
   *
   * Recorded because it binds a tax identity and a settlement account together at a
   * third party, and it is the one QR action that cannot be undone from our side —
   * 9PSB have no "delete merchant" endpoint. If a TIN ever turns out to belong to
   * someone else, this event is the record of when it was used and which account it
   * was pointed at.
   */
  | "qr_merchant_registered"
  /**
   * A provider sent a payload we could not classify, and it stated an amount.
   *
   * This is money we have been told about and cannot account for. The webhook was
   * deliberately NOT acked so the provider keeps retrying, which means there is a
   * window in which shipping a handler still recovers the credit — but that window
   * is the provider's retry budget, not ours. It closes.
   *
   * Critical for that reason: the severity reflects the deadline, not the volume.
   * It should fire approximately never, and when it does the correct response is to
   * look at the logged payload keys and work out what shape arrived.
   */
  | "webhook_unrecognised_money"
  /**
   * The durable replay record for an inbound webhook could not be written, so the
   * delivery was REFUSED with a 500 instead of acked.
   *
   * Critical because it is the one condition under which we deliberately hand a
   * settlement back to the provider. Nothing is credited and the mutex is released, so
   * 9PSB's retry (10 attempts, WaaS v3.1 §9) is the recovery path — but if this fires
   * repeatedly the database is unwell and that budget is being spent down.
   */
  | "webhook_queue_unavailable"
  /**
   * A reversal notification was REFUSED because the provider would not confirm it.
   *
   * Either their own TSQ reports the payout SUCCEEDED — so the notification contradicts
   * them — or the payload named no reference that could be verified at all.
   *
   * Critical, and the reason is the ambiguity rather than the frequency. 9PSB's reversal
   * callback carries no signature, no timestamp and no nonce: only a shared Basic Auth
   * credential. So "their records disagree with their own callback" and "somebody holding
   * our webhook password is trying to pull money out" look identical from inside the
   * handler, and exactly one of them is an emergency. Nothing is returned either way.
   */
  | "transfer_reversal_unconfirmed"
  /**
   * The provider CONFIRMED a payout failed, and the reversal matches no `bank_transfer`.
   *
   * Money is genuinely coming back to PulsePay and nothing on this platform accounts for
   * it — the outbound equivalent of an unattributable inflow. No customer is credited,
   * because guessing which transfer this was would refund the wrong person.
   */
  | "transfer_reversal_unmatched"
  /**
   * A wallet was credited correctly but the inbound fee's `platform_revenue` row was not
   * written.
   *
   * The customer is unaffected and must NOT be re-credited — that is the first thing the
   * alert says, because the instinct on seeing a money-related critical is to re-run
   * something. The gap is entirely on the revenue side: the fee was deducted from the
   * gross before crediting, so the platform has the money and no row saying why.
   *
   * Critical despite harming nobody, because it is silent and cumulative. Before this
   * event existed the failure released the idempotency ref, the provider's retry found the
   * credit already present and marked the event processed, and the missing revenue was
   * invisible in every report. Volume turns that into a material understatement.
   */
  | "inbound_fee_unrecorded"
  /**
   * An administrator released a parked idempotency key by hand.
   *
   * Parked means "money moved and we never established the outcome", so releasing it permits
   * a retry that could debit the customer a second time. The automatic reconciler releases a
   * key only once the bound transaction is terminal; this event is for the cases it cannot
   * resolve, where a person accepts that risk instead.
   *
   * High rather than critical: it is a legitimate, necessary action, and the value is in the
   * record of who took it against which payment.
   */
  | "admin_idempotency_key_released"
  /**
   * Automatic replay of a stored inbound webhook has given up.
   *
   * Raised exactly once per row, after ten attempts — matching 9PSB's own retry budget
   * — or immediately when the row can never be replayed (undecodable payload, unknown
   * provider, or a pre-encryption meter_token row whose token was never persisted).
   *
   * Critical because by this point BOTH recovery routes are spent: the provider is
   * holding a 200 and will not redeliver, and we can no longer settle it ourselves. The
   * money is real and the next step is a person. The alert deliberately carries the
   * reference and kind but never the payload's sensitive section.
   */
  | "webhook_replay_exhausted"
  /**
   * An admin provisioned a virtual account for a verified customer who had none.
   *
   * Recorded because it is an admin acting on a customer's financial identity. It is
   * a repair, not an override — the tier-1 gate still applies — but "who opened this
   * customer's account, and when" should be answerable without reading provider logs.
   */
  | "admin_virtual_account_repair"
  /*
   * The ADMIN_USER_ID environment identity was used to satisfy a role check.
   *
   * This credential outranks the database — the account it names is treated as a
   * super-admin whether or not any row says so — and it is the one privilege that
   * cannot be revoked from inside the product. Recording each use is what makes it
   * auditable: without this, the strongest identity in the system is also the only
   * silent one.
   */
  | "admin_bootstrap_role_use"
  /*
   * An admin request arrived from an address outside ADMIN_ALLOWED_IPS.
   *
   * High: once an operator has declared where their administrators work from, traffic
   * from anywhere else is either a misconfiguration that is about to lock somebody out
   * or somebody probing the console from a network they should not be on. Both want a
   * human to look now, and unlike the PII or bootstrap events this one should be rare
   * by construction — if it is noisy, the allowlist is wrong.
   */
  | "admin_ip_refused"
  /*
   * A dual-control execution or approval was refused.
   *
   * High: every reason this fires is either an attempt to spend an approval that was
   * not granted for this action, or an admin trying to approve their own request. Both
   * are somebody testing whether the two-person rule is real.
   */
  | "admin_dual_control_refused"
  /*
   * A dual-control action proceeded WITHOUT a second approver, because the deployment has
   * only one administrator.
   *
   * Critical, and not because anything failed. Dual control means "two people"; with one
   * administrator there is no second person, so requiring it would make manual balance
   * adjustments permanently impossible rather than merely supervised. The control degrades
   * to "permitted and recorded" — and this event is the record. It is the only circumstance
   * in which such an action has no witness, so it must be findable afterwards rather than
   * inferred from a missing approval row.
   *
   * Stops occurring the moment a second administrator account exists.
   */
  | "admin_dual_control_sole_administrator"
  /**
   * A CRITICAL action executed on one administrator's authority because no second approver
   * existed, and the administrator explicitly acknowledged the override.
   *
   * Separate from `admin_dual_control_sole_administrator`, which now records the REFUSAL of
   * such an attempt. Splitting them matters: a refusal is routine, an executed override is the
   * only circumstance in which a balance adjustment or a limit change has no witness, and the
   * two must not share a severity or a coalescing window.
   */
  | "admin_emergency_override"
  /*
   * A date of birth was read from a row that projected neither `date_of_birth_encrypted`
   * nor `date_of_birth`.
   *
   * Not an attack — a bug, and specifically the bug that took `users.gender` out for every
   * customer: an absent PROPERTY read as an absent VALUE, so a fully-onboarded customer was
   * told to go and add a date of birth they had already given and their wallet was never
   * opened. It is a security event because the alternative is a silent read of encrypted PII
   * returning empty, and because it is the failure mode that would tempt someone to "fix" it
   * by reading the plaintext column again.
   */
  | "pii_date_of_birth_not_projected"
  /*
   * `date_of_birth_encrypted` was present and did not decrypt.
   *
   * Means KYC_ENCRYPTION_KEY has changed since the value was written. High, because it is
   * indistinguishable to the customer from having no date of birth on file — their wallet
   * cannot be opened and no provider call will match — while the data itself is intact and
   * recoverable the moment the correct key is restored. Kept separate from "absent" so that
   * an operator can tell "restore the key" from "ask the customer".
   */
  | "pii_date_of_birth_undecryptable"
  /*
   * An admin session was used from a different address than it was issued to, and allowed.
   *
   * High, and worth keeping distinct from `admin_suspicious`: under the default binding
   * mode this is the event that stands in for a control that used to terminate the session.
   * On a mobile network it fires for entirely legitimate reasons, so it is a pattern to
   * review — one drift is a carrier reassigning an address, alternating drift between two
   * countries is a stolen cookie.
   */
  | "admin_session_ip_drift"
  /*
   * The admin passkey lifecycle.
   *
   * `admin_otp_refused_passkey_required` is the one that proves the policy is real: it
   * fires when somebody who holds a passkey tried to take the weaker route instead, which
   * is either an administrator who needs help or an attacker who has the password and not
   * the key.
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
  | "kyc_bypass_attempt"
  // A KYC tier granted without provider verification. Only reachable in a
  // non-production sandbox with ALLOW_TEST_MODE=true, and recorded so an auditor
  // can find every tier that has no identity check behind it.
  | "kyc_simulated_grant"
  /*
   * 9PSB reported an upgrade outcome we do not recognise, so the customer's KYC
   * state was left untouched.
   *
   * Not an attack — a provider-contract drift, and the most expensive kind because
   * it is silent and it accumulates. `applyAccountUpgrade` accepts Completed /
   * Complete / Approved; if 9PSB ever reports an approval with different wording,
   * the safe response (change nothing) means EVERY approved customer silently stays
   * on Tier 1 with Tier 1 limits and no card, having passed verification. Nobody
   * finds out from the customer's side, and a console warning in a production log
   * stream is not a discovery mechanism. Recorded at "high" so it lands in the
   * admin security feed and sends an alert on the first occurrence.
   */
  | "kyc_upgrade_status_unrecognised"
  /*
   * A Tier 2 upgrade was completed by the scheduled reconciler because no
   * `account_upgrade` webhook was ever processed for it.
   *
   * The customer is fixed by the time this is written, so it is not an incident for
   * them — it is evidence that inbound webhook delivery dropped a message. One is a
   * blip. A pattern means the webhook path cannot be relied on for KYC state, and
   * every other thing it drives (credits included) is worth re-examining. Recorded
   * so that pattern is visible instead of inferred from the fact that customers
   * stopped complaining.
   */
  /*
   * `PSB_UPGRADE_APPROVAL_STATUS` was set in a production environment and ignored.
   *
   * That variable is 9PSB's sandbox mechanism for declaring an upgrade outcome without
   * a review. Live, it would let PulsePay self-certify Tier 2 — raising balance caps
   * and unlocking virtual cards with no identity check, and producing upgrades
   * indistinguishable from legitimate ones. The code refuses it, so nothing bad has
   * happened; its PRESENCE means sandbox configuration has reached a live environment,
   * and whatever else arrived with it is also live.
   */
  | "kyc_upgrade_self_approval_blocked"
  | "kyc_upgrade_reconciled"
  /*
   * A Tier 2 upgrade has been PENDING for weeks and 9PSB still will not call it.
   *
   * This is the state that produced "for tier 2 I have stuck there": the KYC screen
   * shows "Under review", the milestone is deliberately non-interactive so the
   * customer cannot resubmit, and the Tier 3 admin queue filters on `kycStatus` and
   * therefore cannot see them at all. Without this event nobody learns the customer
   * exists until they give up and say so.
   */
  | "kyc_upgrade_stuck_pending"
  /*
   * A provider webhook was rejected because PulsePay has no secret configured for it.
   *
   * Deliberately NOT `webhook_signature_fail`. That event means somebody presented a wrong
   * secret, which is what a probe looks like and deserves a prompt alert. This means an
   * environment variable was never set — an operations task, not an attack — and the
   * provider will retry on a schedule of its own. Filed as its own type so it can carry a
   * long coalescing window without also blunting the probe alert: conflating them emailed
   * an operator every few minutes until their monthly send quota was exhausted, at which
   * point NOTHING got through, including the alerts that would have mattered.
   */
  | "webhook_secret_missing"
  /*
   * 9PSB's upgrade webhook and their own upgrade_status API reported different
   * outcomes for the same account.
   *
   * The status API wins, because a signature proves the caller and not the content,
   * so no tier is granted. That is the safe direction and also a stranding risk: if
   * the webhook was right, the customer is approved at 9PSB and sitting on their old
   * tier, their screen reads "still reviewing", and nothing polls upgrade_status on a
   * schedule. Most likely a read-after-write lag between their notification and their
   * status API, which their own retry should resolve — but it has to be visible in
   * case it does not.
   */
  | "kyc_upgrade_status_disagreement"
  /*
   * A customer revealed their own full PAN and CVV.
   *
   * The credentials are never logged — that is the PCI violation the reveal
   * endpoint exists to avoid — but the FACT of a reveal is what a customer
   * disputing a fraudulent charge needs, and what shows whether a stolen session
   * was used to lift a card credential. Legitimate and common, so "low"; its value
   * is as a trail, not an alert.
   */
  | "card_credentials_revealed"
  | "card_pin_set"
  /**
   * A card PIN was refused because it matched the customer's transaction PIN.
   *
   * Recorded because it is a near miss worth seeing in aggregate, not a failure:
   * it means a customer was about to hand the code that moves their money to every
   * ATM and POS terminal they use. A spike suggests the two PINs are not being
   * distinguished clearly enough in the UI.
   */
  | "card_pin_rejected_same_as_transfer_pin"
  | "card_controls_updated"
  | "card_token_revoked"
  // Card termination is irreversible at the issuer, so both the successful action
  // and a failed PIN step-up against it are worth recording.
  | "card_terminated"
  | "card_terminate_bad_pin"
  | "admin_card_view"
  // Account closure is irreversible after the cancellation window and is a common
  // objective of a session takeover, so both the request and its cancellation are
  // recorded. "requested" is high: if the owner did not ask for it, this is the
  // event that shows when it started.
  | "account_deletion_requested"
  | "account_deletion_cancelled"
  | "account_restricted"
  | "pin_set"
  /** A wrong password while setting a PIN with no current PIN to prove. Repeats mean someone is guessing. */
  | "pin_set_password_rejected"
  | "pin_reset_otp_sent"
  | "pin_reset"
  | "compliance_override"
  | "str_export"
  // A payment refused by the fraud engine. Critical: this is money the customer
  // tried to move and we stopped, so it must be findable both for investigating
  // real fraud and for spotting a rule that is misfiring on legitimate customers.
  | "fraud_block"
  // The fraud engine itself failed. It fails OPEN, so this event is the only
  // signal that payments are currently going through unscored.
  | "fraud_engine_error"
  /*
   * Provisioning was handed an account number that ANOTHER active account already
   * holds, and refused to attach it.
   *
   * Critical, and the most serious event in this file after a break-glass reset. It
   * means the provider has issued a NUBAN that is already live on this platform, so
   * until it is investigated there is a number in existence that two parties could
   * believe is theirs. No account was created — the customer is left without one,
   * which is recoverable — but somebody must find out why the provider reissued it.
   */
  | "virtual_account_number_collision"
  /*
   * The database is NOT enforcing account-number uniqueness — the unique index is
   * absent, because conflicting rows are blocking its creation.
   *
   * Critical because it is the enforcement layer itself being down. The application
   * guards still hold money rather than misdirecting it, so this is not an emergency
   * in the "money is moving wrongly" sense; it is an emergency in the "the last line
   * of defence is not there" sense, and it will not fix itself.
   */
  | "account_uniqueness_unenforced"
  /*
   * Real money arrived that cannot be attributed to exactly one customer, and has
   * been placed in the suspense account instead of being credited.
   *
   * Critical because it is a customer's deposit sitting in limbo. Every hour it stays
   * there is an hour somebody is asking where their money is. It is raised on the
   * FIRST quarantine only, not on the provider's redeliveries, so it pages once per
   * stuck payment rather than once per retry.
   */
  | "inbound_credit_quarantined"
  // A card freeze/unfreeze/terminate could not be confirmed with the issuer. The
  // card is left in a protected pending state, but somebody must know that the
  // card may still be live at the issuer.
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
  // Recorded because acquiring the highest privilege in the system used to leave
  // no trace at all, and because the matched address was previously a hardcoded
  // default rather than something an operator had chosen.
  | "admin_privilege_bootstrapped"
  /*
   * A staff member's own name was changed after review. `high` on approval, because a renamed staff
   * account changes what every past audit line resolves to — see `admin_name_change_requests`.
   */
  | "admin_staff_name_reviewed"
  /*
   * A phone number was verified with the configured sandbox code rather than a
   * real SMS. High severity and deliberately noisy: it is a verification bypass,
   * it is active on a production host while Termii is unconfigured, and without
   * this event an account verified this way is indistinguishable afterwards from
   * one verified properly.
   */
  | "phone_verified_via_sandbox_code"
  /*
   * ── THE OPERATIONAL ALERTS, MOVED OFF EMAIL ──────────────────────────────────
   *
   * These four were staff emails sent straight from the reconcilers, bypassing this module and
   * therefore bypassing everything it had learned: no coalescing, no severity threshold, no
   * NEVER_EMAIL list. The stuck-transfer one looped over every admin from a five-minute cron with no
   * dedupe at all, so a single transfer pending for 215 minutes produced 32 emails per admin and kept
   * going — which consumed 80% of a 100-a-day Resend quota that CUSTOMERS depend on for password
   * resets, OTPs and debit alerts.
   *
   * They are security-event types now so they land in `security_events`, which the admin panel already
   * serves at `GET /api/admin/security-events` and renders in `SecurityEventLog.tsx`. Same information,
   * durable and queryable, in the place an operator is already looking.
   *
   * Severities are chosen by whether a HUMAN has to act:
   *   · `transfer_refund_awaiting_approval` is critical — money is still and only a person can move it.
   *   · `transfer_stuck_pending` is high — the reconciler is still working on it.
   *   · `provider_float_low` is high — it stops new cards being issued.
   *   · `reconciliation_mismatch` is high — the ledger and the gateway disagree.
   */
  | "transfer_stuck_pending"
  | "transfer_refund_awaiting_approval"
  | "provider_float_low"
  | "reconciliation_mismatch"
  /*
   * The double-entry journal failed one of its own invariants.
   *
   * Raised by `ledgerVerifySweep.ts`, which carries the reasoning for each kind. Severity is
   * passed per finding rather than taken from the map below, because the six kinds are not
   * equally serious: a corrupt trial balance, a one-legged internal transfer, a negative derived
   * customer position or a wallet the journal cannot account for are `critical` — each means
   * either money that moved with no record or a book that is not a book. A stale balance cache or
   * a row the poster could not place is `high`: wrong and material, but no live route to loss.
   *
   * `critical` in the map is the safe default, so a future caller that omits the severity gets
   * the loudest reading rather than the quietest.
   *
   * This type exists because verification previously ran once at boot and produced one
   * `logger.error`. The ₦5,000 continuity break stayed open for five days for exactly that
   * reason — the finding was never a work item anybody was holding.
   */
  | "ledger_verification_failed"
  /*
   * The VTpass prepaid float reconciliation found something.
   *
   * Raised by `vas/vtpassSweep.ts`. Severity is per finding: `critical` when a vend FAILED and we were
   * charged anyway, or a customer was refunded while the provider cost still stands — both are real
   * money gone with nothing delivered, and the two are not the same event. `high` for a missing or
   * duplicated cost row, a journal disagreement, or no provider balance snapshot at all: wrong and
   * material, with no live route to loss.
   *
   * Note what this event does NOT mean. It is never raised because the float's absolute level
   * disagrees with VTpass's own balance — that difference contains every manual top-up ever made, and
   * nothing records those, so it is reported as an unexplained delta rather than alarmed on.
   */
  | "vas_prepaid_reconciliation_failed"
  /*
   * A provider float's OPENING POSITION was pinned automatically from the provider's own reported
   * balance — the sandbox-to-production cutover.
   *
   * Raised by `vas/openingPosition.ts`, once per float per environment for the life of the system. It
   * is on the security trail rather than only in the top-up table because it is the single place where
   * a figure becomes financial evidence with no human entering it: the amount is the provider's reply,
   * captured behind four gates (the provider reports its own balance, the deployment is unambiguously
   * production, the call succeeded, and no position is already pinned).
   *
   * `high`, not `critical`. Nothing is wrong — this is the intended transition, and the event exists so
   * that the moment a float acquired its starting point is auditable after the fact rather than
   * reconstructed from row timestamps. A REFUSED cutover is not this event; that shows up as the
   * reconciliation continuing to report no anchor.
   */
  | "vas_float_cutover_captured"
  /*
   * A provider float's balance went UP between two authoritative snapshots by more than the top-ups
   * attested for that window.
   *
   * Money arriving in the float that nobody recorded. Raised by `vas/vtpassSweep.ts`, and it is
   * deliberately a FINDING rather than a correction: the increase is real and its amount is known, but
   * its provenance is not, and creating a top-up row from the delta would manufacture the attestation
   * this system exists to require. Somebody supplies the bank reference; the delta never becomes an
   * entry on its own.
   *
   * `high` — the float is understated in our books, which misstates the asset, but no customer money is
   * at risk and no path to loss is open.
   */
  | "vas_float_unattested_increase"
  /*
   * 9PSB posted something that looks like a §9b account-upgrade notification and we could
   * not read it.
   *
   * Raised by `webhooks/PsbInboundWebhook.ts` when an upgrade-shaped payload carries an
   * account number or a status but not both, after the documented shape and the obvious
   * naming variants have all been tried.
   *
   * `high`, and it deserves the level: the delivery is acked `200` — a shape that will not
   * parse now will not parse on the tenth retry either, and refusing it would trade a
   * silent loss for a retry storm that still loses the outcome — so this event is the ONLY
   * active signal that approvals are being dropped. Every customer approved in that shape
   * is stranded on their old tier until somebody widens the parser or asks 9PSB what
   * changed.
   */
  | "kyc_upgrade_webhook_unparsed"
  /*
   * A provider sent a CREDIT we understood, carrying an amount, with no reference we can key on.
   *
   * Raised by `webhooks/handleInboundWebhook.ts`. Distinct from `webhook_unrecognised_money`,
   * which is a payload we could not classify at all — this one classified fine as a credit and
   * simply has nothing durable to deduplicate or requery against.
   *
   * `critical`, because until this guard existed the outcome was the worst available: several
   * provider parsers fell back to an empty-string reference, an empty string is falsy, and the
   * pipeline therefore treated a real inflow as "nothing to do" — acked `200`, no credit, no
   * quarantine, no alert. The provider counts it delivered and stops retrying, so a customer's
   * deposit is gone with only a receipt row reading `ignored` to show for it. It is now refused
   * with a `503` so the delivery stays in the provider's retry queue.
   */
  | "webhook_money_without_reference"
  /*
   * A provider sent a webhook that PASSED authentication and that we then could not act on.
   *
   * Raised by `webhooks/swervWebhook.ts` when the card issuer delivers an authenticated payload
   * with no `event` field to dispatch on. Separate from the unauthenticated failures, and that
   * distinction is the point: this caller holds a valid credential, so it is almost certainly the
   * real provider having changed something rather than somebody probing.
   *
   * `high`. The delivery is acked — a retry will not add the missing field — so this event is the
   * only signal that card settlements or state changes are being discarded. It would otherwise
   * appear as those events quietly ceasing to arrive, which is indistinguishable from a quiet
   * period.
   */
  | "webhook_authenticated_but_unhandled"
  /*
   * A payment provider's verification response did not carry the metadata we
   * attached when we started the payment.
   *
   * The card-funding route uses `metadata.userId` to prove a reference belongs to
   * the caller before crediting a wallet. It now falls back to the account
   * fingerprint built into our own reference, so nothing is credited unchecked —
   * but this event is the only signal that the provider's contract has changed
   * under us, and it should be investigated rather than absorbed.
   */
  | "provider_metadata_missing"
  /*
   * Facial verification outcomes.
   *
   * A pass is recorded as well as a failure because a facial check can restore
   * access to a locked account: "who got back in, when, and on what evidence" is
   * the question an investigation asks, and only recording failures cannot answer
   * it. High severity on the pass for the same reason.
   */
  | "facial_verification_passed"
  | "facial_verification_failed"
  /*
   * A lockout expired but the password alone no longer restores access — the
   * account now needs a facial check. Recorded so that a customer stuck at this
   * gate is visible to support without them having to describe it.
   */
  | "facial_verification_required"
  /* A login arrived from a device or network we have not seen for this account. */
  | "device_step_up_required"
  /* A recognised device was added to the account's known set after a step-up. */
  | "device_recognised"
  /**
   * A caller tried to bind a device id no client could have produced, and it was refused.
   *
   * Added after one of these bound a live account to `kiro-diagnostic-1` — a hand-written id from a
   * diagnostic run against production. Binding accepted it, overwrote the customer's real
   * `bound_device_id`, issued the request-signing secret to a device that does not exist and evicted
   * their sessions, so every transfer and card withdrawal failed for six days.
   *
   * `medium`, and its own type rather than folded into `device_step_up_required`: this is not a
   * customer's device behaving unusually, it is a CALLER sending something impossible. One of these
   * means a script is pointed at production; a run of them from one ip means somebody is trying to
   * pin accounts to a device id they chose. Neither reading is visible if it is logged as a step-up.
   */
  | "suspicious_device_binding"
  /*
   * ── Biometric quick sign-in (see biometricAuth.ts) ────────────────────────
   *
   * A device-bound token that stands in for the PASSWORD factor, so every event
   * in its lifecycle is an event in the lifecycle of a credential.
   */
  /* A device was granted a token that can later sign in without a password. */
  | "biometric_login_enrolled"
  /*
   * A presented token was refused.
   *
   * Severity is raised to "high" by the caller for a device mismatch
   * specifically: a legitimate device never presents another device's token, so
   * that case is a compromise indicator rather than a stale credential.
   */
  | "biometric_login_refused"
  /* A session was created from a biometric token rather than a password. */
  | "biometric_login_success"
  /* The customer turned quick sign-in off, or a credential change revoked it. */
  | "biometric_login_revoked"
  /*
   * A sign-in arrived carrying a different account's bearer token, and that account's token
   * family was revoked so it cannot keep authenticating on this handset. Expected once per
   * account switch on an app build that predates the client-side fix; a steady stream after
   * that build is out means something is still leaving the old pair behind.
   */
  | "bearer_family_retired_on_account_switch"
  /*
   * ── Biometric approval of the TRANSACTION PIN (see biometricPin.ts) ────────
   *
   * A separate credential from quick sign-in above, and a more consequential one:
   * it is a shortcut to the money-out gate rather than to the password. Kept as
   * distinct event types precisely so an investigator can tell "a handset was given
   * the ability to approve payments" apart from "a handset was given the ability to
   * sign in" — they carry different risk and would be indistinguishable if the
   * lifecycle reused the sign-in event names.
   */
  /* A device was granted a credential that can approve debits without the PIN. */
  | "txn_biometric_enrolled"
  /*
   * A presented payment token was refused.
   *
   * Escalated by the caller: "high" for a device mismatch, and "critical" when a
   * token was presented by a session belonging to a DIFFERENT account — the only
   * innocent explanation for which is a bug in our own client, and the guilty one
   * is an attempt to debit the wrong wallet.
   */
  | "txn_biometric_refused"
  /* A biometric approval grant was minted for a specific action. */
  | "txn_biometric_authorized"
  /* The customer turned biometric approval off, or a PIN change revoked it. */
  | "txn_biometric_revoked"
  /*
   * ── WebAuthn/Passkey step-up for the TRANSACTION PIN, on web ────────────────
   *
   * The web equivalent of the txn_biometric_* events above — see webauthn.ts.
   */
  /* A passkey was registered (or re-registered, replacing the previous one). */
  | "webauthn_registered"
  /* A presented assertion or grant nonce was refused. */
  | "webauthn_refused"
  /* A WebAuthn grant was minted for a specific action, after a verified assertion. */
  | "webauthn_authorized"
  /* The customer turned passkey step-up off, or a PIN change revoked it. */
  | "webauthn_revoked"
  /*
   * A money-moving request carried a signature that did not verify against the
   * account's enrolled device secret — wrong device, stale timestamp, or the
   * signature itself did not match. See requestSigning.ts. Never fired for an
   * account with no secret enrolled at all; that is the ordinary unsigned path
   * this feature phases in around, not a rejection.
   */
  | "request_signature_rejected"
  /*
   * Outgoing transfers were held after a sensitive credential change. The hold is
   * the control that breaks the change-credential-then-drain sequence, so each
   * application is worth a record.
   */
  | "transfer_hold_applied"
  /* A money-out request was refused because a hold was in force. */
  | "transfer_hold_enforced"
  /* A money-out request was refused by a velocity cap (count or volume). */
  | "velocity_limit_enforced"
  /**
   * An administrator applied or lifted Post No Debit.
   *
   * Recorded separately from the refusals it causes: one is a decision a named human
   * made, the other is its consequence happening repeatedly. Conflating them would make
   * "who restricted this account and when" a search through hundreds of refusal rows.
   */
  | "pnd_applied"
  | "pnd_lifted"
  /**
   * An admin reconciled a stuck pending transfer as "failed, already refunded elsewhere".
   *
   * Record-only — it moves no money — but it takes a transfer off the review queue on the
   * operator's assertion that the customer was already made whole. `high`, and always queued,
   * because that is exactly the action that could be misused to hide a genuinely unresolved
   * transfer, so it must never be silent: every use is reviewable here with the reason and actor.
   */
  | "transfer_resolved_externally"
  /**
   * A money-out request was refused because Post No Debit is in force.
   *
   * NOT logged as `velocity_limit_enforced`, which is what it would have been under the
   * previous catch-all branch in enforceKycLimits. A compliance restriction filed under
   * a velocity cap is a restriction nobody will find when they search for it.
   */
  | "pnd_enforced"
  /*
   * A money-out request was refused because the session had been idle too long to
   * authorise a payment without re-entering the PIN.
   */
  | "step_up_idle_reauth_required"
  /**
   * A customer's browser hit an unrecoverable render error and showed the fallback screen.
   *
   * ## Why this is in the security event log rather than a new table
   *
   * Not because a render crash is a security problem — it usually is not. Because this
   * table is the one place that already has the three properties this needs: it is
   * append-only, it is bounded and indexed, and an operator can already read it. A new
   * `client_errors` table would need its own migration, its own retention policy and its
   * own admin screen to be worth anything, and it would still be answering the same
   * question: "what broke, for whom, and when".
   *
   * ## Why it exists at all
   *
   * The error boundary reported to `console.error` and nowhere else. `console` is on the
   * customer's machine, so in practice a crash was reported to nobody: the only signal
   * reaching us was a customer saying they saw a grey screen, with no error, no stack and
   * no route. That is not a diagnosable position, and it is the reason the "Something went
   * wrong" screen could persist across several deploys without anyone knowing what it was.
   *
   * ## Severity is deliberately low
   *
   * `low` means `sendCriticalAlert` is never reached, so a crash loop in one customer's
   * browser can never mail the operator — and this endpoint is unauthenticated and
   * client-driven, which is exactly the shape that should never be able to spend the
   * shared email quota. It is also listed in NEVER_EMAIL so that stays true even if a
   * caller passes an explicit severity.
   */
  | "client_error"
  /**
   * A customer confirmed an action inside Fin and it was carried out.
   *
   * Fin's actions write configuration — a budget, a goal, an Auto Fund schedule, a future-dated
   * bill — and until now nothing recorded that they had happened at Fin's suggestion. That is the
   * gap this closes: if a customer disputes a schedule, the first question is where it came from,
   * and "they confirmed it in Fin at this time" is the answer.
   *
   * `low`, because the ordinary case is a customer doing something entirely normal. It is recorded
   * for the trail, not for an alert, and the financial detail lives in the record's own table
   * (`vault_auto_fund_config_versions` for a schedule) rather than being duplicated into `details`.
   */
  | "fin_action_executed"
  /**
   * A confirmed Fin action did not complete.
   *
   * Separated from the success case so a run of failures is visible on its own — a customer
   * repeatedly failing to set something up is a product problem, and it is invisible if it shares
   * an event type with every success.
   */
  | "fin_action_failed"
  /**
   * An action kind that is not on Fin's allowlist was submitted for execution.
   *
   * This should be unreachable through the app: the client confirms an id, and the id's kind was
   * written by the server when the action was offered. So a hit here means a crafted request or a
   * bug that invented a kind, and `high` is right for both — it is the signal that something tried
   * to make Fin do something it is not permitted to do.
   */
  | "fin_action_forbidden";

export type Severity = "low" | "medium" | "high" | "critical";

export const SEVERITY_MAP: Record<SecurityEventType, Severity> = {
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
  /*
   * High, not medium. A stalled reconciler means money or compliance state is drifting and nothing
   * else will report it — the failure mode is silence, which is why it needs a severity that is
   * actually looked at.
   */
  scheduled_job_failing: "high",
  // The issuer's own risk system firing on a live card. High: it means somebody
  // attempted a transaction the issuer considered fraudulent.
  card_fraud_decline: "high",
  /*
   * Medium, not high. The card is already frozen, so nothing further is at risk; this asks a
   * human to decide whether anything beyond the freeze is warranted. Raising it to high would
   * put it alongside fraud in the queue and make the queue less useful.
   */
  card_repeated_decline_review: "medium",
  api_abuse: "high",
  /*
   * `medium`. No money moves at the wrong price — the catalogue figure is what gets debited —
   * so this is a correctness signal, not an active loss. It earns more than `low` because the
   * benign reading (a stale client build) and the hostile one (a client probing whether the
   * server accepts a price it chose) look identical in a single event and are only
   * distinguishable as a pattern.
   */
  cable_price_mismatch: "medium",
  /*
   * `low` — recorded, never emailed. A refunded bill is self-correcting: no vend, money returned,
   * nothing for a human to do. `reportRefundedBill` overrides to `high` when the refund itself
   * failed, which is the only variant that leaves a customer short. See the type's docblock.
   */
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
  /* Still selling. Kept BELOW critical so it stays distinguishable from an empty float. */
  voucher_float_low: "high",
  admin_suspicious: "critical",
  admin_forbidden: "critical",
  /* Legitimate authority, deliberately exercised — but the one event an auditor will search for. */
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
  // The money IS back; only the row update failed. Never refund again. See the union member.
  card_funding_auto_refund_bookkeeping_failed: "critical",
  card_fx_unconfigured: "critical",
  card_ledger_reversal_proposed: "high",
  card_ledger_reversal_executed: "critical",
  card_webhook_deferred: "low",
  card_webhook_deferred_expired: "high",
  card_funding_reconciliation_sla_breached: "high",
  /*
   * The default for the type. `cards/driftSweep.ts` passes an explicit severity per finding —
   * `critical` when the stored balance exceeds the issuer's, `high` otherwise — so this is the
   * floor rather than the whole story.
   */
  card_balance_drift: "high",
  wallet_balance_drift: "high",
  card_termination_blocked_balance: "high",
  /*
   * Medium, not high: a reveal is a legitimate, expected part of doing support work, and
   * paging somebody every time an agent looks up a phone number would train them to
   * ignore the alerts that matter. It is recorded so the pattern can be reviewed — one
   * reveal is work, two hundred in an afternoon is an incident.
   */
  admin_pii_unmask: "medium",
  /*
   * Low. A successful lookup is the ordinary first step of nearly every support call, so
   * anything higher would bury the events that matter — and unlike a PII reveal it exposes
   * nothing new. The value is entirely in the rate.
   */
  admin_customer_lookup: "low",
  /*
   * Low. It happens once per merchant in the ordinary course of business, so paging on
   * it would be noise. The value is in being able to answer "which account was this TIN
   * attached to, and when" after the fact — a question that only gets asked when
   * something has already gone wrong.
   */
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
   * Medium. On an installation that runs on ADMIN_USER_ID day to day this fires on
   * every request, so paging on it would be useless; the value is in the record and
   * in noticing it arriving from an address nobody recognises. Migrating the operator
   * onto a database super-admin flag is what makes this event rare enough to alarm on.
   */
  admin_bootstrap_role_use: "medium",
  admin_ip_refused: "high",
  admin_dual_control_refused: "high",
  // The REFUSAL of a critical action with no second approver: expected, and actionable only
  // in that it tells the operator to invite/grant a second admin. Downgraded from critical
  // because it no longer means the action went through — an executed override now has its own
  // event below, and leaving both at critical would bury the one that matters.
  admin_dual_control_sole_administrator: "medium",
  admin_emergency_override: "critical",
  // A projection bug, not an intrusion — but it silently blanks encrypted PII for every
  // customer that call site serves, so it must not sit at "low" where it would never be read.
  pii_date_of_birth_not_projected: "medium",
  // The key is wrong. Every affected customer looks like they have no date of birth.
  pii_date_of_birth_undecryptable: "high",
  /*
   * "low" by default, escalated to "high" by the caller when the address moved to a
   * DIFFERENT network.
   *
   * It was "high" unconditionally, and fired on every admin API request. Carrier NAT
   * reassigns a mobile operator's public address every few minutes, so a legitimate
   * administrator using the console produced a continuous stream of HIGH alerts about
   * their own session — hundreds of emails, each describing something the system had
   * already decided to honour by design.
   *
   * That is not a stricter posture, it is a weaker one. It exhausts the alerting quota
   * that a real incident needs, and it teaches the only person who reads these emails
   * that they are noise. An alert nobody can act on, about a decision already taken,
   * should not be an alert.
   *
   * Every drift is still recorded in `security_events`, which is what "which addresses
   * has this session been used from" actually needs. See `sameAdminNetwork` for where
   * the escalation is decided.
   */
  admin_session_ip_drift: "low",
  admin_webauthn_register_fail: "medium",
  // A failed assertion is either a wrong key or a forgery attempt; the caller is told
  // nothing either way, so the log is the only place the difference is visible.
  admin_webauthn_auth_fail: "high",
  // Low: this is the successful, expected path. It is recorded because "which key signed
  // in, from where" is the question asked after a device is lost.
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
  // Every approved customer stuck on Tier 1 until someone reads this. Alerts.
  kyc_upgrade_status_unrecognised: "high",
  /*
   * The customer is already fixed, so this is not urgent for them — but it means a
   * webhook was lost, and the same delivery path carries wallet credits. "medium"
   * puts it in the admin feed where a pattern is visible, without paging anyone for
   * a single dropped message.
   */
  // Sandbox KYC self-approval config found in a live environment. Alerts.
  kyc_upgrade_self_approval_blocked: "critical",
  kyc_upgrade_reconciled: "medium",
  // A customer locked out of their own KYC for weeks, invisible to staff. Alerts.
  kyc_upgrade_stuck_pending: "high",
  // A possibly-approved customer left on their old tier. Alerts.
  kyc_upgrade_status_disagreement: "high",
  card_credentials_revealed: "low",
  card_pin_set: "low",
  // The refusal worked, so nothing is wrong — but it is worth more than "low",
  // because it is the customer trying to widen the blast radius of their own
  // money-moving PIN.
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
  pin_reset: "low",
  compliance_override: "high",
  str_export: "medium",
  fraud_block: "critical",
  fraud_engine_error: "high",
  // All three of these mean the one-number-one-owner invariant is in question.
  // Nothing about them is routine, and each needs a human the same day.
  virtual_account_number_collision: "critical",
  account_uniqueness_unenforced: "critical",
  inbound_credit_quarantined: "critical",
  card_provider_sync_failed: "critical",
  card_state_diverged: "high",
  card_auto_frozen: "high",
  device_compromise_reported: "critical",
  admin_cards_frozen: "high",
  admin_cards_unfrozen: "medium",
  // A successful break-glass reset is always critical — it must page a human.
  admin_force_reset_used: "critical",
  // A failed attempt means someone is probing the break-glass secret.
  admin_force_reset_fail: "critical",
  // Someone hit the endpoint while it was disabled/misconfigured.
  admin_privilege_bootstrapped: "critical",
  /* A renamed staff account changes what every past audit line resolves to. */
  admin_staff_name_reviewed: "high",
  // Operational alerts, moved off email onto the panel. See the type declarations for the reasoning.
  transfer_stuck_pending: "high",
  transfer_refund_awaiting_approval: "critical",
  provider_float_low: "high",
  reconciliation_mismatch: "high",
  // Default only. The sweep passes an explicit severity per finding; see the union member.
  ledger_verification_failed: "critical",
  vas_prepaid_reconciliation_failed: "high",
  // The intended production transition, recorded so it is auditable — not a fault.
  vas_float_cutover_captured: "high",
  vas_float_unattested_increase: "high",
  // Approvals are being silently dropped while this fires. See the union member.
  kyc_upgrade_webhook_unparsed: "high",
  // A real inflow that could not be keyed, and was therefore silently dropped. See the union member.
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
   * Enrolling is a deliberate act by an authenticated customer, and revoking is
   * them turning it off — both are records rather than concerns. A refusal is
   * usually just a stale token, so "low" by default; the caller escalates the
   * device-mismatch case to "high" explicitly.
   */
  biometric_login_enrolled: "low",
  biometric_login_refused: "low",
  biometric_login_success: "low",
  biometric_login_revoked: "low",
  bearer_family_retired_on_account_switch: "low",
  /*
   * Biometric approval of the transaction PIN. Enrolling and revoking are "medium"
   * where the sign-in equivalents are "low": these change what can move money
   * without the PIN, so they are the events an investigator wants surfaced when
   * reconstructing an unauthorised debit. A refusal is usually a lapsed credential,
   * so "low" by default, escalated by the caller. A grant is routine — it happens
   * on every biometric payment — so "low", and it is a record rather than a concern.
   */
  txn_biometric_enrolled: "medium",
  txn_biometric_refused: "low",
  txn_biometric_authorized: "low",
  txn_biometric_revoked: "medium",
  /*
   * Default "low" — the common case is a stale timestamp from clock skew or a
   * client that has not yet enrolled a secret hitting an edge in the rollout.
   * The caller escalates to "high" specifically for a device mismatch, which is
   * the one reason a signature fails that has no innocent explanation: a
   * legitimate device never presents another device's secret.
   */
  request_signature_rejected: "low",
  /*
   * WebAuthn/Passkey step-up (see webauthn.ts) — the web equivalent of the
   * txn_biometric_* events above. Same severities, same reasoning: enrolling
   * and revoking change what can move money without the PIN, so "medium";
   * routine grants and their refusals are "low" by default.
   */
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
  // See the note on the union member: low is what keeps this off the email channel.
  client_error: "low",
  /*
   * Fin's own actions. The two ordinary outcomes are `low` — a customer setting up a budget is
   * not an incident, and these are recorded for the audit trail rather than for an alert.
   *
   * `fin_action_forbidden` is `high` because it should be unreachable: the client confirms an
   * action id whose kind the server itself wrote, so a disallowed kind arriving for execution
   * means a crafted request or a bug that invented one. Either is worth waking someone for.
   */
  fin_action_executed: "low",
  fin_action_failed: "low",
  fin_action_forbidden: "high",
  admin_force_reset_blocked: "high",
  /*
   * High: while this is true, every event the provider sends is being rejected, so card
   * settlements and status changes are silently not arriving. It is a real outage of an
   * inbound path, even though the cause is a missing variable rather than an attack.
   */
  webhook_secret_missing: "high",
};

/**
 * How long one alert subject stays coalesced.
 *
 * Long enough that a condition repeating on every request produces one email rather
 * than hundreds; short enough that a genuinely new incident is not sat on. Thirty
 * minutes is also comfortably inside the window in which somebody would act on a real
 * alert, so nothing urgent is meaningfully delayed.
 */
const ALERT_COALESCE_WINDOW_MS = 30 * 60 * 1000;

/**
 * Types whose window is longer, because the CONDITION lasts longer than 30 minutes.
 *
 * Thirty minutes is tuned for something that repeats per request. It is the wrong number
 * for a state that persists for days and is re-detected on a schedule: an hourly cron
 * finding the same stuck upgrade produced one email every hour, indefinitely, and a
 * provider retrying a webhook we cannot authenticate produced one per retry. Between them
 * they exhausted a month's send quota — which is worse than no alerting at all, because a
 * saturated channel drops the alert that mattered and teaches the reader to ignore the rest.
 *
 * The test for putting a type here: would a human do anything differently on the second
 * email? For a Tier 2 upgrade that has been stuck for five days, or a secret that is still
 * not set, the answer is no — one a day says the same thing and stays readable.
 */
const ALERT_COALESCE_WINDOW_OVERRIDES: Partial<Record<SecurityEventType, number>> = {
  /*
   * A stuck upgrade is re-detected every hour by `cron:kyc-upgrade-reconcile` and stays
   * true until somebody chases 9PSB or clears `identityStatus`. Five days pending emailed
   * roughly 120 times about one account.
   */
  kyc_upgrade_stuck_pending: 24 * 60 * 60 * 1000,
  /*
   * The provider decides the retry cadence, so this is bounded by them and not by us.
   * Daily is enough to keep an unset secret visible without competing with real events.
   */
  webhook_secret_missing: 24 * 60 * 60 * 1000,
};

/** The coalescing window for one event type. */
function coalesceWindowFor(type: SecurityEventType): number {
  return ALERT_COALESCE_WINDOW_OVERRIDES[type] ?? ALERT_COALESCE_WINDOW_MS;
}

/**
 * Highest number of distinct alert subjects tracked at once.
 *
 * A bound is required because the key includes the user id: without one, an attacker
 * who could provoke a high-severity event while varying the account would grow this map
 * until the process ran out of memory — turning an alerting improvement into a denial of
 * service. When the cap is reached the oldest entries are dropped, which at worst means
 * an extra email.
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
 * Should this occurrence send an email, and what was suppressed since the last one?
 *
 * ## Why the alert channel needs this at all
 *
 * Every high or critical event sent an email, with no coalescing of any kind. That is
 * fine for events that happen once — a break-glass reset, a card issuer disagreement —
 * and it is actively harmful for anything that can repeat, because the alert channel is
 * a shared, rate-limited resource. One recurring condition exhausts the sending quota
 * and then NOTHING gets through, including the events that would have mattered.
 *
 * `admin_session_ip_drift` is what proved it: fired per request, on every admin API call
 * from a mobile network whose carrier reassigns the public address every few minutes. The
 * operator received hundreds of identical HIGH alerts about their own legitimate session,
 * which is worse than no alert — it trains the reader to ignore the channel, and it burns
 * the quota that a real incident needs.
 *
 * ## Why the key is (type, user) and not the whole event
 *
 * The IP and endpoint are deliberately NOT in the key. Including them would defeat the
 * point in exactly the cases that flood: carrier NAT changes the address every few
 * minutes and an admin browsing the console hits a different endpoint every click, so
 * each occurrence would look unique and email anyway. "This kind of problem, with this
 * account" is the granularity a human acts on.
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

/** Test seam — the coalescing cache is process-global and would leak between tests. */
export function __resetAlertCoalescingForTests(): void {
  recentAlerts.clear();
}

/**
 * Event types that are RECORDED but must never generate an email, whatever their severity.
 *
 * ## Why a hard list, on top of the severity and the coalescing
 *
 * `admin_session_ip_drift` was reclassified to "low" and the alert channel was given a
 * 30-minute coalescing window — and the administrator kept receiving batches of HIGH
 * alerts about their own legitimate session. Whatever the cause in any given deployment
 * (a stale release still serving, a caller passing an explicit severity, more than one
 * process each holding its own coalescing map), the shape of the problem is that this
 * event's noise depends on several things all being right at once.
 *
 * So it is stated once, unconditionally: this type does not email. A caller can raise it
 * at any severity, from any number of processes, and no mail is sent. The event is still
 * written to `security_events` in full, which is where "which addresses has this session
 * been used from" is answered — the alert was never what made that question answerable.
 *
 * Only put a type here when the answer to "could a human act on this email?" is no.
 */
const NEVER_EMAIL: ReadonlySet<SecurityEventType> = new Set([
  /*
   * The session was HONOURED. Under the default binding mode a changed address is not a
   * refusal — carrier NAT reassigns a mobile administrator's public address every few
   * minutes — so this email reports a decision already taken, on every request, and asks
   * for an action that does not exist. It is the definition of an alert nobody can act on,
   * and its volume was crowding out the alerts that matter.
   *
   * To actually BLOCK on this, set ADMIN_SESSION_IP_BINDING=strict — that is the control.
   * An email is not one.
   */
  "admin_session_ip_drift",
  /*
   * Raised from an UNAUTHENTICATED, client-supplied endpoint. Anything with that shape
   * must not be able to reach the email channel, whatever severity a caller passes:
   * otherwise a loop in one browser — or one script — spends the sending quota that a
   * real incident needs. `SEVERITY_MAP` already says `low`, which is enough today; this
   * entry is what makes it stay true if somebody later raises it explicitly.
   *
   * The operator still sees these. They are written to `security_events` in full, which
   * is where "what is crashing in production" is answered — a per-occurrence email was
   * never the right channel for a browser error anyway.
   */
  "client_error",
  /*
   * Fin's routine action outcomes. A customer can confirm several in a sitting, and each one is
   * an ordinary use of the product — mailing them would bury a real incident under a log of
   * people setting budgets. They are queryable in `security_events`, which is the right channel.
   *
   * `fin_action_forbidden` is deliberately NOT here: that one should never fire, and if it does
   * somebody needs to know.
   */
  "fin_action_executed",
  "fin_action_failed",
]);

/** Severities in order, so a threshold can be compared numerically. */
const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * The lowest severity that may reach the email channel.
 *
 * ## Why the default moved from `high` to `critical`
 *
 * Every high or critical event emailed the operator's personal inbox. In practice that
 * inbox became the security console: `kyc_upgrade_stuck_pending` and
 * `webhook_secret_missing` are both `high`, both describe conditions that persist for days,
 * and both were arriving repeatedly — the reported complaint was receiving them at all,
 * when the admin panel is where they belong.
 *
 * The two throttles already in place are not enough, and cannot be. Coalescing lives in a
 * per-process `Map`, so N replicas send N emails per window; and the severity map is one
 * `options.severity` override away from being bypassed at any call site. Both are
 * mitigations for volume. Neither addresses the actual question, which is whether an email
 * is the right channel for this class of event at all.
 *
 * It is not. An email is a push into somebody's day, so it should be reserved for the
 * things where a delay until somebody next opens the console is itself the problem — a
 * break-glass admin reset, a quarantined inbound credit, an account-number collision. Those
 * are `critical`. A stuck KYC upgrade and an unset webhook secret are real and need doing,
 * but they need a queue, not an interruption, and they now have one: the Security tab shows
 * unacknowledged counts and every event is recorded exactly as before.
 *
 * ## Configurable, because this is an operational judgement
 *
 * `SECURITY_ALERT_EMAIL_MIN_SEVERITY` accepts a severity name, or `none` to disable
 * security email entirely. Unset means `none` — see the note in the function. A value that
 * is set but unrecognised is a different case and is treated differently: it falls back to
 * `critical` and says so on the console, because a typo must not silently switch off a
 * channel somebody was evidently trying to configure.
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
   * ── SET BUT UNRECOGNISED IS NOT THE SAME AS UNSET ────────────────────────────
   *
   * Somebody wrote a value here, so somebody was configuring the email channel on purpose, and
   * the one outcome that must not follow from their misspelling is silence. `nome` resolving to
   * "disabled" is unrecoverable in practice: no email is exactly what a working `none` looks
   * like, so nothing about the system would ever reveal the mistake.
   *
   * So this case fails towards alerting — `critical`, the paging default from before staff mail
   * moved to the panel — and it is loud about why. Being wrongly emailed about critical events
   * is a nuisance that announces itself and takes one line of config to fix. Wrongly hearing
   * nothing does not announce itself at all.
   *
   * Deliberately NOT the unset default: an operator who wants panel-only already has `none`,
   * and folding these two cases together is what threw the safety property away.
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
   * ── UNSET DEFAULTS TO "none": STAFF ALERTS BELONG IN THE ADMIN PANEL ─────────
   *
   * It was `"critical"`, so every critical security event emailed the operator by default. The owner's
   * instruction was direct: "this notification should only be in admin panel not our email. Workers
   * are not meant to be receiving email."
   *
   * They are right on the mechanics as well as the preference. The sending quota is a SHARED resource:
   * PulsePay is on a 100-a-day Resend plan and 80% of it was consumed by machine-generated staff
   * alerts, which means the next password reset or debit alert a CUSTOMER needs simply does not send.
   * Operational noise crowding out customer mail is the wrong way round — the customer has no other
   * channel, and an operator has a console.
   *
   * The event record is untouched by this. `logSecurityEvent` writes every event to `security_events`
   * BEFORE this function is consulted (deliberately — see the note at the coalescing call), and the
   * panel reads them at `GET /api/admin/security-events`, rendered by `SecurityEventLog.tsx`. What is
   * rationed is the interruption, not the audit trail.
   *
   * Still switchable: set `SECURITY_ALERT_EMAIL_MIN_SEVERITY=critical` to restore paging by email, on
   * a plan that can afford it.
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
  // First, and unconditionally — see NEVER_EMAIL above.
  if (NEVER_EMAIL.has(type)) return;

  /*
   * Second: the severity threshold. Checked here, alongside NEVER_EMAIL, for the reason
   * that comment gives — the database record is written by `logSecurityEvent` before this
   * function is reached, so nothing about rationing the email can affect the event log.
   */
  if (!emailWorthy(severity)) return;

  /*
   * Third: is there anywhere to send it?
   *
   * Resolved through `emailConfig.internalAlertEmail`, NOT `process.env.ADMIN_EMAIL`. Reading the
   * environment directly here was the reason this channel could not be re-pointed: the getter that
   * every other email destination goes through was bypassed, so fixing the routing centrally had no
   * effect on security alerts. And ADMIN_EMAIL is an identity — the founder's login — so naming it
   * as a recipient delivered machine alerts into the mailbox customers write to.
   *
   * `undefined` is the default and is correct. See the getter: the event is already in
   * `security_events` and the panel renders it.
   *
   * Imported dynamically, matching how this function already reaches `./email/send` and
   * `./email` below — this module is imported by request-path code, and pulling the email
   * layer in at load time would widen that graph for a branch most calls never take.
   */
  const { emailConfig } = await import("./email/config");
  const alertTo = emailConfig.internalAlertEmail;
  if (!alertTo) return;

  /*
   * Coalesce BEFORE any provider work. Checked here rather than in `logSecurityEvent` so
   * that the database record is always written in full — the event log must be complete
   * for an investigation to be worth anything. It is only the email that is rationed.
   */
  const { send, suppressedSincePrevious } = alertCoalescing(type, options.userId);
  if (!send) return;
  // Asks the active provider rather than reading one vendor's key, so security
  // alerts keep flowing after an EMAIL_PROVIDER change instead of going quiet at
  // exactly the moment they matter most.
  const { emailDeliverable } = await import("./email/send");
  if (!emailDeliverable()) return;
  try {
    const { sendEmail } = await import("./email");
    await sendEmail({
      to: alertTo,
      subject: `[PulsePay ${severity.toUpperCase()}] Security event: ${type}`,
      html: `
        <div style="font-family:sans-serif;max-width:560px;margin:0 auto">
          <h2 style="color:${severity === "critical" ? "#dc2626" : "#ea580c"}">
            ${severity === "critical" ? "🚨" : "⚠️"} PulsePay Security Alert — ${severity.toUpperCase()}
          </h2>
          <table style="width:100%;border-collapse:collapse;font-size:14px">
            <tr><td style="padding:6px 0;color:#6b7280;width:120px">Event type</td><td style="padding:6px 0;font-weight:600">${type}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Severity</td><td style="padding:6px 0;font-weight:600;color:${severity === "critical" ? "#dc2626" : "#ea580c"}">${severity.toUpperCase()}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">IP address</td><td style="padding:6px 0">${options.ipAddress ?? "unknown"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Endpoint</td><td style="padding:6px 0">${options.endpoint ?? "N/A"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">User ID</td><td style="padding:6px 0">${options.userId ?? "N/A"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Details</td><td style="padding:6px 0">${options.details ?? "No details"}</td></tr>
            <tr><td style="padding:6px 0;color:#6b7280">Time</td><td style="padding:6px 0">${new Date().toISOString()}</td></tr>
          </table>
          ${
            /*
             * Only rendered when something was actually held back. An operator must never
             * have to wonder whether an alert represents one occurrence or four hundred —
             * that ambiguity is the thing that makes a coalesced channel untrustworthy.
             */
            suppressedSincePrevious > 0
              ? `<p style="font-size:13px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;padding:10px;border-radius:8px;margin-top:16px">
                   <strong>${suppressedSincePrevious}</strong> further occurrence(s) of this event
                   were recorded in the last ${Math.round(ALERT_COALESCE_WINDOW_MS / 60000)} minutes
                   and not emailed separately. The full list is in the Security tab.
                 </p>`
              : ""
          }
          <p style="font-size:12px;color:#9ca3af;margin-top:24px">
            Log in to the PulsePay Admin Console → Security tab to view the full event log.
            Repeat occurrences of the same event for the same account are grouped for
            ${Math.round(ALERT_COALESCE_WINDOW_MS / 60000)} minutes; every one is still recorded.
          </p>
        </div>
      `,
    });
  } catch (_) {
    // Non-blocking — alert failure must never crash the app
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

  // Persist to DB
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

  // Prominent console output for critical / high events. Independent of the email
  // decision below: the deploy log is free, always available, and is where an operator
  // looks when something is wrong right now.
  if (severity === "critical" || severity === "high") {
    console.error(
      `[SECURITY ${severity.toUpperCase()}] ${type}` +
      ` | IP: ${options.ipAddress ?? "?"}` +
      ` | User: ${options.userId ?? "?"}` +
      ` | ${options.details ?? ""}`
    );
  }

  /*
   * The email decision is asked separately, and only of the threshold.
   *
   * It used to be nested inside the console branch above, which quietly meant
   * `SECURITY_ALERT_EMAIL_MIN_SEVERITY` could only ever be tightened. Setting it to
   * `medium` would have looked like it worked and done nothing at all, because a medium
   * event never reached the call. A configuration knob that silently ignores half its
   * range is worse than no knob.
   */
  if (emailWorthy(severity)) {
    // Non-blocking — telemetry must never crash the app.
    sendCriticalAlert(type, severity, options).catch(() => {});
  }
}

/**
 * The visitor's address: `req.ip`, which clientAddress.ts resolves through Cloudflare.
 *
 * This used to take the LEFT-MOST X-Forwarded-For entry, which is whatever the caller chose to send
 * — and behind Cloudflare it was the Cloudflare edge for everyone. The header is only a fallback for
 * hand-built request objects that carry no `ip`.
 */
export function getClientIp(req: any): string {
  if (typeof req?.ip === "string" && req.ip) return req.ip;
  const forwarded = req?.headers?.["x-forwarded-for"] as string | undefined;
  return forwarded?.split(",")[0]?.trim() || "unknown";
}
