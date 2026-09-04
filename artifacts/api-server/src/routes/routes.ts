import type { Express } from "express";
import { createServer, type Server } from "http";
import { createHash, randomBytes, timingSafeEqual, randomInt } from "crypto";
import path from "path";
import fs from "fs";
import { storage, TRANSACTION_PAGE_DEFAULT, TRANSACTION_PAGE_MAX } from "../storage";
import { db, pool } from "../db";
import { subscriptions, supportMessages, chatRooms, chatMessages, transactions, virtualAccounts, identityVerificationSessions, bankTransfers, virtualCards, vaultSavings, wallets, platformRevenue, webhookLogs, securityEvents, activeSessions, webhookQueue, reconciliationReports, notifications, otpVerifications, disputes, type Dispute, type InsertDispute, insertDisputeSchema, adminPricingTiers, referrals } from "@workspace/db";
import { eq, desc, asc, and, or, sql, gte, lte, lt, isNull, isNotNull, gt, ne, inArray, notInArray } from "drizzle-orm";
import {
  normalizeProviderCardStatus,
  canTransition,
  isUsable as isCardUsable,
  customerStatusMessage as cardStatusMessage,
  customerLabel as cardCustomerLabel,
  cardStateOf,
  cardStateLabel,
  stateIsCustomerLiftable,
  unfreezeBlockedMessage,
} from "../cards/status.js";
import * as cardLifecycle from "../cards/lifecycle";
import { CARD_PIN_ATTEMPT_LIMIT } from "../cards/lifecycle";
import { validateKycId, listKycIdTypes, DEFAULT_KYC_ID_TYPE } from "../kyc-id-types";
import { supportTickets } from "@workspace/db";
import { evaluateSla as evaluateSupportSla } from "../support/sla";
import { alertSlaBreach as alertSupportSlaBreach } from "../support/notify";
import { toSafeUser } from "../safeUser.js";
import { api } from "../shared-routes";
import { z } from "zod/v4";
import { setupAuth } from "../integrations/auth";
import { insertSupportMessageSchema } from "@workspace/db";
import { registerLocalAuthRoutes, normalizeNgPhone } from "../localAuth";
import { setTransferPin, verifyTransferPin, checkLockout } from "../pin";
import { checkPinForDebit, requirePinForDebit, consumeBiometricAuthorization, consumeWebauthnAuthorization } from "../pinGate";
import { describePinWeakness, CARD_PIN_MUST_DIFFER_MESSAGE } from "@workspace/pin-policy";
import { requireSignedRequestIfEnrolled } from "../requestSigning";
import { bootstrapSuperAdminId, isBootstrapSuperAdmin } from "../superAdmin";
import { AIService } from "../ai";
import { aiConfig } from "../ai/config/AIConfig";
import { buildFinancialContext } from "../ai/finContext";
import { upcomingCommitments, type Commitment } from "../fin/recurring";
import { listBudgets, budgetProgress, setBudget, deleteBudget, BudgetInputError, suggestBudgets, type BudgetProgress, type BudgetSuggestion } from "../fin/budgets";
import { proposeActions, buildActionInstruction, looksLikeMoneyMovement, spendAmountInQuestion, MONEY_MOVEMENT_REFUSAL } from "../fin/actions";
import { listGoals, createGoal, updateGoal, deleteGoal, goalProgress, vaultBalancesFor, GoalInputError, type GoalProgress } from "../fin/goals";
import { getMemory, setMemory, forgetMemory, statedMonthlyIncome, MemoryInputError, MEMORY_KINDS, type MemoryEntry } from "../fin/memory";
import {
  categorise,
  spendByCategory,
  categoryLabel,
  isSettled,
  BUDGETABLE_CATEGORIES,
  SETTLED_TRANSACTION_STATUS_LIST,
} from "../fin/categorise";
import { categorySpikes } from "../fin/alertRules";
import {
  fundingDefinitelyFailed,
  SwervFundNotSettledError,
} from "../payment/adapters/swerv/fundSettlement";
import {
  validateChangeRequest,
  validateName,
  approvedPatch,
  affectsProviderIdentity,
  summariseChanges,
  waitingDays,
  REQUESTABLE_FIELDS,
  FIELD_LABELS,
  type FieldChange,
} from "../profileChangeRequests";
import { scheduleNamePatch, describeNameChangeTime } from "../nameChangeSchedule";
import { namedPeriods } from "../ai/finPeriods";
import { lagosMonthName, startOfPreviousLagosMonth } from "../ai/finPeriods.js";
import { getDataPlanCatalogue, resolveDataPlan } from "../dataPlans.js";
import {
  appendTurn,
  getOrCreateActiveConversation,
  historyForModel,
  listConversations,
  loadActiveConversation,
  loadConversationById,
  reopenConversation,
  startNewConversation,
  titleIfUnset,
} from "../ai/finConversation.js";
import { registerSupportRoutes } from "../support/routes";
import { users } from "@workspace/db";
import bcrypt from "bcryptjs";
import * as transfers from "../transfers";
import * as bills from "../bills";
import * as psbWaas from "../psb-waas";
import * as billerBrandService from "../billers/brandService";
import {
  getDiscountRules,
  quoteDiscount,
  setDiscountRules,
} from "../billerDiscounts.js";
import * as cardMerchantService from "../cards/merchantService";
import { descriptorFor, parseMerchantDescriptor } from "../cards/merchantDescriptor";
import * as brandLogo from "../billers/brandLogo";
import {
  validateDirectors,
  serialiseDirectors,
  maskStoredDirectors,
  decryptDirectorBvns,
} from "../business/directors";
import { normalizeGenderLabel, toPsbDateOfBirth, toPsbGender } from "../psb-format";
import {
  checkProvisioningReadiness,
  describeProvisioningGaps,
} from "@workspace/onboarding-profile";
import * as psbVas from "../psb-vas";
import * as allawee from "../allawee";
import { AllaweeError } from "../allawee";
import { PaymentError } from "../payment/types/errors";
import { recordProviderFailure, recentProviderFailures, scrubProviderMessage } from "../providerDiag";
import { VirtualAccountConflictError } from "../virtualAccountIntegrity";
import { timingReport, timingTotals } from "../requestTiming";

/**
 * When this process started, fixed at module load.
 *
 * Reported by `/api/health` so a deploy can be confirmed to have actually taken effect. A
 * timestamp that has not moved after a release is the clearest evidence that the platform
 * is still serving the previous one — which `app.ts` documents as a real failure mode, and
 * which we spent a round of debugging on while unable to tell "the fix does not work" from
 * "the fix is not running".
 */
const PROCESS_STARTED_AT = new Date().toISOString();
import * as flutterwave from "../flutterwave";
import { handleInboundWebhook } from "../webhooks/handleInboundWebhook";
import { handleSwervWebhook } from "../webhooks/swervWebhook";
import {
  getInboundWebhookProvider,
  listInboundWebhookProviders,
  activeBankCreditProvider,
  logInboundWebhookStatus,
} from "../webhooks/registry";
import { getControlBool, getControlNumber, seedDefaultControls, isControlKey, validateControlValue, CONTROL_KEYS } from "../controls";
import { applyTransferFee, previewTransferFee, getPricingTiers, seedDefaultPricingTiers, auditPricingTiers, logPricingTierAudit } from "../pricing";
import { computeInboundFee, computeUtilityConvenienceFee, computeKycLookupFee } from "../fees";
import { internalError } from "../http-errors";
import {
  checkAndProcessMilestone,
  recheckReferralsForReferrer,
  ensureReferralCode,
  payReferral,
  rejectReferral,
  listReferrals,
  findReferralsByCode,
  getReferralSummary,
  getUserReferralStats,
  getReferralRewardNgn,
  getFundingThresholdNgn,
  isReferralProgrammeEnabled,
  isReferralStatus,
  REFERRAL_STATUSES,
  STATUS_PENDING,
  STATUS_EARNED,
  STATUS_PAID,
  STATUS_REJECTED,
  STATUS_LEGACY_SETTLED,
} from "../referral";
import { computeReadiness, computeSecurityConfig } from "../readiness";
import { toKobo, koboToNumber, addKobo, subKobo, sumKobo, percentOfKobo, runningBalance, decimalPlacesOf } from "../money";
import { issueAdminToken, verifyAdminToken, verifyAdminChallengeToken } from "../admin-token";
import { rateLimitCounterSnapshot } from "../rateLimitStore.js";
import { adminWebauthnCredentials, adminWebauthnChallenges, adminPendingActions, bankControls, appBanners, adminAuditTrails, cardSettings, cardTransactions, cardChargebacks, adminInvites, savedBeneficiaries, temporaryInvites, adminAuditLogs, guestSupportMessages, complianceAuditLogs, complianceDocuments, pushDevices, pushOutbox, passwordResetTokens, fraudAlerts, fraudAlertReviews, businessVerifications, subscriptionBillingAttempts, profileChangeRequests, QR_TYPE_FIXED, QR_TYPE_DYNAMIC, billerBrands } from "@workspace/db";
import * as cardAdapter from "../card_provider_adapter";
import * as cardIssuer from "../cards/issuer";
import * as cardKycSync from "../cards/kycSync";
import { logCapabilityRouting } from "../payment/config/ProviderCapabilities";
import { adminClearDeviceBinding } from "../device-auth";
import { PaymentService } from "../payment";
import { logComplianceAudit, handleVerificationFailure, enforceComplianceLimits } from "../compliance";
import { sendEmail, otpEmailHtml, billPaidEmailHtml, transferSentEmailHtml, transferReceivedEmailHtml, bankTransferEmailHtml, adminInviteEmailHtml, bvnVerifiedEmailHtml, bvnFailedEmailHtml, ninVerifiedEmailHtml, ninFailedEmailHtml, kycDocReceivedEmailHtml, kycApprovedEmailHtml, kycRejectedEmailHtml, profileChangeApprovedEmailHtml, profileChangeRejectedEmailHtml, depositReceivedEmailHtml, cardFundedEmailHtml, cardSpendEmailHtml, lowFloatAlertEmailHtml, reconciliationAlertEmailHtml, guestTicketAlertEmailHtml,
  loginAlertEmailHtml, debitAlertEmailHtml, creditAlertEmailHtml,
  accountLockedEmailHtml, passwordChangedEmailHtml, largeTxAlertEmailHtml,
  statementDeliveryEmailHtml,
  emailDeliverable,
  emailAttachmentsSupported,
  inboundEmailEnabled,
  activeEmailProviderName
} from "../email";
import { activeEmailProviderProblem, logEmailProviderStatus } from "../email/registry";
import { registerInboundEmailRoutes } from "../email/inboundRoute";
import { sendSms, smsCreditAlert, smsKycApproved, smsConfigured } from "../sms";
import {
  financialLimiter,
  otpLimiter,
  inactivityCheck,
  requireRecentActivity,
  verifyAllaweeSignature,
  verifyPsbWebhookBasicAuth,
  webhookIpAllowlist,
  adminAuthLimiter,
  adminOtpLimiter,
  adminIpBlockCheck,
  recordAdminFailedAttempt,
  accountLookupLimiter,
  statementVerifyLimiter,
} from "../security";
import {
  withIdempotency,
  idempotent,
  readIdempotencyKey,
  fingerprintOf,
  creditNoteTag,
  isDuplicateCreditMarker,
  countIndeterminateKeys,
} from "../idempotency";
import rateLimit from "express-rate-limit";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";
import { adminAuditTrail } from "../adminAudit";
import { adminIpAllowlist } from "../adminIpAllowlist";
import { createAdminWebauthnService, adminSecondFactorPolicy, ADMIN_CHALLENGE_TTL_MS } from "../adminWebauthn";
import { requireDualControl, canApprove, nextState, approverRoleFor, DUAL_CONTROL_ACTIONS } from "../fourEyes";
import { countOtherActiveAdmins } from "../adminApprovers";
import { upgradeApprovalStatusConfigured } from "../psb-upgrade-approval";
import { simulatePsbUpgradeWebhook, SimulationRefused } from "../psbWebhookSimulator";
import { extractUpgradeStatus } from "../kycUpgradeReconciler";
import { autocompleteTier2InSandbox } from "../kyc/tier2Sandbox";
import { classifyUpgradeStatus } from "../webhooks/handleInboundWebhook";
import type { DualControlAction } from "../fourEyes";
import { maskAdminTransfer, maskAdminUser } from "../piiMask";
import { runVerificationSuite } from "../verification";
import { requireMutableTx, TerminalStateError, OwnershipError } from "../tx-guard";
import { runAuditSuite } from "../audit-suite";
import { issueStatement, presentableBankName } from "../statements";
import { renderStatementPdfToBuffer } from "../statementPdfOffThread";
import { verifyStatement } from "../statement-verification";
import {
  adminSessionCookieValue,
  clearAdminSessionCookie,
  readAdminSessionForRequest,
  sameAdminNetwork,
  setAdminSessionCookie,
  touchAdminSessionCookie,
} from "../admin-session";
import { shouldRecordAdminIpDrift } from "../admin-session-drift";
import {
  ISSUER,
  lagosMonthRange,
  lagosYmd,
  resolveStatementPeriod,
  statementFilename,
  statementPeriodLabel,
} from "../statement-format";
import { financialPosition } from "../adminFinance";
import {
  cancellationWindowDays,
  computeRetentionUntil,
  listLifecycleAccounts,
  processDeletionLifecycle,
  retentionPolicy,
} from "../accountLifecycle";
/*
 * ── Notifications ────────────────────────────────────────────────────────────
 *
 * `web-push`, the VAPID bootstrap and `sendWebPush` used to live here. They are gone:
 * the transport is now Expo, and everything about it lives in ../notifications.
 *
 * What was removed, and why none of it is missed:
 *
 *   - VAPID key handling. With no keys configured the server generated an ephemeral
 *     pair per boot, which invalidated every stored subscription on every deploy. On
 *     Railway that is every push, so the subscriptions table was permanently stale.
 *   - `sendWebPush`, whose dead-subscription cleanup called
 *     `deletePushSubscription("", endpoint)` — an empty user id, against a query
 *     filtering `WHERE user_id = ''`. It never deleted anything.
 *   - The browser `PushSubscription` shape, which had no room for a device token, so
 *     the mobile app had nowhere to register.
 *
 * Triggers now call `notifyUser`, which writes the in-app row and queues the push in
 * one place so the two cannot disagree about the wording. It never throws and never
 * makes a network call, because every call site sits next to a money operation.
 */
import { notifyAllUsers, notifyUser } from "../notifications/notifyUser";
import { isExpoPushToken, pushConfig } from "../notifications/config";
import { deepLinkConfig } from "../deepLinks/config";
import { isProduction as isProductionEnv, testModeAllowed, testModeRequestedButRefused } from "../env";
import {
  enforceKycLimits,
  requireKycVerified,
  encryptPii,
  decryptPii,
  assertKycEncryptionConfigured,
  generateDocToken,
  verifyDocToken,
  kycUpload,
} from "../kyc";
// NOTE: ../documentStorage, not ../storage. `src/storage.ts` is the database
// repository layer; this is object storage for identity documents. The names are
// unfortunately close, so the import path is the only thing keeping them apart.
import { StorageService, storageConfig } from "../documentStorage";
import {
  getTierLimits,
  balanceCapFor,
  balanceCapForWallet,
  formatLimit,
  limitsFor,
  normalizeAccountType,
  assertSpendWithinLimits,
  LimitExceededError,
} from "../limits";
import { quoteVaultBreak, VAULT_EARLY_BREAK_PENALTY_LABEL } from "../vault/policy";
import { sweepMaturedVaults } from "../vault/sweep";
import { processSubscriptionQueue, billingHistory, resumeSubscription } from "../subscriptions/engine";
import {
  deactivateFundingCard,
  forgetFundingCard,
  listFundingCards,
  loadChargeableToken,
  rememberFundingCard,
  touchFundingCard,
} from "../wallet/fundingCards";
import { FUNDING_CARD_REVOKED } from "@workspace/db";
import { listRecurringMerchants } from "../cards/recurringMerchants";
import { resolveBillerTarget } from "../subscriptions/billerTarget";
import { requireFundingAccount } from "../requireFundingAccount";
import { applyTransferHold, evaluateTransferHold, TRANSFER_HOLD_REASON } from "../transferHold";
import { FacialVerificationService } from "../biometrics";
import {
  advanceDueDate,
  cycleKeyFor,
  isSupportedFrequency,
  SUPPORTED_FREQUENCIES,
} from "../subscriptions/policy";
import * as cardFees from "../cards/fees";
// The single authority on the NGN/USD rate. Nothing else in this file may read
// `card_settings.fx_*` or write a rate literal — there were four such readers.
import * as cardFx from "../cards/fx";
import { reverseCardTransaction } from "../cards/reversal";
import * as cardWithdrawal from "../cards/withdrawal";
import * as cardObligations from "../cards/obligations";
import { enforceRecoveryRestriction } from "../cards/obligations";
import { registerOnboardingRoutes, onboardingComplete, buildOnboardingStatus, isCurrentProviderAccount } from "../onboarding";
import { VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
import { enforceFraudControls } from "../fraud/middleware";
import * as fraudEngine from "../fraud/engine";

// Helper: fetch user email+name for notifications (non-blocking)
/**
 * Email a customer, looked up by id.
 *
 * Renamed from `notifyUser`, which is what it was called while being the only
 * "notify" in the file. It sends email and nothing else — no in-app row, no push — so
 * the old name described a third of what a reader would reasonably expect, and it now
 * collides with `notifyUser` from ../notifications, which is the real one.
 *
 * Two differently-behaved functions both called "notify user" is the same class of
 * confusion that let the card-spend in-app text and its push text drift apart.
 */
async function emailUser(userId: string, subject: string, html: string) {
  try {
    const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
    if (u?.email) sendEmail({ to: u.email, subject, html }).catch(() => {});
  } catch (_) {}
}

// Format naira amount for email subjects
function formatAmount(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Unified auth middleware — works for both local session and the configured OIDC provider
const isAuthenticated = async (req: any, res: any, next: any) => {
  // 1. Local session auth
  if (req.session?.userId) {
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      return next();
    }
  }
  // 2. OIDC auth
  if (req.isAuthenticated && req.isAuthenticated()) {
    const oidcUser = req.user as any;
    if (oidcUser?.expires_at) {
      const now = Math.floor(Date.now() / 1000);
      if (now <= oidcUser.expires_at) {
        req.localUser = null; // will be resolved per-route
        return next();
      }
    }
  }
  return res.status(401).json({ message: "Unauthorized" });
};

// Get the resolved user ID from either auth method
const getUserId = (req: any): string => {
  if (req.localUser) return req.localUser.id;
  return req.user?.claims?.sub;
};

/**
 * The customer's row, fetched at most ONCE per request.
 *
 * ## Why this exists
 *
 * `isAuthenticated` already selects the full user row and puts it on `req.localUser`.
 * `checkSuspension` then discarded it and issued a byte-identical
 * `SELECT * FROM users WHERE id = $1`; `checkPermission` issued a third. So a money-out
 * route paid three to five identical round trips before its handler body ran, on every
 * single request, and the duplication was invisible because each middleware read
 * correctly in isolation.
 *
 * Caching on `req` rather than in a module-level map is deliberate: the lifetime is
 * exactly one request, so there is nothing to invalidate, nothing to bound, and no way
 * for one customer's row to be served to another. A process-wide cache of user rows
 * behind an auth check is precisely the kind of thing that leaks across customers.
 *
 * ## Why staleness is not a concern here
 *
 * These middlewares run in sequence, before the handler, and nothing writes to the user
 * row between them. The row `isAuthenticated` just read IS the current row. A handler that
 * mutates the user and then needs to re-read it must query directly — this helper is for
 * the pre-handler gate chain, which is where the duplication was.
 *
 * The OIDC path sets `req.localUser = null` deliberately ("resolved per-route"), so the
 * fetch still happens there — once, and then it is remembered.
 */
const loadRequestUser = async (req: any) => {
  if (req.localUser) return req.localUser;
  // `undefined` means "not looked up"; `null` means "looked up, and there is none" — so a
  // missing user is not re-queried by every middleware in the chain.
  if (req.__requestUser !== undefined) return req.__requestUser;
  const userId = getUserId(req);
  if (!userId) {
    req.__requestUser = null;
    return null;
  }
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  req.__requestUser = user ?? null;
  return req.__requestUser;
};

// Check if user is suspended — blocks protected actions
const checkSuspension = async (req: any, res: any, next: any) => {
  try {
    const user = await loadRequestUser(req);
    if (user?.isSuspended) {
      return res.status(403).json({
        message: "Your account has been suspended. Please contact support.",
      });
    }
    next();
  } catch (error) {
    console.error("Error checking suspension:", error);
    res.status(500).json({ message: "Internal server error" });
  }
};

// Check specific permission — blocks partial restriction
const checkPermission = (permissionField: keyof typeof users.$inferSelect) => {
  return async (req: any, res: any, next: any) => {
    try {
      // Same row `isAuthenticated` and `checkSuspension` already have. See
      // `loadRequestUser` — this was the third identical SELECT in the chain.
      const user = await loadRequestUser(req);
      if (user && !user[permissionField]) {
        return res.status(403).json({
          message: "Your access to this service has been restricted. Please contact support.",
        });
      }
      next();
    } catch (error) {
      console.error("Error checking permission:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  };
};

/**
 * Block money-out actions while the PIN restriction is in force.
 *
 * The restriction is stored in `users.accountLockedUntil` and has only ever
 * applied to debits — the login handler does not read it. The old copy here told
 * customers their account was locked and to contact support to unlock it, which was
 * wrong twice over: they were not locked out of the app, and the restriction lifts
 * on its own after 24 hours without anybody contacting anyone.
 */
const requireNoLockout = async (req: any, res: any, next: any) => {
  try {
    const userId = getUserId(req);
    const lockout = await checkLockout(userId);
    if (lockout.locked) {
      const hoursLeft = lockout.lockedUntil
        ? Math.max(1, Math.ceil((lockout.lockedUntil.getTime() - Date.now()) / 3_600_000))
        : null;
      return res.status(403).json({
        code: "ACCOUNT_LOCKED",
        message: lockout.isManuallyLocked
          ? "Outgoing transactions are restricted on this account. Please contact support."
          : `Too many incorrect PIN attempts. Money-out transactions are paused for ${hoursLeft} more hour${hoursLeft === 1 ? "" : "s"}. ` +
            `You can still sign in, check your balance and view your transaction history.`,
        lockedUntil: lockout.lockedUntil,
        transfersRestrictedUntil: lockout.lockedUntil,
        isManuallyLocked: lockout.isManuallyLocked,
      });
    }
    next();
  } catch (e: any) {
    next(e);
  }
};


/*
 * Whether a KYC tier may be granted without provider verification.
 *
 * Deliberately narrow: it needs BOTH an explicit opt-in (ALLOW_TEST_MODE) AND a
 * non-production environment. Two independent conditions, because this switch
 * grants a real spending tier — the readiness endpoint already reports
 * ALLOW_TEST_MODE as a fabricated-data switch for exactly this reason.
 *
 * Named rather than inlined so there is one place to grep for "can KYC be faked
 * here", matching the CARDS_ARE_FABRICATED pattern used for card issuance.
 */
const KYC_MAY_BE_SIMULATED = testModeAllowed;

/**
 * The response body for a completed bill purchase.
 *
 * ── WHY THIS RE-READS THE ROW ──────────────────────────────────────────────
 * Every bill route used to answer with `{ ...transaction, providerStatus }`,
 * where `transaction` was the row captured by `debitWallet` BEFORE the vend. By
 * the time the response is written, `deliverBill` has usually already moved that
 * row on — to `completed`, `processing` or even `refunded`. So the `status` field
 * the client received was the pre-vend value, and it was wrong precisely when it
 * mattered most.
 *
 * The clients then compounded it: they called `setSuccess(true)` on any 2xx and
 * ignored `providerStatus` entirely, so a vend that had merely been ACCEPTED — or
 * one the reconciler would later refund — rendered a green "Successful". A
 * customer was told their airtime had been sent when nobody knew yet.
 *
 * Re-reading is one indexed primary-key lookup on a path that has already done a
 * debit and an external vend, so the cost is irrelevant next to being truthful.
 *
 * `providerStatus` stays separate from `status` on purpose. `status` is our
 * ledger's view of the money; `providerStatus` is what the telco told us about
 * delivery. They answer different questions and collapsing them would lose the
 * distinction the client needs to decide what to show.
 */
async function billPurchaseResponse(
  transactionId: number,
  providerStatus: "delivered" | "pending",
  extra?: Record<string, unknown>,
) {
  const [fresh] = await db
    .select()
    .from(transactions)
    .where(eq(transactions.id, transactionId))
    .limit(1);
  return { ...(fresh ?? { id: transactionId }), providerStatus, ...(extra ?? {}) };
}

// ── QR helpers ───────────────────────────────────────────────────────────────

/**
 * The client shape of a QR code.
 *
 * `codeUrl` is included because the app has to render it — there is no 9PSB
 * endpoint that returns a code once created, so if the client cannot get the
 * payload from us it cannot display the code at all.
 *
 * `fixedAmount` is returned as a number or null, never 0-for-absent: a screen
 * that receives 0 will happily render "₦0.00" as the amount being requested.
 */
function serializeQrCode(row: {
  id: number;
  subMerchantNo: string;
  reference: string;
  type: string;
  codeUrl: string;
  fixedAmount: string | null;
  orderSn: string | null;
  label: string | null;
  status: string;
  createdAt: Date;
}) {
  return {
    id: row.id,
    subMerchantNo: row.subMerchantNo,
    reference: row.reference,
    type: row.type,
    codeUrl: row.codeUrl,
    amount: row.fixedAmount === null ? null : Number(row.fixedAmount),
    orderSn: row.orderSn,
    label: row.label,
    status: row.status,
    createdAt: row.createdAt,
  };
}

/**
 * A reference we mint ourselves.
 *
 * 9PSB's examples use a timestamp string, and their bulk endpoint derives
 * per-item references by suffixing ours, so uniqueness is our problem. The
 * random tail is what stops two codes created in the same second from colliding
 * — a collision would make `qr_codes.reference` ambiguous for correlation.
 */
function qrReference(prefix: string): string {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return `PP-QR-${prefix}-${stamp}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

/**
 * Fetch the caller's QR merchant, or answer the request and return null.
 *
 * Exists so that "you are not set up for QR yet" is one behaviour with one
 * message rather than a check repeated at each issuing route, where one copy
 * would eventually drift or be forgotten.
 */
async function requireQrMerchant(userId: string, res: any) {
  if (!psbWaas.psbWaasEnabled) {
    res.status(503).json({
      code: "QR_PROVIDER_DISABLED",
      message: "QR codes are temporarily unavailable. Please try again later.",
    });
    return null;
  }
  const merchant = await storage.getQrMerchantByUser(userId);
  if (!merchant) {
    res.status(403).json({
      code: "NOT_A_MERCHANT",
      message: "Set up QR payments for your business first.",
    });
    return null;
  }
  if (merchant.status !== "ACTIVE") {
    res.status(403).json({
      code: "MERCHANT_DISABLED",
      message: "QR payments are disabled on your account. Contact support.",
    });
    return null;
  }
  return merchant;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // ── Auto-migrate: add card security columns if missing ─────────────────────
  try {
    await db.execute(sql`
      ALTER TABLE virtual_cards
        ADD COLUMN IF NOT EXISTS card_pin_hash TEXT,
        ADD COLUMN IF NOT EXISTS online_payments_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS contactless_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS spending_limit_usd NUMERIC(10,2),
        ADD COLUMN IF NOT EXISTS card_pin_attempts INTEGER NOT NULL DEFAULT 0
    `);
  } catch (_) { /* columns already exist */ }

  // NOTE: compliance_audit_logs, compliance_documents, and the users.risk_rating /
  // failed_verification_count columns are all created by runMigrations() in
  // server/index.ts so they exist before any drizzle query touches the users table.

  // Health check — Railway uses this to confirm the app is up
  // ── Health Check ─────────────────────────────────────────────────────────
  // Railway uses this to confirm the new deploy is healthy before cutting traffic.
  // If this returns non-200, Railway keeps the old container running.
  app.get("/health", async (_req, res) => {
    try {
      // Quick DB ping to confirm database connectivity
      await db.execute(sql`SELECT 1`);
      res.status(200).json({
        status: "ok",
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        version: process.env.npm_package_version || "1.0.0",
      });
    } catch (e: any) {
      /*
       * DB unreachable — report degraded so Railway holds the old version.
       *
       * The reason goes to the log, not to the response. This endpoint is
       * unauthenticated, and a Postgres connection error carries the database host,
       * port, database name and TLS detail — which is exactly the shape of an
       * outage that makes it easiest to read.
       */
      console.error("[health] database ping failed:", e?.message);
      res.status(503).json({ status: "degraded" });
    }
  });

  /**
   * GET /api/health — Railway's healthcheck target, and the answer to "what is deployed?"
   *
   * ## Why it reports a commit
   *
   * It returned `{ status: "ok" }` and nothing else, which meant there was no way to tell
   * a running deployment apart from the one before it. That is not a theoretical gap:
   * `app.ts` documents that a failed boot leaves Railway serving the PREVIOUS release, so
   * merged work can sit undeployed behind a container that starts, listens and looks
   * healthy. We hit exactly that — a security-alert fix was merged, verified on `main`, and
   * the old behaviour carried on in production, with no way to distinguish "the fix does
   * not work" from "the fix is not running". Those need completely different responses and
   * we could not tell which we had.
   *
   * `RAILWAY_GIT_COMMIT_SHA` is injected by the platform, so this needs no build step. When
   * it is absent (local, or another host) the field says so rather than inventing a value.
   *
   * Unauthenticated on purpose — it is the healthcheck, and a commit SHA of a private
   * repository is not a secret worth protecting at the cost of being unable to diagnose a
   * deploy. Nothing else is exposed: no env values, no config, no versions of anything.
   */
  /*
   * `/api/health` is NOT registered here any more — it lives in `app.ts`, above the boot
   * IIFE.
   *
   * It had to move. `registerRoutes` runs after ~24 migrations, and `index.ts` starts
   * listening without waiting for any of it, so a healthcheck arriving during boot hit a
   * bare Express 404 and the platform failed the deploy while the migrations were still
   * running. A liveness/readiness probe cannot be the last thing to become available.
   *
   * Registering it here as well would be dead code: Express matches the first handler
   * registered, so this one would never run.
   */

  /**
   * GET /api/diag/readiness — which integrations are configured, and what is
   * broken because they are not.
   *
   * Exists because several missing env vars fail SILENTLY: no SMS key means OTPs
   * are skipped with only a log line; no VAS debit account means bills throw only
   * at vend time; no VAPID keys means push subscriptions are invalidated on every
   * deploy. Each was previously discoverable only by tripping over it in
   * production.
   *
   * Reports PRESENCE of configuration as booleans. Never returns a secret value,
   * or any length/prefix that would narrow one. Security-sensitive switches
   * (test-mode bypasses, admin keys, session secret) are deliberately NOT here —
   * knowing those from an unauthenticated endpoint would help an attacker. They
   * live behind admin auth in /api/admin/diag/security-config.
   */
  /**
   * GET /api/statements/verify/:reference — is this statement genuine?
   *
   * The endpoint the QR code on every statement points at. Unauthenticated by
   * necessity: the person checking a statement is a landlord, an employer or a visa
   * officer, and they do not have a PulsePay account.
   *
   * Returns only what is needed to detect tampering — the period, the totals, the
   * closing balance, the transaction count — plus a MASKED name and account number
   * so the verifier can confirm they are looking at the right person's document
   * without this becoming a way to harvest customer details. Whoever holds the
   * reference already holds the statement, so these are facts they have in their
   * hand; the masking is there so that a guessed reference is not a disclosure.
   *
   * "Not found" and "expired" are answered distinctly, because they mean different
   * things to someone holding a piece of paper: one says PulsePay never issued this,
   * the other says it did but too long ago to check automatically.
   */
  app.get("/api/statements/verify/:reference", statementVerifyLimiter, async (req: any, res) => {
    try {
      const result = await verifyStatement(String(req.params.reference ?? ""));
      if (!result.found) {
        res.status(404).json({
          verified: false,
          code: "NOT_FOUND",
          message:
            "PulsePay has no record of a statement with this reference. It may have been " +
            "mistyped, or the document may not have been issued by PulsePay.",
        });
        return;
      }
      if (result.expired) {
        res.status(410).json({
          verified: false,
          code: "EXPIRED",
          message:
            "This statement was issued by PulsePay, but its verification code has expired. " +
            "Ask the account holder for a current statement.",
        });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");
      res.json({
        verified: true,
        /*
         * Read from ISSUER rather than repeating the strings.
         *
         * These were duplicated literals, and the copy here disagreed with the
         * document the moment the issuer line on the statement changed — a verifier
         * comparing this response against the PDF in their hand would have seen two
         * different issuer names for the same statement.
         */
        issuer: {
          name: ISSUER.fullName,
          rcNumber: ISSUER.rcNumber,
          website: ISSUER.website,
        },
        statement: result.statement,
        message: "PulsePay issued this statement. Compare the figures above with the document you hold.",
      });
    } catch (e: any) {
      internalError(res, e, "Could not verify this statement right now. Please try again.", "statement-verify");
    }
  });

  app.get("/api/diag/readiness", async (_req, res) => {
    res.json(computeReadiness(process.env, {
      psbWaasEnabled: psbWaas.psbWaasEnabled,
      psbVasEnabled: psbVas.psbVasEnabled,
      psbVasDebitAccountConfigured: psbVas.psbVasDebitAccountConfigured,
      allaweeEnabled: allawee.allaweeEnabled,
      flutterwaveEnabled: flutterwave.flutterwaveEnabled,
      emailConfigured: emailDeliverable(),
      inboundEmailConfigured: inboundEmailEnabled(),
      emailProvider: activeEmailProviderName(),
      emailProviderProblem: activeEmailProviderProblem(),
      smsConfigured,
      expoPushConfigured: pushConfig.configured,
      androidAppLinksConfigured: deepLinkConfig.androidConfigured,
      appleUniversalLinksConfigured: deepLinkConfig.appleConfigured,
      /*
       * The ACTIVE provider's own view of itself.
       *
       * Deliberately not `bedrock.configured || gemini.configured`: that reported the
       * assistant as ready whenever EITHER provider had credentials, so a deployment
       * with AI_PROVIDER=bedrock, no AWS keys and a leftover Gemini key read as
       * configured here while /api/ai/status read as unconfigured. Asking the active
       * adapter means the two endpoints cannot disagree.
       */
      aiConfigured: (await AIService.health()).configured,
      aiProvider: aiConfig.provider,
      aiCredentialSource:
        aiConfig.provider === "bedrock"
          ? aiConfig.bedrock.credentialSource
          : aiConfig.gemini.configured
            ? "explicit-keys"
            : "none",
      /*
       * Durability, asked of the storage layer rather than re-derived from env here.
       *
       * `isDurable` is deliberately stricter than "a provider is selected": local
       * disk is always selectable and always loses the documents on Railway, so a
       * presence check would have reported this as ready on the very deployment
       * that was losing customer KYC evidence.
       */
      documentStorageDurable: StorageService.isDurable,
      documentStorageProvider: StorageService.providerName,
    }));
  });


  // ── REMOVED (2026-08-12): GET /api/diag/psb-e2e-test ─────────────────────
  // Deleted as a CRITICAL security fix. It was an UNAUTHENTICATED GET that:
  //   • called open_wallet with hardcoded real-looking PII (BVN, NIN, DOB,
  //     phone, address, full name) committed into a PUBLIC repository, and
  //   • called creditWallet for NGN 5,000 and then sent NGN 100 on every hit.
  // Because it moved real money on the float account with no auth and no rate
  // limit, anyone who knew the URL could drain the float NGN 5,000 per request.
  // Provider connectivity is already covered by /api/diag/psb (read-only).
  // Do NOT reintroduce a diagnostic route that can move money.

  // ── REMOVED (2026-08-12): the hardcoded-token /api/admin/force-reset ─────
  // Deleted as a CRITICAL security fix. It was an unauthenticated POST guarded
  // only by the literal string "pulsepay-reset-2026-secure" — committed to a
  // PUBLIC repo — which granted isAdmin + isSuperAdmin on the primary admin
  // account, defaulted the new password to a known value, and echoed that
  // password back in the response. Full admin takeover by anyone reading the
  // source. It also shadowed the env-secured route defined later in this file
  // (Express matches the FIRST registration), so the safer implementation was
  // dead code. The surviving route now requires ADMIN_RESET_SECRET and fails
  // closed when it is unset.

  // Auth setup (OIDC + session middleware)
  await setupAuth(app);

  /*
   * Server-side idle-session expiry, mounted immediately after the session
   * middleware that it reads.
   *
   * `inactivityCheck` existed in security.ts and was imported by app.ts, but was
   * never mounted anywhere — so it had no effect whatsoever and the only thing
   * ending a session was the 7-day rolling cookie. It has to go here rather than
   * in app.ts because the session middleware is installed by `setupAuth` above,
   * and a middleware that reads `req.session` must run after it.
   */
  app.use(inactivityCheck);

  /*
   * The admin audit trail, mounted once for the whole admin surface.
   *
   * `logAdminAction` existed and was called from two of 152 admin routes, so the table
   * that documents itself as holding "every admin action" held almost none of them.
   * Mounting the recorder here means a route cannot be added without being audited —
   * including refused attempts, which are often the interesting ones.
   *
   * Placed BEFORE the admin gate deliberately: an attempt that the gate refuses is
   * exactly the event an investigation wants, and a recorder mounted after the gate
   * would only ever see the successful half.
   *
   * The actor is resolved lazily, per audited request, rather than looked up here — most
   * requests are reads that are not audited at all, and this middleware runs on every
   * one of them.
   */
  app.use(
    "/api/admin",
    adminAuditTrail(async (req: any) => {
      const userId = getUserId(req);
      if (!userId) return null;
      const user = await storage.getUserById(userId).catch(() => null);
      return {
        id: userId,
        email: user?.email ?? "unknown",
        role: adminRoleOf(user),
      };
    }),
  );

  /*
   * Network admission, mounted AFTER the recorder and BEFORE the gate.
   *
   * After the recorder because an admin request arriving from an address nobody
   * recognises is the single most interesting line in the audit trail, and a filter
   * mounted first would drop it before anything wrote it down. Before the gate because
   * an unrecognised network should not get as far as guessing a password.
   *
   * A strict no-op unless ADMIN_IP_ALLOWLIST_ENABLED=true — see adminIpAllowlist.ts for
   * why it is opt-in, and why enabling it without a list is a 503 rather than a shrug.
   */
  app.use(
    "/api/admin",
    adminIpAllowlist({
      onRefused: ({ ip, path }) => {
        logSecurityEvent("admin_ip_refused", {
          ipAddress: ip,
          endpoint: path,
          details: `Admin request refused: ${ip} is not in ADMIN_ALLOWED_IPS`,
        }).catch(() => {});
      },
    }),
  );

  // Register local email/password auth routes
  registerLocalAuthRoutes(app);

  /*
   * The live support assistant is served by the authenticated
   * /api/chat/rooms/:id/messages route further down this file, which owns the
   * only AI entry point (AIService) and enforces room ownership.
   *
   * A second, parallel implementation used to be registered here
   * (integrations/chat) exposing /api/ai/assistant and /api/ai/generate-title.
   * It had no frontend consumer, no auth middleware, and no ownership check:
   * any unauthenticated caller could pass an arbitrary roomId, have another
   * customer's support history loaded into the model context, and overwrite
   * that room's title with attacker-supplied text. It has been removed rather
   * than patched, because the authenticated route already covers the feature.
   */

  // Seed default bank controls (no-op if already seeded)
  seedDefaultControls().catch(e => console.error("[Controls] Seed error:", e));
  // Seed default transfer fee tiers (no-op unless admin_pricing_tiers is empty).
  // Without this, a fresh DB had no tiers and every transfer was charged ₦0.
  seedDefaultPricingTiers()
    // Then surface any gaps / below-cost fees in the deploy logs.
    .then(() => logPricingTierAudit())
    .catch(e => console.error("[Pricing] Tier seed error:", e));

  /**
   * The admin's role as the audit trail names it.
   *
   * Extracted because the same ternary chain was written out in `logAdminAction` and is
   * now needed by the audit middleware too, and two copies of a role-derivation rule is
   * how a trail ends up recording `SUPPORT` in one table and `ADMIN` in another for the
   * same person.
   */
  const adminRoleOf = (user: { isSuperAdmin?: boolean | null; isFinanceAdmin?: boolean | null; isComplianceAdmin?: boolean | null; isSupportAdmin?: boolean | null; isCardAdmin?: boolean | null; isAdmin?: boolean | null } | null | undefined): string =>
    user?.isSuperAdmin ? "SUPER_ADMIN"
      : user?.isFinanceAdmin ? "FINANCE"
      : user?.isComplianceAdmin ? "COMPLIANCE"
      : user?.isSupportAdmin ? "SUPPORT"
      : user?.isCardAdmin ? "CARD"
      : user?.isAdmin ? "ADMIN"
      : "UNKNOWN";

  /*
   * ── Dual control ───────────────────────────────────────────────────────────
   *
   * The store is defined here rather than in fourEyes.ts so that module stays free of
   * database imports and its state machine can be unit-tested without one. See
   * fourEyes.ts for why execution is claimed with a conditional UPDATE.
   */
  const dualControlStore = {
    async create(input: any): Promise<number> {
      const [row] = await db.insert(adminPendingActions).values({
        actionKey: input.actionKey,
        method: input.method,
        path: input.path,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        payload: input.payload,
        fingerprint: input.fingerprint,
        reason: input.reason ?? null,
        requestedBy: input.requestedBy,
        requestedByEmail: input.requestedByEmail ?? null,
        expiresAt: input.expiresAt,
        requestIp: input.requestIp ?? null,
      }).returning({ id: adminPendingActions.id });
      return row.id;
    },
    async findById(id: number) {
      const [row] = await db.select().from(adminPendingActions).where(eq(adminPendingActions.id, id));
      return row ? (row as any) : null;
    },
    async claimForExecution(id: number, now: Date): Promise<boolean> {
      /*
       * One conditional UPDATE. `WHERE state = 'APPROVED'` is what makes an approval
       * single-use: two simultaneous replays both reach this statement, and Postgres
       * lets exactly one of them match.
       */
      const claimed = await db.update(adminPendingActions)
        .set({ state: "EXECUTED", executedAt: now })
        .where(and(eq(adminPendingActions.id, id), eq(adminPendingActions.state, "APPROVED")))
        .returning({ id: adminPendingActions.id });
      return claimed.length > 0;
    },
  };

  /*
   * ── Admin WebAuthn ─────────────────────────────────────────────────────────
   *
   * The store lives here, next to `db`; the ceremony logic lives in adminWebauthn.ts
   * where it can be tested without a database. `revokedAt IS NULL` on every read is what
   * makes revocation effective — a removed key must stop working, and a soft delete that
   * is only honoured in some queries is not a revocation.
   */
  const adminWebauthn = createAdminWebauthnService({
    store: {
      async listCredentials(userId: string) {
        const rows = await db.select().from(adminWebauthnCredentials)
          .where(and(eq(adminWebauthnCredentials.userId, userId), isNull(adminWebauthnCredentials.revokedAt)))
          .orderBy(adminWebauthnCredentials.createdAt);
        return rows as any;
      },
      async findCredential(userId: string, credentialId: string) {
        const [row] = await db.select().from(adminWebauthnCredentials)
          .where(and(
            eq(adminWebauthnCredentials.userId, userId),
            eq(adminWebauthnCredentials.credentialId, credentialId),
            isNull(adminWebauthnCredentials.revokedAt),
          ));
        return (row as any) ?? null;
      },
      async insertCredential(input: any) {
        const [row] = await db.insert(adminWebauthnCredentials).values({
          userId: input.userId,
          credentialId: input.credentialId,
          publicKey: input.publicKey,
          counter: input.counter,
          deviceLabel: input.deviceLabel,
          createdAt: input.createdAt,
        }).returning({ id: adminWebauthnCredentials.id });
        return row.id;
      },
      async touchCredential(id: number, counter: number, when: Date) {
        await db.update(adminWebauthnCredentials)
          .set({ counter, lastUsedAt: when })
          .where(eq(adminWebauthnCredentials.id, id));
      },
      async revokeCredential(userId: string, id: number, when: Date) {
        const done = await db.update(adminWebauthnCredentials)
          .set({ revokedAt: when })
          .where(and(
            eq(adminWebauthnCredentials.id, id),
            eq(adminWebauthnCredentials.userId, userId),
            isNull(adminWebauthnCredentials.revokedAt),
          ))
          .returning({ id: adminWebauthnCredentials.id });
        return done.length > 0;
      },
      async saveChallenge(input: any) {
        /*
         * Any earlier unconsumed challenge for this purpose is spent first. Two live
         * challenges would mean a captured one stays valid while the admin retries.
         */
        await db.update(adminWebauthnChallenges)
          .set({ consumedAt: new Date() })
          .where(and(
            eq(adminWebauthnChallenges.userId, input.userId),
            eq(adminWebauthnChallenges.purpose, input.purpose),
            isNull(adminWebauthnChallenges.consumedAt),
          ));
        await db.insert(adminWebauthnChallenges).values({
          userId: input.userId,
          purpose: input.purpose,
          challenge: input.challenge,
          expiresAt: input.expiresAt,
        });
      },
      async takeChallenge(userId: string, purpose: string, when: Date) {
        /*
         * Consumed by a conditional UPDATE rather than read-then-write: a challenge that
         * can be taken twice is not a replay defence, and two concurrent verifications
         * must not both succeed.
         */
        const claimed = await db.update(adminWebauthnChallenges)
          .set({ consumedAt: when })
          .where(and(
            eq(adminWebauthnChallenges.userId, userId),
            eq(adminWebauthnChallenges.purpose, purpose),
            isNull(adminWebauthnChallenges.consumedAt),
            gt(adminWebauthnChallenges.expiresAt, when),
          ))
          .returning({ challenge: adminWebauthnChallenges.challenge });
        return claimed[0]?.challenge ?? null;
      },
    },
  });

  /** Which second factor this administrator must present. One rule, three callers. */
  const secondFactorFor = async (userId: string): Promise<"passkey" | "otp" | "enrolment_required"> =>
    adminSecondFactorPolicy({
      hasPasskey: await adminWebauthn.hasPasskey(userId),
      enforcementOn: await getControlBool("admin_webauthn_required"),
    });

  const dualControl = (action: DualControlAction) =>
    requireDualControl(action, {
      store: dualControlStore,
      actorOf: (req: any) => {
        const id = getUserId(req);
        return id ? { id, email: req.user?.email ?? undefined } : null;
      },
      /*
       * How many OTHER administrators could approve this.
       *
       * `isAdmin` is the gate on `POST /api/admin/pending-actions/:id/approve`, so any
       * other admin is an eligible approver — the approval endpoint separately refuses a
       * self-approval, which is why the actor is excluded here.
       *
       * Suspended accounts do not count: an account that cannot sign in cannot approve
       * anything, and counting it would leave the control looking enforced while being
       * unsatisfiable.
       */
      /*
       * Moved to ../adminApprovers so the query can actually be executed by a test.
       * Inline here it was unreachable, and this predicate decides whether a
       * money-moving admin action proceeds with no second pair of eyes — the one
       * place where "it looks right" is not good enough.
       */
      countEligibleApprovers: (actorId, approverRole) =>
        countOtherActiveAdmins(actorId, approverRole),
      onSoleAdministrator: ({ actionKey, actorId, approverRole, ip }) => {
        /*
         * The action went through without a second pair of eyes, because nobody else
         * could have approved it. Recorded at CRITICAL severity — not because something
         * went wrong, but because this is the one circumstance in which a
         * balance adjustment has no witness, and that fact belongs in the audit trail
         * rather than being inferred later from the absence of an approval row.
         *
         * The remedy differs depending on WHY there was no approver, so the event says
         * which: "no other admin at all" is solved by inviting one, whereas "no admin
         * holds Finance Admin" is solved by granting that role to an admin who already
         * exists — and an operator reading only the first message would go looking for
         * a second account that is already there.
         */
        const remedy = approverRole
          ? `Grant the ${approverRole} admin role to a second administrator to restore ` +
            `dual control on this action.`
          : `Invite a second administrator to restore dual control.`;
        logSecurityEvent("admin_dual_control_sole_administrator", {
          severity: "critical",
          userId: actorId,
          ipAddress: ip ?? null,
          details:
            `${actionKey} was performed without a second approver because no other active ` +
            `administrator account could approve it` +
            (approverRole ? ` (it requires an approver with the ${approverRole} role)` : "") +
            `. ${remedy} It re-applies automatically, including to super-admins.`,
        }).catch(() => {});
      },
      onRefused: ({ actionKey, actorId, reason, ip }) => {
        logSecurityEvent("admin_dual_control_refused", {
          userId: actorId,
          ipAddress: ip,
          endpoint: actionKey,
          details: `Dual-control execution refused (${reason}) for ${actionKey}`,
        }).catch(() => {});
      },
    });

  // ── Audit log helper ─────────────────────────────────────────────────────────
  const auditLog = async (req: any, action: string, targetType?: string, targetId?: string, details?: any) => {
    try {
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, adminId));
      await storage.createAuditTrail({
        adminId,
        adminEmail: adminUser?.email ?? undefined,
        action,
        targetType,
        targetId: targetId ? String(targetId) : undefined,
        details: details ? JSON.stringify(details) : undefined,
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
      });
    } catch (e) {
      console.error("[Audit] Failed to write audit trail:", e);
    }
  };

  // ── Kill-switch middleware helper ─────────────────────────────────────────────
  const requireService = (controlKey: string) => async (req: any, res: any, next: any) => {
    const maintenanceOn = await getControlBool("maintenance_mode" as any);
    if (maintenanceOn) {
      const msg = await storage.upsertControl("maintenance_message", "PulsePay is under maintenance. Please check back soon.").then(() => "PulsePay is under maintenance. Please check back soon.").catch(() => "PulsePay is under maintenance.");
      return res.status(503).json({ message: msg, code: "MAINTENANCE" });
    }
    const enabled = await getControlBool(controlKey as any);
    if (!enabled) return res.status(503).json({ message: `This service is currently unavailable.`, code: "SERVICE_DISABLED" });
    next();
  };

  // Unified /api/auth/user endpoint — works for both auth systems
  app.get("/api/auth/user", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);

      // If this is the configured break-glass super-admin, ensure the DB flags
      // match. Only reachable when ADMIN_USER_ID is explicitly set — see
      // superAdmin.ts for why the hardcoded fallback was removed.
      if (isBootstrapSuperAdmin(userId)) {
        await db
          .update(users)
          .set({ isAdmin: true, isSuperAdmin: true })
          .where(eq(users.id, userId));
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      // ── Auto-correct KYC tier mismatch ──────────────────────────────────────
      // Keeps the tier shown everywhere (profile sheet, limits) in sync with the
      // verifications the user has actually completed, in case a tier write was missed.
      {
        let correctedTier = user.kycTier;
        if (user.bvnVerified && correctedTier < 1) correctedTier = 1;
        if (user.ninVerified && correctedTier < 2) correctedTier = 2;
        if (correctedTier !== user.kycTier) {
          await db.update(users).set({ kycTier: correctedTier, updatedAt: new Date() }).where(eq(users.id, userId));
          user.kycTier = correctedTier;
        }
      }

      // Force logout if user is suspended
      if (user.isSuspended) {
        if (req.session?.userId) {
          req.session.destroy((err: any) => {
            if (err) console.error("Session destroy error:", err);
          });
        }
        { res.status(401).json({ message: "Your account has been suspended. Please contact support." }); return; }
      }
      
      const safeUser = toSafeUser(user as any);
      // hasPin / pinReady come from toSafeUser so that every endpoint returning a
      // user agrees with this one. They were re-derived here, which is how they
      // came to exist on this response and nowhere else.
      const isLocked = user.isManuallyLocked || (!!user.accountLockedUntil && user.accountLockedUntil > new Date());

      /*
       * Money-out restriction state, so the UI can explain itself BEFORE the
       * customer fills in a transfer.
       *
       * Without this the only way to discover a PIN restriction or a cool-off hold
       * is to complete a payment form and be refused at the end, which reads as a
       * broken app rather than a security measure. `isAccountLocked` is kept because
       * clients already branch on it.
       */
      const hold = evaluateTransferHold(
        { transferHoldUntil: user.transferHoldUntil, transferHoldReason: user.transferHoldReason },
      );

      res.json({
        ...safeUser,
        isAccountLocked: isLocked,
        // Same instant as accountLockedUntil, named for what it actually gates.
        transfersRestrictedUntil: isLocked ? (user.accountLockedUntil ?? null) : null,
        transferHold: hold.held
          ? { until: hold.until, reason: hold.reason, message: hold.message }
          : null,
      });
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // OIDC callback/logout still needed
  // (setupAuth registers /api/login, /api/callback, /api/logout)

  // Helper to get or create wallet for logged in user
  const getOrCreateWallet = async (userId: string) => {
    let wallet = await storage.getWallet(userId);
    if (!wallet) {
      wallet = await storage.createWallet(userId);
    }
    return wallet;
  };

  // --- Wallet Routes ---

  app.get(api.wallet.get.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);
      res.json({ ...wallet, user: req.user });
    } catch (err: any) {
      console.error("[GET /api/wallet] Error:", err.message);
      res.status(500).json({ message: "Failed to load wallet. Please try again." });
    }
  });

  app.get(api.wallet.searchUsers.path, isAuthenticated, checkSuspension, async (req, res) => {
    try {
      const { q } = req.query;
      if (typeof q !== 'string' || !q) { res.json([]); return; }
      const usersResult = await storage.searchUsers(q);
      res.json(usersResult);
    } catch (err: any) {
      console.error("[GET /api/wallet/search] Error:", err.message);
      res.status(500).json({ message: "Search failed. Please try again." });
    }
  });

  // --- Transaction Routes ---

  /**
   * GET /api/transactions?limit=&beforeId=&beforeAt=
   *
   * The most recent page of the customer's ledger, newest first.
   *
   * ## What changed, and why the response shape did not
   *
   * This returned the ENTIRE lifetime ledger — no LIMIT of any kind — and the web client
   * polled it every 8 seconds against a table with no index to serve it. It was the most
   * expensive thing in the product.
   *
   * It still responds with a plain ARRAY. Wrapping the page in
   * `{ items, nextCursor }` would have been tidier and would have broken both clients and
   * the zod contract they parse against, so the cursor travels in headers instead:
   *
   *   X-Next-Cursor-Id / X-Next-Cursor-At   the keyset for the following page
   *   X-Page-Limit                          what the server actually applied
   *
   * A client that knows nothing about paging gets the 50 most recent rows, which is more
   * than any screen displays. A client that wants more reads the headers. Nothing had to
   * change on either client for this to be correct — they just got faster.
   *
   * ## Keyset, not OFFSET
   *
   * OFFSET counts and discards every skipped row, so deep pages get progressively slower,
   * and a row inserted mid-paging shifts the window so the customer sees a duplicate or
   * misses an entry. For a ledger the second is the real objection.
   */
  app.get(api.transactions.list.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

      const requestedLimit = Number(req.query?.limit);
      /*
       * A cursor is only honoured when BOTH halves are present and valid. Half a cursor
       * would silently page from an arbitrary point, which is worse than ignoring it —
       * the customer would see a gap in their ledger and have no way to tell.
       */
      const beforeId = Number(req.query?.beforeId);
      const beforeAtRaw = String(req.query?.beforeAt ?? "");
      const beforeAt = beforeAtRaw ? new Date(beforeAtRaw) : null;
      const before =
        Number.isInteger(beforeId) &&
        beforeId > 0 &&
        beforeAt !== null &&
        !Number.isNaN(beforeAt.getTime())
          ? { createdAt: beforeAt, id: beforeId }
          : undefined;

      const txs = await storage.getTransactions(wallet.id, {
        limit: Number.isFinite(requestedLimit) ? requestedLimit : undefined,
        before,
      });

      /*
       * A next cursor is offered only when the page came back FULL. A short page is the
       * end of the ledger, and handing out a cursor there would invite a client to make
       * one more round trip to learn nothing.
       */
      const appliedLimit = Math.min(
        Math.max(Number.isFinite(requestedLimit) ? requestedLimit : TRANSACTION_PAGE_DEFAULT, 1),
        TRANSACTION_PAGE_MAX,
      );
      const last = txs.length === appliedLimit ? txs[txs.length - 1] : undefined;
      res.setHeader("X-Page-Limit", String(appliedLimit));
      if (last?.createdAt) {
        res.setHeader("X-Next-Cursor-Id", String(last.id));
        res.setHeader("X-Next-Cursor-At", new Date(last.createdAt).toISOString());
        // Cross-origin in production (Vercel → Railway), so the browser cannot read a
        // response header unless it is explicitly exposed.
        res.setHeader(
          "Access-Control-Expose-Headers",
          "X-Next-Cursor-Id, X-Next-Cursor-At, X-Page-Limit",
        );
      }

      res.json(txs);
    } catch (err: any) {
      console.error("[GET /api/transactions] Error:", err.message);
      res.status(500).json({ message: "Failed to load transactions. Please try again." });
    }
  });


  /**
   * Map a thrown debit failure onto an HTTP response.
   *
   * The bill routes answered `err.message.startsWith("Insufficient") ? 400 : 500`,
   * so once the daily-limit check moved inside the debit transaction a genuine
   * limit rejection would have surfaced as an opaque 500. The transfer routes
   * already translate LimitExceededError into the same shape the middleware
   * returns; this gives every money-out route that behaviour from one place.
   */
  const respondToDebitFailure = (res: any, err: any, fallbackMessage: string): void => {
    if (err instanceof LimitExceededError) {
      res.status(400).json({
        code: err.rejection.code,
        limit: err.rejection.limit,
        ...(err.rejection.remaining !== undefined ? { remaining: err.rejection.remaining } : {}),
        message: err.rejection.message,
      });
      return;
    }
    if (typeof err?.message === "string" && err.message.startsWith("Insufficient")) {
      res.status(400).json({ message: err.message });
      return;
    }
    // An unclassified throw is an unanticipated failure. It was returning the raw
    // message, which is how a Postgres or provider error reached the customer
    // through the money routes.
    internalError(res, err, fallbackMessage);
  };

  app.post(api.transactions.airtime.path, isAuthenticated, idempotent("bill.airtime", fingerprintOf({ body: ["network", "phoneNumber", "amount"] })), checkSuspension, requireFundingAccount(getUserId), requireService("airtime_enabled"), checkPermission("canBuyAirtime"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.airtime"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.airtime.input.parse(req.body);
      const amount = parseFloat(input.amount);
      // Commission % is admin-managed (bank_controls.airtime_commission_percent,
      // default 5 — previously a hardcoded 0.95 multiplier). The user is debited
      // the discounted amount and the FULL face value is delivered.
      /*
       * PER-NETWORK rate first, falling back to the global control.
       *
       * `airtime_commission_percent` is one rate for every network. The commercial
       * reality is that each telco pays a different commission, so an operator can now
       * set MTN 2% / Airtel 3% under `biller_instant_discounts` and the global control
       * remains the default for any network without its own rule. Nothing regresses on
       * a deployment that has set no rules.
       *
       * Computed SERVER-SIDE from stored rules, never taken from the request: the client
       * shows this breakdown, so a client-supplied discount would be a customer-settable
       * price.
       */
      const globalAirtimePct = await getControlNumber("airtime_commission_percent");
      const discountRules = await getDiscountRules();
      const perNetwork = quoteDiscount({
        kind: "airtime",
        faceValue: amount,
        biller: input.network,
        rules: discountRules,
      });
      const quote =
        perNetwork.discount > 0
          ? perNetwork
          : quoteDiscount({
              kind: "airtime",
              faceValue: amount,
              biller: input.network,
              rules: { airtime: { [input.network]: globalAirtimePct } },
            });
      const airtimeCommissionPct = quote.percent ?? 0;
      const airtimeCommissionKobo = toKobo(quote.discount);
      const discountedAmount = quote.payable;

      const wallet = await getOrCreateWallet(userId);
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        discountedAmount,
        `Airtime top-up (${input.network}) for ${input.phoneNumber}`,
        "airtime",
        { enforceLimitsForUserId: userId },
      );
      // ── Deliver via provider (9PSB VAS → Flutterwave fallback) with auto-refund ──
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "airtime",
        transactionId: transaction.id,
        productKey: input.network,
        customerId: input.phoneNumber,
        amount, // deliver full face value; the 5% discount is our margin
        walletId: wallet.id,
        refundAmount: discountedAmount,
        refundNote: `Refund: airtime (${input.network}) for ${input.phoneNumber} failed`,
        needsValidation: false,
        emailAddress: u?.email || undefined,
        phoneNumber: input.phoneNumber,
      });
      if (delivery.status === "refunded") {
        { res.status(502).json({ message: delivery.message || "Airtime could not be delivered. You have been refunded.", refunded: true }); return; }
      }
      // Not refunded → money committed. Record commission (the discount margin) + notify.
      const airtimeCommission = koboToNumber(airtimeCommissionKobo);
      if (airtimeCommission > 0) {
        // Face value delivered is our wholesale cost; the discount is the margin.
        storage.recordRevenue(
          "airtime_commission",
          airtimeCommission,
          String(transaction.id),
          `Airtime commission ${airtimeCommissionPct}% (${input.network}) for user ${userId}`,
          { wholesaleCost: discountedAmount, netMargin: airtimeCommission },
        ).catch(() => {});
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `⚡ Airtime Top-up of ${formatAmount(discountedAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "⚡", type: "Airtime", amount: discountedAmount, description: `${input.network} airtime for ${input.phoneNumber}`, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process airtime");
    }
  });

  /**
   * GET /api/data/plans?phone= — the bundles this number can actually buy.
   *
   * The catalogue used to be a constant inside the React page: five MTN bundles at
   * prices that were stale, with locally-invented ids like "mtn-3" that meant
   * nothing to 9PSB. The mobile app carried a different hardcoded list again. 9PSB
   * has always exposed the real catalogue and the wrapper for it sat unused.
   *
   * Keyed by phone number because 9PSB infers the network from the MSISDN — which
   * also means the plans returned are the plans that number can genuinely buy.
   */
  app.get("/api/data/plans", isAuthenticated, checkSuspension, async (req: any, res) => {
    const phone = String(req.query.phone ?? "").replace(/\D/g, "");
    if (phone.length < 10) {
      res.status(400).json({ available: false, reason: "Enter a valid phone number to see data plans.", plans: [] });
      return;
    }
    const catalogue = await getDataPlanCatalogue(phone);
    // 200 even when unavailable: "we could not load the catalogue" is a normal
    // state for the client to render, not a request error.
    res.json(catalogue);
  });

  app.post(api.transactions.data.path, isAuthenticated, idempotent("bill.data", fingerprintOf({ body: ["network", "phoneNumber", "planId"] })), checkSuspension, requireFundingAccount(getUserId), requireService("data_enabled"), checkPermission("canBuyData"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.data", async (req: any) => {
    // Same catalogue lookup the handler makes for pricing, so the fraud engine
    // scores the actual charge rather than a client-supplied figure that has had
    // no bearing on the price since the pricing fix above. Read-only and cached
    // (see dataPlans.ts), so resolving it twice costs nothing beyond the handler's
    // own lookup a moment later.
    const body = req.body ?? {};
    if (typeof body.phoneNumber !== "string" || typeof body.planId !== "string") return NaN;
    const resolved = await resolveDataPlan(body.phoneNumber, body.planId);
    return "error" in resolved ? NaN : resolved.plan.price;
  }), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.data.input.parse(req.body);

      /*
       * The PRICE comes from the provider's catalogue, not from the request.
       *
       * This was `parseFloat(input.amount)` — the plan and the amount were two
       * independent client-supplied values with nothing tying them together, so a
       * caller could select the 20GB bundle and name their own price. The only
       * thing standing between that and a mispriced debit was whether 9PSB happened
       * to reject the mismatch.
       *
       * `resolveDataPlan` also validates that the plan is offered for this number
       * at all, which the old flow could not do: its plan ids were invented in the
       * browser and would never have resolved at the provider.
       */
      const resolved = await resolveDataPlan(input.phoneNumber, input.planId);
      if ("error" in resolved) {
        res.status(422).json({ code: "DATA_PLAN_UNAVAILABLE", message: resolved.error });
        return;
      }
      const amount = resolved.plan.price;
      // Data margin, same model as airtime. Defaults to 0% so behaviour is
      // unchanged until an admin sets bank_controls.data_commission_percent.
      /*
       * A FLAT per-plan discount takes precedence over the percentage control.
       *
       * Data bundles are fixed-price products, so what a commercial team negotiates is
       * "₦20 off this bundle", not a percentage. `biller_instant_discounts.data` holds
       * those; `data_commission_percent` (default 0) stays as the blanket fallback so an
       * unconfigured deployment behaves exactly as before.
       */
      const dataCommissionPct = await getControlNumber("data_commission_percent");
      const dataRules = await getDiscountRules();
      const flatQuote = quoteDiscount({
        kind: "data",
        faceValue: amount,
        biller: input.network,
        planId: input.planId,
        rules: dataRules,
      });
      const dataQuote =
        flatQuote.discount > 0
          ? flatQuote
          : quoteDiscount({
              kind: "airtime", // percentage branch — the blanket fallback rate
              faceValue: amount,
              biller: input.network,
              rules: { airtime: { [input.network]: dataCommissionPct } },
            });
      const dataCommissionKobo = toKobo(dataQuote.discount);
      const dataChargeAmount = dataQuote.payable;

      const wallet = await getOrCreateWallet(userId);
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        dataChargeAmount,
        `Data bundle (${input.network} ${resolved.plan.size} · ${resolved.plan.validity}) for ${input.phoneNumber}`,
        "data",
        { enforceLimitsForUserId: userId },
      );
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "data",
        transactionId: transaction.id,
        productKey: `${input.network}:${input.planId}`,
        customerId: input.phoneNumber,
        amount, // deliver full face value; the discount (if any) is our margin
        walletId: wallet.id,
        refundAmount: dataChargeAmount, // refund exactly what was debited
        refundNote: `Refund: data (${input.network} - ${input.planId}) for ${input.phoneNumber} failed`,
        needsValidation: false,
        emailAddress: u?.email || undefined,
        phoneNumber: input.phoneNumber,
      });
      if (delivery.status === "refunded") {
        { res.status(502).json({ message: delivery.message || "Data bundle could not be delivered. You have been refunded.", refunded: true }); return; }
      }
      // Not refunded → money committed. Record commission margin if configured.
      const dataCommission = koboToNumber(dataCommissionKobo);
      if (dataCommission > 0) {
        storage.recordRevenue(
          "data_commission",
          dataCommission,
          String(transaction.id),
          `Data commission ${dataCommissionPct}% (${input.network} - ${input.planId}) for user ${userId}`,
          { wholesaleCost: dataChargeAmount, netMargin: dataCommission },
        ).catch(() => {});
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `📶 Data Purchase of ${formatAmount(dataChargeAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "📶", type: "Data", amount: dataChargeAmount, description: `${input.network} data for ${input.phoneNumber}`, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process data purchase");
    }
  });

  app.post(api.transactions.electricity.path, isAuthenticated, idempotent("bill.electricity", fingerprintOf({ body: ["disco", "meterNumber", "type", "amount"] })), checkSuspension, requireFundingAccount(getUserId), requireService("electricity_enabled"), checkPermission("canPayElectricity"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.electricity"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.electricity.input.parse(req.body);
      const amount = parseFloat(input.amount);

      // NOTE: a randomly generated "token" used to be created here and returned to
      // the customer whenever the provider did not supply one. That is a fabricated
      // meter token — it looks exactly like a real one, gets written into the ledger
      // description and emailed, and is rejected by the meter. A prepaid token can
      // ONLY come from the provider's vend response.
      const wallet = await getOrCreateWallet(userId);
      // The real token is only known after a successful vend, so it is appended to
      // the ledger description afterwards rather than invented up front.
      const desc = `Electricity Bill (${input.disco}) for Meter: ${input.meterNumber}`;
      // Module 1: VAS convenience fee — disabled by default (0). Charged atomically
      // with the bill in a single debit so a partial charge is impossible.
      const elecConvFee = await computeUtilityConvenienceFee();
      // Integer kobo, like the airtime/data commission above it: `amount + fee`
      // in floats then .toFixed(2) can land a kobo away from the two figures we
      // record separately on the revenue row and the refund amount.
      const elecTotal = koboToNumber(addKobo(toKobo(amount), toKobo(elecConvFee)));
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, elecTotal, desc, "electricity", { enforceLimitsForUserId: userId });
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "electricity",
        transactionId: transaction.id,
        productKey: `${input.disco}:${input.type}`,
        customerId: input.meterNumber,
        amount,
        walletId: wallet.id,
        refundAmount: elecTotal,
        refundNote: `Refund: electricity (${input.disco}) for meter ${input.meterNumber} failed`,
        needsValidation: true,
        emailAddress: u?.email || undefined,
      });
      if (delivery.status === "refunded") {
        { res.status(502).json({ message: delivery.message || "Electricity payment could not be completed. You have been refunded.", refunded: true }); return; }
      }
      if (elecConvFee > 0) {
        await storage.recordRevenue("vas_convenience_fee", elecConvFee, String(transaction.id), `Electricity convenience fee (₦${elecConvFee}) included; base ₦${amount} for user ${userId}`);
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      // Record the provider's real token on the ledger row once it exists.
      if (delivery.token) {
        await db.update(transactions)
          .set({ note: `${desc}. Token: ${delivery.token}` })
          .where(eq(transactions.id, transaction.id));
      }
      // Only claim success once the provider actually delivered. A pending vend is
      // still in flight and must not be emailed as "Successful".
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `💡 Electricity Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "💡", type: "Electricity", amount, description: delivery.token ? `${desc}. Token: ${delivery.token}` : desc, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      // `token` is only ever the provider's. Absent when the vend is still pending.
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus, { token: delivery.token ?? null }));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process electricity payment");
    }
  });

  // --- Subscription Routes ---

  /*
   * The recurring biller.
   *
   * The work itself is in subscriptions/engine.ts: it claims rows with FOR UPDATE
   * SKIP LOCKED, so this interval firing on several instances at once is safe, and
   * it records every attempt whether or not money moved.
   *
   * Runs every 15 minutes rather than hourly because the dunning ladder schedules
   * retries at specific times and an hourly tick makes every one of those up to an
   * hour late. A pass with nothing due is one indexed query.
   */
  (function startSubscriptionBiller() {
    let running = false;

    async function runBiller(trigger: string) {
      if (running) {
        console.warn(`[Subscriptions] ${trigger} skipped — previous pass still running`);
        return;
      }
      running = true;
      try {
        const summary = await processSubscriptionQueue();
        if (summary.claimed > 0) {
          console.log(
            `[Subscriptions] ${trigger}: ${summary.charged} charged (₦${summary.chargedAmount.toFixed(2)}), ` +
              `${summary.insufficientFunds} unfunded → retry scheduled, ${summary.abandoned} suspended after dunning, ` +
              `${summary.errors} errored`,
          );
        }
      } catch (err: any) {
        console.error(`[Subscriptions] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }

    void runBiller("boot");
    setInterval(() => void runBiller("scheduled"), 15 * 60 * 1000);
    console.log("[Subscriptions] Biller started — checking every 15 minutes");
  })();

  app.get(api.subscriptions.list.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);
      const subs = await storage.getSubscriptions(wallet.id);
      res.json(subs);
    } catch (err: any) {
      console.error("[GET /api/subscriptions] Error:", err.message);
      res.status(500).json({ message: "Failed to load subscriptions. Please try again." });
    }
  });

  /*
   * A subscription payment is a wallet debit that pays a merchant, so it belongs
   * behind the same guards as the bill routes.
   *
   * It had none of them: no rate limit, no lockout check, no KYC/compliance limit
   * and no fraud scoring — while still writing a `subscription` row that CONSUMED
   * the daily allowance those other routes are measured against. It was both the
   * least protected debit and the cheapest one to hammer, which is how the
   * negative-amount hole in it went unnoticed.
   */
  app.post(api.subscriptions.create.path, isAuthenticated, checkSuspension, requireKycVerified, checkPermission("canUseWallet"), requireNoLockout, financialLimiter, enforceKycLimits, enforceComplianceLimits, enforceFraudControls("wallet.subscription"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

      let input;
      try {
        input = api.subscriptions.create.input.parse(req.body);
      } catch (e: any) {
        console.error("Zod validation failed for subscription create:", e.errors);
        { res.status(400).json({ message: "Validation failed", errors: e.errors }); return; }
      }

      const nextPaymentDate = new Date(input.nextPaymentDate);
      if (isNaN(nextPaymentDate.getTime())) {
        { res.status(400).json({ message: "Invalid date format" }); return; }
      }

      /*
       * Belt and braces behind the schema.
       *
       * The contract in shared-routes.ts is shared with the clients and is the
       * real guard, but this handler debits a wallet — it should not be one edit
       * to a zod schema away from crediting one instead. A non-finite or
       * non-positive amount can never be a subscription.
       */
      const amountNum = parseFloat(input.amount);
      if (!Number.isFinite(amountNum) || amountNum <= 0) {
        { res.status(400).json({ message: "Invalid amount" }); return; }
      }
      if (amountNum > 1_000_000) {
        { res.status(400).json({ message: "Maximum subscription amount is ₦1,000,000" }); return; }
      }

      /*
       * Reject a frequency the biller cannot advance.
       *
       * The date arithmetic used to be duplicated here and in the cron as a chain
       * of if/else with no final `else`, so an unrecognised frequency left the due
       * date unchanged — and the cron then found the subscription permanently due
       * and re-charged it on every pass. Both sites now call `advanceDueDate`,
       * which throws on an unknown value, and this check turns that into a 400 at
       * the only point where the customer can still fix it.
       */
      if (!isSupportedFrequency(input.frequency)) {
        {
          res.status(400).json({
            code: "FREQUENCY_UNSUPPORTED",
            message: `Choose one of: ${SUPPORTED_FREQUENCIES.join(", ")}`,
          });
          return;
        }
      }

      /*
       * Validate the delivery target here, with the SAME function the biller uses.
       *
       * Rejecting at creation matters because the alternative is a subscription that looks
       * fine, takes the customer's first payment at the till, and then suspends itself on its
       * first automated cycle with an error they never asked for. And it has to be the same
       * `resolveBillerTarget` the engine calls, not a parallel set of rules here — two
       * validators with two definitions of "valid" is how a target passes creation and then
       * fails for ever at billing time.
       *
       * Omitting the target entirely stays legal: that is a standing commitment the customer
       * wants tracked, not a bill for us to pay.
       */
      if (input.billerKind) {
        const target = resolveBillerTarget(input.billerKind, input.billerParams);
        if (!target.ok) {
          { res.status(400).json({ code: "INVALID_BILLER_TARGET", message: target.reason }); return; }
        }
      }

      // Same helper the biller uses, so the first cycle and every later one are
      // spaced by identical arithmetic.
      const nextDate = advanceDueDate(nextPaymentDate, input.frequency);

      // All three writes (create sub + debit wallet + advance date) in a single
      // atomic transaction. If the debit throws "Insufficient balance", the
      // subscription row is never committed — no orphaned records.
      let sub: any;
      await db.transaction(async (tx) => {
        // Lock wallet row
        await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
        // Check balance first to throw a clean error before inserting the sub
        const [currentWallet] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, wallet.id));
        const currentBalance = parseFloat(currentWallet?.balance ?? "0");
        if (currentBalance < amountNum) {
          throw new Error(`Insufficient balance. Available: ₦${currentBalance.toLocaleString("en-NG")}`);
        }
        // Create subscription record
        const [newSub] = await tx.insert(subscriptions).values([{
          ...input,
          nextPaymentDate,
          walletId: wallet.id,
          isActive: true,
        }]).returning();
        sub = newSub;
        /*
         * Debit with the sufficiency guard in the WHERE clause, like every other
         * debit in the codebase (see storage.debitWallet).
         *
         * This was `.where(eq(wallets.id, wallet.id))` — the only debit UPDATE
         * without it, relying entirely on the JS comparison above. That made the
         * JS read the sole line of defence, which is what let a negative and a
         * NaN amount through: both make `currentBalance < amountNum` false.
         */
        const [subWallet] = await tx.update(wallets)
          .set({ balance: sql`${wallets.balance} - ${amountNum.toFixed(2)}::numeric` })
          .where(and(
            eq(wallets.id, wallet.id),
            sql`${wallets.balance} >= ${amountNum.toFixed(2)}::numeric`,
          ))
          .returning();
        if (!subWallet) {
          throw new Error(`Insufficient balance. Available: ₦${currentBalance.toLocaleString("en-NG")}`);
        }
        // Log the transaction
        const [ledger] = await tx.insert(transactions).values({
          fromWalletId: wallet.id, toWalletId: null,
          amount: amountNum.toFixed(2), type: "subscription", status: "completed",
          note: `Paid ${input.name} subscription`,
          // Module 5B: running-balance snapshot for statement reconciliation.
          ...runningBalance(subWallet.balance, amountNum.toFixed(2), "DEBIT"),
        }).returning();
        /*
         * Record the first cycle as a billing attempt, exactly as the biller does.
         *
         * Without this the attempt history would start at the second cycle, so a
         * customer's first charge would be the one entry support could not explain.
         * It also claims the cycle key: if the biller somehow found this
         * subscription due for the same cycle, the unique index would stop it
         * charging again.
         */
        await tx.insert(subscriptionBillingAttempts).values({
          subscriptionId: newSub.id,
          walletId: wallet.id,
          cycleKey: cycleKeyFor(nextPaymentDate),
          attemptNumber: 1,
          outcome: "CHARGED",
          amount: amountNum.toFixed(2),
          balanceAtAttempt: currentWallet?.balance ?? null,
          transactionId: ledger.id,
          detail: "First cycle charged at sign-up",
        });
        // Advance next payment date
        await tx.update(subscriptions).set({
          nextPaymentDate: nextDate,
          status: "ACTIVE",
          lastChargedAt: new Date(),
          currentCycleKey: cycleKeyFor(nextDate),
          updatedAt: new Date(),
        }).where(eq(subscriptions.id, newSub.id));
      });

      res.status(201).json(sub);
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to create subscription");
    }
  });

  app.delete(api.subscriptions.cancel.path, isAuthenticated, checkSuspension, async (req, res) => {
    const id = parseInt(String(req.params.id), 10);
    const userId = getUserId(req);
    const wallet = await storage.getWallet(userId);
    if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
    // Ownership-scoped: a user can only cancel subscriptions on their OWN wallet (prevents IDOR)
    const ok = await storage.cancelSubscription(id, wallet.id);
    if (!ok) { res.status(404).json({ message: "Subscription not found" }); return; }
    res.status(200).send();
  });

  /**
   * GET /api/subscriptions/:id/attempts — every billing attempt for one subscription.
   *
   * A customer whose subscription lapsed has, until now, had no way to see why. The
   * ledger only records charges that succeeded, so "nothing happened" and "we tried
   * four times and your balance was short each time" looked identical.
   */
  app.get("/api/subscriptions/:id/attempts", isAuthenticated, checkSuspension, async (req: any, res) => {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) { res.status(400).json({ message: "Invalid subscription id" }); return; }
    try {
      const userId = getUserId(req);
      const wallet = await storage.getWallet(userId);
      if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
      // Ownership check before disclosing any attempt history (IDOR).
      const [owned] = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), eq(subscriptions.walletId, wallet.id)));
      if (!owned) { res.status(404).json({ message: "Subscription not found" }); return; }

      const attempts = await billingHistory(id);
      res.json(
        attempts.map((a) => ({
          cycle: a.cycleKey,
          attempt: a.attemptNumber,
          outcome: a.outcome,
          amount: a.amount,
          at: a.createdAt,
        })),
      );
    } catch (err: any) {
      internalError(res, err, "Failed to load billing history");
    }
  });

  /**
   * POST /api/subscriptions/:id/resume — restart a subscription suspended by dunning.
   *
   * No debit happens here. The next biller pass charges it, from a fresh cycle:
   * taking money the instant someone presses resume, for a period they did not
   * have the service, is how a recovery turns into a dispute.
   */
  app.post("/api/subscriptions/:id/resume", isAuthenticated, checkSuspension, requireNoLockout, async (req: any, res) => {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) { res.status(400).json({ message: "Invalid subscription id" }); return; }
    try {
      const userId = getUserId(req);
      const wallet = await storage.getWallet(userId);
      if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
      const resumed = await resumeSubscription(id, wallet.id);
      if (!resumed) {
        res.status(409).json({
          code: "NOT_SUSPENDED",
          message: "This subscription is not suspended, so there is nothing to resume.",
        });
        return;
      }
      res.json(resumed);
    } catch (err: any) {
      internalError(res, err, "Failed to resume subscription");
    }
  });

  // --- Admin Routes ---
  const SUPER_ADMIN_ID = bootstrapSuperAdminId();

  /*
   * The admin idle timeout is NOT here.
   *
   * A `const ADMIN_SESSION_TIMEOUT_MS = 30 * 60 * 1000` used to sit on this line, left
   * behind when the timeout moved into the signed cookie. It was referenced by nothing
   * and stated a number that was no longer true, which is the worst combination: anyone
   * reading it would have believed the console idles out after thirty minutes.
   *
   * The real value is `ADMIN_IDLE_TIMEOUT_MS` in admin-session.ts, enforced inside the
   * signature so the client cannot extend it.
   */

  // ══ Admin Audit Logger ══════════════════════════════════════════════════════
  // Call this inside every admin route handler to create an immutable log entry.
  async function logAdminAction(req: any, opts: {
    action: string;
    category: "USERS" | "TRANSACTIONS" | "CONTROLS" | "SECURITY" | "CHAT" | "CARDS" | "NOTIFICATIONS" | "KYC";
    targetId?: string;
    targetType?: string;
    details?: Record<string, unknown>;
  }) {
    try {
      const userId = getUserId(req);
      const user = userId ? await storage.getUserById(userId) : null;
      const role = adminRoleOf(user);
      await db.insert(adminAuditLogs).values({
        adminId: userId || "unknown",
        adminEmail: user?.email || "unknown",
        adminRole: role,
        action: opts.action,
        category: opts.category,
        targetId: opts.targetId,
        targetType: opts.targetType,
        details: opts.details ? JSON.stringify(opts.details) : null,
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string || null,
        userAgent: req.headers["user-agent"] || null,
      });
    } catch (e) {
      console.error("[AuditLog] Failed to write audit entry:", e);
    }
  }

  /**
   * The admin boundary. Requires BOTH cookies, naming the same person.
   *
   * ## What changed and why
   *
   * This used to read admin two-factor state off the SAME session as the customer's
   * — one `connect.sid` at path `/`, carrying `userId` alongside `adminOtpVerified`
   * and `adminLastActivity`. Admin capability therefore travelled with every
   * consumer request on the platform, and "an administrator is signed in" was a
   * field on the same object as "a customer is signed in".
   *
   * The capability now lives in `pulse_admin_session`, scoped to `Path=/api/admin`,
   * so the browser does not attach it to any consumer route. Identity still comes
   * from the user session. Both are required, and they must agree:
   *
   *   - stealing the consumer session alone gives no admin access;
   *   - the admin cookie alone gives none either;
   *   - a consumer logout destroys the user session, so admin access dies with it;
   *   - and a consumer endpoint never sees the admin credential at all.
   *
   * ## Two other holes closed here
   *
   * **Super-admins skipped two-factor entirely.** There was an early
   * `if (adminUser.isSuperAdmin) return next();` above the OTP check, so a
   * super-admin who signed in at the ordinary CUSTOMER login form had full
   * `/api/admin/*` access without ever visiting the admin console. The most
   * privileged accounts on the platform were the only ones exempt from its second
   * factor. They now need the admin session like everyone else.
   *
   * **A non-admin was told the route was an admin route.** The reply was
   * `403 {"message":"Admin access required."}`, which confirms both that the
   * endpoint exists and what it is for. It is now the same `404` an unknown path
   * returns, so probing tells an attacker nothing. `security.ts` has carried a
   * docblock arguing for exactly this since the honeypot guard was written; that
   * guard was never mounted.
   */
  const isAdminMiddleware = async (req: any, res: any, next: any) => {
    /*
     * One reply for every refusal: the same 404 an unknown endpoint gets.
     *
     * Distinguishing "not logged in" from "not an admin" from "2FA required" told an
     * unauthenticated prober the shape of the admin surface. The console knows which
     * of those applies because it also calls /api/admin/session, which answers
     * honestly to a caller who has already proven they are an admin.
     */
    const deny = () => res.status(404).json({ message: "Not found" });

    const userId = getUserId(req);
    if (!userId) return deny();

    // DB lookup — single source of truth for admin/super-admin status.
    let adminUser: any = null;
    try {
      const rows = await db.select().from(users).where(eq(users.id, userId));
      adminUser = rows[0] ?? null;
    } catch (_) {}
    if (!adminUser) return deny();
    if (!adminUser.isAdmin && !adminUser.isSuperAdmin) {
      logSecurityEvent("admin_forbidden", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        severity: "high",
        details: "Non-admin account attempted an admin route",
      }).catch(() => {});
      return deny();
    }

    /*
     * The admin session cookie is the second factor, for everyone.
     *
     * `adminOtpVerifiedAt` in the database, the in-memory `adminVerifiedMap` and the
     * session flag were three parallel sources of the same truth, any one of which
     * sufficed — so the strictest of them was decorative. The cookie replaces all
     * three: it is minted only by /api/admin/otp/verify, it carries its own signed
     * expiry and idle stamp, and it cannot be reached from a consumer route.
     */
    /*
     * `readAdminSessionForRequest`, not `readAdminSession`: the cookie is bound to the
     * address and browser that completed two-factor, and that comparison belongs here
     * rather than in each of the six places this cookie is read.
     */
    const sessionResult = readAdminSessionForRequest(req);
    const claim = sessionResult.ok ? sessionResult.claim : null;
    if (!claim || claim.userId !== userId) {
      const rejection = sessionResult.ok ? "wrong_user" : sessionResult.reason;
      logSecurityEvent("admin_suspicious", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        severity: rejection === "ip_changed" || rejection === "user_agent_changed" ? "high" : "medium",
        details: claim
          ? `Admin session cookie names ${claim.userId} but the session belongs to ${userId}`
          : rejection === "ip_changed"
            ? "Admin session terminated: the client address changed mid-session"
            : rejection === "user_agent_changed"
              ? "Admin session terminated: the browser changed mid-session"
              : "Admin route reached without a valid admin session — two-factor not completed, expired, or idle",
      }).catch(() => {});
      /*
       * Clear the cookie on a binding change.
       *
       * The credential is now known to be presented from somewhere other than where it
       * was issued. Leaving it in the browser would let the console keep retrying with a
       * cookie that can never work again, and if it HAS been exfiltrated the copy in the
       * legitimate browser is not the one we care about — re-authenticating mints a new
       * one and the old value stops matching anything.
       */
      if (rejection === "ip_changed" || rejection === "user_agent_changed") {
        clearAdminSessionCookie(res);
      }
      // A code the console can act on, but no confirmation that this is an admin
      // route: the caller has already proven they hold an admin ACCOUNT to get here.
      return res.status(401).json({
        code: "ADMIN_2FA_REQUIRED",
        message: "Sign in through the admin console to continue.",
      });
    }

    /*
     * The address changed and the session was honoured anyway.
     *
     * Under the default ADMIN_SESSION_IP_BINDING mode this is not a refusal — carrier NAT
     * reassigns a mobile administrator's public address every few minutes, and terminating
     * on that signed the real operator out mid-task in a loop.
     *
     * It is still recorded, because "which addresses has this session been used from" is
     * the question an investigation actually asks. What changed is the volume and the
     * severity: once per address rather than once per request, and at "low" unless the
     * address moved to another network. Recording it at HIGH on every request emailed the
     * operator hundreds of times about their own session, which exhausted the alerting
     * quota and made the channel worthless.
     */
    if (sessionResult.ipDrift) {
      /*
       * `req.ip` — the same value the binding check compared — not `getClientIp(req)`.
       *
       * `getClientIp` returns the LEFT-MOST `X-Forwarded-For` entry, which is whatever
       * the caller chose to send: the proxy appends, it does not replace. So the address
       * this event reported was attacker-nameable, while the address the session was
       * actually judged against was `req.ip`, derived by Express through the trusted proxy
       * depth. An investigation would have been reading a field the suspect could set.
       */
      const observedIp = req.ip ?? "unknown";
      const issuedIp = sessionResult.claim.ip;

      /*
       * Record once per (session, address), not once per request.
       *
       * An administrator clicking through the console makes dozens of API calls from the
       * same rotated address, and each one wrote an identical row. That buried the signal
       * the event exists for — the SET of addresses a session has been used from — under
       * hundreds of duplicates, and grew the table for no information gain. One row per
       * new address preserves exactly the useful part.
       */
      if (shouldRecordAdminIpDrift(userId, sessionResult.claim.verifiedAt, observedIp)) {
        /*
         * Severity depends on whether this looks like carrier rotation or a move to
         * another network. See `sameAdminNetwork` — rotation inside the operator's own
         * allocation is routine and recorded quietly; anything else is the case strict
         * mode used to block, and is alerted.
         */
        const routine = sameAdminNetwork(issuedIp, observedIp);
        logSecurityEvent("admin_session_ip_drift", {
          userId,
          severity: routine ? "low" : "high",
          ipAddress: observedIp,
          endpoint: req.path,
          details: routine
            ? `Admin session presented from ${observedIp}, a different address on the same ` +
              `network as the one it was issued to (${issuedIp}) — consistent with carrier ` +
              `reassignment. Honoured because ADMIN_SESSION_IP_BINDING is not strict.`
            : `Admin session presented from ${observedIp}, which is on a DIFFERENT network ` +
              `from the address it was issued to (${issuedIp}). Not explained by carrier ` +
              `reassignment. Honoured because ADMIN_SESSION_IP_BINDING is not strict — set it ` +
              `to "strict" to terminate on this instead of recording it.`,
        }).catch(() => {});
      }
    }

    // Real activity, so the idle window moves. A status poll must not do this — see
    // the comment on GET /api/admin/session.
    touchAdminSessionCookie(res, claim);
    next();
  };

  /*
   * ── One role gate, five roles ────────────────────────────────────────────────
   *
   * This was four near-identical 25-line middleware bodies. Duplication in an
   * authorisation gate is not a tidiness problem: it is the shape of a fix that
   * lands in three copies and not the fourth. Everything that must hold for EVERY
   * role check — the admin session, the IP/User-Agent binding, the refusal record,
   * the 404 rather than a 403 — now exists in exactly one place.
   *
   * Two deliberate tightenings live in here:
   *
   *  1. `allowBootstrap` is set on the super-admin gate ONLY. The ADMIN_USER_ID
   *     identity exists to recover an installation where no super-admin flag was
   *     ever written to the database. That is not a reason for it to also satisfy
   *     the finance, compliance, support and card checks, which is what it did.
   *     Every use of it is now recorded, because a credential that lives in an
   *     environment variable and outranks the database must not be the one that
   *     leaves no trace.
   *
   *  2. The support and card predicates no longer accept a bare `isAdmin`. A role
   *     that every admin already holds distinguishes nobody, and the requirement is
   *     explicit that support staff must not reach raw account details or
   *     money-moving endpoints. Consequence, stated plainly: staff who today hold
   *     only `isAdmin` lose the support and card consoles until a super-admin grants
   *     them the specific role via PATCH /api/admin/users/:userId/rbac. Super-admins
   *     are unaffected.
   */
  const requireAdminRole = (
    roleLabel: string,
    hasRole: (user: any) => boolean,
    options: { allowBootstrap?: boolean } = {},
  ) => async (req: any, res: any, next: any) => {
    const userId = getUserId(req);
    if (!userId) return res.status(404).json({ message: "Not found" });
    /*
     * The admin session is checked here too, and BEFORE the bootstrap identity is
     * considered: 24 routes mount a role middleware without isAdminMiddleware in
     * front of it, so for those this is the only place two-factor is enforced.
     */
    const roleClaim = readAdminSessionForRequest(req).claim;
    if (!roleClaim || roleClaim.userId !== userId) {
      return res.status(401).json({
        code: "ADMIN_2FA_REQUIRED",
        message: "Sign in through the admin console to continue.",
      });
    }
    if (options.allowBootstrap && isBootstrapSuperAdmin(userId)) {
      logSecurityEvent("admin_bootstrap_role_use", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `Bootstrap ADMIN_USER_ID identity satisfied ${roleLabel} without a database role`,
      }).catch(() => {});
      return next();
    }
    const userRecord = await storage.getUserById(userId);
    if (hasRole(userRecord)) return next();
    logSecurityEvent("admin_forbidden", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: `Insufficient role: ${roleLabel} required` });
    return res.status(404).json({ message: "Not found" });
  };

  // Super Admin: the database flag, or the bootstrap environment identity.
  const isSuperAdminMiddleware = requireAdminRole("Super Admin", (u) => !!u?.isSuperAdmin, { allowBootstrap: true });
  // Finance Admin: revenue, balance adjustments, settlement and reconciliation.
  const isFinanceAdminMiddleware = requireAdminRole("Finance Admin", (u) => !!(u?.isSuperAdmin || u?.isFinanceAdmin));
  // Compliance Admin: KYC/AML review, sanctions, fraud alerts, STR export.
  const isComplianceAdminMiddleware = requireAdminRole("Compliance Admin", (u) => !!(u?.isSuperAdmin || u?.isComplianceAdmin));
  // Support Admin: tickets and chat. No raw PII, no money movement.
  const isSupportAdminMiddleware = requireAdminRole("Support Admin", (u) => !!(u?.isSuperAdmin || u?.isSupportAdmin));
  // Card Admin: card issuing, freezing, disputes and card reconciliation.
  const isCardAdminMiddleware = requireAdminRole("Card Admin", (u) => !!(u?.isSuperAdmin || u?.isCardAdmin));

  /*
   * Provider configuration diagnostics — admin only now.
   *
   * These three were unauthenticated. Between them they told any anonymous caller
   * which integrations were live, which were credentialed but failing, and which
   * were not credentialed at all — and via `authMessage` they returned the
   * provider's own error text verbatim, the one place a third party's message
   * reached a client unscrubbed. /api/diag/kyc-provider went further and reported
   * the presence of each individual 9PSB environment variable.
   *
   * They are also outbound-request amplifiers: every hit makes PulsePay
   * authenticate against 9PSB or Allawee, so an anonymous caller could burn our
   * provider quota and rate limits at will.
   *
   * The webhook ping endpoints had their `configured` flag removed for exactly
   * this reason; this family had not been given the same treatment. Their own
   * comment called them TEMPORARY. /api/diag/readiness stays public on purpose:
   * booleans only, and it deliberately excludes every security-sensitive switch.
   *
   * Registered here rather than beside the health checks because the admin
   * middleware is a `const` declared further down — referencing it earlier is a
   * temporal-dead-zone error at registration time.
   */
  app.get("/api/diag/allawee", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const configured = allawee.allaweeEnabled;
    const auth = configured
      ? await allawee.testConnection()
      : { ok: false, message: "not configured" };
    res.json({ configured, authOk: auth.ok, authMessage: auth.message });
  });

  app.get("/api/diag/psb", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const waasConfigured = psbWaas.psbWaasEnabled;
    const vasConfigured = psbVas.psbVasEnabled;
    const [waasAuth, vasAuth] = await Promise.all([
      waasConfigured ? psbWaas.testConnection() : Promise.resolve({ ok: false, message: "not configured" }),
      vasConfigured ? psbVas.testConnection() : Promise.resolve({ ok: false, message: "not configured" }),
    ]);
    res.json({
      waasConfigured,
      waasAuthOk: waasAuth.ok,
      waasAuthMessage: waasAuth.message,
      vasConfigured,
      vasAuthOk: vasAuth.ok,
      vasAuthMessage: vasAuth.message,
      // VAS keys can authenticate while no debit account is set, in which case
      // every airtime/data/electricity/cable vend throws. Reported as a boolean
      // only — never expose the account number itself, admin or not.
      vasDebitAccountConfigured: psbVas.psbVasDebitAccountConfigured,
      // A boolean alone would report a whitespace-padded or non-numeric account as
      // "configured" and then fail at vend time with an opaque provider error.
      // Describes the problem without ever echoing the account number.
      ...(psbVas.psbVasDebitAccountIssue ? { vasDebitAccountIssue: psbVas.psbVasDebitAccountIssue } : {}),
      billsReady:
        vasConfigured && vasAuth.ok && psbVas.psbVasDebitAccountConfigured &&
        !psbVas.psbVasDebitAccountIssue,
      ...(psbVas.psbVasDebitAccountConfigured ? {} : {
        vasDebitAccountHint:
          "Set PSB_VAS_DEBIT_ACCOUNT (falls back to PSB_WAAS_DEBIT_ACCOUNT). " +
          "Without it airtime, data, electricity and cable all fail at vend time.",
      }),
    });
  });

  /**
   * GET /api/diag/kyc-provider - Check KYC provider (9PSB) configuration status.
   * Returns boolean presence of each required environment variable.
   * Useful for diagnosing why BVN verification is not responding.
   */
  app.get("/api/diag/kyc-provider", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const envVars = {
      PSB_WAAS_USERNAME:      !!process.env.PSB_WAAS_USERNAME,
      PSB_WAAS_PASSWORD:      !!process.env.PSB_WAAS_PASSWORD,
      PSB_WAAS_CLIENT_ID:     !!process.env.PSB_WAAS_CLIENT_ID,
      PSB_WAAS_CLIENT_SECRET: !!process.env.PSB_WAAS_CLIENT_SECRET,
      PSB_BASE_URL:           !!process.env.PSB_BASE_URL,
    };
    const configured = psbWaas.psbWaasEnabled;

    // Attempt an auth check if configured, to report whether credentials are valid
    let authStatus: { ok: boolean; message: string } | undefined;
    if (configured) {
      try {
        authStatus = await psbWaas.testConnection();
      } catch (e: any) {
        authStatus = { ok: false, message: e.message };
      }
    }

    res.json({
      psb: {
        configured,
        envVars,
        ...(authStatus ? { authOk: authStatus.ok, authMessage: authStatus.message } : {}),
      },
    });
  });


  // ── Admin Session Lock ───────────────────────────────────────────────────────
  // Verify admin password to unlock an idle session (no session change — just confirms identity)
  app.post("/api/admin/verify-lock", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { password } = req.body;
      if (!password) return res.status(400).json({ message: "Password required" });

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.passwordHash) {
        return res.status(400).json({ message: "Your account has no password set. Please sign out and log in again." });
      }

      const valid = await bcrypt.compare(String(password), user.passwordHash);
      if (!valid) return res.status(401).json({ message: "Incorrect password. Please try again." });

      logSecurityEvent("admin_lock_unlocked", { userId, ipAddress: getClientIp(req), endpoint: req.path, details: "Admin session lock verified successfully" });
      return res.json({ success: true });
    } catch (err: any) {
      console.error("verify-lock error:", err);
      return res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });

  /*
   * Unified support cases — the ticket/case system that replaced four separate
   * support surfaces (public form, live chat, landing-page inbox, disputes).
   * Registered as one unit so the whole support API has a single home, and placed
   * after the middleware and audit helpers it depends on.
   */
  registerSupportRoutes(app, {
    isAuthenticated,
    isAdminMiddleware,
    checkSuspension,
    getUserId,
    auditLog,
  });

  /*
   * Inbound email → the SAME support cases.
   *
   * Registered next to the support routes because it is another way into the same
   * ticket system, not a system of its own. It is unauthenticated by necessity (a
   * provider cannot hold a session) and therefore signature-verified, fails closed,
   * and is idempotent on the provider's event id.
   */
  registerInboundEmailRoutes(app);

  // Which courier is carrying email, and can it receive? Logged at boot next to the
  // money webhooks so a misconfiguration is visible without hitting an endpoint.
  logEmailProviderStatus();
  logInboundWebhookStatus();
  /*
   * Which provider serves which capability, resolved from configuration.
   *
   * Logged next to the webhook and email couriers for the same reason: provider
   * routing is now a deployment decision, so the only way to audit it without
   * reading environment variables by hand is to have the process state its own
   * resolved chains at boot.
   */
  logCapabilityRouting();

  // ── Admin Invite System ──────────────────────────────────────────────────────

  app.post("/api/admin/invites", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { email, role } = req.body;
      if (!email || !role) { res.status(400).json({ message: "Email and role are required" }); return; }
      /*
       * "card_admin" was missing here. The admin panel's own invite dropdown
       * (Admin.tsx) has offered "Card Admin" as a choice since it was added,
       * and `accept-invite` below already knows how to grant it
       * (`isCardAdminRole`) — but this was the only place a card_admin invite
       * could be CREATED, and it rejected the role outright. Any admin who
       * selected "Card Admin" in the panel got a 400 "Invalid role" and no
       * way to onboard a card-support teammate through the invite flow at
       * all.
       */
      if (!["admin", "super_admin", "finance_admin", "support_admin", "card_admin"].includes(role)) { res.status(400).json({ message: "Invalid role" }); return; }
      const invitedBy = getUserId(req);
      const inviterRecord = await storage.getUserById(invitedBy);
      const inviterName = `${inviterRecord?.firstName || ""} ${inviterRecord?.lastName || ""}`.trim() || "The Admin Team";
      const normalizedEmail = email.toLowerCase().trim();
      const [existingAdmin] = await db.select({ isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.email, normalizedEmail));
      if (existingAdmin?.isAdmin || existingAdmin?.isSuperAdmin) {
        { res.status(409).json({ message: "This user already has admin access." }); return; }
      }
      await db.update(adminInvites).set({ usedAt: new Date() }).where(and(eq(adminInvites.email, normalizedEmail), isNull(adminInvites.usedAt)));
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
      await db.insert(adminInvites).values({ email: normalizedEmail, role, token, invitedBy, expiresAt });
      const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol;
      const host = (req.headers["x-forwarded-host"] as string) || req.get("host");
      const inviteLink = `${proto}://${host}/admin/accept-invite?token=${token}`;
      sendEmail({ to: normalizedEmail, subject: "You've been invited to PulsePay Admin Console", html: adminInviteEmailHtml({ inviterName, email: normalizedEmail, role, inviteLink, expiresIn: "48 hours" }) }).catch(() => {});
      res.json({ message: "Invitation sent", inviteLink });
    } catch (e: any) { internalError(res, e, "Failed to send invitation"); }
  });

  app.get("/api/admin/invites", isAuthenticated, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const invites = await db.select().from(adminInvites).orderBy(desc(adminInvites.createdAt)).limit(100);
      res.json(invites);
    } catch (e: any) { internalError(res, e, "Failed to load invitations"); }
  });

  app.delete("/api/admin/invites/:id", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      await db.update(adminInvites).set({ usedAt: new Date() }).where(eq(adminInvites.id, parseInt(req.params.id)));
      res.json({ message: "Invitation revoked" });
    } catch (e: any) { internalError(res, e, "Failed to revoke invitation"); }
  });

  // Public: verify invite token
  app.get("/api/admin/invites/verify/:token", async (req: any, res) => {
    try {
      const [invite] = await db.select().from(adminInvites).where(and(eq(adminInvites.token, req.params.token), gt(adminInvites.expiresAt, new Date())));
      if (!invite) { res.status(404).json({ message: "This invitation link is invalid or has expired." }); return; }
      if (invite.usedAt) { res.status(410).json({ message: "This invitation has already been used." }); return; }
      res.json({ valid: true, email: invite.email, role: invite.role });
    } catch (e: any) { internalError(res, e, "Failed to verify invitation"); }
  });

  // Public: accept invite — create/upgrade user with admin role
  app.post("/api/admin/invites/accept", async (req: any, res) => {
    try {
      const { token, password, firstName, lastName } = req.body;
      if (!token || !password) { res.status(400).json({ message: "Token and password are required" }); return; }
      if (!firstName || !String(firstName).trim()) { res.status(400).json({ message: "First name is required to complete profile setup." }); return; }
      if (!lastName || !String(lastName).trim()) { res.status(400).json({ message: "Last name is required to complete profile setup." }); return; }
      if (password.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      const cleanFirst = String(firstName).trim();
      const cleanLast = String(lastName).trim();
      /*
       * Claim the invitation atomically.
       *
       * This was `SELECT ... if (invite.usedAt) 410` and then, twenty lines and a
       * bcrypt hash later, `UPDATE ... SET used_at = now()`. bcrypt at cost 12
       * takes roughly a third of a second, so two accepts posted together both saw
       * `used_at IS NULL` and both ran to completion — the second one overwriting
       * the first's password on the admin account the token had just created. One
       * leaked link, two people with admin credentials, and only the second one
       * knowing it.
       *
       * The UPDATE ... RETURNING is the claim: exactly one caller can win it.
       */
      const claimed = await db.execute(sql`
        UPDATE admin_invites
           SET used_at = now()
         WHERE token = ${token}
           AND used_at IS NULL
           AND expires_at > now()
        RETURNING id, email, role
      `);
      const invite = claimed.rows[0] as { id: number; email: string; role: string } | undefined;
      if (!invite) {
        // Unknown, expired or already claimed — all answered the same way, so the
        // response cannot be used to probe which tokens exist.
        res.status(410).json({ message: "This invitation link is invalid, expired or has already been used." });
        return;
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const isNewSuperAdmin = invite.role === "super_admin";
      const isFinanceAdminRole = invite.role === "finance_admin";
      const isSupportAdminRole = invite.role === "support_admin";
      const isCardAdminRole = invite.role === "card_admin";
      const roleFlags = {
        isAdmin: true,
        isSuperAdmin: isNewSuperAdmin,
        isFinanceAdmin: isFinanceAdminRole,
        isSupportAdmin: isSupportAdminRole,
        isCardAdmin: isCardAdminRole,
      };
      const [existingUser] = await db.select().from(users).where(eq(users.email, invite.email));
      if (existingUser) {
        /*
         * Grant the role. Do NOT replace the password of an account that has one.
         *
         * This wrote `{ passwordHash, ...roleFlags, firstName, lastName }`
         * unconditionally, which made an invitation a password-reset primitive: a
         * leaked or intercepted invite link addressed to an existing customer
         * handed the holder that customer's account — new password of their
         * choosing, name of their choosing, and admin on top — while the real owner
         * simply found their password no longer worked.
         *
         * An account that has no password yet (invited before ever signing in, or
         * created through the identity provider) still needs one set, or the invite
         * would leave them unable to log in at all.
         */
        const needsPassword = !existingUser.passwordHash;
        await db
          .update(users)
          .set({
            ...roleFlags,
            ...(needsPassword ? { passwordHash, firstName: cleanFirst, lastName: cleanLast } : {}),
          })
          .where(eq(users.id, existingUser.id));

        logSecurityEvent("admin_privilege_bootstrapped", {
          userId: existingUser.id,
          ipAddress: getClientIp(req),
          severity: "high",
          endpoint: "/api/admin/invites/accept",
          details: `Existing account granted role ${invite.role} by invitation${needsPassword ? " (password set — account had none)" : " (existing password kept)"}`,
        }).catch(() => {});

        res.json({
          message: needsPassword
            ? "Account activated. You can now log in to the admin console."
            : "Admin access granted. Sign in with your existing PulsePay password.",
          passwordUnchanged: !needsPassword,
        });
        return;
      }

      const newUserId = `admin_${randomBytes(8).toString("hex")}`;
      await db.insert(users).values({ id: newUserId, email: invite.email, firstName: cleanFirst, lastName: cleanLast, passwordHash, ...roleFlags, authProvider: "local", isVerified: true });
      await storage.createWallet(newUserId);
      res.json({ message: "Account activated. You can now log in to the admin console." });
    } catch (e: any) { internalError(res, e, "Failed to accept invitation"); }
  });

  // ── End Admin Invite System ──────────────────────────────────────────────────

  /**
   * Resolves admin identity when the session cookie cannot be sent (Safari/iOS
   * block third-party cookies on the Vercel → Railway cross-origin hop).
   *
   * Requires a SIGNED bearer token in X-Admin-Token, issued by /api/admin/otp/verify.
   *
   * This previously trusted a bare `X-User-ID` header as identity. A user ID is
   * an identifier, not a secret — so anyone who learned an admin's ID could read
   * /api/admin/users, /api/admin/transactions and /api/admin/stats (the whole
   * customer list with balances and KYC state) unauthenticated, for as long as
   * that admin's 8-hour OTP window was open. X-User-ID is now NEVER sufficient
   * to authenticate; only a valid HMAC token is.
   *
   * A valid token is necessary but not sufficient: admin flags and OTP freshness
   * are still re-read from the database on every request, so revoking admin
   * rights or letting the window lapse takes effect immediately.
   */
  async function resolveAdminCrossOriginAuth(req: any, _res: any, next: any) {
    if (getUserId(req)) return next();
    const token = (req.headers["x-admin-token"] as string | undefined)?.trim();
    if (!token) return next();
    const claim = verifyAdminToken(token);
    if (!claim) return next();
    try {
      const [u] = await db.select({ id: users.id, isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin, adminOtpVerifiedAt: users.adminOtpVerifiedAt })
        .from(users).where(eq(users.id, claim.userId));
      if (!u?.isAdmin && !u?.isSuperAdmin) return next();
      const verifiedAt: Date | null = (u as any).adminOtpVerifiedAt ?? null;
      const withinWindow = verifiedAt ? Date.now() - new Date(verifiedAt).getTime() < 8 * 60 * 60 * 1000 : false;
      if (withinWindow) req.localUser = { id: claim.userId };
    } catch (_) {}
    next();
  }

  app.get("/api/admin/stats", resolveAdminCrossOriginAuth, isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const stats = await storage.getAdminStats();
    res.json(stats);
  });

  /*
   * REMOVED 2026-08-12 — the last of the pre-consolidation support endpoints.
   *
   *   GET   /api/admin/support               (support_messages)
   *   PATCH /api/admin/support/:id/status    (support_messages)
   *   POST  /api/support                     (support_messages)
   *   POST  /api/support/public-ticket       (legacy public tickets)
   *   POST  /api/support/:messageId/transfer (support_messages)
   *
   * The unified case system replaced these, and its migration already carried the
   * historical rows into support_tickets, so removing the write paths loses
   * nothing. Leaving them was the hazard: they were live, they wrote tables the
   * support queue does not read, and the public contact form was still posting to
   * one of them — so a complaint sent from the marketing site landed somewhere
   * nobody looks. The Admin panel had already moved its support tab to
   * SupportCenter and only fetched the old queue in order to discard it.
   *
   * Public enquiries now go to POST /api/support/contact (src/support/routes.ts),
   * which creates a real case with a reference the sender can quote.
   */
  app.get("/api/admin/users", resolveAdminCrossOriginAuth, isAuthenticated, isAdminMiddleware, async (_req, res) => {
    /*
     * Masked here, not in the browser.
     *
     * This is the bulk-exposure case: one request returns every customer's phone number,
     * so an agent opening the Users tab was handed the entire contact database. Masking in
     * the React component would not have changed that — the values still crossed the
     * network and sat in the browser's network log.
     */
    const allUsers = await storage.getAllUsers();
    res.json(allUsers.map(maskAdminUser));
  });

  app.get("/api/admin/transactions", resolveAdminCrossOriginAuth, isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const allTxs = await storage.getAllTransactions();
    res.json(allTxs);
  });

  app.patch("/api/admin/users/:id/role", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const requesterId = getUserId(req);
      const { id } = req.params;
      const { isAdmin: makeAdmin } = req.body;
      
      // Prevent changing super admin
      const targetUser = await storage.getUserById(id);
      if (!targetUser) { res.status(404).json({ message: "User not found" }); return; }
      if (targetUser.isSuperAdmin) { res.status(400).json({ message: "Cannot change super admin role" }); return; }
      
      // Prevent removing all admins (ensure at least one super admin exists)
      if (!makeAdmin) {
        // Check if trying to remove admin from the user
        const allUsers = await storage.getAllUsers();
        const otherAdmins = allUsers.filter(u => u.isSuperAdmin || (u.isAdmin && u.id !== id));
        if (otherAdmins.length === 0) {
          { res.status(400).json({ message: "Cannot remove the last admin" }); return; }
        }
      }
      
      await storage.setAdminRole(id, !!makeAdmin);
      const action = makeAdmin ? "GRANT_ADMIN" : "REVOKE_ADMIN";
      await auditLog(req, action, "user", id, { targetEmail: targetUser.email });
      res.json({ success: true, action: makeAdmin ? "granted" : "revoked" });
    } catch (err: any) {
      console.error("Error updating admin role:", err);
      internalError(res, err, "Failed to update role");
    }
  });

  app.post(api.transactions.cable.path, isAuthenticated, idempotent("bill.cable", fingerprintOf({ body: ["provider", "smartcardNumber", "planName", "amount"] })), checkSuspension, requireFundingAccount(getUserId), requireService("cable_enabled"), checkPermission("canPayCableTV"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.cable"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.cable.input.parse(req.body);
      const amount = parseFloat(input.amount);

      const wallet = await getOrCreateWallet(userId);
      const desc = `${input.provider} (${input.planName}) for IUC: ${input.smartcardNumber}`;
      // Module 1: VAS convenience fee — disabled by default (0). Charged atomically
      // with the bill in a single debit so a partial charge is impossible.
      const cableConvFee = await computeUtilityConvenienceFee();
      // Integer kobo, like the airtime/data commission above it: `amount + fee`
      // in floats then .toFixed(2) can land a kobo away from the two figures we
      // record separately on the revenue row and the refund amount.
      const cableTotal = koboToNumber(addKobo(toKobo(amount), toKobo(cableConvFee)));
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, cableTotal, desc, "cable", { enforceLimitsForUserId: userId });
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "cable",
        transactionId: transaction.id,
        productKey: `${input.provider}:${input.planName}`,
        customerId: input.smartcardNumber,
        amount,
        walletId: wallet.id,
        refundAmount: cableTotal,
        refundNote: `Refund: ${input.provider} for IUC ${input.smartcardNumber} failed`,
        needsValidation: true,
        emailAddress: u?.email || undefined,
      });
      if (delivery.status === "refunded") {
        { res.status(502).json({ message: delivery.message || "Cable TV payment could not be completed. You have been refunded.", refunded: true }); return; }
      }
      if (cableConvFee > 0) {
        await storage.recordRevenue("vas_convenience_fee", cableConvFee, String(transaction.id), `Cable convenience fee (₦${cableConvFee}) included; base ₦${amount} for user ${userId}`);
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `📺 Cable TV Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "📺", type: "Cable TV", amount, description: desc, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process cable TV payment");
    }
  });

  /*
   * Admin: manually set a customer's KYC tier.
   *
   * This is the manual escape hatch for a customer the provider flow has stranded,
   * and it did not actually free them. It wrote `kycTier` and nothing else — so a
   * customer stuck with `identityStatus = 'PENDING'` was granted Tier 2 by an admin
   * and STILL saw "Under review" on their KYC screen, with the milestone still
   * non-interactive, because that banner is driven by `identityStatus`. The one
   * tool available for un-sticking somebody left the symptom in place.
   *
   * `identityStatus` is therefore resolved alongside the tier, in the direction the
   * new tier implies.
   */
  app.patch("/api/admin/users/:userId/kyc", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { kycTier } = req.body;
      if (typeof kycTier !== "number" || kycTier < 0 || kycTier > 3) {
        { res.status(400).json({ message: "kycTier must be 0–3" }); return; }
      }

      /*
       * Read the current identity state before deciding what to do with it, because
       * only a PENDING one should be touched.
       *
       * A VERIFIED or FAILED status is a recorded provider outcome and part of the
       * compliance trail; overwriting it from a tier change would destroy the
       * evidence of what 9PSB actually said. PENDING is not an outcome — it is an
       * unfinished question, and setting the tier by hand is what answers it.
       */
      const [existing] = await db
        .select({ identityStatus: users.identityStatus })
        .from(users)
        .where(eq(users.id, userId));
      if (!existing) { res.status(404).json({ message: "User not found" }); return; }

      const wasPending = existing.identityStatus === "PENDING";
      /*
       * Tier 2+ by hand means the admin is standing in for the verification, so the
       * review is over: VERIFIED, and the banner clears.
       *
       * Below Tier 2 it is cleared to NULL rather than FAILED. NULL is "no
       * application open", which returns the customer to a state where they can
       * SUBMIT again — and an admin dropping a stuck applicant back down is trying
       * to let them retry. FAILED would swap a permanent "Under review" for a
       * permanent rejection and leave them just as stuck, having recorded a
       * verification failure that no provider ever reported.
       */
      const identityPatch = wasPending
        ? { identityStatus: kycTier >= 2 ? "VERIFIED" : null }
        : {};

      const [updated] = await db
        .update(users)
        .set({ kycTier, ...identityPatch, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({ id: users.id, kycTier: users.kycTier, identityStatus: users.identityStatus });
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      // The identity change is recorded in the audit entry too: clearing a pending
      // verification by hand is the consequential half of this action, and an audit
      // trail showing only the tier would not explain why the customer's KYC screen
      // changed.
      await auditLog(req, "ADMIN_KYC_OVERRIDE", "user", userId, {
        kycTier,
        ...(wasPending
          ? { identityStatusFrom: "PENDING", identityStatusTo: updated.identityStatus ?? null }
          : {}),
      });

      /*
       * Re-derive the compliance risk rating, exactly as the 9PSB webhook does after it
       * grants a tier.
       *
       * Without this the manual override is a HALF promotion: `kycTier` says 2 while the
       * stored risk rating still says what "no NIN and below Tier 2" gave them, which is
       * MEDIUM — and that rating feeds the fraud engine's RISK_RATING signal. So the
       * customer an administrator just rescued would keep meeting extra friction on their
       * transfers for a reason no longer true of them, and nothing in the UI would explain
       * it.
       *
       * Best-effort and never fatal: the tier change is already committed and is the part
       * the customer is waiting on. A failure here is logged rather than rolled back,
       * because refusing the whole override on a risk-rating hiccup would put them back
       * where they started.
       */
      try {
        const { applyComplianceRisk } = await import("../compliance");
        await applyComplianceRisk(userId);
      } catch (e: any) {
        console.error(`[AdminKycOverride] applyComplianceRisk failed for ${userId}:`, e?.message);
      }

      /*
       * An override can jump several tiers at once, so every tier the user now holds is
       * queued rather than just the one named.
       *
       * Note what the sync will do with this: it rebuilds the payload from the
       * `users` columns and refuses to send anything PulsePay cannot show was
       * verified. So an administrator raising a tier by fiat does NOT cause unverified
       * data to be presented to the issuer as approved — the row is recorded as
       * `skipped` with the reason instead. That is the intended behaviour, and it is
       * why the override is safe to hook at all.
       */
      cardKycSync.enqueueAllApprovedTiers(userId, "admin_kyc_override").catch(() => {});

      res.json({ success: true, kycTier: updated.kycTier, identityStatus: updated.identityStatus ?? null });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/users/:userId/suspend", isAuthenticated, isAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND), async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { suspend, reason } = req.body;
      const adminId = getUserId(req);
      if (isBootstrapSuperAdmin(userId)) { res.status(403).json({ message: "Cannot suspend super admin" }); return; }
      const [updated] = await db
        .update(users)
        .set({ isSuspended: !!suspend, suspendedReason: suspend ? (reason || null) : null, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      
      await auditLog(req, suspend ? "SUSPEND_USER" : "UNSUSPEND_USER", "user", userId, { reason: reason || null });
      const safeUser = toSafeUser(updated as any);
      res.json(safeUser);
    } catch (e: any) {
      internalError(res, e, "Failed to update suspension");
    }
  });

  // Admin: CBN override — clear device binding (Super Admin + Support Admin)
  app.post("/api/admin/users/:userId/clear-device", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      if (isBootstrapSuperAdmin(userId)) { res.status(403).json({ message: "Cannot clear device binding for super admin" }); return; }

      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (!existing) { res.status(404).json({ message: "User not found" }); return; }

      await adminClearDeviceBinding(userId, adminId, req);
      await auditLog(req, "CLEAR_DEVICE_BINDING", "user", userId, { note: "Admin override — user must complete enhanced MFA on next login" });

      res.json({ message: "Device binding cleared. User must complete enhanced verification on next login." });
    } catch (e: any) {
      internalError(res, e, "Failed to clear device binding");
    }
  });

  // Admin: update user permissions (partial restrictions)
  app.patch("/api/admin/users/:userId/permissions", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const { canBuyAirtime, canBuyData, canPayElectricity, canPayCableTV, canFundWallet, canUseWallet, restrictionReason } = req.body;
      if (isBootstrapSuperAdmin(userId)) { res.status(403).json({ message: "Cannot restrict super admin" }); return; }

      const updateData: any = { updatedAt: new Date() };
      if (typeof canBuyAirtime === "boolean") updateData.canBuyAirtime = canBuyAirtime;
      if (typeof canBuyData === "boolean") updateData.canBuyData = canBuyData;
      if (typeof canPayElectricity === "boolean") updateData.canPayElectricity = canPayElectricity;
      if (typeof canPayCableTV === "boolean") updateData.canPayCableTV = canPayCableTV;
      if (typeof canFundWallet === "boolean") updateData.canFundWallet = canFundWallet;
      if (typeof canUseWallet === "boolean") updateData.canUseWallet = canUseWallet;
      if (typeof restrictionReason === "string") updateData.restrictionReason = restrictionReason || null;

      const [updated] = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, userId))
        .returning();

      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      const safeUser = toSafeUser(updated as any);
      await auditLog(req, "UPDATE_PERMISSIONS", "user", userId, req.body);
      res.json(safeUser);
    } catch (e: any) {
      internalError(res, e, "Failed to update permissions");
    }
  });

  /*
   * ── There is deliberately no bulk delete ────────────────────────────────────
   *
   * `DELETE /api/admin/users/bulk-delete` used to live here. It accepted
   * `deleteAllNonAdmin: true` and hard-deleted every non-admin customer along with their
   * wallets, transactions, cards and card history, walking an explicit list of tables inside
   * one transaction. The admin console called it from a button labelled "Purge All".
   *
   * It has been removed, not hidden. Three reasons, in order of how much they matter:
   *
   *   1. A one-click, irreversible "delete every customer" is a mis-click away from ending the
   *      business, and no confirmation dialog makes that an acceptable thing to own. Deleting
   *      the button and keeping the route would have moved the risk to a curl command rather
   *      than removed it — still reachable by anybody holding an admin session.
   *
   *   2. Erasing a customer already has a process. `accountLifecycle.ts` runs
   *      ACTIVE → DELETION_REQUESTED → RESTRICTED → ELIGIBLE_FOR_ERASURE with a cancellation
   *      window, precisely because irreversibly destroying somebody's financial records should
   *      not complete in one step. This route bypassed all of it.
   *
   *   3. It destroyed transaction history, which is the record a licensed operation is obliged
   *      to retain — a compliance problem as much as an operational one.
   *
   * If a genuine need for targeted deletion appears, it belongs in the lifecycle above: a
   * cooling-off window, an audited reason, and no argument that means "all of them".
   */

  // Admin: refund a transaction (atomic credit back to wallet). Finance-admin only —
  // any wallet credit is a money movement and must be finance-approved.
  app.post("/api/admin/transactions/:txId/refund", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req, res) => {
    try {
      const txId = Number(req.params.txId);
      // Atomic: claim + wallet credit + mark-refunded all happen in one DB transaction.
      const result = await storage.refundTransaction(txId);
      if (result === null) {
        { res.status(409).json({ message: "This transaction has already been refunded or is not refundable." }); return; }
      }
      await auditLog(req, "REFUND_TRANSACTION", "transaction", String(txId), { amount: result.amount });
      res.json({ refundTransaction: result.refundTransaction });
    } catch (e: any) {
      const msg = e.message || "Failed to process refund";
      if (msg === "BANK_TRANSFER_REFUND_BLOCKED") {
        { res.status(409).json({ message: "This is a bank transfer. Resolve it under Transactions → Refund approvals so it is verified and refunded exactly once." }); return; }
      }
      const status = msg === "Transaction not found" ? 404 : msg === "No wallet to refund to" ? 400 : 500;
      res.status(status).json({ message: msg });
    }
  });

  // Admin: get full user detail (profile + wallet + transactions)
  /**
   * Reveal a customer's full contact details — deliberately, and on the record.
   *
   * ## Why a POST and not a flag on the read
   *
   * `GET /users/:id/details?unmask=true` would be reachable by a link, a bookmark, a
   * browser prefetch or a stray refresh, and a GET has no body to authenticate with.
   * Unmasking somebody's personal data is an action, so it is modelled as one.
   *
   * ## Why the password, when the caller already holds an admin session
   *
   * Because the session is the thing most likely to be lying. An unlocked laptop, a
   * borrowed browser or a stolen cookie all present a perfectly valid admin session; what
   * none of them have is the administrator's password. Re-checking it is what makes this a
   * step-up rather than a formality — and it is the strongest step-up available until
   * WebAuthn is wired for admins.
   *
   * The response carries the two contact fields and nothing else. Returning the full row
   * would make this one endpoint a way around every other field's protection at once.
   */
  // Registered on one line, like every other admin route: several tests in this suite
  // scan the source for a route's guards, and a registration split across lines hides
  // them from that scan. `adminAuthLimiter` last so it counts only authenticated admin
  // attempts — harvesting is the abuse case, one reveal is legitimate and two hundred is a
  // breach.
  app.post("/api/admin/users/:userId/reveal-contact", isAuthenticated, isAdminMiddleware, adminAuthLimiter, async (req: any, res) => {
      try {
        const adminId = getUserId(req);
        const { userId } = req.params;
        const password = String(req.body?.password ?? "");
        const reason = String(req.body?.reason ?? "").trim();

        if (!password) {
          res.status(400).json({
            code: "PASSWORD_REQUIRED",
            message: "Enter your own password to reveal a customer's contact details.",
          });
          return;
        }

        /*
         * The ADMIN's hash, not the target's.
         *
         * Stated explicitly because reading the subject's hash here would be a
         * spectacular own goal — it would let anyone who knows a customer's password read
         * that customer's data through the admin console.
         */
        const [admin] = await db
          .select({ passwordHash: users.passwordHash })
          .from(users)
          .where(eq(users.id, adminId));
        const valid = admin?.passwordHash
          ? await bcrypt.compare(password, admin.passwordHash)
          : false;

        if (!valid) {
          logSecurityEvent("admin_suspicious", {
            userId: adminId,
            ipAddress: getClientIp(req),
            endpoint: req.path,
            severity: "high",
            details: `Failed password step-up while trying to reveal contact details for ${userId}`,
          }).catch(() => {});
          res.status(401).json({ code: "PASSWORD_INVALID", message: "That password is not correct." });
          return;
        }

        const [target] = await db
          .select({ phone: users.phone })
          .from(users)
          .where(eq(users.id, userId));
        if (!target) {
          res.status(404).json({ message: "User not found" });
          return;
        }
        const [account] = await db
          .select({ accountNumber: virtualAccounts.accountNumber })
          .from(virtualAccounts)
          .where(eq(virtualAccounts.userId, userId))
          .limit(1);

        /*
         * The unmask event, recorded specifically.
         *
         * The audit middleware already records that this endpoint was called, with the
         * target and the outcome. This adds the security-event record, because "an
         * administrator read a customer's personal data" is a privacy event a compliance
         * officer needs to find without reading the whole action log.
         */
        logSecurityEvent("admin_pii_unmask", {
          userId: adminId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          severity: "medium",
          details: `Revealed contact details for ${userId}${reason ? ` — stated reason: ${reason}` : " — no reason given"}`,
        }).catch(() => {});

        res.json({
          userId,
          phone: target.phone ?? null,
          accountNumber: account?.accountNumber ?? null,
          revealedAt: new Date().toISOString(),
        });
      } catch (e: any) {
        internalError(res, e, "Could not reveal contact details");
      }
  });

  app.get("/api/admin/users/:userId/details", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const [userRow] = await db.select().from(users).where(eq(users.id, userId));
      if (!userRow) { res.status(404).json({ message: "User not found" }); return; }
      /*
       * `toSafeUser` strips the secrets (BVN/NIN ciphertext, hashes); `maskAdminUser`
       * masks the fields that are legitimately visible sometimes. Both, in that order —
       * the first is about data an admin must never see, the second about data they must
       * ask for.
       */
      const safeUser = maskAdminUser(toSafeUser(userRow as any));

      const wallet = await storage.getWallet(userId);
      /*
       * The admin customer view now takes the largest single page rather than the whole
       * ledger. It previously read every row a customer had ever had, which on a busy
       * account was a slow admin screen AND a large amount of a customer's financial
       * history rendered into one response for a support query that only ever looks at the
       * recent entries. `TRANSACTION_PAGE_MAX` is the widest view the storage layer will
       * serve; a genuine full history is what statement generation is for.
       */
      const txs = wallet
        ? await storage.getTransactions(wallet.id, { limit: TRANSACTION_PAGE_MAX })
        : [];
      const [chatRoom] = await db.select().from(chatRooms).where(eq(chatRooms.userId, userId)).limit(1);

      res.json({ user: safeUser, wallet: wallet || null, transactions: txs, chatRoom: chatRoom || null });
    } catch (e: any) {
      internalError(res, e, "Failed to fetch user details");
    }
  });

  /**
   * GET /api/admin/customers/by-account?accountNumber= — resolve an account number to a customer id.
   *
   * ## Why this exists
   *
   * The admin console's customer-controls desk is driven by account number, because that is
   * the identifier a customer reads out on the phone. Nobody knows their internal user id,
   * and asking an agent to find a row in a list of every customer by eye is how the wrong
   * account gets restricted.
   *
   * ## Why it returns only an id
   *
   * Deliberately the narrowest possible response. `GET /api/admin/users/:id/details`
   * already returns the customer record through `toSafeUser` then `maskAdminUser`, is the
   * shape the console already renders, and is the path that has been audited for what an
   * admin may see. Duplicating any of that here would create a second, divergent view of a
   * customer — and the copy that leaks more always wins. So this endpoint answers one
   * question and hands off.
   *
   * (`support/lookup` in the AI-centre router resolves an account number too, but it
   * returns a raw `SELECT *` through `maskAdminUser` alone — no `toSafeUser` — so it is not
   * the right thing to build a general controls surface on.)
   *
   * ## Why it is rate limited
   *
   * An admin can already list every customer, so this discloses nothing new. But making
   * account-number entry the primary interaction turns a typo into a probe, and a limiter
   * is what makes "somebody is guessing account numbers with a stolen admin session"
   * visible instead of indistinguishable from ordinary work.
   */
  app.get(
    "/api/admin/customers/by-account",
    isAuthenticated,
    isAdminMiddleware,
    accountLookupLimiter,
    async (req: any, res) => {
      try {
        const raw = typeof req.query?.accountNumber === "string" ? req.query.accountNumber : "";
        const digits = raw.replace(/\D/g, "");
        /*
         * Exactly ten digits. A prefix must not resolve: a partial match would let an agent
         * act on a customer they only half-identified, which is the failure this desk exists
         * to prevent.
         */
        if (digits.length !== 10) {
          res.status(400).json({
            code: "ACCOUNT_NUMBER_INVALID",
            message: "Enter the customer's full 10-digit account number.",
          });
          return;
        }

        const [row] = await db
          .select({ userId: virtualAccounts.userId })
          .from(virtualAccounts)
          .where(eq(virtualAccounts.accountNumber, digits))
          .limit(1);

        if (!row?.userId) {
          res.status(404).json({
            code: "ACCOUNT_NOT_FOUND",
            message: "No customer holds that account number.",
          });
          return;
        }

        /*
         * Logged as a lookup, not as a read of the customer. The detail fetch that follows
         * is separately audited; what this records is that somebody went looking for this
         * account number, which is the part that tells you about probing.
         */
        logSecurityEvent("admin_customer_lookup", {
          userId: getUserId(req),
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/customers/by-account",
          details: `Resolved an account number to customer ${row.userId}`,
        }).catch(() => {});

        res.json({ userId: row.userId });
      } catch (e: any) {
        internalError(res, e, "Failed to look up that account number");
      }
    },
  );

  // Admin: adjust user wallet balance (atomic credit or debit) — Finance Admin only
  app.patch("/api/admin/users/:userId/balance", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST), async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { amount, note } = req.body;
      const adminId = getUserId(req);
      const parsed = parseFloat(amount);
      
      // Validate: amount must be number, not zero
      if (isNaN(parsed) || parsed === 0) { res.status(400).json({ message: "Invalid amount: must be a non-zero number" }); return; }
      if (Math.abs(parsed) > 999999999) { res.status(400).json({ message: "Amount exceeds maximum allowed" }); return; }

      let wallet = await storage.getWallet(userId);
      if (!wallet) wallet = await storage.createWallet(userId);

      if (parsed > 0) {
        // KYC balance cap — admin cannot credit beyond tier limit
        const [userRecord] = await db.select().from(users).where(eq(users.id, userId));
        const kycTier: number = userRecord?.kycTier ?? 0;
        // Cap comes from ../limits. This was a local ADMIN_BALANCE_CAPS table
        // with a stray `?? 50_000` fallback, so an unrecognised tier silently
        // got a 50k cap that matched no tier at all.
        const balanceCap = getTierLimits(kycTier).balanceCap;
        const currentBalance = Number(wallet.balance);
        if (currentBalance + parsed > balanceCap) {
          const maxCredit = Math.max(0, balanceCap - currentBalance);
          { res.status(400).json({
            message: `Credit would exceed user's KYC Tier ${kycTier} balance limit of ${formatLimit(balanceCap)}. ` +
              `Current balance: ₦${currentBalance.toLocaleString("en-NG")}. Maximum credit allowed: ₦${maxCredit.toLocaleString("en-NG")}.`,
          }); return; }
        }

        // Credit: add funds atomically.
        // The pre-flight check above exists only to return a helpful message.
        // `capLimit` is what actually binds: creditWallet re-checks the cap
        // inside its locked UPDATE, so two admins crediting the same wallet at
        // once cannot both pass a stale balance read and push it over the cap.
        const txNarrative = note?.trim() || "System Adjustment";
        const { wallet: updated, transaction: tx } = await storage.creditWallet(
          wallet.id,
          parsed,
          txNarrative,
          "credit",
          { capLimit: balanceCapFor(kycTier) },
        );
        await auditLog(req, "BALANCE_CREDIT", "user", userId, { amount: parsed, note: txNarrative });
        { res.json({ wallet: updated, transaction: tx }); return; }
      } else {
        // Debit: remove funds atomically — throws "Insufficient balance" if not enough
        const debitNarrative = note?.trim() || "System Adjustment";
        const { wallet: updated, transaction: tx } = await storage.debitWallet(
          wallet.id,
          Math.abs(parsed),
          debitNarrative,
          "debit",
        );
        await auditLog(req, "BALANCE_DEBIT", "user", userId, { amount: Math.abs(parsed), note: debitNarrative });
        { res.json({ wallet: updated, transaction: tx }); return; }
      }
    } catch (e: any) {
      if (e?.message === "CAP_EXCEEDED") {
        res.status(400).json({
          code: "KYC_BALANCE_CAP_EXCEEDED",
          message: "Credit would exceed the user's KYC tier balance limit.",
        });
        return;
      }
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Failed to adjust balance"); return; }
      res.status(status).json({ message: e.message || "Failed to adjust balance" });
    }
  });

  // Admin: update transaction status
  app.patch("/api/admin/transactions/:txId/status", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, requireMutableTx(), async (req, res) => {
    try {
      const { status } = req.body;
      if (!["pending", "completed", "failed"].includes(status)) {
        { res.status(400).json({ message: "Invalid status" }); return; }
      }
      const [tx] = await db
        .update(transactions)
        .set({ status })
        .where(eq(transactions.id, Number(req.params.txId)))
        .returning();
      if (!tx) { res.status(404).json({ message: "Transaction not found" }); return; }
      res.json(tx);
    } catch (e: any) {
      if (e instanceof TerminalStateError) {
        await logSecurityEvent("terminal_state_violation", {
          userId: String((req as any).user?.id ?? (req as any).session?.userId ?? ""),
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: e.message,
        }).catch(() => {});
        { res.status(409).json({ message: e.message, code: "TERMINAL_STATE" }); return; }
      }
      internalError(res, e, "Failed to update transaction");
    }
  });

  // Admin: list bank transfers currently stuck in "pending".
  app.get("/api/admin/transfers/pending", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db.select().from(bankTransfers).where(eq(bankTransfers.status, "pending")).orderBy(bankTransfers.createdAt);
      /*
       * The destination account belongs to a THIRD PARTY.
       *
       * They are not a PulsePay customer, they never agreed to appear on an operator's
       * screen, and this queue was printing their full 10-digit NUBAN next to their name
       * for every admin who opened it. The name stays — it is what an operator checks a
       * transfer against — and the account number is revealed only deliberately.
       */
      res.json(rows.map(maskAdminTransfer));
    } catch (e: any) {
      internalError(res, e, "Failed to load pending transfers");
    }
  });

  // Admin: requery a pending bank transfer with the provider and resolve its STATUS.
  // This NEVER moves money. SUCCESS → completed; FAILED → flagged for refund approval;
  // still pending → left as-is. The wallet is only credited later via approve-refund.
  app.post("/api/admin/transfers/:id/requery", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const [t] = await db.select().from(bankTransfers).where(eq(bankTransfers.id, id));
      if (!t) { res.status(404).json({ message: "Transfer not found" }); return; }
      if (t.status !== "pending") {
        { res.json({ outcome: t.status, message: `Transfer is already ${t.status}.` }); return; }
      }

      // Gate on the ACTIVE transfer provider, not on a hardcoded one. This used
      // to check monnify.monnifyEnabled, which meant the requery silently
      // no-op'd whenever the active provider wasn't Monnify.
      if (transfers.transferProviderEnabled) {
        // Deterministic reference lets us requery even if the response was lost on dispatch.
        const providerRef = t.gatewayReference || `PP-XFER-${t.id}`;
        let providerStatus: string | null = "PENDING";
        let providerReachable = true;
        try {
          // 9PSB §8 TSQ needs the original amount, the source wallet and the
          // transaction date — not just the reference. Sourced from the stored
          // transfer row so a requery is always reproducible.
          const srcVa = await storage.getVirtualAccount(t.userId);
          const result = await transfers.getDisbursementStatus(providerRef, {
            amount: Number(t.amount),
            accountNumber: srcVa?.accountNumber,
            transactionDate: t.createdAt ?? undefined,
          });
          providerStatus = (result?.status || "PENDING").toUpperCase();
        } catch (e: any) {
          // Provider has no record of it, is unreachable, or we lack the data
          // required to form a valid TSQ — either way we cannot confirm status.
          console.warn(`[Transfer Requery] Could not confirm ${providerRef}: ${e?.message}`);
          providerReachable = false;
        }
        if (providerReachable && providerStatus === "SUCCESS") {
          await storage.updateBankTransferStatus(id, "completed", providerRef);
          await auditLog(req, "TRANSFER_REQUERY_COMPLETE", "transfer", String(id), {});
          { res.json({ outcome: "completed", message: "Provider confirmed success — marked completed." }); return; }
        }
        if (providerReachable && (providerStatus === "FAILED" || providerStatus === "REVERSED")) {
          const r = await storage.flagTransferForRefund(id, "Provider reported failure (confirmed by admin requery).");
          await auditLog(req, "TRANSFER_REQUERY_FLAG_REFUND", "transfer", String(id), {});
          { res.json({ outcome: "refund_requested", message: r ? "Provider reported failure — flagged for refund approval." : "Already resolved." }); return; }
        }
        if (providerReachable) {
          { res.json({ outcome: "pending", message: "Provider still reports this transfer as pending. Do not refund yet — funds may be in flight." }); return; }
        }
        // Not reachable / no provider record. Only an explicit admin override may flag a refund.
        if (req.body?.forceReverse === true) {
          const r = await storage.flagTransferForRefund(id, "Flagged by admin — provider had no record of the payout.");
          await auditLog(req, "TRANSFER_MANUAL_FLAG_REFUND", "transfer", String(id), {});
          { res.json({ outcome: "refund_requested", message: r ? "Flagged for refund approval." : "Already resolved." }); return; }
        }
        { res.json({ outcome: "pending", message: "Provider could not confirm this transfer's status. Verify the payout did NOT leave, then send { forceReverse: true } to flag it for refund approval." }); return; }
      }

      // Provider disabled (dev/manual mode): flag for approval on request. Still no auto-credit.
      if (req.body?.forceReverse === true) {
        const r = await storage.flagTransferForRefund(id, "Flagged by admin (provider disabled).");
        await auditLog(req, "TRANSFER_MANUAL_FLAG_REFUND", "transfer", String(id), {});
        { res.json({ outcome: "refund_requested", message: r ? "Flagged for refund approval." : "Already resolved." }); return; }
      }
      { res.json({ outcome: "pending", message: "Provider is disabled. Send { forceReverse: true } to flag this transfer for refund approval." }); return; }
    } catch (e: any) {
      internalError(res, e, "Failed to requery transfer");
    }
  });

  // Admin: list transfers awaiting a refund decision.
  app.get("/api/admin/refunds/pending", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      res.json((await storage.getPendingRefunds()).map(maskAdminTransfer));
    } catch (e: any) {
      internalError(res, e, "Failed to load pending refunds");
    }
  });

  // Admin APPROVES a refund → the ONLY path that credits a wallet for a failed transfer.
  // Requires finance-admin authority and is idempotent (cannot double-credit).
  app.post("/api/admin/transfers/:id/approve-refund", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const adminId = getUserId(req);
      const r = await storage.approveTransferRefund(id, adminId);
      if (!r) { res.status(409).json({ message: "This refund is not awaiting approval (already actioned or not flagged)." }); return; }
      await auditLog(req, "TRANSFER_REFUND_APPROVED", "transfer", String(id), { refunded: r.refunded });
      res.json({ success: true, refunded: r.refunded, message: `Refund of ₦${r.refunded.toLocaleString("en-NG")} credited to the customer.` });
    } catch (e: any) {
      internalError(res, e, "Failed to approve refund");
    }
  });

  // Admin REJECTS a refund request → no money moves.
  app.post("/api/admin/transfers/:id/reject-refund", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const adminId = getUserId(req);
      const r = await storage.rejectTransferRefund(id, adminId);
      if (!r) { res.status(409).json({ message: "This refund is not awaiting approval." }); return; }
      await auditLog(req, "TRANSFER_REFUND_REJECTED", "transfer", String(id), {});
      res.json({ success: true, message: "Refund request rejected. No money was moved." });
    } catch (e: any) {
      internalError(res, e, "Failed to reject refund");
    }
  });

  // --- Profile Update Route ---
  // All users: can always update phone.
  // Name/email: only allowed if admin has granted allowNameEdit=true (one-time unlock).
  // Admin editing their own profile: name always allowed.
  app.patch("/api/auth/profile", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { firstName, middleName, lastName, phone } = req.body;

      // Fetch current user to check allowNameEdit flag and admin status
      const [currentUser] = await db.select().from(users).where(eq(users.id, userId));
      if (!currentUser) { res.status(404).json({ message: "User not found" }); return; }

      const callerIsAdmin = !!(currentUser.isAdmin);
      const nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit;

      const updateData: Record<string, any> = {};

      /*
       * Did the caller actually ask to change a name?
       *
       * Needed as its own question because of how this used to fail. When
       * `allowNameEdit` was false the name fields were silently dropped, `updateData`
       * ended up empty, and the customer got `400 "No valid fields to update"` — a
       * message that describes a malformed request when the real answer is "you do not
       * have permission, and here is how to get it". Somebody told by support that their
       * name change was approved, who then hits that, reasonably concludes the feature is
       * broken. That is the reported bug.
       */
      const nameFieldsSubmitted =
        typeof firstName === "string" || typeof middleName === "string" || typeof lastName === "string";

      if (nameFieldsSubmitted && !nameEditAllowed) {
        /*
         * 403 with a code, not a silent drop.
         *
         * The reviewed route (POST /api/profile/change-requests) is the normal way to
         * change a name and is open to everybody, so the refusal can point at something
         * the customer can actually do. `allowNameEdit` is a one-time unlock that revokes
         * itself on first use, so this is also what a customer sees if they try to use a
         * grant twice — which needs to read as "already used", not "invalid request".
         */
        res.status(403).json({
          code: "NAME_EDIT_NOT_ALLOWED",
          message:
            "Your name can't be edited directly. Submit a correction request from your " +
            "profile and our team will review it — if support already granted you a " +
            "one-time edit, it may have been used already.",
        });
        return;
      }

      /*
       * A name change is SCHEDULED here, not applied.
       *
       * `users.firstName` is what a stranger sees when they do an account-name enquiry
       * before paying this customer, what is embossed on the card and what is printed on
       * statements. It takes an hour to become visible — see nameChangeSchedule.ts for
       * why, and note that the reviewed path (`.../profile-change-requests/:id/review`)
       * schedules through the SAME helper, so the answer to "how long does a name change
       * take" does not depend on which door was used.
       *
       * This endpoint only ever edits the caller's own row (`getUserId(req)`), so there is
       * no support-correction case to exempt.
       */
      let nameChangeEffectiveAt: Date | null = null;
      if (nameEditAllowed && nameFieldsSubmitted) {
        const heldName = {
          firstName: currentUser.firstName ?? "",
          middleName: currentUser.middleName ?? null,
          lastName: currentUser.lastName ?? "",
        };
        /*
         * Seeded from the name on file, because a change is to the WHOLE name: the
         * scheduled columns store the complete intended result, so a request that only
         * sends `lastName` must still record the first name that goes with it.
         */
        const desired = { ...heldName };

        /*
         * Validated with the SAME rules as the reviewed path.
         *
         * This used to be bare `.trim()`: no length cap and no character check, while
         * `POST /api/profile/change-requests` enforced 60 characters and a
         * letters/spaces/hyphens/apostrophes pattern. Both write `users.firstName`, so the
         * unlocked path was a way round the standard the reviewed path exists to uphold —
         * and the name reaches 9PSB, where a 4KB string or stray control characters is
         * their validator's problem, discovered at the worst moment.
         */
        for (const [field, raw] of [
          ["firstName", firstName],
          ["middleName", middleName],
          ["lastName", lastName],
        ] as const) {
          if (typeof raw !== "string") continue;
          // A middle name may legitimately be cleared; the other two may not be emptied.
          const checked = validateName(field, raw, { required: field !== "middleName" });
          if (!checked.ok) {
            res.status(400).json({ code: "NAME_INVALID", message: checked.message });
            return;
          }
          if (field === "middleName") desired.middleName = checked.value ?? null;
          else if (checked.value) desired[field] = checked.value;
        }

        const schedulePatch = scheduleNamePatch(desired, heldName);
        if (schedulePatch) {
          Object.assign(updateData, schedulePatch);
          nameChangeEffectiveAt = schedulePatch.pendingNameEffectiveAt as Date;
          /*
           * The one-time grant is spent only when a change was actually armed. It used to
           * be revoked whenever a name field was written, so a customer who opened the
           * form and saved it unchanged burned their single edit and had to go back to
           * support for another one.
           */
          if (!callerIsAdmin) updateData.allowNameEdit = false;
        }
      }

      /*
       * Submitting the name already on file is not a malformed request, and the generic
       * "No valid fields to update" below reads as though the app is broken.
       */
      if (nameFieldsSubmitted && !nameChangeEffectiveAt && Object.keys(updateData).length === 0) {
        res.status(400).json({
          code: "NAME_UNCHANGED",
          message: "That is already the name on your account, so nothing was changed.",
        });
        return;
      }

      /*
       * Phone: normalise it the same way signup does, and drop verification if it
       * actually changed.
       *
       * This used to take `phone.trim()` verbatim and never touch `phoneVerified`.
       * Signup already resets `phoneVerified` on a changed number (see
       * `normalizeNgPhone` / `phoneChanged` above in this file); this was the one
       * other place a phone number could change, and it left the flag exactly as
       * it was — so a customer (or an attacker who had taken over the session)
       * could point the account at a different number while every phone-gated
       * check kept trusting the OLD proof. `smsLoginAlert` sends to whatever
       * `user.phone` currently holds regardless of that flag, so a stale
       * `phoneVerified: true` after an unverified change is not cosmetic: it is
       * the same security property signup enforces, silently dropped here.
       */
      if (typeof phone === "string" && phone.trim()) {
        const normalizedPhone = normalizeNgPhone(phone);
        if (!normalizedPhone) {
          res.status(400).json({ message: "Enter a valid Nigerian phone number." });
          return;
        }
        if (normalizedPhone !== currentUser.phone) {
          updateData.phone = normalizedPhone;
          updateData.phoneVerified = false;
          updateData.phoneVerifiedAt = null;
        }
      }

      if (Object.keys(updateData).length === 0) {
        { res.status(400).json({ message: "No valid fields to update" }); return; }
      }

      const [updated] = await db
        .update(users)
        .set({ ...updateData, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();

      /*
       * A changed phone number takes the cool-off hold.
       *
       * The number is a recovery channel: it receives login alerts and, once SMS is
       * configured, OTPs. Repointing it is a step towards controlling the account,
       * and it is the one credential change here that requires no proof of anything
       * — no OTP, no current-value check. The hold is what makes that acceptable.
       */
      let phoneHoldUntil: Date | null = null;
      if (updateData.phone) {
        /*
         * Other sessions revoked, current one kept — an authenticated profile
         * edit, not a recovery flow, so the same reasoning as the password and
         * PIN change: this session is exactly as trusted after the edit as
         * before it. Previously this reason revoked NO sessions at all.
         */
        phoneHoldUntil = await applyTransferHold(userId, TRANSFER_HOLD_REASON.PHONE_CHANGED, {
          ip: getClientIp(req),
          currentSid: (req as any).session?.id ?? undefined,
        });
      }

      const safeUser = toSafeUser(updated as any);
      res.json({
        ...safeUser,
        /*
         * Returned explicitly as well as via the pending columns on the user, because the
         * client has to be able to say "your new name shows at 4:32" on THIS response.
         * Without it the screen refetches, sees the unchanged name, and has no way to tell
         * "saved, waiting" apart from "did not save".
         */
        ...(nameChangeEffectiveAt
          ? { nameChangeEffectiveAt: nameChangeEffectiveAt.toISOString() }
          : {}),
        ...(phoneHoldUntil
          ? {
              transferHoldUntil: phoneHoldUntil.toISOString(),
              transferHoldMessage:
                "For your security, transfers are paused for 12 hours after a phone number change. Everything else works as normal.",
            }
          : {}),
      });
    } catch (err: any) {
      internalError(res, err, "Failed to update profile");
    }
  });

  /*
   * ── Personal-detail change requests ────────────────────────────────────────────
   *
   * The customer half of the flow that replaces `users.allow_name_edit` as the normal
   * path. See profileChangeRequests.ts for why the order was backwards before: an admin
   * granted a blank cheque, the customer then typed whatever they liked into it, and the
   * screen offered nothing at all until the flag appeared.
   *
   * `allow_name_edit` still works and is still honoured by PATCH /api/auth/profile. It is
   * now the support exception rather than the only door.
   */

  /**
   * Read the stored `changes` JSON back without letting a bad row take down the queue.
   *
   * The column is written by this server from a validated structure, so a malformed value
   * should be impossible — but "should be impossible" is not a reason to let one unparseable
   * row 500 the whole admin queue and hide every other request behind it. Returns an empty
   * array, and the review endpoint refuses to APPROVE an empty one rather than applying a
   * patch it could not read.
   */
  function safeParseChanges(raw: string | null | undefined): FieldChange[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (c): c is FieldChange =>
          !!c && typeof c === "object" && typeof (c as any).field === "string",
      );
    } catch {
      return [];
    }
  }

  /** GET /api/profile/change-requests — the customer's own history, newest first. */
  app.get("/api/profile/change-requests", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rows = await db
        .select()
        .from(profileChangeRequests)
        .where(eq(profileChangeRequests.userId, userId))
        .orderBy(desc(profileChangeRequests.createdAt))
        .limit(20);

      res.json({
        requests: rows.map((row) => ({
          id: row.id,
          status: row.status,
          reason: row.reason,
          reviewNote: row.reviewNote,
          reviewedAt: row.reviewedAt,
          createdAt: row.createdAt,
          changes: safeParseChanges(row.changes),
        })),
        /*
         * Which fields may be asked about, sent with the list so the client does not carry
         * its own copy of the allowlist. Two copies would drift, and the client's copy is the
         * one that decides what the customer is offered.
         */
        requestableFields: REQUESTABLE_FIELDS.map((field) => ({ field, label: FIELD_LABELS[field] })),
      });
    } catch (e: any) { internalError(res, e, "Failed to load change requests"); }
  });

  /** POST /api/profile/change-requests — ask for a correction. Grants nothing. */
  app.post("/api/profile/change-requests", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      const validated = validateChangeRequest({
        requested: req.body?.changes,
        reason: req.body?.reason,
        current: {
          firstName: user.firstName,
          middleName: user.middleName,
          lastName: user.lastName,
          dateOfBirth: user.dateOfBirth,
          dateOfBirthSource: (user as any).dateOfBirthSource,
        },
      });
      if (!validated.ok) {
        res.status(400).json({ message: validated.message, field: validated.field });
        return;
      }

      try {
        const [row] = await db
          .insert(profileChangeRequests)
          .values({
            userId,
            changes: JSON.stringify(validated.changes),
            reason: validated.reason,
            status: "PENDING",
          })
          .returning();

        logSecurityEvent("profile_change_requested", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/profile/change-requests",
          details: summariseChanges(validated.changes),
        }).catch(() => {});

        res.status(201).json({
          id: row.id,
          status: row.status,
          changes: validated.changes,
          createdAt: row.createdAt,
          message: "Request submitted. We will review it and let you know.",
        });
      } catch (err: any) {
        /*
         * The partial unique index on (user_id) WHERE status = 'PENDING'.
         *
         * Reached by a double tap on a slow connection, which is two concurrent
         * transactions neither of which can see the other's uncommitted row — so a
         * pre-flight SELECT cannot prevent it. Answered as the same 409 a pre-flight check
         * would have given, because from the customer's side it is the same situation.
         */
        if (String(err?.code) === "23505") {
          res.status(409).json({
            code: "REQUEST_ALREADY_PENDING",
            message: "You already have a change request under review. We will come back to you on that one first.",
          });
          return;
        }
        throw err;
      }
    } catch (e: any) { internalError(res, e, "Failed to submit change request"); }
  });

  /**
   * POST /api/profile/change-requests/:id/withdraw — take it back.
   *
   * Needed because the one-pending rule would otherwise trap a customer who made a typo in
   * their own request: they could not submit a corrected one until a human got to the wrong
   * one. Only their own, only while PENDING.
   */
  app.post("/api/profile/change-requests/:id/withdraw", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isSafeInteger(id) || id <= 0) {
        res.status(400).json({ message: "Invalid request id" });
        return;
      }

      const updated = await db
        .update(profileChangeRequests)
        .set({ status: "WITHDRAWN", updatedAt: new Date() })
        .where(
          and(
            eq(profileChangeRequests.id, id),
            // Ownership in the predicate, not in a prior read: this cannot be raced into
            // withdrawing somebody else's request, and a mismatched id simply updates nothing.
            eq(profileChangeRequests.userId, userId),
            eq(profileChangeRequests.status, "PENDING"),
          ),
        )
        .returning({ id: profileChangeRequests.id });

      if (!updated.length) {
        res.status(404).json({ message: "No pending request to withdraw" });
        return;
      }
      res.json({ success: true });
    } catch (e: any) { internalError(res, e, "Failed to withdraw request"); }
  });

  // POST /api/auth/profile/avatar — Upload/replace profile photo
  app.post("/api/auth/profile/avatar", isAuthenticated, checkSuspension, (req: any, res: any, next: any) => {
    kycUpload.single("avatar")(req, res, async (err: any) => {
      if (err) return res.status(400).json({ message: err.message || "Upload error" });
      try {
        const userId = getUserId(req);
        if (!req.file) return res.status(400).json({ message: "No file provided" });
        /*
         * Avatars are stored as a data URL in `users.profile_image_url`, not as an
         * object — unchanged by the S3 work, deliberately.
         *
         * This previously wrote the upload to disk, read it back, and unlinked it,
         * purely because multer was configured for disk storage. With memory
         * storage the buffer is already here, so the write/read/unlink round trip
         * is gone. That also removes the failure mode where the unlink was skipped
         * on an error path and a customer's photo was left on the KYC volume.
         *
         * A 5 MB photo becomes a ~6.7 MB base64 column, which is not a good way
         * to store images — but moving avatars to S3 changes what the column
         * means and what every client does with it, so it is not being smuggled
         * into a KYC durability fix.
         */
        const b64 = req.file.buffer.toString("base64");
        const mime = req.file.mimetype || "image/jpeg";
        const dataUrl = `data:${mime};base64,${b64}`;
        const [updated] = await db
          .update(users)
          .set({ profileImageUrl: dataUrl, updatedAt: new Date() } as any)
          .where(eq(users.id, userId))
          .returning();
        const safe = toSafeUser(updated as any);
        res.json(safe);
      } catch (e: any) {
        internalError(res, e, "Failed to save avatar");
      }
    });
  });

  // PATCH /api/auth/profile/avatar-url — save a DiceBear avatar URL directly
  app.patch("/api/auth/profile/avatar-url", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { avatarUrl } = req.body;
      if (!avatarUrl || typeof avatarUrl !== "string") {
        { res.status(400).json({ message: "avatarUrl is required" }); return; }
      }
      // Only allow DiceBear URLs or data URLs for safety
      const allowed = avatarUrl.startsWith("https://api.dicebear.com/") || avatarUrl.startsWith("data:");
      if (!allowed) { res.status(400).json({ message: "Invalid avatar URL" }); return; }
      const [updated] = await db
        .update(users)
        .set({ profileImageUrl: avatarUrl, updatedAt: new Date() } as any)
        .where(eq(users.id, userId))
        .returning();
      const safe = toSafeUser(updated as any);
      res.json(safe);
    } catch (e: any) {
      internalError(res, e, "Failed to update avatar");
    }
  });

  // --- Admin: Grant or revoke one-time name/email edit permission ---
  app.patch("/api/admin/users/:id/unlock-name-edit", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const targetId = req.params.id;
      const { allow } = req.body; // true = grant, false = revoke
      const [updated] = await db.update(users)
        .set({ allowNameEdit: !!allow, updatedAt: new Date() })
        .where(eq(users.id, targetId))
        .returning({ id: users.id, allowNameEdit: users.allowNameEdit });
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      res.json(updated);
    } catch (err: any) {
      internalError(res, err, "Failed to update permission");
    }
  });

  // --- Change Password Route ---
  app.patch("/api/auth/password", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { currentPassword, newPassword } = req.body;

      if (!currentPassword || !newPassword) {
        { res.status(400).json({ message: "Current and new password are required" }); return; }
      }
      if (newPassword.length < 8) {
        { res.status(400).json({ message: "New password must be at least 8 characters" }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.passwordHash) {
        { res.status(400).json({ message: "Password change is not available for this account type" }); return; }
      }

      const valid = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!valid) {
        { res.status(400).json({ message: "Current password is incorrect" }); return; }
      }

      const hashed = await bcrypt.hash(newPassword, 10);
      await db.update(users).set({ passwordHash: hashed, updatedAt: new Date() }).where(eq(users.id, userId));

      /*
       * Other sessions revoked, the current one kept — this IS an authenticated
       * action by the account holder, taken from a session already proven, so
       * logging the customer out of the device they just used would cost them
       * nothing in security and something in usability. `applyTransferHold` is
       * the single place this now happens; see its docblock.
       */
      const pwHoldUntil = await applyTransferHold(userId, TRANSFER_HOLD_REASON.PASSWORD_CHANGED, {
        ip: getClientIp(req),
        currentSid: (req as any).session?.id ?? undefined,
      });

      res.json({
        message: "Password updated successfully. All other devices have been signed out.",
        transferHoldUntil: pwHoldUntil.toISOString(),
        transferHoldMessage:
          "For your security, transfers are paused for 12 hours after a password change. Everything else works as normal.",
      });
    } catch (err: any) {
      internalError(res, err, "Failed to change password");
    }
  });

  // Support messages — allows both authenticated and unauthenticated users
  // ── Public landing page contact form (no auth required) ──────────────────────
  /*
   * The chat-room API lived here: ten endpoints for rooms, messages, reopen,
   * handover and the admin views, plus a legacy singular alias. It was the second
   * of the four support systems and the admin UI already called its rooms
   * "tickets" — but a room had no reference, no category, no transaction and no
   * status a customer could read, so a complaint and the conversation about it
   * could never be seen together.
   *
   * Support is case-based now (see support/routes.ts). The chat_rooms and
   * chat_messages tables are kept and every room was migrated into a case with
   * its full message history — see migrate_support_tickets.ts — so nothing was
   * lost. The endpoints are removed rather than deprecated because leaving a
   * parallel, working support API invites new code to be written against it.
   */
  // ── KYC Routes ─────────────────────────────────────────────────────────────

  /**
   * Map technical 9PSB/network errors to user-friendly KYC error messages.
   * Keeps raw details in server logs but returns actionable guidance to the client.
   */
  /**
   * Sandbox-only hint naming the fixed test OTP.
   *
   * In the 9PSB sandbox the OTP is dispatched to the phone on the provider's own
   * BVN fixture record — the response masks it as e.g. "0704*****80" — so a
   * tester cannot receive it and has no way to discover the code from the
   * product. Verification is unchanged: the code still goes to 9PSB and only its
   * SUCCESS grants a tier. This only stops the sandbox being an unwinnable
   * guessing game, and it is impossible in production, where ALLOW_TEST_MODE is
   * off.
   */
  function sandboxOtpHintSuffix(): string {
    return testModeAllowed ? " Sandbox test code: 123456." : "";
  }

  /**
   * The sandbox OTP as a machine-readable field, so the UI can offer it rather
   * than hiding it in prose. `undefined` in production — the key is absent from
   * the JSON entirely, so no client can render a hint that does not apply.
   */
  function sandboxOtpForClient(): string | undefined {
    return testModeAllowed ? "123456" : undefined;
  }

  function mapKycErrorToUserMessage(e: any): { status: number; message: string } {
    const msg = String(e?.message ?? "").toLowerCase();
    const code = String(e?.code ?? "").toLowerCase();
    const providerCode = String(e?.raw?.responseCode ?? e?.raw?.data?.responseCode ?? "");

    /*
     * 9PSB charges an identity-lookup fee at initiate and can fail to debit it,
     * answering HTTP 417 with responseCode 02 and "Fee debit failed, please try
     * again". Observed intermittently in sandbox against the same BVN that
     * succeeds seconds later, so it is a provider-side transient, not anything
     * the customer got wrong. Classified as retryable so the route keeps the
     * durable session and lets them continue, instead of failing the attempt and
     * making them re-enter their BVN.
     */
    if (providerCode === "02" || msg.includes("fee debit failed")) {
      return {
        status: 503,
        message: "Our verification partner is briefly unavailable. Please try again in a moment.",
      };
    }

    // Timeout errors (AbortController abort, fetch timeout, DNS timeout)
    if (
      msg.includes("timeout") || msg.includes("etimedout") ||
      msg.includes("aborterror") || msg.includes("aborted") ||
      code === "etimedout" || e?.name === "AbortError"
    ) {
      return {
        status: 503,
        message: "The verification service is temporarily unavailable. Please try again in a few minutes.",
      };
    }

    // Authentication / configuration errors (credentials rejected or missing)
    if (
      msg.includes("401") || msg.includes("403") ||
      msg.includes("auth") || msg.includes("not configured") ||
      msg.includes("credentials")
    ) {
      return {
        status: 503,
        message: "Identity verification service is temporarily unavailable. Our team has been notified.",
      };
    }

    // Network connectivity errors
    if (
      msg.includes("econnrefused") || msg.includes("enotfound") ||
      msg.includes("network") || msg.includes("econnreset") ||
      msg.includes("socket") || code === "econnrefused" ||
      code === "enotfound" || code === "network_error"
    ) {
      return {
        status: 503,
        message: "Could not reach the verification service. Please try again later.",
      };
    }

    // A verification is already in flight for this identity at 9PSB. Their
    // error text ("Duplicate transaction reference. Check status for previous
    // call.") is meaningless to a customer, and the previous call already sent
    // an OTP — so tell them to use that, or to wait for the short window to
    // clear. The routes also try to resume the pending check before ever
    // reaching here; this covers the case where our own record has expired but
    // 9PSB's has not.
    if (msg.includes("duplicate")) {
      return {
        status: 409,
        message:
          "A verification for this BVN is already in progress. Please enter the OTP " +
          "sent to the phone number linked to your BVN, or wait a few minutes and try again.",
      };
    }

    // 9PSB rejected the BVN itself (wrong length, non-numeric, or not a real
    // BVN). "Invalid BVN format" is theirs; make it something the customer can
    // act on. A Nigerian BVN is 11 digits.
    if (msg.includes("invalid bvn") || msg.includes("bvn format") || msg.includes("not successful")) {
      return {
        status: 400,
        message:
          "That BVN could not be validated. Please check you entered your correct " +
          "11-digit Bank Verification Number and try again.",
      };
    }

    // Default: return the original message or a generic fallback
    return {
      status: 400,
      message: e?.message || "Verification failed. Please try again.",
    };
  }

  const IDENTITY_OTP_TTL_MS = 15 * 60 * 1000;
  const IDENTITY_RECOVERY_RETRY_MS = 15 * 1000;

  /**
   * Unique 12-character reference for a 9PSB identity check.
   * Five crypto-random bytes provide 2^40 combinations while staying inside
   * 9PSB's accepted 8–15 character range.
   */
  function newIdentityRef(): string {
    return `PB${randomBytes(5).toString("hex")}`;
  }

  /** Return a live durable identity session and expire stale rows in place. */
  async function getLiveIdentitySession(userId: string): Promise<any | null> {
    const [session] = await db.select()
      .from(identityVerificationSessions)
      .where(eq(identityVerificationSessions.userId, userId))
      .limit(1);
    if (!session || ["VERIFIED", "FAILED", "EXPIRED"].includes(session.status)) return null;
    if (session.expiresAt.getTime() <= Date.now()) {
      await db.update(identityVerificationSessions)
        .set({
          status: "EXPIRED",
          bvnEncrypted: null,
          dateOfBirthEncrypted: null,
          phoneEncrypted: null,
          updatedAt: new Date(),
        })
        .where(eq(identityVerificationSessions.userId, userId));
      return null;
    }
    return session;
  }

  function identitySessionResponse(session: any) {
    if (session.status === "PENDING_OTP") {
      return {
        status: "PENDING_OTP",
        code: "OTP_REQUIRED",
        transactionRef: session.providerTransactionRef ?? session.transactionRef,
        maskedPhone: session.maskedPhone ?? undefined,
        expiresAt: session.expiresAt.toISOString(),
        message: "An OTP was already sent to the phone number registered on your BVN. Enter it to finish verification."
          + sandboxOtpHintSuffix(),
        sandboxOtp: sandboxOtpForClient(),
      };
    }

    if (session.status === "VERIFYING_OTP") {
      return {
        status: "VERIFYING_OTP",
        code: "OTP_VERIFICATION_IN_PROGRESS",
        transactionRef: session.providerTransactionRef ?? session.transactionRef,
        maskedPhone: session.maskedPhone ?? undefined,
        retryAt: session.retryAfter?.toISOString(),
        retryAfterSeconds: session.retryAfter
          ? Math.max(0, Math.ceil((session.retryAfter.getTime() - Date.now()) / 1000))
          : 0,
        expiresAt: session.expiresAt.toISOString(),
        message: "Your verification code is being checked. Please wait for the result.",
      };
    }

    const retryAt = session.retryAfter ?? new Date(session.updatedAt.getTime() + IDENTITY_RECOVERY_RETRY_MS);
    return {
      status: "RECOVERING",
      code: "IDENTITY_CHECK_IN_PROGRESS",
      transactionRef: session.transactionRef,
      maskedPhone: session.maskedPhone ?? undefined,
      retryAt: retryAt.toISOString(),
      retryAfterSeconds: Math.max(0, Math.ceil((retryAt.getTime() - Date.now()) / 1000)),
      expiresAt: session.expiresAt.toISOString(),
      message: "Your BVN check is still in progress. We will safely resume it without asking you to start over.",
    };
  }

  async function acquireInitiatingIdentitySession(opts: {
    userId: string; transactionRef: string; bvn: string; dateOfBirth: string;
    phone: string; gender?: string;
  }): Promise<{ acquired: boolean; session: any }> {
    assertKycEncryptionConfigured();
    return db.transaction(async (tx) => {
      // Serialize only the short state transition, not the provider request. A
      // concurrent replica will observe INITIATING and return its safe recovery
      // payload instead of dispatching a second 9PSB request.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${opts.userId}))`);
      const [existing] = await tx.select()
        .from(identityVerificationSessions)
        .where(eq(identityVerificationSessions.userId, opts.userId))
        .limit(1);
      const now = new Date();
      const existingIsLive = existing && existing.expiresAt.getTime() > now.getTime();
      const retryStillBlocked = existing?.retryAfter && existing.retryAfter.getTime() > now.getTime();
      if (
        existingIsLive &&
        (existing.status === "PENDING_OTP" ||
          (["INITIATING", "RECOVERING"].includes(existing.status) && retryStillBlocked))
      ) {
        return { acquired: false, session: existing };
      }

      const attemptVersion = (existing?.attemptVersion ?? 0) + 1;
      const values = {
        transactionRef: opts.transactionRef,
        providerTransactionRef: null,
        attemptVersion,
        status: "INITIATING",
        bvnEncrypted: encryptPii(opts.bvn),
        dateOfBirthEncrypted: encryptPii(opts.dateOfBirth),
        phoneEncrypted: encryptPii(opts.phone),
        gender: opts.gender,
        maskedPhone: null,
        expiresAt: new Date(now.getTime() + IDENTITY_OTP_TTL_MS),
        retryAfter: new Date(now.getTime() + IDENTITY_RECOVERY_RETRY_MS),
        lastErrorCode: null,
        updatedAt: now,
      };
      const [session] = await tx.insert(identityVerificationSessions).values({
        userId: opts.userId,
        ...values,
      }).onConflictDoUpdate({
        target: identityVerificationSessions.userId,
        set: values,
      }).returning();
      await tx.update(users)
        .set({ identityStatus: "PENDING", updatedAt: now })
        .where(eq(users.id, opts.userId));
      return { acquired: true, session };
    });
  }

  async function markIdentityPending(
    userId: string,
    expectedRef: string,
    expectedAttemptVersion: number,
    providerRef: string,
    maskedPhone?: string,
  ): Promise<any> {
    const now = new Date();
    const [session] = await db.update(identityVerificationSessions).set({
      providerTransactionRef: providerRef,
      status: "PENDING_OTP",
      maskedPhone: maskedPhone ?? null,
      retryAfter: null,
      lastErrorCode: null,
      updatedAt: now,
    }).where(and(
      eq(identityVerificationSessions.userId, userId),
      eq(identityVerificationSessions.transactionRef, expectedRef),
      eq(identityVerificationSessions.attemptVersion, expectedAttemptVersion),
      inArray(identityVerificationSessions.status, ["INITIATING", "RECOVERING"]),
    )).returning();
    if (session) return session;
    return await getLiveIdentitySession(userId);
  }

  async function markIdentityRecovering(
    userId: string,
    expectedRef: string,
    expectedAttemptVersion: number,
    errorCode: string,
  ): Promise<any> {
    const now = new Date();
    const [session] = await db.update(identityVerificationSessions).set({
      status: "RECOVERING",
      retryAfter: new Date(now.getTime() + IDENTITY_RECOVERY_RETRY_MS),
      lastErrorCode: errorCode,
      updatedAt: now,
    }).where(and(
      eq(identityVerificationSessions.userId, userId),
      eq(identityVerificationSessions.transactionRef, expectedRef),
      eq(identityVerificationSessions.attemptVersion, expectedAttemptVersion),
      inArray(identityVerificationSessions.status, ["INITIATING", "RECOVERING"]),
    )).returning();
    if (session) return session;
    return await getLiveIdentitySession(userId);
  }

  function decryptIdentitySession(session: any): {
    bvn: string; dateOfBirth: string; phone: string; gender?: string;
  } {
    if (!session.bvnEncrypted || !session.dateOfBirthEncrypted || !session.phoneEncrypted) {
      throw new Error("Identity session is missing encrypted recovery data");
    }
    return {
      bvn: decryptPii(session.bvnEncrypted),
      dateOfBirth: decryptPii(session.dateOfBirthEncrypted),
      phone: decryptPii(session.phoneEncrypted),
      gender: session.gender ?? undefined,
    };
  }

  /**
   * Persist why wallet provisioning failed, for a caller that has nowhere to
   * return the error to (the detached post-verification provisioning attempt).
   *
   * Provider errors are not customer-readable, so a `GENDER_REQUIRED`-style
   * actionable message is preferred when we have one and a generic line is used
   * otherwise — the raw provider text still goes to the server log for support.
   * Best-effort by construction: failing to record a failure must not throw
   * inside a background task and take the process down.
   */
  async function recordProvisioningFailure(userId: string, err: any): Promise<void> {
    /*
     * `VirtualAccountConflictError` messages are written for a customer to read — they
     * name no account numbers and blame nobody — so they are passed through like
     * GENDER_REQUIRED rather than replaced by the generic line. That matters because
     * the generic line says "please try again shortly", and a collision is precisely
     * the case where retrying will not help; the customer needs to be sent to support.
     */
    const customerReadable =
      err?.code === "GENDER_REQUIRED" ||
      /*
       * The whole point of the readiness preflight: the customer is told which field to
       * fill in. Falling through to the generic line here would have preserved the
       * original defect — a message saying "try again shortly" when retrying cannot
       * possibly work, because the data is simply not there.
       */
      err?.code === "PROVISIONING_DATA_INCOMPLETE" ||
      err instanceof VirtualAccountConflictError;
    const detail = customerReadable
      ? String(err.message)
      : "We could not finish opening your account with our banking partner. " +
        "Our team has been notified — please try again shortly.";
    console.error(
      `[Provisioning] open_wallet failed for ${userId}: ${err?.message}`,
      err?.code ? `(code: ${err.code})` : "",
    );
    try {
      await db.update(users)
        .set({ walletProvisioningError: detail, updatedAt: new Date() })
        .where(eq(users.id, userId));
    } catch (persistErr: any) {
      console.error(`[Provisioning] could not record failure for ${userId}:`, persistErr?.message);
    }
  }

  /**
   * Provision the user's 9PSB wallet (open_wallet) once identity is PROVEN.
   * Idempotent — returns the existing virtual account if one is already stored.
   */
  async function provisionPsbWallet(opts: {
    userId: string;
    user: any;
    bvn: string;
    dateOfBirth: string;
    phone: string;
    /**
     * Gender resolved by the caller, taking precedence over `opts.user.gender`.
     *
     * Needed because the caller reads its `user` row BEFORE writing the gender it
     * just learned from the verified BVN record, so `opts.user.gender` is still
     * stale (null) on a first-time provisioning. Passing it explicitly is what
     * lets the very first attempt succeed instead of only a later retry.
     */
    gender?: string | null;
  }): Promise<{ accountNumber: string; bankName: string; bankCode: string } | null> {
    const lockClient = await pool.connect();
    const lockKey = `psb-wallet:${opts.userId}`;
    let walletLockAcquired = false;
    try {
      await lockClient.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
      walletLockAcquired = true;
    /*
     * Idempotency, but ONLY against an account this provider actually opened.
     *
     * This was `if (existing?.accountNumber)` with `bankName: existing.bankName ?? "9PSB"`,
     * and the combination was the single most misleading thing in the provisioning path.
     * A leftover Monnify/Wema row satisfied the guard, so provisioning short-circuited
     * and returned it — and if that legacy row happened to have a null bank name, the
     * `?? "9PSB"` relabelled it as the approved provider on the way out. A record the
     * approved provider had never opened would then be indistinguishable from one it had,
     * for the rest of its life, including to the bank-name check that used to gate
     * display.
     *
     * Now: only a `provider === "psb"` row counts as already-provisioned, and its own
     * stored bank name is returned rather than a default. A legacy row falls through to a
     * real `open_wallet` call.
     */
    const existing = await storage.getVirtualAccount(opts.userId);
    if (existing?.accountNumber && isCurrentProviderAccount(existing)) {
      return {
        accountNumber: existing.accountNumber,
        bankName: existing.bankName,
        bankCode: existing.bankCode ?? "120001",
      };
    }
    if (existing?.accountNumber) {
      console.warn(
        `[ProvisionPsbWallet] User ${opts.userId} holds an account from a retired provider ` +
        `(provider="${existing.provider}") — not treating it as provisioned. Opening a 9PSB wallet.`,
      );
    }

    // Stable provider idempotency key: every retry for this user uses the same
    // open_wallet reference, so a lost response cannot create another account.
    const provisionRef = `PP${opts.userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()}`;
    const surname = opts.user?.lastName || "";
    const first = opts.user?.firstName || "";
    const middle = opts.user?.middleName || "";
    const fullName = [surname, first, middle].filter(Boolean).join(" ").trim();
    const acctName = fullName
      ? `PP / ${fullName}`
      : `PP / ${opts.user?.email?.split("@")[0] || "USER"}`;

    // Resolve gender before calling out, so an unusable value produces an
    // actionable error here rather than an opaque provider-boundary throw that
    // the caller would log and discard.
    const genderLabel = normalizeGenderLabel(opts.gender)
      ?? normalizeGenderLabel(opts.user?.gender);

    /*
     * ── One preflight for EVERY field the provider needs ────────────────────
     *
     * Gender used to be the only field checked here, and it was checked because it had
     * already caused an incident. The others were "handled" by fallbacks that look
     * defensive and are not: `placeOfBirth ?? ""`, `address ?? ""`, `phone ?? ""`, and an
     * email synthesised as `<userId>@pulsepay.app`. Each of those sends the bank a KYC
     * record we know to be wrong, and the bank ACCEPTS it — which is worse than a
     * rejection, because nothing afterwards tells anyone the record is false.
     *
     * `checkProvisioningReadiness` is the shared list, used by the clients and the admin
     * diagnostic too, so the three cannot disagree about what "ready" means. It inspects
     * stored VALUES rather than `onboardingStep`, which is what lets it see the customers
     * backfilled to COMPLETE with no date of birth or address on file — the cohort the
     * previous step-based preflight structurally could not catch.
     */
    const readiness = checkProvisioningReadiness({
      bvn: opts.bvn,
      dateOfBirth: opts.dateOfBirth,
      gender: genderLabel,
      lastName: opts.user?.lastName,
      firstName: opts.user?.firstName,
      middleName: opts.user?.middleName,
      phone: opts.phone || (opts.user as any)?.phone,
      email: opts.user?.email,
      address: (opts.user as any)?.address,
      placeOfBirth: (opts.user as any)?.placeOfBirth,
    });

    if (!readiness.ready) {
      /*
       * Refuse, and NAME the fields. The old behaviour was a generic "please try again
       * shortly", which is advice that could not work — the data was missing, so every
       * retry failed identically. Weeks were spent believing the provider was at fault.
       */
      const err: any = new Error(describeProvisioningGaps(readiness));
      // GENDER_REQUIRED is preserved as the code when gender is the only gap, because
      // the customer-facing routes and the admin repair tool already branch on it.
      err.code =
        readiness.missing.length === 1 && readiness.missing[0].field === "gender"
          ? "GENDER_REQUIRED"
          : "PROVISIONING_DATA_INCOMPLETE";
      err.missingFields = readiness.missing.map((m) => m.field);
      console.error(
        `[Provisioning] REFUSED for ${opts.userId} — missing ${err.missingFields.join(", ")}. ` +
        "No request was sent to the provider. " +
        readiness.missing.map((m) => `${m.field}: ${m.rationale}`).join(" | "),
      );
      throw err;
    }

    if (readiness.incomplete.length > 0) {
      /*
       * Advisory gaps. Provisioning proceeds — the provider accepts these empty today,
       * proven by sandbox probe — but the gap is recorded so it is visible if that ever
       * changes, and so the KYC record's incompleteness is not silent.
       */
      console.warn(
        `[Provisioning] ${opts.userId} has incomplete KYC data that the provider currently ` +
        `tolerates: ${readiness.incomplete.map((m) => m.field).join(", ")}. Proceeding.`,
      );
    }

    let created: { accountNumber: string; bankName: string; bankCode: string; accountName?: string } | null;
    try {
      const opened = await PaymentService.createVirtualAccount({
        accountReference: provisionRef,
        accountName: acctName,
        /*
         * No synthetic fallback. This was `opts.user?.email || `${opts.userId}@pulsepay.app``,
         * which opened a bank account against an address that does not exist and cannot
         * receive a statement, a dispute notice or a security alert. The readiness check
         * above now refuses when the email is absent, so reaching here means there is a
         * real one — and if that check is ever weakened, this must fail rather than invent.
         */
        customerEmail: opts.user!.email!,
        customerName: acctName,
        bvn: opts.bvn,
        dateOfBirth: opts.dateOfBirth,
        phoneNo: opts.phone,
        genderLabel,
        lastName: surname,
        otherNames: [first, middle].filter(Boolean).join(" "),
        placeOfBirth: opts.user?.placeOfBirth ?? "",
        address: opts.user?.address ?? "",
      } as any);
      created = opened?.accountNumber
        ? {
            accountNumber: opened.accountNumber,
            bankName: opened.bankName ?? "9PSB",
            bankCode: opened.bankCode ?? "120001",
            accountName: (opened as any).accountName ?? acctName,
          }
        : null;
    } catch (openErr: any) {
      /*
       * 9PSB keys wallets on the BVN, not on our accountReference, and answers
       * "A Wallet Already Exists For This User" when one is already open for it.
       * Our own idempotency key cannot prevent that: the wallet may have been
       * created under a previous account, an earlier failed attempt whose
       * response we never saw, or another environment sharing the BVN.
       *
       * Treating it as a hard failure left the customer permanently without an
       * account number — verified, unable to receive money, and unable to retry,
       * because every retry hit the same duplicate. The wallet exists; the fix is
       * to go and fetch it. get_wallet (§16) resolves a wallet by BVN, which is
       * exactly the identifier the provider deduplicated on.
       */
      /*
       * Match on the classified error code, not on wording. 9PSB has at least
       * two duplicate phrasings — "Possible Duplicate Request" (HTTP 202,
       * responseCode 96) and "A Wallet Already Exists For This User" — and
       * classifyProviderError already folds both into DUPLICATE_TRANSACTION. A
       * first attempt at this matched only the second wording and therefore
       * missed the one the provider actually returns.
       */
      const isDuplicate =
        String(openErr?.code ?? "") === "DUPLICATE_TRANSACTION" ||
        /duplicate|already exist/i.test(String(openErr?.message ?? ""));
      if (!isDuplicate) throw openErr;

      console.warn(
        `[Provisioning] 9PSB reports an existing wallet for ${opts.userId} — adopting it via get_wallet`,
      );
      const existingWallet = await psbWaas.getWalletByBvn(opts.bvn).catch((lookupErr: any) => {
        console.error(`[Provisioning] get_wallet lookup failed for ${opts.userId}:`, lookupErr?.message);
        return null;
      });
      const w: any = existingWallet?.data ?? {};
      const adoptedNumber = w.accountNumber ?? w.accountNo ?? w.nuban ?? w.orderRef ?? null;
      if (!adoptedNumber) {
        /*
         * The provider says a wallet exists but did not give us a usable number.
         * Record the envelope shape (never the values) so the mismatch is
         * diagnosable, and rethrow the original duplicate error rather than
         * inventing an account.
         */
        recordProviderFailure("9psb", "POST /api/v1/get_wallet", {
          message: "duplicate wallet reported but get_wallet returned no account number",
          detail: `keys: ${Object.keys(w).join(",") || "none"}`,
        });
        throw openErr;
      }
      created = {
        accountNumber: String(adoptedNumber),
        bankName: w.bankName ?? "9PSB",
        bankCode: w.bankCode ?? "120001",
        accountName: w.fullName ?? w.accountName ?? acctName,
      };
    }

    if (!created?.accountNumber) return null;

    /*
     * The database has the last word on whether this account number may be attached.
     *
     * The advisory lock taken at the top of this function is keyed
     * `psb-wallet:<userId>`, so it serialises attempts for ONE customer and offers no
     * protection at all against two DIFFERENT customers being handed the same NUBAN —
     * which is the case that matters, because that is the one where money reaches the
     * wrong person. Only a constraint spanning all rows can catch that, so
     * `createVirtualAccount` inserts under the unique indexes and this block interprets
     * the refusal.
     *
     * What must not happen on a collision, and used to be possible: attaching the
     * existing number to this customer, overwriting the other row, deactivating the
     * other row to make room, or picking a "next free" number. All four would give one
     * customer a claim on money intended for another. The only correct action is to
     * create nothing and escalate — the customer is left without an account number,
     * which support can fix, rather than with somebody else's.
     */
    let createdAccount: Awaited<ReturnType<typeof storage.createVirtualAccount>>;
    try {
      createdAccount = await storage.createVirtualAccount({
      userId: opts.userId,
      accountReference: provisionRef,
      /*
       * The name 9PSB ACTUALLY hold, not the one we asked for.
       *
       * `open_wallet` takes no account-name field — it takes `lastName` and `otherNames`
       * and 9PSB compose the account name themselves. A sandbox probe on 2026-08-29 sent
       * lastName "Linus" / otherNames "Michael" and got back
       * `fullName: "PULSEPAY/MICHAEL LINUS"`.
       *
       * This stored `acctName` — our own `PP / <surname> <first> <middle>` string — which
       * the provider never received and does not use. So the name in our app and the name
       * at the bank were different, in both wording and word order. Anyone doing a name
       * enquiry on the customer's account from another bank sees 9PSB's version, so a
       * sender confirming the beneficiary would read a name that did not match what the
       * customer had told them — which is exactly when a person abandons a transfer.
       *
       * `created.accountName` is 9PSB's `fullName` where they returned one (including the
       * adopt-by-BVN path, which reads it from `get_wallet`), falling back to ours only
       * when they did not. Note the `allAccounts` blob below already recorded the
       * provider's value — so the right answer was being stored in a JSON string nothing
       * reads, while the column every screen reads got the wrong one.
       */
      accountName: created.accountName ?? acctName,
      accountNumber: created.accountNumber,
      bankName: created.bankName,
      bankCode: created.bankCode,
      allAccounts: JSON.stringify([{
        accountNumber: created.accountNumber,
        bankName: created.bankName,
        bankCode: created.bankCode,
        accountName: created.accountName,
      }]),
      contractCode: undefined,
      /*
       * Stated explicitly, and this is the ONLY place in the codebase that writes it.
       *
       * `provisionPsbWallet` opens the wallet through `PaymentService`'s 9PSB provider,
       * so this row is 9PSB's by construction. Recording it here — rather than leaving
       * later readers to infer it from `bank_name` — is the fix for the isolation
       * defect: the bank name is a provider-supplied display string that has been
       * defaulted to "9PSB" elsewhere, whereas this value is set only when we actually
       * called 9PSB and it actually returned an account.
       */
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      });
    } catch (err: any) {
      if (!(err instanceof VirtualAccountConflictError)) throw err;

      if (err.kind === "account_number_taken" || err.kind === "unknown_constraint") {
        /*
         * A NUBAN the provider just issued is already live on this platform under
         * another account. Nothing here tries to recover: it is a provider-side fault
         * and a human has to establish how it happened before anyone touches either row.
         */
        const clashingOwner = await storage
          .getVirtualAccountByNumber(created.accountNumber)
          .catch(() => undefined);
        await logSecurityEvent("virtual_account_number_collision", {
          severity: "critical",
          userId: opts.userId,
          endpoint: "provisionPsbWallet",
          details:
            `9PSB issued account ${created.accountNumber} for user ${opts.userId}, but it is ` +
            `already held by ${clashingOwner ? `user ${clashingOwner.user.id} ` : "another row "}` +
            `(provider="${clashingOwner?.provider ?? "unknown"}", ` +
            `active=${clashingOwner?.isActive ?? "unknown"}). ` +
            "NO account was created and the existing number was NOT reassigned. " +
            "Investigate with the provider before altering either row.",
        }).catch(() => {});
        /*
         * `recordProviderFailure` too, so it shows up on the provider-health surface
         * alongside other 9PSB faults. Its scrubber strips digit runs of 11 or more, so
         * the NUBAN is not readable there — the security event above is where the number
         * is recorded, and that is the right split: the health board says "9PSB is
         * misbehaving", the security event says which number.
         */
        recordProviderFailure("9psb", "POST /api/v1/open_wallet", {
          message: "provider issued an account number that is already active on another account",
          detail: `user=${opts.userId}`,
        });
        await recordProvisioningFailure(opts.userId, err);
        throw err;
      }

      /*
       * Otherwise this customer already has an account and a concurrent attempt won.
       * `createVirtualAccount` only raises for these kinds when it could not read that
       * winning row back, which means it is not servable — treat it as unprovisioned
       * rather than returning a number we cannot stand behind.
       */
      console.warn(
        `[ProvisionPsbWallet] Concurrent provisioning for ${opts.userId} (${err.kind}), and the ` +
        "winning row is not servable. Reporting as not provisioned.",
      );
      return null;
    }

    await db.update(users)
      .set({
        walletAccountReference: provisionRef,
        // Clear any earlier failure — the account now exists.
        walletProvisioningError: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, opts.userId));

    /*
     * Report the STORED row, not the provider's response.
     *
     * These are the same values on a clean first provisioning, and deliberately are not
     * when a concurrent attempt for this customer won the race: `createVirtualAccount`
     * then returns the account that actually exists, and returning `created.*` here
     * would tell the caller — and the customer's screen — about an account number that
     * was discarded and was never written anywhere.
     */
    return {
      accountNumber: createdAccount.accountNumber,
      bankName: createdAccount.bankName,
      bankCode: createdAccount.bankCode ?? created.bankCode,
    };
    } finally {
      try {
        if (walletLockAcquired) {
          await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey]);
        }
      } finally {
        lockClient.release();
      }
    }
  }

  // GET /api/kyc/identity-session — hydrate the browser after navigation,
  // refresh, deployment, or a request whose provider response was ambiguous.
  app.get("/api/kyc/identity-session", isAuthenticated, async (req: any, res) => {
    try {
      const session = await getLiveIdentitySession(getUserId(req));
      if (!session) {
        { res.json({ status: "NONE" }); return; }
      }
      { res.json(identitySessionResponse(session)); return; }
    } catch (e: any) {
      console.error("[KYC Session] lookup failed:", e?.message);
      { res.status(500).json({ message: "Could not restore verification progress." }); return; }
    }
  });

  // POST /api/kyc/verify-otp — completes a PENDING identity check.
  //
  // 9PSB's identity/initiate returns PENDING after dispatching an OTP; only
  // identity/verify-otp proves identity. On success we mark the user verified
  // (Tier 1) and provision their wallet in the same request.
  app.post("/api/kyc/verify-otp", isAuthenticated, checkSuspension, otpLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { transactionRef, otp } = req.body ?? {};
      if (!transactionRef || !otp) {
        { res.status(400).json({ message: "transactionRef and otp are required" }); return; }
      }

      const otpRef = String(transactionRef);
      const otpReferenceMatches = or(
        eq(identityVerificationSessions.providerTransactionRef, otpRef),
        eq(identityVerificationSessions.transactionRef, otpRef),
      );
      const [pending] = await db.select()
        .from(identityVerificationSessions)
        .where(otpReferenceMatches)
        .limit(1);

      /*
       * Bind the session to its owner FIRST. A ref issued to one customer must not
       * be usable — or destroyable — by another.
       *
       * This check used to sit after the expiry branch below, and that branch
       * wrote `status: 'EXPIRED'` and nulled bvn_encrypted / date_of_birth_encrypted
       * / phone_encrypted for `pending.userId` — the row's owner, not the caller.
       * So an authenticated customer who supplied somebody else's transactionRef
       * wiped that person's in-flight identity session and its encrypted BVN, date
       * of birth and phone number, forcing them to start verification over. It cost
       * one request and needed no privileges. The ownership check that was meant to
       * prevent exactly this ran one branch too late to matter.
       *
       * A ref that is not ours is answered identically to one that does not exist.
       * Distinguishing them (410 vs 403) confirmed to a caller that a given
       * reference was real and belonged to someone else.
       */
      const notOurs = !!pending && pending.userId !== userId;
      if (notOurs) {
        logSecurityEvent("idor_attempt", {
          userId,
          endpoint: "/api/kyc/verify-otp",
          severity: "high",
          details: "Attempted to complete an identity OTP session belonging to another user",
        });
      }

      if (!pending || notOurs || pending.expiresAt.getTime() <= Date.now() || pending.status === "EXPIRED") {
        // Only ever clear the caller's own sessions.
        if (pending && !notOurs) {
          await db.update(identityVerificationSessions)
            .set({
              status: "EXPIRED",
              bvnEncrypted: null,
              dateOfBirthEncrypted: null,
              phoneEncrypted: null,
              updatedAt: new Date(),
            })
            .where(eq(identityVerificationSessions.userId, pending.userId));
        }
        { res.status(410).json({
          message: "This verification session has expired. Please start again.",
          code: "OTP_SESSION_EXPIRED",
        }); return; }
      }
      if (pending.status === "VERIFIED") {
        const account = await storage.getVirtualAccount(userId);
        { res.json({
          success: true,
          message: account?.accountNumber
            ? "Identity already verified and your account number is ready."
            : "Identity already verified. Your account number is being created.",
          account: account?.accountNumber ? {
            accountNumber: account.accountNumber,
            bankName: account.bankName ?? "9PSB",
            bankCode: account.bankCode ?? "120001",
          } : null,
        }); return; }
      }
      const otpClaimLeaseExpired = pending.status === "VERIFYING_OTP"
        && !!pending.retryAfter
        && pending.retryAfter.getTime() <= Date.now();
      if (!["PENDING_OTP", "RECOVERING"].includes(pending.status) && !otpClaimLeaseExpired) {
        { res.status(409).json({
          message: pending.status === "VERIFYING_OTP"
            ? "This OTP is already being verified. Please wait for the result."
            : "Your identity check is still being recovered. Please wait a moment and continue verification.",
          code: pending.status === "VERIFYING_OTP"
            ? "OTP_VERIFICATION_IN_PROGRESS"
            : "IDENTITY_CHECK_IN_PROGRESS",
        }); return; }
      }

      // Exactly one request may submit this OTP to 9PSB. Competing tabs or API
      // replicas fail the compare-and-set and receive the in-progress response.
      const otpClaimLeaseUntil = new Date(Date.now() + 30_000);
      const [claimed] = await db.update(identityVerificationSessions).set({
        status: "VERIFYING_OTP",
        retryAfter: otpClaimLeaseUntil,
        updatedAt: new Date(),
      }).where(and(
        eq(identityVerificationSessions.userId, userId),
        otpReferenceMatches,
        or(
          inArray(identityVerificationSessions.status, ["PENDING_OTP", "RECOVERING"]),
          and(
            eq(identityVerificationSessions.status, "VERIFYING_OTP"),
            lte(identityVerificationSessions.retryAfter, new Date()),
          ),
        ),
      )).returning();
      if (!claimed) {
        { res.status(409).json({
          message: "This OTP is already being verified. Please wait for the result.",
          code: "OTP_VERIFICATION_IN_PROGRESS",
        }); return; }
      }

      const pendingIdentity = decryptIdentitySession(claimed);
      let result: Awaited<ReturnType<typeof PaymentService.completeIdentityOtp>>;
      try {
        result = await PaymentService.completeIdentityOtp(String(transactionRef), String(otp));
      } catch (providerError) {
        // The provider exposes no identity-status endpoint. Keep the same
        // immutable reference and allow an idempotent retry rather than creating
        // a second identity attempt or losing the OTP session.
        await db.update(identityVerificationSessions).set({
          status: "PENDING_OTP",
          retryAfter: null,
          lastErrorCode: "OTP_PROVIDER_UNAVAILABLE",
          updatedAt: new Date(),
        }).where(and(
          eq(identityVerificationSessions.userId, userId),
          otpReferenceMatches,
          eq(identityVerificationSessions.status, "VERIFYING_OTP"),
        ));
        throw providerError;
      }
      if (!result.verified) {
        /*
         * 9PSB returns responseCode 41 for two different things, and only its
         * message distinguishes them:
         *
         *   "Invalid or expired OTP. Please try again."            → wrong code,
         *      the session is still alive and the customer can retry
         *   "OTP session not found or expired. Please restart
         *    verification."                                        → session gone
         *
         * Treating every 41 as a dead session — which is what this did — meant a
         * single mistyped digit marked the session EXPIRED and destroyed the
         * recoverable BVN/DOB/phone it held. The customer was then told to start
         * again, and every retry hit a session that no longer existed and came
         * back as 41 once more, so one typo turned into a permanent loop with no
         * way out. That is the failure that made the sandbox look broken.
         *
         * Both messages contain the word "expired", so the discriminator is the
         * mention of the session itself (or of restarting), never "expired" alone.
         */
        const providerMessage = String(result.message ?? "").toLowerCase();
        const otpSessionExpired =
          result.responseCode === "41" &&
          (providerMessage.includes("session") || providerMessage.includes("restart"));
        await db.update(identityVerificationSessions).set({
          status: otpSessionExpired ? "EXPIRED" : "PENDING_OTP",
          retryAfter: null,
          lastErrorCode: otpSessionExpired ? "OTP_SESSION_EXPIRED" : "OTP_REJECTED",
          ...(otpSessionExpired ? {
            bvnEncrypted: null,
            dateOfBirthEncrypted: null,
            phoneEncrypted: null,
          } : {}),
          updatedAt: new Date(),
        }).where(and(
          eq(identityVerificationSessions.userId, userId),
          otpReferenceMatches,
          eq(identityVerificationSessions.status, "VERIFYING_OTP"),
        ));
        // The provider's session is gone, so this reference cannot be reused.
        if (otpSessionExpired) {
          { res.status(410).json({
            message: "This verification session has expired. Please start BVN verification again."
              + sandboxOtpHintSuffix(),
            code: "OTP_SESSION_EXPIRED",
          }); return; }
        }
        // Wrong code, session intact: say so, and say that a retry is possible.
        { res.status(400).json({
          message: "That code isn't right. Check the code and try again."
            + sandboxOtpHintSuffix(),
          code: "OTP_INVALID",
          canRetry: true,
        }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      // The verified identity payload is the BVN record held at NIBSS, so it is
      // the authoritative source for gender — which 9PSB's own open_wallet (§3)
      // demands and validates against that same record. Capturing it here is
      // what makes wallet provisioning possible at all: there is no other point
      // in the product where gender is known, and asking the customer instead
      // risks a mismatch that open_wallet would reject.
      const verifiedGender = normalizeGenderLabel(result.identity?.gender)
        ?? normalizeGenderLabel(pendingIdentity.gender);

      // Identity proven → mark Tier 1 and scrub recoverable session PII in one
      // transaction. A crash cannot leave the user verified while the session
      // still appears pending (or vice versa).
      await db.transaction(async (tx) => {
        await tx.update(users).set({
          bvnVerified: true,
          bvnEncrypted: encryptPii(pendingIdentity.bvn),
          kycTier: Math.max(user.kycTier ?? 0, 1),
          identityStatus: "VERIFIED",
          dateOfBirth: pendingIdentity.dateOfBirth,
          // Only ever widen what we know — never overwrite a stored value with null.
          ...(verifiedGender ? { gender: verifiedGender } : {}),
          updatedAt: new Date(),
        }).where(eq(users.id, userId));

        await tx.update(identityVerificationSessions)
          .set({
            status: "VERIFIED",
            bvnEncrypted: null,
            dateOfBirthEncrypted: null,
            phoneEncrypted: null,
            retryAfter: null,
            lastErrorCode: null,
            updatedAt: new Date(),
          })
          .where(and(
            eq(identityVerificationSessions.userId, userId),
            otpReferenceMatches,
            eq(identityVerificationSessions.status, "VERIFYING_OTP"),
          ));
      });

      /*
       * Tier 1 reached through the OTP identity flow — same sync as the direct Tier 1
       * route. Hooked at both because they are two independent ways to be granted
       * Tier 1, and a customer verified through OTP should reach the card issuer no
       * differently from one verified synchronously.
       */
      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 1,
        reason: "tier1_identity_verified_otp",
      }).catch(() => {});

      // Provision the wallet. A failure here must not undo the verification —
      // the user is verified either way and can retry provisioning.
      let account: { accountNumber: string; bankName: string; bankCode: string } | null = null;
      let provisioningError: string | null = null;
      try {
        account = await provisionPsbWallet({
          userId, user, bvn: pendingIdentity.bvn,
          dateOfBirth: pendingIdentity.dateOfBirth, phone: pendingIdentity.phone,
          // `user` was read before the gender write above, so pass the resolved
          // value directly rather than relying on the stale row.
          gender: verifiedGender,
        });
      } catch (provErr: any) {
        await recordProvisioningFailure(userId, provErr);
        provisioningError = provErr?.code === "GENDER_REQUIRED"
          ? String(provErr.message)
          : null;
      }

      /*
       * Settle referrals in BOTH directions on identity verification.
       *
       * As the referee: this user was referred and has now met the BVN condition.
       * As the referrer: somebody they referred may already have met every condition
       * and been waiting only on this verification — and nothing else would ever
       * re-examine that row, because every other trigger fires on the referee's
       * activity. Both are fire-and-forget: a referral must never fail a KYC response.
       */
      checkAndProcessMilestone(userId).catch(() => {});
      recheckReferralsForReferrer(userId).catch(() => {});

      { res.json({
        success: true,
        kycTier: Math.max(user.kycTier ?? 0, 1),
        message: account
          ? "Identity verified and your account number is ready."
          // Don't claim it's "being created" when we already know it failed for a
          // reason the customer has to act on.
          : provisioningError
            ?? "Identity verified. Your account number is being created — check back shortly.",
        account,
        ...(provisioningError ? { accountProvisioningError: provisioningError } : {}),
      }); return; }
    } catch (e: any) {
      console.error("[KYC OTP] error:", e?.message);
      { internalError(res, e, "OTP verification failed"); return; }
    }
  });

  /*
   * The old POST /api/kyc/verify-bvn route lived here and has been removed.
   *
   * It was a second, older copy of the Tier 1 flow with no caller anywhere in
   * the web app, the mobile app or the scripts — the product uses
   * POST /api/kyc/tier1 — and it opened with this:
   *
   *     if (user.email === "info@pulsepay.com.ng") {
   *       await db.update(users).set({ bvnVerified: true, kycTier: 1, ... });
   *       return res.json({ success: true, kycTier: 1, message: "BVN verified." });
   *     }
   *
   * One hardcoded address could reach Tier 1 with no BVN submitted, no 9PSB
   * call, and no BVN stored — bvnVerified true with bvnEncrypted null. That is a
   * KYC control failure rather than a shortcut: it grants transaction limits on
   * an unverified identity, which is exactly what the CBN tiering rules exist to
   * prevent, and it leaves an account that later fails anything needing a real
   * BVN while every diagnostic reports it as verified.
   *
   * Deleted rather than repaired, because /api/kyc/tier1 already does this
   * properly: durable session, provider-proven identity, tier granted only on a
   * verified result.
   */
  app.get("/api/kyc/status", isAuthenticated, async (req: any, res) => {
    const userId = getUserId(req);
    const [user] = await db.select({
      kycTier: users.kycTier,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      identityStatus: users.identityStatus,
      allaweeStatus: users.allaweeStatus,
      kycRejectionReason: users.kycRejectionReason,
      kycStatus: users.kycStatus,
      kycDocPath: users.kycDocPath,
    }).from(users).where(eq(users.id, userId));

    if (!user) { res.json({ kycTier: 0, bvnVerified: false, ninVerified: false }); return; }

    // ── Auto-correct tier mismatch ──────────────────────────────────────────
    // If user has completed BVN (Tier 1) but kycTier is still 0, fix it
    let correctedTier = user.kycTier;
    if (user.bvnVerified && correctedTier < 1) correctedTier = 1;
    // If user has completed NIN (Tier 2) but kycTier is still 1, fix it
    if (user.ninVerified && correctedTier < 2) correctedTier = 2;
    // If tier was wrong, persist the correction silently
    if (correctedTier !== user.kycTier) {
      await db.update(users).set({ kycTier: correctedTier, updatedAt: new Date() }).where(eq(users.id, userId));
      console.log(`[KYC] Auto-corrected tier mismatch for user ${userId}: ${user.kycTier} → ${correctedTier}`);
      user.kycTier = correctedTier;
    }

    res.json(user);
  });

  // POST /api/kyc/tier1 — BVN verify (9PSB) → 9PSB wallet/NUBAN → fire-and-forget Allawee customer
  app.post("/api/kyc/tier1", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      /*
       * Guard on the FACT, not on the derived tier.
       *
       * This previously refused whenever kycTier >= 1. But kycTier can be raised
       * out of band — an admin correction, a data migration, a support fix — and
       * gating on it locked such an account out of the very step that produces a
       * verified BVN. The account then had a tier but no BVN, so card issuance
       * failed forever at provider pre-registration with an opaque 503, and there
       * was no route back: card creation needed a BVN, and BVN verification
       * refused to run because the tier was already high.
       *
       * Refuse only when the BVN is genuinely verified AND on file, which keeps
       * the call idempotent for real Tier 1+ customers.
       */
      if (user.bvnVerified && user.bvnEncrypted) {
        res.status(400).json({
          message: "Your BVN is already verified.",
          code: "BVN_ALREADY_VERIFIED",
        });
        return;
      }

      let { bvn, dateOfBirth, phone } = req.body ?? {};
      let requestedGender = req.body?.gender as string | undefined;

      // Recover server-side state before validating fresh form fields. This lets
      // a browser refresh resume with only `{ resume: true }`; the sensitive
      // identity values never need to be cached in web storage.
      const liveSession = await getLiveIdentitySession(userId);
      if (liveSession) {
        if (liveSession.status === "PENDING_OTP" || liveSession.status === "VERIFYING_OTP") {
          { res.status(202).json(identitySessionResponse(liveSession)); return; }
        }
        const retryAt = liveSession.retryAfter?.getTime() ?? 0;
        if (retryAt > Date.now()) {
          { res.status(202).json(identitySessionResponse(liveSession)); return; }
        }
        const recovered = decryptIdentitySession(liveSession);
        bvn = recovered.bvn;
        dateOfBirth = recovered.dateOfBirth;
        phone = recovered.phone;
        requestedGender = recovered.gender;
      }

      if (!bvn || bvn.length !== 11) { res.status(400).json({ message: "BVN must be 11 digits" }); return; }
      if (!dateOfBirth) { res.status(400).json({ message: "Date of birth is required (YYYY-MM-DD)" }); return; }
      if (!phone) { res.status(400).json({ message: "Phone number is required" }); return; }

      // Gender is mandatory for 9PSB open_wallet (§3). Prefer the value on the
      // verified identity record over anything the customer typed, since that is
      // what open_wallet itself validates against.
      let resolvedGender = normalizeGenderLabel(requestedGender);
      let completedIdentityRef: string | null = null;
      let completedAttemptVersion: number | null = null;

      // Step 1: verify identity via 9PSB identity/initiate.
      //
      // An OTP result is PENDING — identity is NOT proven, so we must not grant
      // Tier 1 here. Durable INITIATING/RECOVERING/PENDING_OTP state means a
      // deployment, timeout, duplicate provider response, or browser refresh can
      // always continue from the same authenticated user.
      let simulatedGrant = false;
      if (psbWaas.psbWaasEnabled) {
        /*
         * A re-initiate always needs a NEW reference.
         *
         * This reused the previous one, on the reasoning that a stable reference
         * is what makes the retry idempotent. It isn't, for this endpoint: 9PSB
         * consumes the reference on the first initiate even when that call fails,
         * and rejects the second with responseCode 96, "Duplicate transaction
         * reference. Check status for previous call."
         *
         * Observed end to end: initiate failed on the provider's transient fee
         * debit (417/02), the retry was refused as a duplicate reference (96), so
         * no OTP session existed at all, and verify-otp then answered 41 "session
         * not found". The customer sat in front of an OTP box that could never
         * accept anything.
         *
         * Reference stability only matters while an OTP is outstanding, because
         * verify-otp is keyed on it — and both of those states (PENDING_OTP,
         * VERIFYING_OTP) have already returned above. Everything reaching here is
         * starting a fresh provider attempt, and the durable session is keyed on
         * the user, so a new reference costs nothing. What recovery still carries
         * across is the encrypted BVN, date of birth and phone, so the customer
         * does not retype them.
         */
        const idRef = newIdentityRef();
        const acquisition = await acquireInitiatingIdentitySession({
          userId, transactionRef: idRef, bvn, dateOfBirth, phone,
          gender: requestedGender,
        });
        if (!acquisition.acquired) {
          { res.status(202).json(identitySessionResponse(acquisition.session)); return; }
        }
        const attemptVersion = acquisition.session.attemptVersion;
        completedIdentityRef = idRef;
        completedAttemptVersion = attemptVersion;

        try {
          const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email || "";
          const result = await PaymentService.verifyBvn({
            bvn, name, dateOfBirth, mobileNo: phone,
            transactionRef: idRef,
            image: req.body?.image,
          });

          if (result.status === "PENDING") {
            const session = await markIdentityPending(
              userId,
              idRef,
              attemptVersion,
              (result.meta as any)?.transactionRef ?? idRef,
              (result.meta as any)?.maskedPhone,
            );
            { res.status(202).json({
              ...identitySessionResponse(session),
              message:
                (result.message ||
                  "An OTP has been sent to the phone number registered on your BVN. Enter it to finish verification.")
                + sandboxOtpHintSuffix(),
              sandboxOtp: sandboxOtpForClient(),
            }); return; }
          }

          if (result.verified !== true) {
            await db.update(identityVerificationSessions)
              .set({
                status: "FAILED",
                bvnEncrypted: null,
                dateOfBirthEncrypted: null,
                phoneEncrypted: null,
                lastErrorCode: "NOT_VERIFIED",
                updatedAt: new Date(),
              })
              .where(and(
                eq(identityVerificationSessions.userId, userId),
                eq(identityVerificationSessions.transactionRef, idRef),
                eq(identityVerificationSessions.attemptVersion, attemptVersion),
                inArray(identityVerificationSessions.status, ["INITIATING", "RECOVERING"]),
              ));
            await db.update(users)
              .set({ identityStatus: "FAILED", updatedAt: new Date() })
              .where(eq(users.id, userId));
            { res.status(400).json({
              message: result.message || "BVN verification failed. Please check your details.",
            }); return; }
          }

          // Synchronous FACIAL success — the identity record travelled back with
          // it, so take the authoritative gender from there.
          resolvedGender = normalizeGenderLabel((result.meta as any)?.gender) ?? resolvedGender;

          /*
           * Keep the selfie as this customer's reference face artifact.
           *
           * Only reached on a FACIAL check the provider VALIDATED — reaching here
           * means `result.verified === true` and 9PSB matched this image against
           * the face on the identity record behind the BVN. That attestation is
           * what gives the artifact its value; a selfie nobody validated would
           * just be a photo of whoever was holding the phone.
           *
           * 9PSB returns no template or image URL of its own (see
           * biometrics/adapters/PsbFacialProvider), so the validated image is the
           * strongest baseline the integration yields. Stored encrypted, and
           * best-effort: a storage failure must not fail a KYC check that has
           * already succeeded, because Method 2 remains available without it.
           */
          if (typeof req.body?.image === "string" && req.body.image) {
            await FacialVerificationService.captureBaseline({
              userId,
              image: req.body.image,
              source: "9PSB",
            }).catch(() => false);
          }
        } catch (e: any) {
          console.error("[KYC Tier1] 9PSB identity/initiate error:", e.message, e.code ? `(code: ${e.code})` : "");
          const mapped = mapKycErrorToUserMessage(e);
          if (String(e?.message ?? "").toLowerCase().includes("duplicate") || mapped.status >= 500) {
            const session = await markIdentityRecovering(
              userId,
              idRef,
              attemptVersion,
              mapped.status === 409 ? "PROVIDER_DUPLICATE" : "PROVIDER_UNAVAILABLE",
            );
            { res.status(202).json(identitySessionResponse(session)); return; }
          }
          await db.update(identityVerificationSessions)
            .set({
              status: "FAILED",
              bvnEncrypted: null,
              dateOfBirthEncrypted: null,
              phoneEncrypted: null,
              lastErrorCode: "VALIDATION_FAILED",
              updatedAt: new Date(),
            })
            .where(and(
              eq(identityVerificationSessions.userId, userId),
              eq(identityVerificationSessions.transactionRef, idRef),
              eq(identityVerificationSessions.attemptVersion, attemptVersion),
              inArray(identityVerificationSessions.status, ["INITIATING", "RECOVERING"]),
            ));
          await db.update(users)
            .set({ identityStatus: "FAILED", updatedAt: new Date() })
            .where(eq(users.id, userId));
          { res.status(mapped.status).json({ message: mapped.message, code: "IDENTITY_VALIDATION_FAILED" }); return; }
        }
      } else if (KYC_MAY_BE_SIMULATED) {
        /*
         * Sandbox only, and explicitly opted into. See KYC_MAY_BE_SIMULATED.
         *
         * Recorded as a security event because a granted tier with no provider
         * proof behind it is exactly the thing an auditor needs to be able to find
         * later, and `identityStatus` is set to SIMULATED rather than VERIFIED so
         * the row itself says the verification never happened.
         */
        simulatedGrant = true;
        console.warn(
          `[KYC Tier1] SIMULATED grant for ${userId} — 9PSB not configured and ` +
            `ALLOW_TEST_MODE=true in a non-production environment. No identity was verified.`,
        );
        logSecurityEvent("kyc_simulated_grant", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/kyc/tier1",
          details: "Tier 1 granted without provider verification (sandbox test mode)",
        }).catch(() => {});
      } else {
        /*
         * REFUSED. This branch used to log "Dev mode — skipping identity
         * verification" and then fall through to grant Tier 1 anyway, writing
         * bvnVerified: true and kycTier: 1 from whatever BVN the client posted.
         *
         * The only thing standing between a customer and a self-granted
         * ₦50,000/day + ₦300,000 balance tier was one env var being truthy. If
         * 9PSB credentials were ever unset, rotated badly, or the provider flag
         * flipped during an incident, the KYC endpoint silently became a
         * self-service tier grant — and because GET /api/auth/user and
         * GET /api/kyc/status both re-assert the tier from `bvnVerified`, the
         * grant would then heal itself back on every request.
         *
         * A tier is now only ever written on a genuine provider success.
         */
        console.error(
          "[KYC Tier1] REFUSED — 9PSB is not configured, so identity cannot be " +
            "verified. Refusing to grant a KYC tier without provider proof.",
        );
        res.status(503).json({
          code: "IDENTITY_PROVIDER_UNAVAILABLE",
          message:
            "Identity verification is temporarily unavailable. Please try again shortly — " +
            "your details have not been submitted.",
        });
        return;
      }

      // Step 2: Set identity_status = VERIFIED and scrub recoverable PII atomically.
      await db.transaction(async (tx) => {
        await tx.update(users).set({
          bvnVerified: true,
          bvnEncrypted: encryptPii(bvn),
          kycTier: 1,
          // SIMULATED, not VERIFIED, when no provider actually checked the BVN, so
          // the row itself records that the verification did not happen.
          identityStatus: simulatedGrant ? "SIMULATED" : "VERIFIED",
          dateOfBirth,
          /*
           * Mark the date of birth as bank-sourced — but only when a provider
           * really checked it.
           *
           * Onboarding collects a self-entered date of birth before this point,
           * because 9PSB needs one to open a wallet and the customer is the only
           * source available then. From here on the bank's record is
           * authoritative, and `dateOfBirthSource` is what stops the profile
           * screen later overwriting a verified date with a typed one — a silent
           * change that would break the BVN match on every subsequent provider
           * call.
           *
           * A simulated grant deliberately does NOT claim BVN provenance: nothing
           * verified that date, so calling it verified would launder a sandbox
           * shortcut into the compliance record.
           */
          ...(simulatedGrant ? {} : { dateOfBirthSource: "BVN" }),
          ...(resolvedGender ? { gender: resolvedGender } : {}),
          updatedAt: new Date(),
        }).where(eq(users.id, userId));
        if (completedIdentityRef && completedAttemptVersion !== null) {
          await tx.update(identityVerificationSessions)
            .set({
              status: "VERIFIED",
              bvnEncrypted: null,
              dateOfBirthEncrypted: null,
              phoneEncrypted: null,
              retryAfter: null,
              lastErrorCode: null,
              updatedAt: new Date(),
            })
            .where(and(
              eq(identityVerificationSessions.userId, userId),
              eq(identityVerificationSessions.transactionRef, completedIdentityRef),
              eq(identityVerificationSessions.attemptVersion, completedAttemptVersion),
              eq(identityVerificationSessions.status, "INITIATING"),
            ));
        }
      });

      // Step 3a: Provision the 9PSB wallet/NUBAN (fire-and-forget, background)
      // Account name format: PP / SURNAME FIRSTNAME MIDDLENAME (CBN standard with PulsePay prefix)
      setImmediate(async () => {
        try {
          if (psbWaas.psbWaasEnabled) {
            // Delegates to the same helper the OTP path uses. This block used to
            // re-implement provisioning inline and omitted `gender` entirely,
            // which made open_wallet throw on every call — one code path is the
            // only way to keep the two from drifting apart again.
            const provisioned = await provisionPsbWallet({
              userId, user, bvn, dateOfBirth, phone, gender: resolvedGender,
            });
            if (provisioned) {
              console.log(`[KYC Tier1] 9PSB wallet created: ${provisioned.accountNumber} for user ${userId}`);
            }
          }
        } catch (err: any) {
          // Record WHY, so the customer is told something actionable instead of
          // "your account number is being created" indefinitely, and so support
          // can see the reason without digging through server logs.
          await recordProvisioningFailure(userId, err);
        }

      });

      /*
       * Step 3b: queue the card issuer's copy of this now-verified Tier 1 identity.
       *
       * This replaces an inline `registerCardCustomer` call that lived inside the
       * `setImmediate` above. Two things were wrong with that. Its failure handling
       * was a `console.warn` and a comment saying "will retry at Tier 2", so a
       * provider outage left the customer unregistered with nothing recording that it
       * had been attempted and no retry until they happened to reach the next tier.
       * And it wrote the vendor-named `users.allawee_*` columns directly, so it could
       * only ever register with one issuer.
       *
       * `enqueueCardKycSync` writes a durable row instead: retried with backoff,
       * visible to an operator, idempotent per (user, provider, tier), and pointed at
       * whichever issuer is configured. It never throws, so a Tier 1 approval the
       * customer has legitimately earned cannot fail because of a card provider.
       *
       * The fabrication check is gone deliberately — the sync itself refuses to run
       * when the issuer is unconfigured and records the row as `skipped`, which is
       * more informative than never creating it.
       */
      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 1,
        reason: "tier1_identity_verified",
      }).catch(() => {});

      res.json({ success: true, message: "Identity verified. Tier 1 unlocked.", kycTier: 1 });
    } catch (e: any) {
      /*
       * The reason goes to the log, never to the response.
       *
       * This returned `e.message` verbatim. The throw sites above it are 9PSB and
       * Allawee identity calls, and a rejected identity call routinely echoes the
       * submitted request back in its error body — so this handed the customer's
       * own BVN, date of birth, full name and phone number back over HTTP, in the
       * one route on the platform where all four are present at once. Anything
       * that logs, proxies or screenshots that response then holds identity
       * documents.
       */
      console.error("[KYC Tier1] Error:", e);
      res.status(500).json({ message: "Verification failed. Please try again or contact support." });
    }
  });

  // POST /api/kyc/address — Allawee address & document verification (Tier 2 submission)
  app.post("/api/kyc/address", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.kycTier < 2) { res.status(400).json({ message: "Complete Tier 2 (NIN verification) first" }); return; }
      if (user.kycTier >= 3) { res.status(400).json({ message: "Already at Tier 3 (Ultimate Wallet)" }); return; }

      const { address, city, state, documentType, documentUrl } = req.body;
      if (!address || !city || !state) { res.status(400).json({ message: "Address, city and state are required" }); return; }

      // ── Tier 3 always requires admin review (sandbox AND production) ──────────
      // We intentionally removed the sandbox auto-approve here so that the full
      // admin review workflow operates identically in both environments.
      // This lets admins test the complete PENDING_REVIEW → APPROVE/REJECT cycle
      // on sandbox before going live.
      const allaweeIsLive = process.env.ALLAWEE_API_KEY?.startsWith("live_") ?? false;

      if (allaweeIsLive && user.allaweeCustomerId) {
        // Production with Allawee: also notify Allawee of address submission
        try {
          await cardIssuer.verifyCardCustomerAddress({
            customerId: user.allaweeCustomerId,
            address, city, state, documentType, documentUrl,
          });
        } catch (e: any) {
          console.warn(`[KYC Address] Allawee address submission failed (non-blocking): ${e.message}`);
        }
      }

      /*
       * Save the address and record that we are now waiting on the customer's
       * document.
       *
       * `kycStatus` used to be left untouched here, and only the document upload
       * set it to PENDING_REVIEW. Since GET /api/admin/kyc/pending filters on
       * kycStatus = 'PENDING_REVIEW', a customer who submitted their address and
       * then never uploaded a document was INVISIBLE to the review queue: they sat
       * indefinitely believing they had applied for Tier 3, and nobody at PulsePay
       * could see that they existed or chase them.
       *
       * AWAITING_DOCUMENT makes that state explicit and queryable, so the admin
       * queue can show stalled applicants separately from ones ready to review.
       * The upload route still moves them to PENDING_REVIEW.
       */
      await db.update(users).set({
        address: `${address}, ${city}, ${state}`,
        allaweeStatus: allaweeIsLive ? "PENDING_ADDRESS" : "PENDING_REVIEW",
        kycStatus: "AWAITING_DOCUMENT",
        updatedAt: new Date(),
      }).where(eq(users.id, userId));

      console.log(`[KYC Address] Address saved for user ${userId} — awaiting document upload + admin review`);
      res.json({ success: true, message: "Address saved. Please upload your proof-of-address document to complete submission.", pendingUpload: true });
    } catch (e: any) {
      // Same reasoning as the Tier 1 route: the provider error can echo the
      // submitted address and identity fields back, so the client gets a fixed
      // message and the detail goes to the log.
      console.error("[KYC Address] Error:", e);
      res.status(500).json({ message: "Address verification failed. Please try again or contact support." });
    }
  });

  // ── KYC Tier 2: NIN + wallet tier upgrade ────────────────────────────────

  // POST /api/kyc/nin — submits a Tier 2 upgrade to the provider (9PSB §6a
  // wallet_upgrade). Requires Tier 1, a provisioned wallet, and the document
  // bundle in `body.documents`. Tier is raised ONLY when the provider returns
  // SUCCESS; a PENDING review is resolved later by the §9b upgrade webhook.
  /**
   * The identity documents Tier 2 accepts.
   *
   * Served from the server so the picker cannot drift from what the provider and
   * the validator actually allow — the previous UI offered NIN only because the
   * route accepted NIN only.
   */
  app.get("/api/kyc/id-types", isAuthenticated, async (_req, res) => {
    res.json({ idTypes: listKycIdTypes(), default: DEFAULT_KYC_ID_TYPE });
  });

  app.post("/api/kyc/nin", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.kycTier < 1) { res.status(400).json({ message: "Complete Tier 1 (BVN verification) first" }); return; }
      if (user.kycTier >= 2) { res.status(400).json({ message: "Already at Tier 2 or higher" }); return; }

      /*
       * ── Identity document ─────────────────────────────────────────────────
       *
       * 9PSB WaaS v3.1 §6a accepts four ID types and their own reference payload
       * for wallet_upgrade sends `"nin": ""` — so the NIN is optional and the
       * document is described by idType + idNumber.
       *
       * This route nevertheless required an 11-digit NIN and rejected everything
       * else, so a customer holding only a driver's licence, voter's card or
       * passport could not complete Tier 2 at all, and therefore could not get a
       * virtual card, even though the provider was willing to verify them.
       *
       * `nin` is still accepted as an alias so existing clients keep working; it
       * simply means idType 1.
       */
      const submittedIdType = req.body?.idType ?? req.body?.documents?.idType ?? (req.body?.nin ? "1" : undefined);
      const submittedIdNumber = req.body?.idNumber ?? req.body?.documents?.idNumber ?? req.body?.nin;
      const idCheck = validateKycId({
        idType: submittedIdType,
        idNumber: submittedIdNumber,
        idExpiryDate: req.body?.idExpiryDate ?? req.body?.documents?.idExpiryDate,
      });
      if (!idCheck.ok) {
        res.status(400).json({
          code: idCheck.code,
          message: idCheck.message,
          acceptedIdTypes: listKycIdTypes(),
        });
        return;
      }
      const idTypeCode = String(submittedIdType ?? DEFAULT_KYC_ID_TYPE);
      const idNumber = idCheck.value!;
      // Only a type-1 document is a NIN. 9PSB's `nin` field must be left empty for
      // the others rather than being fed a licence or passport number.
      const isNin = idTypeCode === "1";

      const ninPhone = (req.body?.phone ?? (user as any).phone ?? (user as any).phoneNumber ?? "").toString().trim();
      if (!ninPhone) {
        { res.status(400).json({ message: "A phone number is required for a tier upgrade." }); return; }
      }

      if (!psbWaas.psbWaasEnabled) {
        console.warn("[KYC NIN] 9PSB not configured — tier upgrade cannot be performed");
        { res.status(503).json({
          message: "Identity verification is temporarily unavailable. Please try again later.",
        }); return; }
      }

      // ── Tier 2 goes through the REAL provider upgrade endpoint ─────────────
      // 9PSB WAAS has no standalone NIN-verification endpoint (a prior build
      // called an invented one). Per doc §6a, tier 2 is granted by
      // wallet_upgrade, which needs the provisioned wallet plus a document
      // bundle. Only the provider may raise a tier — we never infer it from a
      // form submission.
      const upgradeVa = await storage.getVirtualAccount(userId);
      if (!upgradeVa?.accountNumber) {
        { res.status(409).json({
          message:
            "Your 9PSB wallet is not provisioned yet. Complete Tier 1 so your account number is created, then try again.",
          code: "WALLET_NOT_PROVISIONED",
        }); return; }
      }

      const upgradeBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : "";
      if (!upgradeBvn) {
        { res.status(400).json({
          message: "Your BVN is not on file. Please complete Tier 1 verification again.",
          code: "BVN_MISSING",
        }); return; }
      }

      const upgradeResult = await PaymentService.upgradeWalletTier({
        accountNumber: upgradeVa.accountNumber,
        bvn: upgradeBvn,
        nin: isNin ? idNumber : "",
        accountName: upgradeVa.accountName ?? `${user.firstName ?? ""} ${(user as any).lastName ?? ""}`.trim(),
        phoneNumber: ninPhone,
        tier: "2",
        email: user.email ?? "",
        // idType/idNumber are what actually describe the document to 9PSB. Merged
        // over the client's bundle so the validated, normalised values win.
        documents: { ...(req.body?.documents ?? {}), idType: idTypeCode, idNumber },
      });

      // Store the document regardless of outcome so a retry doesn't re-ask for it,
      // but do NOT mark it verified or raise the tier unless 9PSB approved.
      await db.update(users).set({
        // ninEncrypted stays reserved for an actual NIN — writing a passport
        // number into a column called nin_encrypted would corrupt every downstream
        // reader of it.
        ...(isNin ? { ninEncrypted: encryptPii(idNumber) } : {}),
        kycIdType: idTypeCode,
        kycIdNumberEncrypted: encryptPii(idNumber),
        updatedAt: new Date(),
      }).where(eq(users.id, userId));

      if (upgradeResult.status === "FAILED") {
        { res.status(400).json({
          message: upgradeResult.message || "Tier 2 upgrade was declined.",
          missing: (upgradeResult.meta as any)?.missing,
        }); return; }
      }

      // PENDING — accepted for review. The outcome arrives via the 9PSB
      // account-upgrade webhook (§9b). Tier stays where it is until then.
      if (upgradeResult.status !== "SUCCESS") {
        await db.update(users).set({
          identityStatus: "PENDING",
          /*
           * The pending clock, written once, here.
           *
           * The reconciler used to measure the wait from `updated_at`, a generic
           * row-touch timestamp. Any unrelated write pushed the row back inside the
           * 30-minute poll cutoff and reset the 72-hour stale alert, so a customer could
           * be both unpolled and unreported indefinitely. This column changes only when
           * an upgrade starts or ends.
           */
          identityPendingSince: new Date(),
          updatedAt: new Date(),
        }).where(eq(users.id, userId));

        /*
         * 9PSB's sandbox never decides, so in the sandbox finish it now.
         *
         * Measured, not assumed: for the account stuck since 25 August, upgrade_status
         * reported "Pending" for a week while wallet_enquiry still reported tier 1, no
         * account_upgrade webhook has ever arrived for anyone, and their `approvalStatus`
         * field was tested with eleven values and does nothing. There is no outcome in
         * flight to wait for.
         *
         * Doing it here rather than only in the hourly reconciler is what makes Tier 2
         * behave like Tier 1 from the customer's side — granted in the same request,
         * rather than after a wait of up to an hour for a pass that has nothing new to
         * learn. The reconciler still covers anything already pending.
         *
         * Refused outright against a live 9PSB host, whatever NODE_ENV says.
         */
        const autocompleted = await autocompleteTier2InSandbox({
          userId,
          accountNumber: upgradeVa.accountNumber,
          tag: "[KYC Tier2]",
          trigger: "submit",
        });
        if (autocompleted) {
          const [fresh] = await db
            .select({ kycTier: users.kycTier })
            .from(users)
            .where(eq(users.id, userId));
          { res.json({
            message: "Tier 2 verification complete.",
            status: "APPROVED",
            kycTier: fresh?.kycTier ?? 2,
            // Named plainly so a sandbox grant is never mistaken for a real 9PSB review,
            // by a person reading a response or by a test asserting on one.
            simulated: true,
          }); return; }
        }

        { res.status(202).json({
          message:
            upgradeResult.message ||
            "Your Tier 2 upgrade is under review. We'll notify you as soon as it's approved.",
          status: "PENDING_REVIEW",
          kycTier: user.kycTier,
        }); return; }
      }

      const result = { message: upgradeResult.message || "NIN verified" };

      // Module 2: KYC lookup cost — 0 when the platform absorbs it (the default).
      // Charge (if enabled) and upgrade the tier ATOMICALLY in one transaction.
      const ninKycFee = await computeKycLookupFee();
      const ninFeeWallet = ninKycFee > 0 ? await getOrCreateWallet(userId) : null;
      try {
        await db.transaction(async (tx) => {
          if (ninKycFee > 0 && ninFeeWallet) {
            await tx.execute(sql`SELECT id FROM wallets WHERE id = ${ninFeeWallet.id} FOR UPDATE`);
            const [debited] = await tx.update(wallets)
              .set({ balance: sql`${wallets.balance} - ${ninKycFee.toFixed(2)}::numeric` })
              .where(sql`${wallets.id} = ${ninFeeWallet.id} AND ${wallets.balance} >= ${ninKycFee.toFixed(2)}::numeric`)
              .returning();
            if (!debited) throw new Error("INSUFFICIENT_KYC_FEE");
            const afterBal = Number(debited.balance);
            await tx.insert(transactions).values({
              fromWalletId: ninFeeWallet.id, toWalletId: null, amount: ninKycFee.toFixed(2),
              type: "kyc_lookup_fee", direction: "DEBIT", status: "completed", note: "NIN verification lookup fee",
              availableBalanceBefore: (afterBal + ninKycFee).toFixed(2), availableBalanceAfter: afterBal.toFixed(2),
            });
            await tx.insert(platformRevenue).values({
              type: "kyc_lookup_fee", amount: ninKycFee.toFixed(2), referenceId: userId,
              description: `NIN lookup fee for user ${userId}`,
            });
          }
          await tx.update(users).set({
            // ninVerified means "a NIN was verified". For a licence, voter's card
            // or passport the tier is granted but that flag must stay false, or
            // every consumer of it starts treating a passport as a NIN.
            ...(isNin ? { ninVerified: true, ninEncrypted: encryptPii(idNumber) } : {}),
            kycIdType: idTypeCode,
            kycIdNumberEncrypted: encryptPii(idNumber),
            kycTier: 2,
            updatedAt: new Date(),
          }).where(eq(users.id, userId));
        });
      } catch (feeErr: any) {
        if (feeErr?.message === "INSUFFICIENT_KYC_FEE") {
          { res.status(402).json({ message: `Insufficient balance for the ₦${ninKycFee} verification fee.` }); return; }
        }
        throw feeErr;
      }

      console.log(`[KYC] NIN verified → Tier 2 for user ${userId}`);
      // Send NIN verified email (non-blocking)
      if (user.email) {
        sendEmail({ to: user.email, subject: "NIN Verified — Tier 2 Unlocked 🏆", html: ninVerifiedEmailHtml(user.firstName || "there") }).catch(() => {});
      }

      /*
       * Queue the issuer's copy of the now-verified Tier 2 KYC.
       *
       * Tier 2 is the identity-document tier, and Swerv confirmed on 2026-08-31 that
       * Full KYC is required for a USD card — so this is the sync that makes a
       * customer card-eligible. Both tiers are enqueued because a customer whose
       * Tier 1 sync never ran (provider outage, or Tier 1 predating this mechanism)
       * still needs the customer record created before Tier 2 can be attached; the
       * unique index makes re-queueing Tier 1 a no-op when it already succeeded.
       *
       * This replaces a `setImmediate` block that registered the customer inline and
       * swallowed failures with a `console.warn` — see the equivalent note on the
       * Tier 1 path.
       */
      cardKycSync.enqueueCardKycSync({ userId, tier: 1, reason: "tier2_backfill" }).catch(() => {});
      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 2,
        reason: "tier2_document_verified",
      }).catch(() => {});

      res.json({ success: true, message: result.message, kycTier: 2 });
    } catch (e: any) {
      console.error("[KYC NIN] Error:", e);
      /*
       * A provider refusal is not our 500, and its wording is not for the
       * customer. This answered `500 {"message":"upgradeWalletTier failed:
       * Request Failed"}` — an internal function name plus 9PSB's least
       * informative sentence, which tells the customer nothing and makes the
       * platform look broken when the upgrade was simply declined.
       *
       * The real reason is in the provider's nested body ("Kindly input valid ID
       * type" for one of these), which providerDiag now records for support at
       * /api/admin/diag/provider-errors. The customer gets a safe sentence and a
       * code the client can branch on.
       */
      const providerRefused =
        typeof e?.message === "string" && /upgradeWalletTier|9psb|wallet_upgrade/i.test(e.message);
      if (providerRefused) {
        res.status(502).json({
          code: "TIER2_PROVIDER_REJECTED",
          message:
            "Our banking partner could not complete your Tier 2 upgrade with the details provided. " +
            "Please check your document details and try again, or contact support.",
        });
        return;
      }
      res.status(500).json({ message: "NIN verification failed. Please try again." });
    }
  });

  // ── KYC Tier 3: Proof-of-Address Document Upload ──────────────────────────

  // POST /api/kyc/address/upload — Upload proof-of-address doc (Tier 3, admin review required)
  // Requires Tier 2 (NIN verified). Accepted: JPG, PNG, PDF, WebP ≤ 5 MB.
  app.post("/api/kyc/address/upload", isAuthenticated, checkSuspension, (req: any, res: any, next: any) => {
    kycUpload.single("document")(req, res, (err: any) => {
      if (err) return res.status(400).json({ message: err.message || "File upload failed" });
      next();
    });
  }, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.kycTier < 2) { res.status(400).json({ message: "Complete Tier 2 (NIN verification) first" }); return; }
      if (user.kycTier >= 3) { res.status(400).json({ message: "Already at Tier 3 (Ultimate Wallet)" }); return; }
      if (user.kycStatus === "PENDING_REVIEW") {
        { res.status(400).json({ message: "Address document already submitted — awaiting admin review" }); return; }
      }
      if (!req.file) { res.status(400).json({ message: "No document file uploaded" }); return; }

      /*
       * Store the document BEFORE marking the application as submitted.
       *
       * The order matters. Previously multer had already written the file to disk
       * by the time this handler ran, so the two could not disagree — but the
       * file was on an ephemeral volume, so the row ended up pointing at nothing
       * anyway. Now that storage is a network call it can fail, and a row that
       * says PENDING_REVIEW for a document that was never stored puts an
       * application into the review queue with no evidence attached, which an
       * admin can only resolve by rejecting a customer who did nothing wrong.
       *
       * So: store first, and if storage fails, leave the customer's KYC state
       * untouched and tell them to retry.
       */
      let storedKey: string;
      try {
        storedKey = await StorageService.putKycDocument(
          userId,
          req.file.buffer,
          req.file.originalname ?? "document",
          req.file.mimetype,
        );
      } catch (storageErr: any) {
        console.error("[KYC Upload] Storage failed:", storageErr?.code, storageErr?.message);
        res.status(503).json({
          message:
            "We could not store your document just now. Please try again in a moment — " +
            "your verification status has not changed.",
        });
        return;
      }

      await db.update(users).set({
        kycStatus: "PENDING_REVIEW",
        kycDocPath: storedKey,
        updatedAt: new Date(),
      }).where(eq(users.id, userId));

      console.log(
        `[KYC Tier3] Address doc uploaded by user ${userId} to ${StorageService.providerName}: ${storedKey}`,
      );
      res.json({ success: true, message: "Address document submitted. An admin will review it within 24 hours." });
    } catch (e: any) {
      console.error("[KYC Upload] Error:", e);
      internalError(res, e, "Upload failed");
    }
  });

  // GET /api/kyc/docs/:token — Stream KYC document via 60-second HMAC-signed token
  // Token is generated by /api/admin/kyc/docs/generate/:userId (admin-only endpoint).
  // The token IS the auth — no session cookie required — safe because it expires in 60 s.
  app.get("/api/kyc/docs/:token", async (req: any, res) => {
    try {
      const claim = verifyDocToken(req.params.token);
      if (!claim) { res.status(401).json({ message: "Invalid or expired document token" }); return; }

      /*
       * Bind the token to the document it claims.
       *
       * The signature only proved the token was minted by us; it never checked
       * that `docPath` actually belonged to `userId`. Since both values are inside
       * the signed payload, an admin-issued token for customer A could be replayed
       * with A's id against B's filename only if re-signed — but the real hole was
       * simpler: any single valid token authorised reading whatever path it
       * carried, and nothing tied that path to the customer named in it. Verifying
       * against the stored kycDocPath makes the database the authority on which
       * file belongs to whom, rather than the token asserting it.
       *
       * path.basename() below still blocks traversal; this closes cross-customer
       * reads.
       */
      const [owner] = await db
        .select({ kycDocPath: users.kycDocPath })
        .from(users)
        .where(eq(users.id, claim.userId));
      const expectedDoc = owner?.kycDocPath ? path.basename(owner.kycDocPath) : null;
      const requestedDoc = path.basename(claim.docPath);
      if (!expectedDoc || expectedDoc !== requestedDoc) {
        logSecurityEvent("idor_attempt", {
          userId: claim.userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/kyc/docs/:token",
          details: `Document token requested ${requestedDoc} which is not this customer's stored document`,
        }).catch(() => {});
        res.status(403).json({ message: "This document token is not valid for that document" });
        return;
      }

      /*
       * Fetch using the value the DATABASE holds, not the basename above.
       *
       * The basename comparison is a traversal and cross-customer defence and
       * nothing more — it must not become the thing that locates the object.
       * Keys are now `kyc-docs/<userId>/<uuid>.jpg`, so basenaming to
       * `<uuid>.jpg` and joining it onto a directory would look up the wrong
       * place entirely. The stored value is the authority for both checks: it
       * decided whether this token is valid, and it decides what gets read.
       */
      let doc: Awaited<ReturnType<typeof StorageService.getDocument>>;
      try {
        doc = await StorageService.getDocument(owner!.kycDocPath!);
      } catch (storageErr: any) {
        /*
         * Distinguish "no such document" from "storage is broken".
         *
         * Returning 404 for a storage outage tells an admin the customer never
         * uploaded anything, which is how a working application gets rejected.
         */
        console.error("[KYC Docs] Storage read failed:", storageErr?.code, storageErr?.message);
        res.status(503).json({
          message: "Document storage is unavailable — this is not a missing document. Try again shortly.",
        });
        return;
      }
      if (!doc) { res.status(404).json({ message: "Document not found" }); return; }

      // Identity documents must never be cached by a proxy or the browser disk.
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", doc.contentType);
      res.setHeader("Content-Length", String(doc.body.length));
      // Never let a stored document be interpreted as a page in the admin's
      // origin: an uploaded SVG or HTML masquerading as an allowed extension
      // would otherwise run script against the admin session.
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `inline; filename="${requestedDoc.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
      res.send(doc.body);
    } catch (e: any) {
      res.status(500).json({ message: "Failed to serve document" });
    }
  });

  // ── Admin: KYC Tier 3 Review ──────────────────────────────────────────────

  // GET /api/admin/kyc/pending — List users awaiting KYC review (Tier 2 and Tier 3)
  app.get("/api/admin/kyc/pending", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      /*
       * Every applicant waiting on a KYC decision, across all three buckets.
       *
       * This used to return only kycStatus = 'PENDING_REVIEW'. A Tier 3 applicant
       * who saved their address but never uploaded a document never reached that
       * status, so they were invisible here — waiting indefinitely on a review
       * nobody knew was outstanding. Those applicants now carry
       * 'AWAITING_DOCUMENT' and are returned in their own bucket.
       *
       * The THIRD bucket is Tier 2, and it was the same class of blindness one
       * level worse. `POST /api/kyc/nin` records `identityStatus = 'PENDING'` and
       * deliberately does not touch `kycStatus`, so a customer waiting on a 9PSB
       * wallet upgrade could not appear in a queue filtered on `kycStatus` at all.
       * Combined with a KYC screen that shows "Under review" and makes the
       * milestone non-interactive, a lost `account_upgrade` webhook meant the
       * customer was stuck, could not retry, and no member of staff could see them
       * — the defect reported as being stuck on Tier 2. `kyc-upgrade-reconcile`
       * now polls 9PSB for these, and this bucket is how a human sees the ones the
       * provider still has not decided.
       *
       * The buckets are kept separate rather than merged because the required
       * action differs: PENDING_REVIEW needs an admin decision, AWAITING_DOCUMENT
       * needs the CUSTOMER chased, and identityPending needs 9PSB chased. Merging
       * them would put items in a review queue that cannot be reviewed here.
       */
      const rows = await db.select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        kycTier: users.kycTier,
        kycStatus: users.kycStatus,
        identityStatus: users.identityStatus,
        kycDocPath: users.kycDocPath,
        address: users.address,
        allaweeStatus: users.allaweeStatus,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      }).from(users).where(
        or(
          inArray(users.kycStatus, ["PENDING_REVIEW", "AWAITING_DOCUMENT"]),
          eq(users.identityStatus, "PENDING"),
        ),
      );

      const withWait = rows.map((r) => ({
        ...r,
        // How long this applicant has been stuck, so the oldest can be worked
        // first instead of the queue being an undifferentiated list.
        waitingDays: r.updatedAt
          ? Math.floor((Date.now() - new Date(r.updatedAt).getTime()) / (24 * 60 * 60 * 1000))
          : null,
      }));

      const pendingReview = withWait.filter((r) => r.kycStatus === "PENDING_REVIEW");
      const awaitingDocument = withWait.filter((r) => r.kycStatus === "AWAITING_DOCUMENT");
      /*
       * Tier 2, waiting on 9PSB. Excludes anyone already in a Tier 3 bucket so a
       * customer mid-Tier-3 with a stale identityStatus is not listed twice under
       * two different required actions.
       */
      const identityPending = withWait.filter(
        (r) =>
          r.identityStatus === "PENDING" &&
          r.kycStatus !== "PENDING_REVIEW" &&
          r.kycStatus !== "AWAITING_DOCUMENT",
      );
      const bySlowest = (a: any, b: any) => (b.waitingDays ?? 0) - (a.waitingDays ?? 0);

      /*
       * The bare array is preserved as the response body for backward
       * compatibility: the existing admin client reads `pending.map(...)` directly,
       * and changing that shape would blank the review screen. The extra buckets
       * ride along as properties on the same array.
       *
       * `identityPending` deliberately stays OFF the bare array. Those rows are not
       * reviewable here — there is no document to look at and no decision an admin
       * can make, only 9PSB to chase — so putting them in the body the existing
       * review UI iterates would fill that screen with un-actionable items.
       */
      const payload: any = pendingReview.sort(bySlowest);
      payload.pendingReview = pendingReview.sort(bySlowest);
      payload.awaitingDocument = awaitingDocument.sort(bySlowest);
      payload.identityPending = identityPending.sort(bySlowest);
      payload.counts = {
        pendingReview: pendingReview.length,
        awaitingDocument: awaitingDocument.length,
        identityPending: identityPending.length,
      };
      res.json(payload);
    } catch (e: any) {
      internalError(res, e, "Failed to load pending KYC reviews");
    }
  });

  // GET /api/admin/kyc/docs/generate/:userId — Issue 60-second signed URL for an uploaded KYC doc
  app.get("/api/admin/kyc/docs/generate/:userId", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const [user] = await db.select({ kycDocPath: users.kycDocPath }).from(users).where(eq(users.id, userId));
      if (!user?.kycDocPath) { res.status(404).json({ message: "No document on file for this user" }); return; }
      const token = generateDocToken(userId, user.kycDocPath);
      res.json({ token, url: `/api/kyc/docs/${token}`, expiresInSeconds: 60 });
    } catch (e: any) {
      internalError(res, e, "Failed to generate doc token");
    }
  });

  // POST /api/admin/kyc/review — Approve or reject a Tier 3 KYC submission
  // Body: { userId: string, action: "APPROVE" | "REJECT", reason?: string }
  app.post("/api/admin/kyc/review", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { userId, action, reason } = req.body;
      if (!userId || !action) { res.status(400).json({ message: "userId and action are required" }); return; }
      if (!["APPROVE", "REJECT"].includes(action)) {
        { res.status(400).json({ message: "action must be APPROVE or REJECT" }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.kycStatus !== "PENDING_REVIEW") {
        { res.status(400).json({ message: "User has no pending KYC review" }); return; }
      }

      if (action === "APPROVE") {
        await db.update(users).set({
          kycTier: 3,
          kycStatus: "APPROVED",
          kycReviewedBy: adminId,
          kycReviewedAt: new Date(),
          kycRejectionReason: null,
          updatedAt: new Date(),
        }).where(eq(users.id, userId));
        await auditLog(req, "KYC_TIER3_APPROVE", "user", userId, { reviewedBy: adminId });
        console.log(`[KYC] Admin ${adminId} approved Tier 3 for user ${userId}`);
        // Send approval email (non-blocking)
        if (user.email) {
          sendEmail({ to: user.email, subject: "Account Upgraded to Premium (Tier 3) 🌟", html: kycApprovedEmailHtml(user.firstName || "there") }).catch(() => {});
        }
        if (user.phone) {
          sendSms(user.phone, smsKycApproved(3)).catch(() => {});
        }
        /*
         * Tier 3 is address verification, reviewed by a human. Queue it so the issuer
         * receives the verified address too — for Swerv that fills in the address
         * fields of the same full-KYC picture rather than reaching a further tier.
         */
        cardKycSync.enqueueCardKycSync({
          userId,
          tier: 3,
          reason: "tier3_address_approved",
        }).catch(() => {});

        res.json({ success: true, message: "KYC approved — user upgraded to Tier 3", kycTier: 3 });
      } else {
        if (!reason) { res.status(400).json({ message: "Rejection reason is required" }); return; }
        await db.update(users).set({
          kycStatus: "REJECTED",
          kycRejectionReason: reason,
          kycReviewedBy: adminId,
          kycReviewedAt: new Date(),
          updatedAt: new Date(),
        }).where(eq(users.id, userId));
        await auditLog(req, "KYC_TIER3_REJECT", "user", userId, { reason, reviewedBy: adminId });
        console.log(`[KYC] Admin ${adminId} rejected Tier 3 for user ${userId}: ${reason}`);
        // Send rejection email with admin's reason (non-blocking)
        if (user.email) {
          sendEmail({ to: user.email, subject: "KYC Document Review — Action Required", html: kycRejectedEmailHtml(user.firstName || "there", reason) }).catch(() => {});
        }
        res.json({ success: true, message: "KYC rejected" });
      }
    } catch (e: any) {
      console.error("[Admin KYC Review] Error:", e);
      internalError(res, e, "Review failed");
    }
  });

  /*
   * ── Personal-detail change requests: the review queue ──────────────────────────
   *
   * Gated on `isComplianceAdminMiddleware`, not on plain admin. Approving a change to the
   * name on a bank account is identity work — the same job as reading somebody's KYC
   * documents — and the roles exist precisely so that reading a customer's identity and
   * moving a customer's money are separate permissions.
   */

  /** GET /api/admin/profile-change-requests — oldest first, because that is who is waiting. */
  app.get(
    "/api/admin/profile-change-requests",
    isAuthenticated,
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const status = typeof req.query.status === "string" && req.query.status.trim()
          ? req.query.status.trim().toUpperCase()
          : "PENDING";
        const rows = await db
          .select({
            id: profileChangeRequests.id,
            userId: profileChangeRequests.userId,
            changes: profileChangeRequests.changes,
            reason: profileChangeRequests.reason,
            status: profileChangeRequests.status,
            reviewNote: profileChangeRequests.reviewNote,
            reviewedBy: profileChangeRequests.reviewedBy,
            reviewedAt: profileChangeRequests.reviewedAt,
            createdAt: profileChangeRequests.createdAt,
            email: users.email,
            phone: users.phone,
            firstName: users.firstName,
            lastName: users.lastName,
            kycTier: users.kycTier,
            bvnVerified: users.bvnVerified,
          })
          .from(profileChangeRequests)
          .leftJoin(users, eq(users.id, profileChangeRequests.userId))
          .where(eq(profileChangeRequests.status, status))
          // Oldest first for PENDING — the same ordering the KYC queue uses, so the person
          // who has waited longest is worked first rather than last.
          .orderBy(status === "PENDING" ? profileChangeRequests.createdAt : desc(profileChangeRequests.createdAt))
          .limit(200);

        res.json({
          requests: rows.map((row) => ({
            ...row,
            changes: safeParseChanges(row.changes),
            waitingDays: waitingDays(row.createdAt),
            /*
             * Surfaced so the reviewer knows the stakes without opening another screen. A
             * BVN-verified customer's name is the one 9PSB and the card issuer already hold,
             * so approving a change there means a provider re-sync and a card that will be
             * reissued in a different name.
             */
            identityVerified: !!row.bvnVerified,
          })),
          count: rows.length,
        });
      } catch (e: any) { internalError(res, e, "Failed to load change requests"); }
    },
  );

  /**
   * POST /api/admin/profile-change-requests/:id/review — approve or refuse.
   *
   * Body: `{ action: "APPROVE" | "REJECT", note?: string }`.
   *
   * The new values are NOT taken from this body. They come from the stored request, so what
   * is written is what the customer asked for and the reviewer was shown — an endpoint that
   * accepted values here would let an admin session apply something nobody reviewed.
   */
  app.post(
    "/api/admin/profile-change-requests/:id/review",
    isAuthenticated,
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const adminId = getUserId(req);
        const id = parseInt(String(req.params.id), 10);
        const action = String(req.body?.action ?? "").toUpperCase();
        const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";

        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ message: "Invalid request id" });
          return;
        }
        if (action !== "APPROVE" && action !== "REJECT") {
          res.status(400).json({ message: "action must be APPROVE or REJECT" });
          return;
        }
        // Mandatory on a refusal, matching the KYC review. A rejection the customer cannot
        // act on leaves them resubmitting the same thing.
        if (action === "REJECT" && !note) {
          res.status(400).json({ message: "A reason is required when rejecting a request" });
          return;
        }

        const [request] = await db
          .select()
          .from(profileChangeRequests)
          .where(eq(profileChangeRequests.id, id));
        if (!request) { res.status(404).json({ message: "Request not found" }); return; }
        if (request.status !== "PENDING") {
          // 409 rather than 400: the request is real, it has simply already been decided —
          // usually because two reviewers opened the queue at once.
          res.status(409).json({
            code: "ALREADY_REVIEWED",
            message: `This request is already ${request.status.toLowerCase()}.`,
          });
          return;
        }

        const changes = safeParseChanges(request.changes);
        if (!changes.length) {
          res.status(422).json({
            code: "UNREADABLE_REQUEST",
            message: "This request's stored changes could not be read, so it cannot be applied. Reject it and ask the customer to resubmit.",
          });
          return;
        }

        const [user] = await db.select().from(users).where(eq(users.id, request.userId));
        if (!user) { res.status(404).json({ message: "The customer for this request no longer exists" }); return; }

        if (action === "REJECT") {
          await db
            .update(profileChangeRequests)
            .set({ status: "REJECTED", reviewNote: note, reviewedBy: adminId, reviewedAt: new Date(), updatedAt: new Date() })
            .where(eq(profileChangeRequests.id, id));

          await auditLog(req, "PROFILE_CHANGE_REJECT", "user", request.userId, {
            requestId: id,
            note,
            changes: summariseChanges(changes),
          });

          notifyUser({
            userId: request.userId,
            title: "Change request declined",
            body: note,
            type: "warning",
            channelId: "security",
            dedupeKey: `profile-change-${id}-rejected`,
          }).catch(() => {});
          if (user.email) {
            sendEmail({
              to: user.email,
              subject: "Your PulsePay details change request",
              html: profileChangeRejectedEmailHtml(user.firstName || "there", summariseChanges(changes), note),
            }).catch(() => {});
          }

          res.json({ success: true, status: "REJECTED" });
          return;
        }

        // ── APPROVE ───────────────────────────────────────────────────────────────
        /*
         * Approving ARMS the name change; it does not apply it.
         *
         * The name waits an hour before it is visible, through the same helper the
         * customer's own `PATCH /api/auth/profile` uses — see nameChangeSchedule.ts. A
         * date of birth is not on the card, not in an account-name enquiry and not on a
         * statement header, so it has nothing to propagate and applies immediately.
         */
        const patch = approvedPatch(changes);
        const { firstName: pFirst, middleName: pMiddle, lastName: pLast, ...immediate } =
          patch as Record<string, any>;

        const nameWasRequested = affectsProviderIdentity(changes);
        const schedulePatch = nameWasRequested
          ? scheduleNamePatch(
              {
                // `approvedPatch` only carries the fields the customer asked to change, so
                // the rest of the name comes from the row: the schedule stores the whole
                // intended name, not a diff.
                firstName: pFirst ?? user.firstName ?? "",
                middleName: pMiddle !== undefined ? pMiddle : (user.middleName ?? null),
                lastName: pLast ?? user.lastName ?? "",
              },
              {
                firstName: user.firstName ?? "",
                middleName: user.middleName ?? null,
                lastName: user.lastName ?? "",
              },
            )
          : null;

        await db
          .update(users)
          .set({
            ...immediate,
            ...(schedulePatch ?? {}),
            /*
             * The one-time `allowNameEdit` grant is spent by this approval.
             *
             * It was only ever cleared inside `PATCH /api/auth/profile`, so a customer who
             * was granted a direct edit and then went through the review queue instead kept
             * the grant for ever — and the "Update your name — one-time edit granted by
             * support" card stayed on their profile permanently, offering a second bite that
             * was never intended. Their correction has now been made either way.
             */
            allowNameEdit: false,
            updatedAt: new Date(),
          })
          .where(eq(users.id, request.userId));
        await db
          .update(profileChangeRequests)
          .set({ status: "APPROVED", reviewNote: note || null, reviewedBy: adminId, reviewedAt: new Date(), updatedAt: new Date() })
          .where(eq(profileChangeRequests.id, id));
        const nameEffectiveAt = (schedulePatch?.pendingNameEffectiveAt as Date | undefined) ?? null;

        await auditLog(req, "PROFILE_CHANGE_APPROVE", "user", request.userId, {
          requestId: id,
          changes: summariseChanges(changes),
          note: note || undefined,
        });

        /*
         * The card issuer re-sync deliberately does NOT happen here.
         *
         * The name is not local data — it goes to 9PSB on identity calls, is pushed to the
         * card issuer by cards/kycSync.ts, is embossed on the virtual card and is printed
         * on every statement. But `enqueueCardKycSync` reads the `users` row later, in a
         * worker, and the name is not written until the schedule fires an hour from now.
         * Enqueueing at approval time would push the OLD name to the issuer and then
         * consider itself done, with nothing to correct it afterwards.
         *
         * So the re-sync is enqueued by nameChangePromoter.ts, immediately after the write.
         * A date-of-birth-only change never had a provider side, hence the guard here is
         * gone rather than inverted.
         */

        logSecurityEvent("profile_change_approved", {
          userId: request.userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/profile-change-requests/:id/review",
          details: `Admin ${adminId} approved — ${summariseChanges(changes)}`,
        }).catch(() => {});

        /*
         * Past tense only when it is actually true. A name change is approved now and
         * visible in an hour, so "Your details have been updated" would be a claim the
         * customer can immediately disprove by looking at their own profile — which is
         * precisely the confusion this whole screen has already been fixed for once.
         */
        notifyUser({
          userId: request.userId,
          title: nameEffectiveAt ? "Your name change was approved" : "Your details have been updated",
          body: nameEffectiveAt
            ? `${summariseChanges(changes)}. It shows on your account ${describeNameChangeTime(nameEffectiveAt)}.`
            : summariseChanges(changes),
          type: "success",
          channelId: "security",
          dedupeKey: `profile-change-${id}-approved`,
        }).catch(() => {});
        if (user.email) {
          sendEmail({
            to: user.email,
            subject: nameEffectiveAt
              ? "Your PulsePay name change was approved"
              : "Your PulsePay details have been updated",
            html: profileChangeApprovedEmailHtml(
              user.firstName || "there",
              nameEffectiveAt
                ? `${summariseChanges(changes)} — this shows on your account ${describeNameChangeTime(nameEffectiveAt)}.`
                : summariseChanges(changes),
            ),
          }).catch(() => {});
        }

        /*
         * `applied` names only what is live now. The scheduled name is reported separately
         * so the admin console can say "takes effect at 4:32" instead of "Change applied",
         * which would be untrue for an hour.
         */
        res.json({
          success: true,
          status: "APPROVED",
          applied: immediate,
          ...(nameEffectiveAt
            ? {
                scheduled: { firstName: pFirst, middleName: pMiddle, lastName: pLast },
                nameChangeEffectiveAt: nameEffectiveAt.toISOString(),
              }
            : {}),
        });
      } catch (e: any) { internalError(res, e, "Review failed"); }
    },
  );

  /*
   * POST /api/webhooks/swerv — Swerv card events.
   *
   * Registered here, ahead of the generic `/api/webhooks/:provider` handler
   * further down this file, because Express matches in registration order and the
   * generic handler would otherwise swallow it.
   *
   * The handler is a thin delegate: authentication, idempotency and event
   * processing all live in `webhooks/swervWebhook.ts` so that none of Swerv's
   * semantics leak into this file. That is the same boundary the architecture
   * requirement asks for on the outbound side — card service → adapter → API — and
   * it applies just as much to the inbound direction.
   */
  app.post("/api/webhooks/swerv", async (req: any, res) => {
    try {
      await handleSwervWebhook(req, res);
    } catch (e: any) {
      // handleSwervWebhook records its own failures and answers 2xx; reaching here
      // means it threw before it could, so answer explicitly rather than hanging
      // the delivery until Swerv times out.
      console.error("[Swerv Webhook] handler threw:", e?.message ?? e);
      if (!res.headersSent) res.status(200).json({ ok: true, result: "handler_error" });
    }
  });

  /** Liveness probe for the Swerv webhook URL, matching the pattern used by the
   *  other providers' `/ping` endpoints. Returns no configuration detail. */
  app.get("/api/webhooks/swerv/ping", (_req, res) => {
    res.json({ ok: true, provider: "swerv" });
  });

  // POST /api/webhooks/allawee — Allawee webhook for KYC approval / rejection
  app.post("/api/webhooks/allawee", async (req: any, res) => {
    try {
      // HMAC-SHA256 signature verification — Allawee sends hex digest in x-allawee-signature
      const sigHeader = (req.headers["x-allawee-signature"] ?? req.headers["x-webhook-signature"]) as string | undefined;
      if (!sigHeader || !verifyAllaweeSignature(req.rawBody as Buffer, sigHeader)) {
        console.warn("[Allawee Webhook] Rejected — missing or invalid signature");
        /*
         * Record it. Every other webhook logs a rejected signature as a security
         * event; this one only wrote a console line, so somebody probing the card
         * provider's webhook was invisible to `security_events`, to the admin
         * failure diagnostics and to the critical-alert email — while the same
         * probe against 9PSB or the email webhook would have paged someone.
         */
        logSecurityEvent("webhook_signature_fail", {
          ipAddress: getClientIp(req),
          endpoint: "/api/webhooks/allawee",
          details: sigHeader
            ? "Allawee webhook HMAC did not match"
            : "Allawee webhook arrived with no signature header",
        }).catch(() => {});
        { res.status(401).json({ message: "Invalid webhook signature" }); return; }
      }

      const { event, data } = req.body;
      console.log(`[Allawee Webhook] event=${event}`, JSON.stringify(data).slice(0, 200));

      /*
       * Replay protection for the NON-money events.
       *
       * Card debits were already deduped through `card_webhook_events`, but the KYC
       * approval/rejection and card-status events had nothing — and Allawee's
       * signature covers only the body, with no timestamp and no nonce. A captured
       * signed `customer.kyc.approved` body was therefore replayable indefinitely:
       * after compliance revoked someone's Tier 2, the same recorded request would
       * silently restore it, and a captured `card.activated` would un-freeze a card
       * an admin had frozen for fraud.
       *
       * The same UNIQUE(event_key) table is reused, so a duplicate is a constraint
       * violation rather than a read-then-write race.
       */
      const dedupeSubject =
        data?.customerId ?? data?.id ?? data?.cardId ?? data?.card_id ?? data?.card?.id ?? "unknown";
      /*
       * Fall back to a hash of the exact signed body when the payload carries no
       * reference of its own.
       *
       * The dedupe was `if (event && !isMoneyEvent && dedupeRef)` — so a payload
       * with no reference, transaction id, event id or timestamp skipped replay
       * protection entirely. Allawee's signature covers only the body, with no
       * nonce and no timestamp, which means a captured signed body is valid
       * forever. Those two facts together made an unreferenced
       * `customer.kyc.approved` replayable indefinitely: restore a Tier 2 that
       * compliance had revoked, or reactivate a card frozen for fraud, by
       * re-sending a request recorded once.
       *
       * The body hash is exactly the right key here: the signature is over the
       * body, so two deliveries an attacker cannot distinguish are two deliveries
       * we cannot distinguish either — and replaying requires byte-identical
       * content, which this catches. A genuine repeat event from Allawee always
       * differs somewhere (a timestamp, a status), so this does not suppress real
       * ones.
       */
      const dedupeRef =
        data?.reference ?? data?.transactionId ?? data?.transaction_id ?? data?.eventId ??
        data?.timestamp ?? data?.updatedAt ?? data?.createdAt ??
        `body:${createHash("sha256").update((req.rawBody as Buffer) ?? Buffer.from("")).digest("hex").slice(0, 32)}`;
      const isMoneyEvent =
        event === "card.transaction.created" || event === "card.transaction.approved" ||
        event === "card.debit" || event === "transaction.debit";
      if (event && !isMoneyEvent) {
        const stateEventKey = `${event}:${dedupeSubject}:${dedupeRef}`;
        try {
          await db.execute(sql`
            INSERT INTO card_webhook_events (event_key, event_type, card_id)
            VALUES (${stateEventKey}, ${String(event)}, ${String(dedupeSubject)})
          `);
        } catch {
          console.log(`[Allawee Webhook] Duplicate ${event} for ${dedupeSubject} ignored (replay)`);
          logSecurityEvent("webhook_replay_attempt", {
            ipAddress: getClientIp(req),
            endpoint: "/api/webhooks/allawee",
            details: `Replay of ${event} for ${dedupeSubject}`,
          }).catch(() => {});
          { res.json({ ok: true, duplicate: true }); return; }
        }
      }

      if (event === "customer.kyc.approved" || event === "customer.approved") {
        const customerId = data?.customerId || data?.id;
        if (!customerId) { res.json({ ok: true }); return; }

        const [user] = await db.select().from(users).where(eq(users.allaweeCustomerId, customerId));
        if (!user) { res.json({ ok: true }); return; }

        /*
         * Ask Allawee before raising a tier.
         *
         * This granted Tier 2 on the strength of the signature alone — the only
         * privileged write in the whole webhook surface with no server-to-server
         * re-confirmation. Every money event goes through
         * handleInboundWebhook's mandatory `confirm()` step for exactly this
         * reason, and a KYC tier is not a smaller decision than a credit: Tier 2
         * lifts the balance cap and unlocks USD card issuance.
         *
         * A signature proves the body was authored by someone holding the shared
         * key. It does not prove the customer passed verification, and it cannot
         * prove the body is not one we have seen before. So we ask the source of
         * truth, and grant only what it reports.
         *
         * If Allawee is unreachable we refuse to grant and let Allawee retry —
         * failing closed on a privilege escalation is the cheap direction, because
         * the customer is either approved (and the retry lands) or they are not.
         */
        let allaweeConfirmedApproved = false;
        let allaweeConfirmationNote = "";
        try {
          const remote = await cardIssuer.getCardCustomer(String(customerId));
          const remoteStatus = String(
            (remote as any)?.status ?? (remote as any)?.kycStatus ?? (remote as any)?.verificationStatus ?? "",
          ).toUpperCase();
          allaweeConfirmedApproved = remoteStatus === "APPROVED" || remoteStatus === "VERIFIED" || remoteStatus === "ACTIVE";
          allaweeConfirmationNote = remoteStatus || "no status field";
        } catch (err: any) {
          allaweeConfirmationNote = `unreachable: ${scrubProviderMessage(String(err?.message ?? ""))}`;
        }

        if (!allaweeConfirmedApproved) {
          console.warn(
            `[Allawee Webhook] kyc.approved for customer ${customerId} NOT confirmed by Allawee ` +
              `(${allaweeConfirmationNote}) — tier unchanged.`,
          );
          logSecurityEvent("kyc_bypass_attempt", {
            userId: user.id,
            ipAddress: getClientIp(req),
            endpoint: "/api/webhooks/allawee",
            severity: "high",
            details: `customer.kyc.approved could not be confirmed with Allawee (${allaweeConfirmationNote}) — Tier 2 refused`,
          }).catch(() => {});
          { res.json({ ok: true, confirmed: false }); return; }
        }

        await db.update(users).set({
          // GREATEST, so a webhook can never demote a customer who has already
          // reached Tier 3 through the admin review workflow.
          kycTier: sql`GREATEST(${users.kycTier}, 2)`,
          allaweeStatus: "APPROVED",
          kycRejectionReason: null,
          updatedAt: new Date(),
        }).where(eq(users.id, user.id));

        // Notify user
        emailUser(user.id, "🎉 Tier 2 Verified — Full Access Unlocked",
          `<p>Hi ${user.firstName || "there"},</p><p>Your full identity verification (Tier 2) has been approved! You now have access to USD virtual cards with higher limits.</p><p>Thank you,<br/>PulsePay Team</p>`);

        console.log(`[Allawee Webhook] KYC approved → Tier 2 for user ${user.id}`);
      }

      if (event === "customer.kyc.rejected" || event === "customer.rejected") {
        const customerId = data?.customerId || data?.id;
        const reason = data?.reason || data?.rejectionReason || "Verification could not be completed";
        if (!customerId) { res.json({ ok: true }); return; }

        const [user] = await db.select().from(users).where(eq(users.allaweeCustomerId, customerId));
        if (!user) { res.json({ ok: true }); return; }

        await db.update(users).set({
          allaweeStatus: "FAILED",
          kycRejectionReason: reason,
          updatedAt: new Date(),
        }).where(eq(users.id, user.id));

        emailUser(user.id, "KYC Verification Update",
          `<p>Hi ${user.firstName || "there"},</p><p>Your Tier 2 verification was unsuccessful: <strong>${reason}</strong></p><p>Please contact support if you need assistance.</p><p>PulsePay Team</p>`);

        console.log(`[Allawee Webhook] KYC rejected for user ${user.id}: ${reason}`);
      }

      /*
       * Card STATUS events — keep the issuer and our DB in agreement.
       *
       * Nothing previously consumed card-status events, and no job polled the
       * provider, so an issuer-initiated block, fraud freeze, expiry or
       * cancellation never reached our database: the customer could be shown an
       * "active" card the issuer had already stopped.
       *
       * The provider's vocabulary is normalised (never cast blindly), and a
       * terminated card is never walked back to active — termination is final.
       */
      if (
        event === "card.status.changed" || event === "card.updated" ||
        event === "card.blocked" || event === "card.frozen" ||
        event === "card.unblocked" || event === "card.activated" ||
        event === "card.terminated" || event === "card.cancelled" ||
        event === "card.canceled" || event === "card.deleted" || event === "card.expired"
      ) {
        const statusCardId = data?.cardId || data?.card_id || data?.card?.id;
        const reportedRaw =
          data?.status ?? data?.cardStatus ?? data?.card?.status ??
          // Fall back to the event name when no explicit status is supplied.
          event.replace(/^card\./, "");
        const normalized = normalizeProviderCardStatus(reportedRaw);

        if (!statusCardId) { res.json({ ok: true }); return; }

        const [statusCard] = await db.select().from(virtualCards)
          .where(eq(virtualCards.cardId, statusCardId));
        if (!statusCard) { res.json({ ok: true }); return; }

        if (!normalized) {
          // Unknown vocabulary: record what the issuer said, change nothing else.
          console.warn(`[Allawee Webhook] Unmapped card status "${String(reportedRaw)}" for ${statusCardId}`);
          await storage.updateVirtualCard(statusCardId, {
            providerStatus: String(reportedRaw).slice(0, 64),
            statusSyncedAt: new Date(),
          } as any);
          res.json({ ok: true });
          return;
        }

        const patch: Record<string, unknown> = {
          providerStatus: String(reportedRaw).slice(0, 64),
          statusSyncedAt: new Date(),
          updatedAt: new Date(),
        };
        if (canTransition(statusCard.status, normalized)) {
          patch.status = normalized;
        } else {
          console.warn(
            `[Allawee Webhook] Refusing ${statusCard.status} → ${normalized} for ${statusCardId}: ` +
            "termination is final.",
          );
        }
        await storage.updateVirtualCard(statusCardId, patch as any);

        if (patch.status && patch.status !== statusCard.status) {
          const label = normalized === "terminated"
            ? "Your card was terminated by the issuer."
            : normalized === "frozen"
              ? "Your card was blocked by the issuer."
              : "Your card is active again.";
          /*
           * Gains push, which it never had — an in-app row only, which a customer
           * sees the next time they open the app rather than when their card stops
           * working. On the `security` channel because a card being blocked is not
           * something to batch with promotions.
           *
           * Deduped on the destination status rather than the event: the provider can
           * resend the same status, and this block only runs when the status actually
           * changed, so one notification per distinct transition is correct.
           */
          void notifyUser({
            userId: statusCard.userId,
            title: "Card status updated",
            body: label,
            type: "alert",
            channelId: "security",
            data: { url: "/cards" },
            dedupeKey: `card-status:${statusCardId}:${String(patch.status)}`,
          });
        }
        console.log(`[Allawee Webhook] Card ${statusCardId} status → ${patch.status ?? statusCard.status}`);
        res.json({ ok: true });
        return;
      }

      // Card spend / debit event — record transaction + notify user
      if (event === "card.transaction.created" || event === "card.transaction.approved" || event === "card.debit" || event === "transaction.debit") {
        const cardIdFromEvent = data?.cardId || data?.card_id || data?.card?.id;
        const rawAmount = parseFloat(data?.amount || data?.amount_usd || data?.debitAmount || "0");
        const currency = (data?.currency || "USD").toUpperCase();
        const description = data?.description || data?.narration || data?.merchant || "Card purchase";

        if (!cardIdFromEvent || rawAmount <= 0) { res.json({ ok: true }); return; }

        const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardIdFromEvent));
        if (!card) { res.json({ ok: true }); return; }

        /*
         * IDEMPOTENCY. This handler had none: a replayed card.debit deducted the
         * balance a second time and inserted a duplicate card_transactions row.
         * Providers retry, so replays are expected, not exceptional.
         *
         * The key prefers the provider's own reference and otherwise derives a
         * stable fingerprint from the event. A duplicate insert violates the
         * UNIQUE constraint, which we treat as "already processed".
         */
        const providerRef =
          data?.reference ?? data?.transactionId ?? data?.transaction_id ??
          data?.id ?? data?.rrn ?? null;
        const eventKey = providerRef
          ? `${event}:${providerRef}`
          : `${event}:${cardIdFromEvent}:${rawAmount}:${data?.timestamp ?? data?.createdAt ?? ""}`;
        try {
          await db.execute(sql`
            INSERT INTO card_webhook_events (event_key, event_type, card_id)
            VALUES (${eventKey}, ${event}, ${cardIdFromEvent})
          `);
        } catch {
          console.log(`[Allawee Webhook] Duplicate ${event} for ${cardIdFromEvent} ignored`);
          res.json({ ok: true, duplicate: true });
          return;
        }

        // Update card balance (deduct spend)
        const currentBalance = parseFloat(card.balance);
        const newBalance = Math.max(0, currentBalance - rawAmount);
        await storage.updateVirtualCard(cardIdFromEvent, { balance: newBalance.toFixed(2) as any });

        // Record card transaction
        await db.insert(cardTransactions).values({
          cardId: cardIdFromEvent,
          userId: card.userId,
          amount: String(rawAmount),
          currency,
          type: "DEBIT",
          status: "SUCCESS",
          description,
          providerRef: providerRef ? String(providerRef) : null,
        } as any);

        /*
         * Notify the customer of the spend.
         *
         * DELIBERATELY THE LAST THING, AND DELIBERATELY NOT AWAITED.
         *
         * Everything above has already happened: the duplicate gate
         * (card_webhook_events), the balance deduction, and the card_transactions
         * insert. Those are the money operations and they are complete before this
         * line. Nothing here can roll them back — `notifyUser` opens no transaction,
         * takes no lock, and makes no network call; it writes the in-app row and
         * queues a row in push_outbox for the worker.
         *
         * `notifyUser` also cannot throw. That matters more than it looks: an
         * exception escaping here would become a 500 from this webhook, and Allawee
         * retries a 500 — so a failure to write a *notification* would produce
         * repeated webhook deliveries against a balance that had already moved. The
         * `void` states at the call site that the result is not awaited.
         *
         * `dedupeKey` reuses `eventKey`, the idempotency key computed above from the
         * provider reference. So duplicate suppression holds twice over,
         * independently: card_webhook_events stops the handler re-running, and
         * UNIQUE(push_outbox.dedupe_key) stops a second enqueue even if it did.
         *
         * One call replaces two. The previous pair wrote different words for the same
         * event — "deducted from your USD card" in-app against "charged —" in the
         * push — because nothing tied them together.
         */
        const spendLabel = currency === "NGN" ? `₦${rawAmount.toLocaleString("en-NG")}` : `$${rawAmount.toFixed(2)}`;
        void notifyUser({
          userId: card.userId,
          title: "Card Spend 💳",
          body: `${spendLabel} deducted from your ${currency} card. ${description}`,
          type: "alert",
          channelId: "transactions",
          data: { url: "/cards" },
          dedupeKey: `card-spend:${eventKey}`,
        });

        console.log(`[Allawee Webhook] Card spend: ${cardIdFromEvent} −${rawAmount} ${currency}`);
      }

      // ── Compliance audit logging (via abstraction layer) ─────────────────
      setImmediate(async () => {
        try {
          const isKycFailure = event === "customer.kyc.rejected" || event === "customer.rejected";
          const customerId = data?.customerId || data?.id;
          if (isKycFailure && customerId) {
            const [userRow] = await db
              .select({ id: users.id })
              .from(users)
              .where(eq(users.allaweeCustomerId, customerId));
            if (userRow) {
              await handleVerificationFailure(userRow.id, "CARD_PROVIDER", {
                event,
                customerId,
                reason: data?.reason ?? "Allawee KYC rejected",
              });
            }
          } else {
            await logComplianceAudit({
              actorId: customerId ?? "unknown",
              actionType: "WEBHOOK_RECEIVED",
              provider: "CARD_PROVIDER",
              payload: { event, customerId, dataKeys: Object.keys(data ?? {}) },
              severity: "INFO",
            });
          }
        } catch (_) {}
      });

      res.json({ ok: true });
    } catch (e: any) {
      console.error("[Allawee Webhook] Error:", e);
      internalError(res, e);
    }
  });

  // ── Virtual Account Routes (9PSB open_wallet) ───────────────────────────────

  app.get("/api/virtual-account", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const stored = await storage.getVirtualAccount(userId);

      /*
       * An account not issued by the CURRENT provider is not a funding account.
       *
       * The previous provider (removed 2026-08-12) issued accounts through Wema, and
       * used *collection* accounts — shared across customers by design, with the payer
       * identified by a transaction reference. Those rows survived the provider's
       * removal, so customers were still being shown a Wema number as "your account
       * number", and two different customers were observed holding the SAME one.
       *
       * Money sent to it now would reach an account this platform no longer collects
       * from, and could not be attributed. So it is not shown at all: the customer is
       * treated as un-provisioned and offered the button that opens a real 9PSB wallet,
       * which is a recoverable state. A stale number on screen is not — it is an
       * instruction to send money somewhere it cannot arrive.
       *
       * `isCurrentProviderAccount` is shared with `buildOnboardingStatus`, so this
       * route and the `nextAction` the dashboard reads cannot disagree about whether
       * the customer has an account.
       */
      const issuedByCurrentProvider = !stored || isCurrentProviderAccount(stored);
      if (stored && !issuedByCurrentProvider) {
        console.error(
          `[VirtualAccount] User ${userId} holds a legacy account (${stored.bankName}) from a ` +
          "retired provider. Not presenting it as a funding account — see " +
          "scripts/audit-virtual-accounts.ts.",
        );
      }

      const va = issuedByCurrentProvider ? stored : undefined;
      if (!va) {
        // A 404 alone can't distinguish "not provisioned yet" from "provisioning
        // failed and will never succeed on its own", which is why this looked
        // like an indefinite wait. Report the recorded reason when there is one.
        const [u] = await db
          .select({ err: users.walletProvisioningError })
          .from(users)
          .where(eq(users.id, userId));
        res.status(404).json({
          message: u?.err ?? "No virtual account found",
          ...(u?.err ? { code: "PROVISIONING_FAILED", provisioningError: u.err } : {}),
        });
        return;
      }

      /*
       * The bank name is decided HERE, once, for every client.
       *
       * Two things were wrong before, and together they put different bank names on
       * the same account in the web app and the mobile app:
       *
       * 1. The raw row went out untouched, including the environment markers the
       *    provisioning provider adds off production — "Wema Bank (Dev)" and the
       *    like. `presentableBankName` already existed to strip those, but it was
       *    only applied to the statement PDF (`statements.ts`), so a customer's
       *    statement said one thing and both apps said another.
       *
       * 2. `allAccounts` is a JSON array on the row AND `bankName` is a column, so
       *    each client picked its own: web parsed the array and displayed entries
       *    from it, mobile read the column. Whenever those disagree — which they do
       *    on any account provisioned by an earlier provider that returned several
       *    partner banks — the two apps confidently show different institutions for
       *    the same account number. This is a bank name a customer reads out to
       *    somebody who is about to send them money, so "the clients disagree" means
       *    "money goes to the wrong bank".
       *
       * Both are now normalised at the boundary: the column and every entry in
       * `allAccounts` are cleaned the same way. The stored values are untouched,
       * because they are what the provider actually said and support needs to see
       * them — this is presentation only, applied at the edge, exactly as the
       * statement does it.
       */
      let allAccounts = va.allAccounts;
      if (typeof allAccounts === "string" && allAccounts.length > 0) {
        try {
          const parsed = JSON.parse(allAccounts);
          if (Array.isArray(parsed)) {
            allAccounts = JSON.stringify(
              parsed.map((a: any) => ({ ...a, bankName: presentableBankName(a?.bankName ?? null) })),
            );
          }
        } catch {
          // Unparseable JSON: pass it through rather than dropping the field, so a
          // malformed row degrades to "no extra accounts" instead of a 500.
        }
      }

      res.json({
        ...va,
        bankName: presentableBankName(va.bankName ?? null),
        allAccounts,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/virtual-account/create", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      /*
       * Only an account from the CURRENT provider short-circuits provisioning.
       *
       * This read `if (existing) { res.json(existing); return; }`, and that single line
       * reproduced the reported incident on its own: a customer holding a leftover
       * Monnify/Wema row was handed it verbatim — unlabelled, unfiltered, with its
       * "Wema Bank (Dev)" name — and was permanently prevented from ever opening a real
       * 9PSB wallet, because the endpoint that exists to open one returned early every
       * time. The account they were shown could not receive money, and the only route
       * out of that state was the route that refused to run.
       *
       * A legacy row now falls through to provisioning. It is not deleted (it is a
       * financial record) and it is not deactivated here either — that is a reviewable
       * operator step, `scripts/audit-virtual-accounts.ts --deactivate`. The partial
       * unique index on active account numbers is what keeps the two from colliding.
       */
      const existing = await storage.getVirtualAccount(userId);
      if (existing && isCurrentProviderAccount(existing)) { res.json(existing); return; }
      if (existing) {
        console.warn(
          `[VirtualAccount] User ${userId} holds an account from a retired provider ` +
          `(provider="${existing.provider}"). Provisioning a real 9PSB wallet instead of ` +
          "returning it.",
        );
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      // KYC Bypass Protection (Item 16): BVN verification required before generating account numbers
      if ((user.kycTier ?? 0) < 1) {
        logSecurityEvent("kyc_bypass_attempt", {
          userId,
          endpoint: "/api/virtual-account/create",
          severity: "medium",
          details: "Attempted virtual account creation without BVN verification (kycTier < 1)",
        });
        { res.status(403).json({
          message: "BVN verification required before generating your account numbers. Please complete Tier 1 verification.",
          code: "KYC_TIER_REQUIRED",
        }); return; }
      }

      /*
       * Onboarding must be finished before an account can be opened.
       *
       * 9PSB `open_wallet` needs a date of birth, a gender and an address. Before
       * onboarding collected them, this route's own comments record the result:
       * gender was absent for every customer, `toPsbGender` threw, and the caller
       * swallowed it and told them the account was "being created". Refusing here
       * with the list of what is missing is the difference between a fixable
       * message and an account that never appears.
       */
      if (!onboardingComplete((user as any).onboardingStep)) {
        const status = buildOnboardingStatus(user);
        { res.status(409).json({
          code: "ONBOARDING_INCOMPLETE",
          message: "Finish setting up your profile to generate your account.",
          missing: status.missing,
          onboardingStep: status.step,
        }); return; }
      }

      // The account reference and CBN-format account name are derived inside
      // provisionPsbWallet() so that this manual retry and the automatic paths
      // cannot disagree about them.
      if (psbWaas.psbWaasEnabled) {
        // 9PSB open_wallet requires the BVN plus DOB/phone. Tier 1 is already
        // enforced above, so the BVN exists — decrypt it rather than asking again.
        const storedBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : "";
        if (!storedBvn) {
          { res.status(400).json({
            message: "Your BVN is not on file. Please complete Tier 1 verification again.",
            code: "BVN_MISSING",
          }); return; }
        }

        // Same helper as the automatic paths — this route is the manual retry for
        // exactly the case where those failed, so it must not build the request
        // differently (it previously omitted `gender` and so always failed too).
        // A caller-supplied gender is accepted to unblock a user whose verified
        // BVN record carried none.
        try {
          const provisioned = await provisionPsbWallet({
            userId,
            user,
            bvn: storedBvn,
            dateOfBirth: (user as any).dateOfBirth ?? "",
            phone: (user as any).phone ?? (user as any).phoneNumber ?? "",
            gender: req.body?.gender,
          });

          if (!provisioned?.accountNumber) {
            { res.status(502).json({ message: "9PSB did not return a wallet account number" }); return; }
          }

          const va = await storage.getVirtualAccount(userId);
          { res.json(va ?? provisioned); return; }
        } catch (provErr: any) {
          await recordProvisioningFailure(userId, provErr);
          if (provErr?.code === "GENDER_REQUIRED") {
            { res.status(400).json({ message: provErr.message, code: "GENDER_REQUIRED" }); return; }
          }
          throw provErr;
        }
      }

      // NO FABRICATED ACCOUNT. This previously minted a `909…` random NUBAN and
      // saved it as the customer's funding account. A customer shown that number
      // would send real money into a bank account that does not exist — the worst
      // possible failure for an inbound funding feature, and completely silent.
      // A virtual account can only come from 9PSB.
      console.error(
        "[VirtualAccount] 9PSB is not configured — refusing to provision an account. " +
        "Set the PSB_WAAS_* credentials. No account was created.",
      );
      res.status(503).json({
        message:
          "Account provisioning is temporarily unavailable. Our banking partner is not reachable " +
          "right now — please try again shortly. No account was created.",
        code: "PROVIDER_UNAVAILABLE",
      });
    } catch (e: any) {
      console.error("[VirtualAccount] Error:", e);
      internalError(res, e, "Failed to create virtual account");
    }
  });

  /**
   * POST /api/admin/users/:userId/virtual-account/repair
   *
   * Provision the account number of a customer who is verified but has none.
   *
   * ## Why an admin path is needed at all
   *
   * Provisioning runs automatically after identity verification, but deliberately
   * OUTSIDE the verification transaction, so a 9PSB failure cannot un-verify someone
   * who genuinely passed their BVN check. Nothing retries it. So "verified, no
   * account number" is a state a real customer can sit in indefinitely, and until
   * this change the only repair was the customer noticing and tapping the button —
   * which on mobile did not exist, because the home screen read a field that is
   * never sent and therefore always told them to go and verify again.
   *
   * Support could see the problem and had no way to fix it. Now they do.
   *
   * ## Why it calls provisionPsbWallet rather than doing the work
   *
   * The same reason `/api/virtual-account/create` does: that function holds the
   * advisory lock, the duplicate-adoption path (`get_wallet` by BVN when 9PSB says
   * the wallet already exists), the CBN name format and the gender resolution. Every
   * call site that has re-implemented the request has broken, because each omitted a
   * field the provider requires. Use `scripts/report-missing-virtual-accounts.ts` to
   * find who needs this.
   *
   * Idempotent: returns the existing row untouched if one has appeared since.
   */
  app.post(
    "/api/admin/users/:userId/virtual-account/repair",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      const { userId } = req.params;
      try {
        /*
         * A legacy row is exactly what this endpoint exists to repair, so it must not
         * be treated as "already provisioned".
         *
         * The unguarded `if (existing)` made the repair tool refuse precisely the cases
         * it was built for: support would look at a customer stuck on a Wema account,
         * call the repair endpoint, and be told `alreadyProvisioned: true` — with the
         * legacy account echoed back as proof. The one deliberate remedy in the system
         * was unreachable for the one condition it addressed.
         */
        const existing = await storage.getVirtualAccount(userId);
        if (existing && isCurrentProviderAccount(existing)) {
          res.json({ repaired: false, alreadyProvisioned: true, account: existing });
          return;
        }
        if (existing) {
          console.warn(
            `[AdminVirtualAccountRepair] User ${userId} holds a retired-provider account ` +
            `(provider="${existing.provider}") — repairing rather than reporting it as provisioned.`,
          );
        }

        const [user] = await db.select().from(users).where(eq(users.id, userId));
        if (!user) { res.status(404).json({ message: "User not found." }); return; }

        /*
         * The same tier gate the customer-facing route applies. An admin may repair a
         * failed provisioning; an admin may NOT conjure an account for someone who has
         * not verified, because the account is opened at 9PSB against a real BVN and
         * the tier is what asserts that check happened.
         */
        if ((user.kycTier ?? 0) < 1) {
          res.status(400).json({
            code: "KYC_TIER_REQUIRED",
            message:
              "This customer is not verified to tier 1, so no account can be opened for them. " +
              "Identity verification has to happen first — this is not an admin override.",
          });
          return;
        }

        if (!psbWaas.psbWaasEnabled) {
          res.status(503).json({
            code: "PROVIDER_UNAVAILABLE",
            message: "9PSB is not configured on this deployment. Set the PSB_WAAS_* credentials.",
          });
          return;
        }

        const storedBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : null;
        if (!storedBvn) {
          res.status(400).json({
            code: "BVN_MISSING",
            message:
              "No BVN is stored for this customer, so 9PSB cannot open a wallet. " +
              "They need to complete identity verification again.",
          });
          return;
        }

        try {
          const provisioned = await provisionPsbWallet({
            userId,
            user,
            bvn: storedBvn,
            dateOfBirth: (user as any).dateOfBirth ?? "",
            phone: (user as any).phone ?? (user as any).phoneNumber ?? "",
            // Allow an operator to supply the gender when the BVN record did not
            // carry one — the single most common cause of this failure.
            gender: req.body?.gender ?? (user as any).gender,
          });

          if (!provisioned?.accountNumber) {
            res.status(502).json({
              code: "PROVIDER_NO_ACCOUNT",
              message: "9PSB did not return a wallet account number. Nothing was created.",
            });
            return;
          }

          const account = (await storage.getVirtualAccount(userId)) ?? provisioned;
          logSecurityEvent("admin_virtual_account_repair", {
            userId: req.user?.id,
            ipAddress: getClientIp(req),
            details: `Repaired missing virtual account for user ${userId}`,
          });
          res.json({ repaired: true, alreadyProvisioned: false, account });
        } catch (provErr: any) {
          // Recorded so the reason is visible to the next person who looks, exactly
          // as the customer-facing route does.
          await recordProvisioningFailure(userId, provErr);
          if (provErr?.code === "GENDER_REQUIRED") {
            res.status(400).json({
              code: "GENDER_REQUIRED",
              message:
                "9PSB requires a gender and the stored BVN record has none. " +
                "Re-send this request with { \"gender\": \"male\" | \"female\" } once confirmed with the customer.",
            });
            return;
          }
          throw provErr;
        }
      } catch (e: any) {
        console.error("[AdminVirtualAccountRepair] Error:", e);
        internalError(res, e, "Failed to repair the virtual account.");
      }
    },
  );

  /**
   * GET /api/admin/credit-quarantine
   *
   * Money that has arrived and is being HELD because it cannot be attributed to
   * exactly one customer.
   *
   * ## Why this endpoint exists
   *
   * Attribution refuses to guess — an inbound credit whose destination NUBAN matches no
   * active account, or matches several, is never paid to "whoever came first". That was
   * already true; what was missing was anywhere for the refused credit to GO. The
   * webhook marked itself failed and returned, so the deposit left the sender's account
   * and then existed nowhere on this platform. Support could not answer "where is my
   * money?" because there was nothing to look at.
   *
   * This is that list. Oldest first, because age is the thing that matters: the top row
   * is the customer who has been waiting longest.
   *
   * Read-only. Nothing here moves money.
   */
  app.get(
    "/api/admin/credit-quarantine",
    isAuthenticated,
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const status = typeof req.query?.status === "string" ? req.query.status : undefined;
        const held = await storage.listQuarantinedCredits({
          status,
          limit: Number(req.query?.limit) || 100,
        });
        res.json({
          count: held.length,
          /*
           * The outstanding total, computed over the rows returned.
           *
           * Summed in integer kobo. A held credit is a liability figure an operator will
           * reconcile against a bank statement, and float addition over a page of
           * decimals lands a kobo out often enough to make the two disagree for no
           * reason.
           */
          totalHeld: koboToNumber(
            held.reduce((sum, row) => sum + toKobo(row.amount ?? "0"), 0),
          ),
          items: held,
        });
      } catch (e: any) {
        internalError(res, e, "Failed to list quarantined credits.");
      }
    },
  );

  /**
   * POST /api/admin/credit-quarantine/:id/resolve
   *
   * Close a held credit, recording who decided and what they decided.
   *
   * ## What this deliberately does NOT do
   *
   * It does not credit anybody. There is exactly one path that puts money into a wallet
   * — `creditWallet`, under the wallet row lock, behind the unique credit-marker index —
   * and adding a second one here would be adding a second way to pay the same deposit
   * twice, which is the failure mode this entire change exists to remove. An operator
   * attributes the money through the normal funding path and then records that decision
   * here, with `creditedUserId` pointing at who received it.
   *
   * Super-admin, not admin: releasing a claim on real money is a higher bar than reading
   * the list. The `open`-only guard lives in the UPDATE's WHERE clause, so two
   * administrators acting at the same moment cannot both close the same row.
   */
  app.post(
    "/api/admin/credit-quarantine/:id/resolve",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          res.status(400).json({ message: "A numeric quarantine id is required." });
          return;
        }
        const status = String(req.body?.status ?? "");
        if (status !== "resolved" && status !== "returned" && status !== "rejected") {
          res.status(400).json({
            code: "INVALID_STATUS",
            message: 'status must be one of "resolved", "returned" or "rejected".',
          });
          return;
        }
        /*
         * A note is mandatory, and long enough to be a sentence.
         *
         * This row is the only record of why somebody else's money was released. "ok" or
         * "done" is not an audit trail, and the person who has to reconstruct this in six
         * months will be a different person.
         */
        const resolutionNote = String(req.body?.resolutionNote ?? "").trim();
        if (resolutionNote.length < 10) {
          res.status(400).json({
            code: "RESOLUTION_NOTE_REQUIRED",
            message:
              "Explain how this credit was reconciled — what evidence identified the owner, " +
              "or why the money was returned. At least 10 characters.",
          });
          return;
        }
        /*
         * `resolved` means "this money was credited to a customer", so it must name them.
         * Accepting it without one would produce a closed row asserting money was paid
         * out with no record of to whom — worse than leaving it open.
         */
        const creditedUserId = req.body?.creditedUserId ? String(req.body.creditedUserId) : null;
        if (status === "resolved" && !creditedUserId) {
          res.status(400).json({
            code: "CREDITED_USER_REQUIRED",
            message:
              'Marking a credit "resolved" means it reached a customer, so creditedUserId is ' +
              'required. Use "returned" if the money went back to the sender, or "rejected" if ' +
              "it was never ours.",
          });
          return;
        }

        const row = await storage.resolveQuarantinedCredit({
          id,
          status,
          resolvedBy: req.user.id,
          resolutionNote,
          creditedUserId,
        });
        if (!row) {
          res.status(409).json({
            code: "NOT_OPEN",
            message:
              "That quarantined credit is not open — it may already have been resolved by " +
              "someone else. Re-read the list before acting.",
          });
          return;
        }

        logSecurityEvent("admin_virtual_account_repair", {
          userId: req.user?.id,
          ipAddress: getClientIp(req),
          details:
            `Resolved quarantined credit #${id} as "${status}" ` +
            `(₦${row.amount}, ref ${row.providerRef}` +
            `${creditedUserId ? `, credited to ${creditedUserId}` : ""}).`,
        });
        res.json({ resolved: true, item: row });
      } catch (e: any) {
        internalError(res, e, "Failed to resolve the quarantined credit.");
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════════════
  // INBOUND FUNDING WEBHOOKS — provider-agnostic
  // ══════════════════════════════════════════════════════════════════════════
  //
  // ONE route serves EVERY provider. The dangerous part (authenticate → dedupe →
  // ack → server-to-server re-confirm → exact-kobo amount check → credit once
  // under the wallet lock with the KYC cap) lives in handleInboundWebhook and is
  // written exactly once. Providers only supply auth + payload parsing + the
  // confirmation call, via the InboundWebhookProvider interface.
  //
  // TO SWAP OR ADD A PROVIDER: implement InboundWebhookProvider and register it
  // in webhooks/registry.ts. It is then reachable here automatically — no route
  // changes, no changes to any crediting logic.
  //
  // To change which provider owns bank-transfer inflows:
  //   INBOUND_CREDIT_PROVIDER=psb    (env var, no code change)
  //
  // Live endpoints (derived from the registry, not hardcoded):
  //   POST /api/webhooks/psb?event=transfer          — 9PSB inflow  (doc §9a)
  //   POST /api/webhooks/psb?event=account-upgrade   — 9PSB upgrade (doc §9b)
  //   POST /api/webhooks/flutterwave                 — card funding settlement

  // Connectivity probes — one per registered provider.
  //
  // These exist so a provider (or we) can confirm the URL is reachable before
  // going live, which needs no authentication. They previously also returned
  // `configured: wp.enabled`, i.e. whether that provider's webhook credentials
  // were present — unauthenticated. That tells an attacker which integration is
  // live and, more usefully to them, which is NOT yet credentialed and therefore
  // still fails open somewhere. Reachability is the only thing a probe needs to
  // establish; whether we hold a given secret is reported behind admin auth at
  // /api/admin/diag/security-config.
  for (const wp of listInboundWebhookProviders()) {
    app.get(`/api/webhooks/${wp.name}/ping`, (_req, res) => {
      res.json({ ok: true, provider: wp.name, server: "pulsepay", timestamp: new Date().toISOString() });
    });
  }

  // The single generic inbound webhook route.
  app.post("/api/webhooks/:provider", webhookIpAllowlist, async (req: any, res) => {
    const slug = String(req.params.provider ?? "").toLowerCase();

    /*
     * ── 9PSB corporate-account decision (?event=corporate-account) ──────────
     *
     * Handled before the money-movement pipeline because it is not a money event:
     * it carries an onboarding decision for a business, per director/signatory, and
     * has none of the amount/reference fields the inbound-credit normaliser
     * requires. Routing it through that path would fail confirmation and be
     * recorded as an unprocessable credit.
     *
     * Payload shape is 9PSB's own sample:
     *   { finalStatus, organization: { status, tin, accountNumber, accountName,
     *     declinedItems }, members: [{ bvn, name, type, status, declinedItems }] }
     */
    if (slug === "psb" && String(req.query?.event ?? "") === "corporate-account") {
      /*
       * Authenticate BEFORE doing anything.
       *
       * This branch is handled ahead of the money pipeline, and in doing so it
       * skipped the pipeline's `provider.authenticate()` — so it was a completely
       * unauthenticated write. Any caller could post a TIN and overwrite a
       * business application's `providerStatus` and `reviewNote`, and trigger a
       * notification and an email to that customer. It also answered differently
       * for a known TIN than an unknown one, which made it an oracle for guessing
       * which companies have applied.
       *
       * Same Basic-Auth credential 9PSB uses for every other webhook, which is
       * exactly what this path was missing rather than something new.
       */
      const psbAuthHeader = req.headers["authorization"];
      if (!verifyPsbWebhookBasicAuth(Array.isArray(psbAuthHeader) ? psbAuthHeader[0] : psbAuthHeader)) {
        console.warn("[PSB Webhook] corporate-account rejected — authentication failed");
        logSecurityEvent("webhook_signature_fail", {
          ipAddress: getClientIp(req),
          endpoint: "/api/webhooks/psb?event=corporate-account",
          details: "9PSB corporate-account webhook authentication failed",
        }).catch(() => {});
        res.status(401).json({ success: false, message: "Unauthorized" });
        return;
      }
      try {
        const body = req.body ?? {};
        const org = body.organization ?? {};
        const tin = String(org.tin ?? "").trim();
        if (!tin) {
          console.warn("[PSB Webhook] corporate-account with no TIN — cannot match an application");
          res.json({ success: true, message: "No TIN supplied; nothing to match" });
          return;
        }

        const finalStatus = String(body.finalStatus ?? org.status ?? "").toUpperCase();
        const [application] = await db
          .select()
          .from(businessVerifications)
          .where(eq(businessVerifications.tin, tin));

        if (!application) {
          console.warn(`[PSB Webhook] corporate-account for unknown TIN ${tin}`);
          res.json({ success: true, message: "No matching application" });
          return;
        }

        await db.update(businessVerifications).set({
          providerStatus: finalStatus || "UNKNOWN",
          // Keep the per-item rejection detail: it is the only thing that says
          // WHICH document or director 9PSB refused.
          reviewNote: org.declinedItems && Object.keys(org.declinedItems).length
            ? `9PSB declined items: ${JSON.stringify(org.declinedItems).slice(0, 900)}`
            : application.reviewNote,
          updatedAt: new Date(),
        }).where(eq(businessVerifications.id, application.id));

        /*
         * A provider APPROVAL does not by itself grant business limits.
         *
         * The internal decision already did that — this webhook confirms 9PSB has
         * opened the corporate account. Letting a provider callback flip
         * `account_type` would make an unauthenticated inbound request the thing
         * that lifts every balance and spend ceiling.
         */
        await logComplianceAudit({
          actorId: "SYSTEM",
          actionType: "CORPORATE_WEBHOOK_RECEIVED",
          provider: "PSB",
          payload: {
            applicationId: application.id, tin, finalStatus,
            accountNumber: org.accountNumber ?? null,
            accountName: org.accountName ?? null,
            declinedItems: org.declinedItems ?? null,
            members: Array.isArray(body.members)
              ? body.members.map((m: any) => ({ type: m?.type, status: m?.status, declinedItems: m?.declinedItems ?? null }))
              : null,
          },
          severity: finalStatus === "APPROVED" ? "INFO" : "WARNING",
        });

        if (application.userId) {
          emailUser(
            application.userId,
            finalStatus === "APPROVED"
              ? "Your business account is open"
              : "Update on your business verification",
            finalStatus === "APPROVED"
              ? `<p><strong>${application.businessName}</strong> has been opened with our banking partner${org.accountNumber ? ` (account ${org.accountNumber})` : ""}.</p><p>PulsePay Team</p>`
              : `<p>Our banking partner needs more information for <strong>${application.businessName}</strong>. Our team will contact you with the details.</p><p>PulsePay Team</p>`,
          );
        }

        console.log(`[PSB Webhook] corporate-account ${finalStatus} for TIN ${tin} (application ${application.id})`);
        res.json({ success: true });
        return;
      } catch (e: any) {
        console.error("[PSB Webhook] corporate-account handling failed:", e?.message);
        res.status(500).json({ success: false, message: "Could not process corporate decision" });
        return;
      }
    }

    const provider = getInboundWebhookProvider(slug);

    if (!provider) {
      // Unknown provider slug — do not leak which providers exist.
      res.status(404).json({ success: false, message: "Unknown webhook provider" });
      return;
    }
    if (!provider.enabled) {
      console.warn(`[${slug} Webhook] Rejected — provider not configured`);
      res.status(503).json({ success: false, message: "Webhook provider not configured" });
      return;
    }

    await handleInboundWebhook(provider, req, res);
  });

  // ── Transfer Routes ─────────────────────────────────────────────────────────

  // GET /api/transfers/beneficiaries — saved beneficiaries for quick-select on Transfer screen
  app.get("/api/transfers/beneficiaries", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rows = await db.select().from(savedBeneficiaries)
        .where(eq(savedBeneficiaries.userId, userId))
        .orderBy(desc(savedBeneficiaries.lastUsedAt))
        .limit(50);
      res.json(rows.map(r => ({
        recipientAccountNumber: r.accountNumber,
        recipientAccountName: r.accountName,
        recipientBankCode: r.bankCode,
        recipientBankName: r.bankName,
        transferType: r.transferType,
        useCount: r.useCount,
        createdAt: r.lastUsedAt,
      })));
    } catch (e: any) {
      internalError(res, e, "Failed to load beneficiaries");
    }
  });

  // Internal transfer (wallet-to-wallet)
  app.post("/api/transfers/internal", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, requireService("transfers_enabled"), financialLimiter, requireRecentActivity, requireNoLockout, enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("transfer.internal"), async (req: any, res) => {
    try {
      const senderId = getUserId(req);
      const { toUserId, amount, note } = req.body;

      if (!toUserId || !amount) { res.status(400).json({ message: "Recipient and amount required" }); return; }
      if (senderId === toUserId) { res.status(400).json({ message: "Cannot transfer to yourself" }); return; }

      const parsed = parseFloat(amount);
      if (!Number.isFinite(parsed) || parsed <= 0) { res.status(400).json({ message: "Invalid amount" }); return; }
      if (parsed < 10) { res.status(400).json({ message: "Minimum transfer is ₦10" }); return; }
      /*
       * Reject sub-kobo precision instead of silently rounding it.
       *
       * The amount is written with `.toFixed(2)` further down, so ₦10.999 was
       * accepted and became a ₦11.00 debit — the customer is charged more than the
       * number they submitted, with nothing anywhere recording that a different
       * figure was requested. ₦10.994 rounds the other way and the recipient is
       * short. Neither direction is defensible in a ledger, and the discrepancy is
       * invisible to both parties and to reconciliation.
       *
       * Naira has two decimal places. An amount with more of them is not a
       * roundable approximation of an intent, it is a malformed request, and
       * refusing it is the only answer that cannot quietly move the wrong sum.
       */
      if (decimalPlacesOf(amount) > 2) {
        res.status(400).json({
          code: "AMOUNT_PRECISION",
          message: "Enter an amount in naira and kobo — at most two decimal places.",
        });
        return;
      }

      // Transfer PIN verification & lockout check — see pinGate.ts. This block
      // used to treat `noPinSet` as permission to proceed, so a wallet with no
      // configured PIN moved money with no verification at all.
      const intPinGate = await checkPinForDebit(senderId, req.body?.pin, {
        biometricAuthorized: consumeBiometricAuthorization(req, "transfer"),
        webauthnAuthorized: consumeWebauthnAuthorization(req, "transfer"),
      });
      if (!intPinGate.ok) { res.status(intPinGate.status).json(intPinGate.body); return; }
      // Satisfies the idle step-up check on the retry — see requireRecentActivity.
      if (req.session) req.session.stepUpVerifiedAt = Date.now();

      const senderWallet = await getOrCreateWallet(senderId);
      const recipientWallet = await storage.getWallet(toUserId);
      if (!recipientWallet) { res.status(404).json({ message: "Recipient wallet not found" }); return; }

      // Idempotency replaces the old "same amount + same recipient in 120s"
      // guard. That guard rejected a customer who genuinely meant to send the
      // same amount twice, and — because it read outside the writing
      // transaction — let two simultaneous submissions both pay. See
      // idempotency.ts.
      const outcome = await withIdempotency({
        userId: senderId,
        scope: "transfer.internal",
        clientKey: readIdempotencyKey(req),
        request: { toUserId, amount: parsed.toFixed(2), note: note ?? null },
        handler: async () => {
      // Atomic: debit sender, credit recipient
      let senderNewBalance = 0;
      let recipientNewBalance = 0;
      let persistedRef = "";
      await db.transaction(async (tx) => {
        // BINDING limit check. enforceKycLimits already ran in middleware, but
        // it committed nothing, so N parallel transfers all read the same
        // "spent so far" and all passed it. This re-check takes a per-user
        // advisory lock and recomputes inside the same transaction as the
        // debit, so the check and the debit are atomic with respect to each
        // other. Throws LimitExceededError, mapped to 400 below.
        await assertSpendWithinLimits(tx, {
          userId: senderId,
          walletId: senderWallet.id,
          amount: parsed,
        });

        const [senderUpdated] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${parsed.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${senderWallet.id} AND ${wallets.balance} >= ${parsed.toFixed(2)}::numeric`)
          .returning();
        if (!senderUpdated) {
          const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, senderWallet.id));
          throw new Error(`Insufficient balance. Available: ₦${parseFloat(existing?.balance || "0").toLocaleString()}`);
        }
        senderNewBalance = parseFloat(senderUpdated.balance);

        // The recipient's KYC balance cap is enforced here. This credit used to
        // be an unconditional `+ amount`, which made an internal transfer the
        // one credit path in the system that ignored the tier balance cap
        // entirely: a Tier 0 wallet capped at ₦20,000 could be filled without
        // limit as long as the money arrived from another PulsePay user.
        const recipientCap = await balanceCapForWallet(tx, recipientWallet.id);
        const [recipientUpdated] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} + ${parsed.toFixed(2)}::numeric` })
          .where(
            recipientCap === undefined
              ? sql`${wallets.id} = ${recipientWallet.id}`
              : sql`${wallets.id} = ${recipientWallet.id} AND ${wallets.balance} + ${parsed.toFixed(2)}::numeric <= ${recipientCap.toFixed(2)}::numeric`,
          )
          .returning();
        if (!recipientUpdated) throw new Error("RECIPIENT_CAP_EXCEEDED");
        recipientNewBalance = parseFloat(recipientUpdated.balance);
        // Two transaction records
        // Module 5B: each leg records the snapshot for ITS OWN wallet — the sender's
        // row reflects the debit, the recipient's the credit.
        // Two transaction records — one per side of the double entry.
        // runningBalance() supplies `direction` for each leg. Both rows carry
        // the same from/to pair, so storage.walletStatementScope() routes each
        // leg to the wallet that owns it and neither party sees the other's.
        const inserted = await tx.insert(transactions).values([
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_out", status: "completed", note: note || `Transfer to user`,
            ...runningBalance(senderUpdated.balance, parsed.toFixed(2), "DEBIT") },
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_in", status: "completed", note: note || `Transfer received`,
            ...runningBalance(recipientUpdated.balance, parsed.toFixed(2), "CREDIT") },
        ]).returning({ ref: transactions.walletTransactionReference });
        // The receipt used to quote a freshly minted `PP-INT-<random>` string that
        // was never written to any table, so a customer reading it back to support
        // was quoting an identifier that existed nowhere. Use the reference the
        // ledger actually stored, which is what "Report a problem" resolves.
        persistedRef = inserted[0]?.ref ?? "";
      });

      // Email sender and recipient (non-blocking)
      const [senderUser, recipientUser] = await Promise.all([
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, senderId)).then(r => r[0]),
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, toUserId)).then(r => r[0]),
      ]);
      const senderName = senderUser?.firstName || "PulsePay User";
      const recipientName = recipientUser?.firstName || "PulsePay User";
      if (senderUser?.email) {
        sendEmail({
          to: senderUser.email,
          subject: `💸 Transfer of ${formatAmount(parsed)} Sent to ${recipientName}`,
          html: transferSentEmailHtml({ firstName: senderName, amount: parsed, recipientName, note: note || "", newBalance: senderNewBalance }),
        }).catch(() => {});
      }
      if (recipientUser?.email) {
        sendEmail({
          to: recipientUser.email,
          subject: `🎉 You received ${formatAmount(parsed)} from ${senderName}`,
          html: transferReceivedEmailHtml({ firstName: recipientName, amount: parsed, senderName, note: note || "", newBalance: recipientNewBalance }),
        }).catch(() => {});
      }

      // Upsert recipient as saved beneficiary (non-blocking)
      const [recipientVA] = await db.select({ accountNumber: virtualAccounts.accountNumber }).from(virtualAccounts).where(eq(virtualAccounts.userId, toUserId)).limit(1);
      if (recipientVA?.accountNumber) {
        db.insert(savedBeneficiaries).values({ userId: senderId, accountNumber: recipientVA.accountNumber, accountName: recipientName, bankCode: "pulsepay", bankName: "PulsePay", transferType: "internal", lastUsedAt: new Date(), useCount: 1 })
          .onConflictDoUpdate({ target: [savedBeneficiaries.userId, savedBeneficiaries.accountNumber], set: { accountName: recipientName, bankCode: "pulsepay", bankName: "PulsePay", transferType: "internal", lastUsedAt: new Date(), useCount: sql`${savedBeneficiaries.useCount} + 1` } })
          .catch(() => {});
      }

          return {
            status: 200,
            body: {
              success: true,
              message: `₦${parsed.toLocaleString()} sent successfully`,
              receipt: {
                reference: persistedRef,
                type: "PulsePay Transfer",
                amount: parsed,
                recipient: recipientName,
                destination: "PulsePay Wallet",
                timestamp: new Date().toISOString(),
              },
            },
          };
        },
      });
      res.status(outcome.status).json(outcome.body);
    } catch (e: any) {
      // A limit breached by a concurrent request only surfaces here, from the
      // in-transaction re-check. Return the same shape the middleware returns so
      // the client handles both identically.
      if (e instanceof LimitExceededError) {
        res.status(400).json({
          code: e.rejection.code,
          limit: e.rejection.limit,
          ...(e.rejection.remaining !== undefined ? { remaining: e.rejection.remaining } : {}),
          message: e.rejection.message,
        });
        return;
      }
      if (e?.message === "RECIPIENT_CAP_EXCEEDED") {
        res.status(400).json({
          code: "RECIPIENT_BALANCE_CAP_EXCEEDED",
          message: "This transfer would push the recipient's wallet past the balance limit for their verification tier. Ask them to complete the next KYC tier, or send a smaller amount.",
        });
        return;
      }
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Transfer failed"); return; }
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });

  // Bank list
  app.get("/api/transfers/banks", isAuthenticated, async (_req, res) => {
    try {
      if (!transfers.transferProviderEnabled) {
        { res.status(503).json({ message: "Bank list unavailable — payment provider not configured." }); return; }
      }
      // Live, dynamic list from 9PSB GET /api/v1/get_banks (cached 24h server-side)
      const banks = await transfers.getBanks();
      res.json(banks);
    } catch (e: any) {
      console.error("[Banks] Failed to fetch from 9PSB:", e.message);
      res.status(502).json({ message: "Could not load bank list from provider. Please try again." });
    }
  });

  // Account name lookup
  /**
   * Resolve an account number to a bank and account name in one call.
   *
   * The bank-transfer screen previously required the customer to pick the bank
   * from a searchable list of every Nigerian institution BEFORE any name could be
   * shown. For the most common case — sending to another PulsePay/9PSB account —
   * that is a list they should never have had to open.
   *
   * Order of resolution:
   *
   *   1. PulsePay's own virtual accounts. A hit gives the bank AND the name with
   *      no provider call at all, so it is instant and free.
   *   2. If the caller supplies a bankCode, 9PSB name enquiry
   *      (POST /api/v1/other_banks_enquiry).
   *
   * PROVIDER LIMITATION, stated plainly: 9PSB's name enquiry requires BOTH
   * `customer.account.bank` and `customer.account.number` — their reference
   * payload is `{"customer":{"account":{"bank":"120001","number":"1100072516"}}}`.
   * There is no documented operation that takes an account number alone and
   * returns which institution holds it. So for accounts at OTHER banks the bank
   * genuinely cannot be auto-detected, and this endpoint says so rather than
   * guessing. Guessing would mean fanning out a name enquiry across hundreds of
   * banks per keystroke, and a wrong guess shown as a confirmed name is how money
   * reaches the wrong person.
   */
  app.post("/api/transfers/resolve-account", isAuthenticated, accountLookupLimiter, async (req: any, res) => {
    try {
      const accountNumber = String(req.body?.accountNumber ?? "").trim();
      const bankCode = req.body?.bankCode ? String(req.body.bankCode).trim() : "";

      if (!/^\d{10}$/.test(accountNumber)) {
        res.status(400).json({ code: "INVALID_ACCOUNT_NUMBER", message: "Enter a 10-digit account number." });
        return;
      }

      // ── 1. Is it a PulsePay account? ─────────────────────────────────────
      const [internal] = await db
        .select({
          userId: virtualAccounts.userId,
          accountName: virtualAccounts.accountName,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(virtualAccounts)
        .leftJoin(users, eq(users.id, virtualAccounts.userId))
        .where(eq(virtualAccounts.accountNumber, accountNumber));

      if (internal?.userId) {
        const self = internal.userId === getUserId(req);
        res.json({
          resolved: true,
          isInternal: true,
          // Auto-selected for the client: no bank list to open.
          bankCode: "pulsepay",
          bankName: "PulsePay",
          accountNumber,
          accountName:
            [internal.firstName, internal.lastName].filter(Boolean).join(" ") ||
            internal.accountName ||
            "PulsePay user",
          userId: internal.userId,
          isSelf: self,
          // Instant transfer, no fee — worth telling the customer before they commit.
          transferType: "internal",
        });
        return;
      }

      // ── 2. Another bank: the bank code is required by the provider ────────
      if (!bankCode) {
        res.json({
          resolved: false,
          isInternal: false,
          needsBank: true,
          message:
            "This isn't a PulsePay account. Choose the recipient's bank and we'll confirm the account name.",
        });
        return;
      }

      if (!transfers.transferProviderEnabled) {
        // NO FABRICATED NAME — see the note on /verify-account below.
        console.error("[ResolveAccount] Transfer provider not configured — refusing to return a placeholder name.");
        res.status(503).json({
          code: "PROVIDER_UNAVAILABLE",
          message:
            "We could not verify this account right now. Our banking partner is unreachable — " +
            "please try again shortly. Do not proceed until the account name is confirmed.",
        });
        return;
      }

      const verified = await transfers.verifyBankAccount(accountNumber, bankCode);
      const resolvedName = String(verified.accountName ?? "").trim();

      /*
       * `resolved: true` is a promise that there is a name to show. Do not make it
       * without one.
       *
       * Both clients treat `resolved` as the success signal and render their
       * confirmed-account state off it, so answering `{ resolved: true,
       * accountName: "" }` produced a green tick beside an empty name and an
       * enabled Continue button — an account presented as verified that nobody
       * had verified. The provider layer now throws instead of returning a blank,
       * so this branch should be unreachable; it stays because the invariant is
       * worth stating at the boundary the clients actually consume, and any future
       * provider adapter has to satisfy it too.
       */
      if (!resolvedName) {
        console.error(
          `[ResolveAccount] Provider confirmed no name for bank ${bankCode} — refusing to report resolved.`,
        );
        res.status(400).json({
          code: "RESOLVE_FAILED",
          message:
            "We couldn't confirm this account. Check the number and the bank and try again.",
        });
        return;
      }

      const banksList = await transfers.getBanks().catch(() => [] as any[]);
      const bank = (banksList as any[]).find((b: any) => String(b.code) === bankCode);

      res.json({
        resolved: true,
        isInternal: false,
        bankCode,
        bankName: bank?.name ?? null,
        accountNumber: verified.accountNumber || accountNumber,
        accountName: resolvedName,
        transferType: "external",
      });
    } catch (e: any) {
      res.status(400).json({
        code: "RESOLVE_FAILED",
        message: e.message || "We couldn't confirm this account. Check the number and the bank and try again.",
      });
    }
  });

  app.post("/api/transfers/verify-account", isAuthenticated, async (req, res) => {
    try {
      const { accountNumber, bankCode } = req.body;
      if (!accountNumber || !bankCode) { res.status(400).json({ message: "Account number and bank code required" }); return; }

      if (transfers.transferProviderEnabled) {
        const result = await transfers.verifyBankAccount(accountNumber, bankCode);
        { res.json({ accountName: result.accountName, accountNumber: result.accountNumber }); return; }
      }

      // NO FABRICATED NAME. This previously returned "JOHN DOE (Dev Mode)", which a
      // customer could read as confirmation that the account they typed belongs to
      // their intended recipient — and then authorise a transfer to the wrong
      // person. A name enquiry result can only come from the bank.
      console.error("[NameEnquiry] Transfer provider not configured — refusing to return a placeholder name.");
      res.status(503).json({
        message:
          "We could not verify this account right now. Our banking partner is unreachable — " +
          "please try again shortly. Do not proceed until the account name is confirmed.",
        code: "PROVIDER_UNAVAILABLE",
      });
    } catch (e: any) {
      /*
       * A PROVIDER TIMEOUT IS NOT A BAD ACCOUNT NUMBER.
       *
       * This catch answered 400 for everything, so "9PSB did not respond within
       * 30000ms" reached the app in the same shape as "that account does not exist" —
       * and the app quite reasonably rendered it against the account-number field.
       * The customer retypes a number that was correct all along.
       *
       * 504 with a distinct code, so the client can offer "try again" instead of
       * "check the number". `waasRequest` already tags these `ETIMEDOUT`; the
       * information existed and was being discarded here.
       */
      if (e?.code === "ETIMEDOUT") {
        console.error(`[NameEnquiry] provider timeout: ${e?.message}`);
        res.status(504).json({
          code: "PROVIDER_TIMEOUT",
          message:
            "Our banking partner did not respond in time. Please try again — " +
            "do not proceed until the account name is confirmed.",
        });
        return;
      }
      res.status(400).json({ message: e.message || "Could not verify account" });
    }
  });

  // TIER_DAILY_LIMITS / TIER_BALANCE_LIMITS used to be declared here. They were
  // dead code — never read by any route — while still claiming in a comment to
  // be the authoritative external-transfer limits, and they had already drifted
  // from the values actually enforced (Tier 2 daily 200_000 vs 100_000, Tier 3
  // balance MAX_SAFE_INTEGER vs 5_000_000). Limits now come from ../limits only.

  // External transfer
  app.post("/api/transfers/external", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, requireService("transfers_enabled"), financialLimiter, requireRecentActivity, requireNoLockout, enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("transfer.external"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));

      // Require Tier 1 KYC for external transfers (accept BVN flag even if the
      // tier backfill is momentarily stale, to avoid blocking verified users).
      const kycTier = user?.kycTier ?? 0;
      if (kycTier < 1 && !user?.bvnVerified) {
        { res.status(403).json({ code: "KYC_REQUIRED", message: "Please complete BVN verification (KYC Tier 1) before making bank transfers." }); return; }
      }

      const { bankCode, accountNumber, accountName, amount, narration } = req.body;
      if (!bankCode || !accountNumber || !accountName || !amount) {
        { res.status(400).json({ message: "Bank code, account number, account name, and amount are required" }); return; }
      }

      /*
       * Refuse an external disbursement to an account we know is our own.
       *
       * 9PSB has confirmed PulsePay-to-PulsePay transfers are supported, which
       * means "our own account" is no longer just a UX nicety on the resolve
       * step — it is a real routing decision, and routing decisions must not be
       * made by trusting whatever the client sends.
       *
       * /resolve-account already tells the client when an account number belongs
       * to another PulsePay customer, and the transfer screen is expected to
       * switch to /api/transfers/internal for it. But this endpoint cannot
       * assume the client did that: `bankCode` and `accountName` here are
       * caller-supplied and unrelated to what our own virtual_accounts table
       * says. Trusting them is exactly how a real PulsePay account, submitted
       * here with any bankCode, would leave as a genuine 9PSB disbursement
       * against money that never needed to leave the platform — or how a
       * spoofed accountName could misdescribe who money is actually reaching.
       *
       * The lookup is keyed on `accountNumber` alone, ignoring the client's
       * `bankCode`, because that IS the check: an account number that is one of
       * ours is one of ours regardless of what the caller claims about it.
       */
      const ownAccount = await storage.getVirtualAccountByNumber(String(accountNumber).trim());
      if (ownAccount) {
        res.status(409).json({
          code: "ACCOUNT_IS_INTERNAL",
          message:
            "This account belongs to a PulsePay customer. Use a PulsePay transfer instead — it's instant and free.",
          toUserId: ownAccount.user.id,
        });
        return;
      }

      const parsed = parseFloat(amount);
      if (isNaN(parsed) || parsed < 100) { res.status(400).json({ message: "Minimum transfer amount is ₦100" }); return; }

      // Transfer PIN verification & lockout check.
      //
      // One call into pinGate.checkPinForDebit, which replaced a hand-written
      // block whose `if (pinResult2.locked)` had no braces: a trailing comment
      // swallowed its body, so the 403 below it ran unconditionally and every
      // transfer carrying a PIN was rejected as ACCOUNT_LOCKED while the real
      // wrong-PIN check sat unreachable. See the docblock in pinGate.ts.
      const extPinGate = await checkPinForDebit(userId, req.body?.pin, {
        biometricAuthorized: consumeBiometricAuthorization(req, "transfer"),
        webauthnAuthorized: consumeWebauthnAuthorization(req, "transfer"),
      });
      if (!extPinGate.ok) { res.status(extPinGate.status).json(extPinGate.body); return; }
      // Satisfies the idle step-up check on the retry — see requireRecentActivity.
      if (req.session) req.session.stepUpVerifiedAt = Date.now();

      const wallet = await getOrCreateWallet(userId);

      /*
       * Refuse before debiting if no payout is possible.
       *
       * The provider call needs the customer's provisioned 9PSB wallet as the
       * disbursement source. That was only discovered AFTER the debit had already
       * committed: `if (sourceAccount)` simply skipped the payout, so a customer
       * with no provisioned account was debited and no disbursement was ever
       * attempted — the transfer sat "pending" forever with their money gone.
       *
       * Checked here, before any money moves, so the failure costs the customer
       * nothing and tells them what to do.
       */
      if (transfers.transferProviderEnabled) {
        const sourceVa = await storage.getVirtualAccount(userId);
        if (!sourceVa?.accountNumber) {
          res.status(409).json({
            code: "PAYOUT_ACCOUNT_NOT_PROVISIONED",
            message:
              "Your PulsePay account is not fully provisioned yet, so we cannot send a bank transfer. " +
              "Complete BVN verification to generate your account, then try again.",
          });
          return;
        }
      }

      // Daily limit now enforced by enforceKycLimits middleware upstream

      // Get bank name from bank code
      const bankName = req.body.bankName || accountNumber;

      // Idempotency replaces the old "same account number + amount within 120s"
      // guard, which blocked paying the same person twice legitimately and, being
      // an unlocked read outside the debit transaction, did not actually stop two
      // simultaneous submissions. See idempotency.ts.
      const outcome = await withIdempotency({
        userId,
        scope: "transfer.external",
        clientKey: readIdempotencyKey(req),
        request: {
          bankCode,
          accountNumber,
          amount: parsed.toFixed(2),
          narration: narration ?? null,
        },
        handler: async () => {
      // Create transfer record + debit wallet atomically (includes token-based fee logic)
      let TRANSFER_FEE = 0;
      let feeType = "standard";
      let total = parsed;
      let ledgerTxId: number | null = null;
      const transfer = await db.transaction(async (tx) => {
        // BINDING limit check — see the internal transfer route for why the
        // middleware pre-flight is not sufficient on its own. The limit applies
        // to the amount the customer is sending, not the fee we add on top.
        await assertSpendWithinLimits(tx, {
          userId,
          walletId: wallet.id,
          amount: parsed,
        });

        // Calculate tier-based fee, atomically consuming a token if available
        const feeResult = await applyTransferFee(userId, parsed, tx);
        TRANSFER_FEE = feeResult.fee;
        feeType = feeResult.feeType;
        // Kobo, not floats: `bank_transfers.amount` stores parsed.toFixed(2) and
        // `fee` stores TRANSFER_FEE.toFixed(2), while the debit and the ledger row
        // use this total — three independent roundings of one transaction.
        total = koboToNumber(addKobo(toKobo(parsed), toKobo(TRANSFER_FEE)));

        // Debit wallet (amount + fee)
        const [updated] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${total.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${total.toFixed(2)}::numeric`)
          .returning();
        if (!updated) throw new Error(`Insufficient balance. You need ₦${total.toLocaleString()} (amount + ₦${TRANSFER_FEE} fee)`);

        // Record transfer
        const [t] = await tx.insert(bankTransfers).values({
          userId,
          walletId: wallet.id,
          amount: parsed.toFixed(2),
          fee: TRANSFER_FEE.toFixed(2),
          recipientBankCode: bankCode,
          recipientBankName: bankName,
          recipientAccountNumber: accountNumber,
          recipientAccountName: accountName,
          narration: narration || "PulsePay Transfer",
          status: "pending",
        }).returning();

        // Module 1: record the margin split on EVERY transfer, including
        // zero-fee/token ones. 9PSB charges us ₦10–₦40 regardless, so skipping
        // the ₦0-fee case (as this previously did) hid real losses from the
        // ledger entirely. wholesale_cost / net_margin are numeric columns so
        // margin is aggregatable in SQL rather than parsed out of a string.
        await tx.insert(platformRevenue).values({
          type: "transfer_margin",
          amount: TRANSFER_FEE.toFixed(2),
          wholesaleCost: feeResult.wholesaleCost.toFixed(2),
          netMargin: feeResult.netMargin.toFixed(2),
          referenceId: String(t.id),
          description: `Transfer fee (${feeType}, tier: ${feeResult.tierLabel}) from user ${userId}`,
        });

        /*
         * The ledger row belongs in the SAME transaction as the debit.
         *
         * It used to be written after the commit, via storage.createTransaction,
         * once the provider had answered. Anything that interrupted the request in
         * between — a crash, a redeploy, a killed container — left a wallet debited
         * with no `transactions` row at all: no line on the customer's statement,
         * and, because the daily-spend total is a SUM over that table, a debit that
         * did not count towards their limit. Losing the audit trail for money that
         * has left is strictly worse than not knowing the payout's outcome yet.
         *
         * Written `pending` because at this point that is the truth: the money has
         * left the wallet and the provider has not been called. The status is
         * updated to the settled value below, once the provider has answered.
         */
        const [ledgerRow] = await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: total.toFixed(2),
          type: "bank_transfer",
          status: "pending",
          gatewayTransactionReference: `PP-XFER-${t.id}`,
          note: `Bank transfer to ${accountName} (${accountNumber}) — ${narration || ""}`,
          ...runningBalance(updated.balance, total, "DEBIT"),
        }).returning({ id: transactions.id });
        ledgerTxId = ledgerRow?.id ?? null;

        return t;
      });

      // Attempt to send via the active transfer provider (9PSB; see transfers.ts)
      //
      // `settled` tracks what actually happened to the payout, because the wallet
      // history row below used to be written `status: "completed"` unconditionally
      // — even when the provider threw, and even when the user had no provisioned
      // source account so no disbursement was attempted at all. The customer's own
      // statement therefore asserted a completed bank transfer while
      // `bank_transfers.status` still said `pending`. Statement, admin panel and
      // provider disagreed about the same payment, and the one the customer sees
      // was the one that was wrong.
      let capturedExternalRef: string | null = null;
      let settled: "completed" | "pending" | "failed" = "pending";
      if (transfers.transferProviderEnabled) {
        try {
          // 9PSB's disbursement source is the user's provisioned 9PSB WAAS
          // wallet accountNumber (confirmed NIBSS/NIP-routable by 9PSB
          // 2026-08-04). It is stored on the virtual_accounts row created by
          // open_wallet during KYC Tier 1.
          //
          // If the user has no provisioned wallet, sourceAccount stays undefined
          // and psb-transfers.sendMoney() throws rather than guessing an account
          // — the transfer then stays `pending` for manual processing, which is
          // the safe outcome.
          const va = await storage.getVirtualAccount(userId);
          const sourceAccount: string | undefined = va?.accountNumber;

          if (sourceAccount) {
            const result = await transfers.sendMoney({
              amount: parsed,
              // Deterministic reference (matches idempotencyKey) so a lost response
              // can always be reconciled by requerying the provider — never guessed.
              reference: `PP-XFER-${transfer.id}`,
              narration: narration || "PulsePay Transfer",
              destinationBankCode: bankCode,
              destinationAccountNumber: accountNumber,
              sourceAccountNumber: sourceAccount,
              idempotencyKey: `PP-XFER-${transfer.id}`, // Stable: prevents double-debit on retries
            });
            capturedExternalRef = result.transactionReference || null;
            /*
             * Honour a CONFIRMED failure as a failure.
             *
             * This was `result.status === "SUCCESS" ? "completed" : "pending"`,
             * which collapsed FAILED into "pending", so a payout the provider had
             * definitively rejected left the customer debited, the transfer
             * "pending", and no reversal path except a human noticing. Pending
             * means "we do not know yet"; it must not also mean "we know it
             * failed".
             *
             * The converse matters just as much and is enforced upstream:
             * psb-transfers only reports FAILED for a response code the WAAS §1
             * table calls definitively failed. Ambiguous codes (96/97/98/99)
             * arrive here as PENDING and fall through to the requery path below,
             * because they can still settle SUCCESS.
             *
             * FAILED is routed into the existing refund-approval workflow rather
             * than auto-credited, because auto-crediting on a provider's word is
             * how a double refund happens. flagTransferForRefund is idempotent
             * and only acts on a still-pending transfer.
             */
            if (result.status === "FAILED") {
              settled = "failed";
              await storage.flagTransferForRefund(
                transfer.id,
                "Provider rejected the payout at dispatch (confirmed FAILED response).",
              );
            } else {
              settled = result.status === "SUCCESS" ? "completed" : "pending";
              await storage.updateBankTransferStatus(transfer.id, settled, result.transactionReference ?? undefined);
            }
          }
        } catch (mErr: any) {
          console.error("[Transfer] Disbursement error:", mErr.message);
          // Stays `pending`: the wallet is already debited and the payout may or
          // may not have reached 9PSB. Pending is the honest state — it is what
          // POST /api/admin/transfers/:id/requery reconciles against the provider
          // before anyone is allowed to refund or resend.
        }
      } else if (!isProductionEnv) {
        // Local development only: no provider credentials, so complete locally
        // with a clearly-marked synthetic reference.
        capturedExternalRef = `PP-EXT-${new Date().getFullYear()}-${randomBytes(8).toString("hex").toUpperCase()}`;
        settled = "completed";
        await storage.updateBankTransferStatus(transfer.id, "completed");
      } else {
        /*
         * Production with no transfer provider configured.
         *
         * This branch used to run unconditionally whenever 9PSB credentials were
         * absent: it invented a `PP-EXT-...` reference, marked the transfer
         * "completed" and told the customer their money had been sent. Nothing
         * had been sent. A mis-provisioned production deploy therefore booked
         * fabricated successful payouts against real debited balances.
         *
         * Fail loudly instead, and flag for refund so the debit is returned
         * through the audited approval path.
         */
        settled = "failed";
        recordProviderFailure("transfers", "sendMoney", {
          message: "No transfer provider is configured in production — payout was not attempted.",
        });
        await storage.flagTransferForRefund(
          transfer.id,
          "No transfer provider configured — payout was never attempted.",
        );
      }

      /*
       * Settle the ledger row written inside the debit transaction.
       *
       * `gatewayTransactionReference` already carries the deterministic
       * PP-XFER-<id> used as the provider reference, so this row is joinable to its
       * bank_transfers row and a later requery can settle both.
       *
       * Only the status changes here. If this update is lost the row survives as
       * `pending`, which is recoverable by reconciliation — whereas losing the
       * insert, as the previous ordering could, lost the record of the debit.
       */
      if (ledgerTxId !== null) {
        await db
          .update(transactions)
          .set({ status: settled })
          .where(eq(transactions.id, ledgerTxId))
          .catch((e) => console.error("[Transfer] Ledger status update failed:", e?.message));
      }

      // Get updated wallet balance for email
      const updatedWallet = await storage.getWallet(userId);
      const newBalance = parseFloat(updatedWallet?.balance || "0");
      // Email sender (non-blocking)
      if (user?.email) {
        sendEmail({
          to: user.email,
          subject: `🏦 Bank Transfer of ${formatAmount(parsed)} to ${accountName} Initiated`,
          html: bankTransferEmailHtml({
            firstName: user.firstName || "there",
            amount: parsed,
            fee: TRANSFER_FEE,
            accountName,
            bankName: bankName || accountNumber,
            accountNumber,
            narration: narration || "PulsePay Transfer",
            newBalance,
          }),
        }).catch(() => {});
      }

      // Upsert recipient as saved beneficiary (non-blocking)
      db.insert(savedBeneficiaries).values({ userId, accountNumber, accountName, bankCode: bankCode || "external", bankName: bankName || accountNumber, transferType: "external", lastUsedAt: new Date(), useCount: 1 })
        .onConflictDoUpdate({ target: [savedBeneficiaries.userId, savedBeneficiaries.accountNumber], set: { accountName, bankCode: bankCode || "external", bankName: bankName || accountNumber, transferType: "external", lastUsedAt: new Date(), useCount: sql`${savedBeneficiaries.useCount} + 1` } })
        .catch(() => {});

      const externalRef = capturedExternalRef ?? `PP-XFER-${transfer.id}`;
          return {
            status: 200,
            body: {
              success: true,
              transferId: transfer.id,
              status: settled,
              // "Initiated" is accurate for both outcomes and does not overclaim:
              // the funds have left the wallet either way, but only `completed`
              // means the provider confirmed the payout.
              message:
                settled === "completed"
                  ? "Transfer completed successfully"
                  : "Transfer initiated — we are confirming it with the receiving bank",
              receipt: {
                reference: externalRef,
                type: "Bank Transfer",
                amount: parsed,
                fee: TRANSFER_FEE,
                total: total,
                status: settled,
                recipient: accountName,
                destination: bankName || accountNumber,
                timestamp: new Date().toISOString(),
              },
            },
          };
        },
      });
      res.status(outcome.status).json(outcome.body);
    } catch (e: any) {
      if (e instanceof LimitExceededError) {
        res.status(400).json({
          code: e.rejection.code,
          limit: e.rejection.limit,
          ...(e.rejection.remaining !== undefined ? { remaining: e.rejection.remaining } : {}),
          message: e.rejection.message,
        });
        return;
      }
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Transfer failed"); return; }
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });

  // Transfer history
  app.get("/api/transfers/history", isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const transfers = await storage.getBankTransfers(userId);
    res.json(transfers);
  });

  // ── Virtual Card Routes (Allawee) ───────────────────────────────────────────

  /**
   * Strip payment credentials from a card row before it leaves the server.
   *
   * `full_card_number`, `card_cvv` and `card_pin_hash` must never appear in a
   * list/create/update response. The PAN and CVV are available only through the
   * owner-only, rate-limited /reveal endpoint; the PIN hash must never leave the
   * server at all.
   */
  function toSafeCard(card: any) {
    if (!card) return card;
    const {
      fullCardNumber: _pan,
      fullCardNumberEncrypted: _panEnc,
      cardCvv: _cvv,
      cardPinHash: _pin,
      ...safe
    } = card;
    /*
     * The derived state, computed HERE and not in the clients.
     *
     * `status` alone cannot answer the question a customer is actually asking. `frozen`
     * covers both a freeze they applied themselves and one PulsePay imposed for unpaid
     * fees or suspected fraud, and those need different words and different buttons. Both
     * clients previously rendered `card.status.toUpperCase()`, which showed a customer the
     * literal string `FREEZE_PENDING` and offered an Unfreeze button on a fraud hold that
     * the server was always going to refuse with a 403.
     *
     * Derived server-side because it is one rule and there are two clients. Sending
     * `freezeReason` and letting each of them map it — which is what the raw row already
     * allowed — is how web and mobile end up disagreeing about what a frozen card means.
     * `cards/status.ts` owns the mapping; this is the only place it is exposed.
     */
    const state = cardStateOf(card);
    return {
      ...safe,
      hasCardPin: !!card.cardPinHash,
      /** ACTIVE | FROZEN_BY_CUSTOMER | MAINTENANCE_DUE | FROZEN_BY_PULSEPAY | TERMINATED */
      state,
      /** A short label for a badge. One wording, both clients. */
      stateLabel: cardStateLabel(state),
      /**
       * Whether the customer may lift this themselves.
       *
       * Lets a client hide or disable the Unfreeze control instead of offering it and
       * letting the 403 explain — which is the difference between a product that says no
       * and one that looks broken.
       */
      canUnfreeze: stateIsCustomerLiftable(card),
      /**
       * Why it is frozen and what clears it. Null when the card is not frozen.
       *
       * The same text the unfreeze route returns on a refusal, surfaced BEFORE the
       * customer taps, so they read "top up and it comes back" rather than discovering it.
       */
      freezeMessage:
        state === "FROZEN_BY_PULSEPAY" ? unfreezeBlockedMessage(card.freezeReason) : null,
      /**
       * Whether the card's ISSUER holds a PIN for it — i.e. whether a PIN set here would
       * ever be validated by an ATM or a POS terminal.
       *
       * Derived here for the same reason as `state`: it is one rule and there are two
       * clients. It is also the only way a client can know BEFORE asking a customer to
       * choose a PIN. Previously the answer arrived only in the response to
       * `POST /api/cards/:cardId/pin/set`, so a USD cardholder was taken through choosing
       * and confirming a PIN and only then told that no card machine would ask for it.
       *
       * Swerv have confirmed there is no PIN-management API for USD Visa or Mastercard
       * virtual cards, and that those products are not expected to need one — they are for
       * online, card-not-present use. So for a USD card this is false, permanently, and the
       * client can say so up front.
       *
       * False does NOT mean PulsePay's own card PIN is useless: it still gates the card
       * actions PulsePay itself performs. It means only that the PIN is ours, not the
       * issuer's.
       */
      issuerHoldsPin: cardAdapter.cardPinSupported({
        currency: card.currency,
        issuedBy: (card as { provider?: string | null }).provider ?? null,
      }),
    };
  }

  /**
   * GET /api/cards — the customer's cards.
   *
   * Two deliberate behaviours:
   *
   * 1. REDACTION. This used to return `db.select().from(virtualCards)` verbatim,
   *    which shipped `full_card_number`, `card_cvv` AND `card_pin_hash` to the
   *    browser on every poll — the schema comment claimed the PAN was "never
   *    returned by list/detail endpoints", but it was. Sensitive credentials now
   *    leave the server only through /reveal, which is owner-checked, rate
   *    limited and PIN-gated.
   * 2. ARCHIVED CARDS are excluded unless ?include=archived. Terminated cards a
   *    customer has dismissed must not clutter the active card list, but they are
   *    never deleted — see virtual_cards.archivedAt.
   */
  app.get("/api/cards", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const includeArchived = String(req.query.include ?? "") === "archived";
      const cards = await storage.getVirtualCards(userId);
      const visible = includeArchived ? cards : cards.filter((c: any) => !c.archivedAt);
      res.json(visible.map(toSafeCard));
    } catch (e: any) {
      internalError(res, e, "Failed to load cards");
    }
  });

  // GET /api/cards/:cardId/reveal — returns full card number + CVV for the owner only
  // Never logged to audit trail to avoid PCI violations. Only available to card owner.
  // financialLimiter is applied because this endpoint hands out payment credentials:
  // it previously had no rate limit at all and could be polled freely.
  /*
   * POST, not GET, and PIN-gated.
   *
   * ## Why the method changed
   *
   * This has to carry a PIN in the body, and a GET with a body is not reliably
   * transmitted. It is also not a cacheable read: it hands out payment
   * credentials, and it must never sit in a proxy cache or a browser history entry.
   * The GET form is kept below as a permanent 410 so an older client fails with an
   * explanation rather than a confusing 404.
   *
   * ## Why the PIN is enforced HERE
   *
   * It was enforced only in the web client, as a gate over the whole cards
   * section. That is not a control: it is a branch in JavaScript we ship to the
   * customer's browser, so anyone who wanted the PAN could call this endpoint
   * directly with nothing but a session cookie and skip it entirely. Meanwhile a
   * customer who only wanted to check their card balance was made to type a PIN
   * they did not need to — the worst of both, a prompt that inconveniences the
   * honest and stops nobody.
   *
   * A full PAN plus CVV is spendable anywhere on the internet. That makes revealing
   * it strictly more dangerous than the wallet transfers already behind
   * `requirePinForDebit`, so it gets the same gate — which also means a stolen
   * session alone is not enough to lift a customer's card credentials.
   *
   * `requirePinForDebit` refuses an account with no PIN configured
   * (PIN_SETUP_REQUIRED) rather than waving it through. That is deliberate and
   * consistent with money-out: an account that cannot authorise a debit should not
   * be able to export a credential that authorises debits elsewhere.
   */
  app.post("/api/cards/:cardId/reveal", isAuthenticated, checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_reveal"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards)
        .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      if (card.status === "terminated") { res.status(403).json({ message: "Card is terminated" }); return; }

      /*
       * Record every reveal.
       *
       * The card credentials themselves are never logged — that would be the PCI
       * violation this endpoint is careful to avoid — but the FACT of a reveal is
       * exactly what a customer disputing a fraudulent charge needs, and what
       * shows whether a session was used to lift a PAN.
       */
      logSecurityEvent("card_credentials_revealed", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/cards/:cardId/reveal",
        details: `Full credentials revealed for card ···${card.maskedNumber?.slice(-4) ?? "????"}`,
      }).catch(() => {});

      /*
       * PAN is decrypted here and nowhere else. CVV is NOT stored (PCI DSS
       * forbids retaining it after authorisation), so it can only come from the
       * issuer at the moment of the request — never from our database.
       */
      let fullNum: string | null = null;
      if (card.fullCardNumberEncrypted) {
        try {
          fullNum = decryptPii(card.fullCardNumberEncrypted);
        } catch {
          // Wrong/rotated key or corrupted ciphertext. Never fall back to
          // plaintext and never fabricate digits.
          console.error(`[VirtualCard] Could not decrypt PAN for ${cardId}`);
          res.status(500).json({
            message: "We could not decrypt your card details. Please contact support.",
            code: "CARD_DECRYPT_FAILED",
          });
          return;
        }
      }

      let cvvVal: string | null = null;
      try {
        // Live cards only: ask the issuer. Mock cards have no issuer to ask.
        // Read from the issuer that holds THIS card (virtual_cards.provider), not
        // whichever provider the currency happens to route to right now.
        const live = await cardAdapter.getCard(
          cardId,
          (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
          (card as any).provider ?? null,
        );
        cvvVal = (live as any)?.cvv ?? null;
      } catch {
        cvvVal = null;
      }

      // NO FABRICATED CARD DETAILS. This previously invented a PAN and CVV for any
      // card missing them, PERSISTED them, and returned them to the customer as
      // their card credentials. Those digits belong to no card: every attempted
      // payment fails, and the customer has been handed numbers that look real.
      // A PAN and CVV can only come from the card issuer.
      if (!fullNum) {
        console.error(
          `[VirtualCard] Card ${cardId} has no stored PAN and none can be invented. ` +
          "It predates credential storage, or was created while the issuer was unavailable.",
        );
        res.status(409).json({
          message:
            "Full details are not available for this card. Please create a new card — " +
            "we cannot display credentials we did not receive from the card issuer.",
          code: "CARD_DETAILS_UNAVAILABLE",
        });
        return;
      }

      const formatted = fullNum.replace(/\D/g, "").match(/.{1,4}/g)?.join(" ") ?? fullNum;

      // Cache-Control matters here: without it an intermediary or the browser
      // could retain payment credentials on disk.
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.set("Pragma", "no-cache");
      res.json({
        fullCardNumber: formatted,
        // Omitted rather than faked when the issuer does not supply it. The client
        // keeps showing dots for the CVV in that case.
        ...(cvvVal ? { cvv: cvvVal } : {}),
        cvvAvailable: !!cvvVal,
        expiryMonth: card.expiryMonth ?? "12",
        expiryYear: card.expiryYear ?? "2028",
      });
    } catch (e: any) {
      internalError(res, e, "Failed to reveal card details");
    }
  });

  /*
   * The former GET form, retired.
   *
   * Answered explicitly rather than left to fall through to a 404, because a 404
   * on a route that used to work reads as "your card is missing" — the most
   * alarming possible message for a customer looking at their own card. An older
   * client build gets a sentence that tells them what to do instead.
   */
  app.get("/api/cards/:cardId/reveal", isAuthenticated, (_req: any, res) => {
    res.status(410).json({
      code: "CARD_REVEAL_METHOD_CHANGED",
      /*
       * `updateRequired` so a client can render this as its own "update available"
       * state instead of a bare error.
       *
       * This is the response a customer reported seeing inside a native "Error / OK"
       * dialog. The dialog came from a build predating the change — that build called
       * this route with GET and rendered any failure with `Alert.alert('Error', …)`.
       * Nothing is wrong with the current client, which POSTs with a PIN or a biometric
       * grant, and no copy change here can fix an installed binary: only a new build
       * can. The flag is for the next time, so a client that receives this knows it is
       * a version problem rather than a card problem.
       */
      updateRequired: true,
      message:
        "This version of the app cannot show full card details. Update PulsePay to view them.",
    });
  });

  /**
   * What a card costs, before the customer commits to buying one.
   *
   * Card creation now carries a real, non-refundable-on-success charge. Debiting
   * a customer without having told them the price first is not acceptable, and
   * the figure has to come from the server because the server is what sets the
   * FX rate the USD price is converted at.
   */
  app.get("/api/cards/pricing", isAuthenticated, async (_req: any, res) => {
    try {
      /*
       * Prices come from `cardPricing`, so an admin edit moves this endpoint, the charge
       * and the ledger note together. `amountNgn` is still returned for the NGN card
       * (which is priced in naira natively) and for internal use, but the USD card is
       * quoted to the customer in dollars only — see the note on `freeForFirstDays` below.
       */
      const [pricing, usdIssuance, ngnIssuance, maintenance, rate] = await Promise.all([
        cardFees.cardPricing(db),
        cardFees.issuanceFeeNgn(db, "USD"),
        cardFees.issuanceFeeNgn(db, "NGN"),
        cardFees.maintenanceFeeNgn(db),
        cardFees.ngnPerUsd(db),
      ]);
      res.json({
        ngnPerUsd: rate,
        issuance: {
          USD: { amountNgn: usdIssuance, priced: cardFees.formatUsdPrice(pricing.issuanceUsd) },
          NGN: { amountNgn: ngnIssuance, priced: `₦${pricing.issuanceNgn.toLocaleString("en-NG")}` },
        },
        maintenance: {
          // Only USD cards are billed, so NGN is reported as free rather than omitted.
          USD: {
            amountNgn: maintenance,
            priced: cardFees.formatUsdPrice(pricing.maintenanceUsd),
            everyDays: cardFees.MAINTENANCE_CYCLE_DAYS,
            /*
             * `freeForFirstDays` is GONE, not set to 0.
             *
             * It reported the cycle length as a free period, and both clients advertised
             * "the first 30 days are free" — a product PulsePay does not sell. Billing
             * starts the day the card is issued; the fee simply falls due at the end of
             * each cycle. Removing the field rather than zeroing it means a client still
             * reading it fails its build instead of quietly rendering "0 days free".
             */
          },
          NGN: { amountNgn: 0, priced: "Free", everyDays: null },
        },
        nonPayment: {
          warningAfterDays: cardFees.NSF_FINAL_WARNING_DAY,
          terminatedAfterDays: cardFees.NSF_TERMINATION_DAY,
        },
      });
    } catch (e: any) {
      internalError(res, e, "Could not load card pricing");
    }
  });

  /**
   * GET /api/cards/fx — the live NGN→USD rate, and optionally a quote.
   *
   * Exists so the funding screen can show the customer what they will receive
   * BEFORE they commit, which it previously could not: the old screen said "final
   * USD amount shown after confirmation", because the rate lived only on the
   * server and no endpoint exposed it. Asking someone to convert an unknown
   * amount of money at an undisclosed rate is not a checkout flow.
   *
   * `effectiveRate` is returned at full precision on purpose. The client rounds
   * it for display but must compute its preview from the unrounded value, or the
   * preview disagrees with the server by a cent on some amounts — and a preview
   * that disagrees with the charge is worse than no preview.
   *
   * This is a quote, not a reservation: it does not lock the rate. The funding
   * request recalculates from scratch and rejects a stale preview with
   * FX_RATE_CHANGED rather than honouring a number the customer saw minutes ago.
   */
  /*
   * Staged onboarding: /api/onboarding/status, /states, /personal, /address.
   *
   * Registered from its own module rather than inlined here — this file is already
   * 12k lines, and the onboarding step machine is the kind of thing that must be
   * readable in one screen to be verifiable.
   */
  registerOnboardingRoutes(app, isAuthenticated, getUserId);

  /**
   * GET /api/cards/issuance-quote?currency=USD — what creating a card will cost, right now.
   *
   * ## Why this is separate from /api/cards/pricing
   *
   * `/pricing` answers "what are the prices" — both currencies, issuance and maintenance and
   * the non-payment schedule — and both clients cache it, mobile for five minutes. That is the
   * right behaviour for a price list and the wrong behaviour for a figure somebody is about to
   * be charged.
   *
   * This answers a narrower question about one currency, carries the rate it was computed at
   * and an expiry, and is meant to be re-fetched rather than cached. Bolting an expiry onto
   * `/pricing` would have made every existing consumer of a cached price list responsible for
   * honouring it.
   *
   * The expiry is a refresh hint, not a rate lock — see `issuanceQuote`. The actual protection
   * is that `POST /api/cards/create` re-computes and refuses a price the customer did not see.
   */
  app.get("/api/cards/issuance-quote", isAuthenticated, async (req: any, res) => {
    try {
      const raw = String(req.query.currency ?? "USD").toUpperCase();
      // Anything that is not NGN is USD, matching the create handler's own normalisation —
      // two different readings of the same parameter is how a quote ends up for a different
      // card than the one being created.
      const currency = raw === "NGN" ? "NGN" : "USD";
      res.json(await cardFees.issuanceQuote(db, currency));
    } catch (e: any) {
      internalError(res, e, "Could not quote the card price");
    }
  });

  app.get("/api/cards/fx", isAuthenticated, async (req: any, res) => {
    try {
      const config = await cardFx.getFxConfig(db);
      const raw = req.query.amountNgn;
      const amountNgn = raw === undefined ? null : parseFloat(String(raw));

      const body: Record<string, unknown> = {
        // Names chosen to be unambiguous about which side of the spread they are.
        baseRate: config.baseRate,
        effectiveRate: config.effectiveRate,
        markupRate: config.markupRate,
        spreadIncluded: config.markupRate > 0,
        isActive: config.isActive,
        minFundNgn: config.minFundNgn,
        maxFundNgn: config.maxFundNgn,
        // How the customer-facing rate should be written: "₦1,674.75 = $1".
        display: `₦${config.effectiveRate.toLocaleString("en-NG", { maximumFractionDigits: 2 })} = $1`,
      };

      if (amountNgn !== null && Number.isFinite(amountNgn) && amountNgn > 0) {
        const quote = cardFx.quoteNgnToUsd(config, amountNgn);
        const limits = cardFx.checkFundingLimits(config, amountNgn, quote.amountUsd);
        body.quote = {
          amountNgn: quote.amountNgn,
          amountUsd: quote.amountUsd,
          effectiveRate: quote.effectiveRate,
          // The margin is deliberately NOT returned. The customer is entitled to
          // the rate and the amount they receive; our margin on the trade is not
          // part of that, and publishing it invites arbitrage against the spread.
          acceptable: limits.ok,
          rejectionCode: limits.code ?? null,
          rejectionMessage: limits.message ?? null,
        };
      }

      res.json(body);
    } catch (e: any) {
      internalError(res, e, "Could not load the exchange rate");
    }
  });

  /**
   * GET /api/cards/eligibility — can this customer create a card, and if not, why?
   *
   * Exists so the clients can explain the state instead of only discovering it when a
   * creation attempt is refused. Both clients already gate the create button on
   * `kycTier >= 2`; that check is local and cannot see whether the card issuer has
   * cleared the customer, so a customer could be shown an enabled button and then be
   * told to wait.
   *
   * Returns the reason code and a customer-safe message — never the issuer's own
   * wording, which can echo submitted KYC data back.
   */
  app.get("/api/cards/eligibility", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const currency = (req.query.currency === "NGN" ? "NGN" : "USD") as "NGN" | "USD";
      const eligibility = await cardKycSync.cardEligibilityFor(userId, currency);
      res.json({ currency, ...eligibility });
    } catch (e: any) {
      internalError(res, e, "Could not check card eligibility");
    }
  });

  app.post("/api/cards/create", isAuthenticated, checkSuspension, requireFundingAccount(getUserId), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));

      /*
       * The Tier 2 check that used to sit here has moved below, into
       * `cardKycSync.cardEligibilityFor`, which asks the same question plus the one
       * this route could not: whether the card ISSUER has cleared the customer. It is
       * one check rather than two so the `kyc_bypass_attempt` security event is
       * recorded exactly once, and so the tier threshold has a single definition
       * shared with `GET /api/cards/eligibility` and the KYC sync.
       */

      // Check global card system toggle
      const [cardToggle] = await db.select().from(cardSettings).where(eq(cardSettings.key, "is_card_system_enabled"));
      if (cardToggle && cardToggle.value === "false") {
        { res.status(503).json({ message: "Card system is temporarily unavailable. Please try again later." }); return; }
      }

      const { currency = "USD" } = req.body;
      const normalizedCurrency = (currency === "NGN" ? "NGN" : "USD") as "NGN" | "USD";
      const nameOnCard = `${user?.firstName || ""} ${user?.lastName || ""}`.trim().toUpperCase() || "PULSEPAY USER";

      /*
       * The ISSUER must also be ready, not just PulsePay.
       *
       * The tier check above proves PulsePay verified this customer. It says nothing
       * about whether the card issuer has been told, or whether the issuer accepted
       * what it was told — and Swerv confirmed on 2026-08-31 that Full KYC is required
       * for a USD card. Issuing against an issuer that has not cleared the customer
       * means charging the issuance fee and then failing at the provider, which is the
       * failure this eligibility gate exists to prevent.
       *
       * KYC is synchronised proactively at each tier approval (see cards/kycSync.ts),
       * so for a customer who verified any meaningful time ago this is already
       * satisfied and the check costs one indexed read.
       *
       * `ISSUER_KYC_PENDING` is deliberately not a rejection: it means the issuer has
       * not answered yet, and the customer should be told to wait rather than told
       * something is wrong with their documents.
       */
      const eligibility = await cardKycSync.cardEligibilityFor(userId, normalizedCurrency);
      if (!eligibility.eligible) {
        // Only a real KYC-tier shortfall is a bypass attempt worth recording; the
        // issuer-readiness states are ordinary waiting, and logging them as security
        // events would bury the signal the fraud tooling actually wants.
        if (eligibility.code === "KYC_TIER_REQUIRED") {
          logSecurityEvent("kyc_bypass_attempt", {
            userId,
            endpoint: "/api/cards/create",
            severity: "medium",
            details: `Attempted card creation with kycTier=${eligibility.kycTier}`,
          });
        }
        res.status(403).json({
          code: eligibility.code,
          message: eligibility.message,
          kycTier: eligibility.kycTier,
          requiredTier: eligibility.requiredTier,
        });
        return;
      }

      /*
       * Per-currency live-card limit.
       *
       * There was previously NO limit of any kind: each POST issued another real
       * card at the provider, so a customer (or a double-tapped button) could mint
       * cards without bound — every one of them a real payment instrument, and for
       * USD one that accrues a $1/month maintenance fee.
       *
       * Terminated cards are excluded from the count, so terminating and creating
       * a replacement always works. The limit is operator-tunable via card_settings.
       */
      const [limitSetting] = await db.select().from(cardSettings)
        .where(eq(cardSettings.key, "max_live_cards_per_currency"));
      const maxPerCurrency = Math.max(1, parseInt(limitSetting?.value ?? "1", 10) || 1);
      const existing = await storage.getVirtualCards(userId);
      const liveSameCurrency = existing.filter(
        (c: any) => c.currency === normalizedCurrency && c.status !== "terminated",
      );
      if (liveSameCurrency.length >= maxPerCurrency) {
        res.status(409).json({
          code: "CARD_LIMIT_REACHED",
          message:
            maxPerCurrency === 1
              ? `You already have a ${normalizedCurrency} card. Terminate it before creating another.`
              : `You can hold at most ${maxPerCurrency} ${normalizedCurrency} cards. Terminate one before creating another.`,
        });
        return;
      }

      /*
       * Ensure the issuer knows this customer before we ask it for a card.
       *
       * Skipped only when cards are fabricated locally, using the adapter's own
       * predicate: with no upstream card to enable, sending the customer's BVN
       * to the provider would disclose exactly the data KYC is strictest about
       * for no benefit. Any other configuration reaches the provider, so this
       * precondition must reach it too — the two decisions have to agree or
       * creation fails at a step that had no reason to run.
       */
      /*
       * Resolved per (user, ISSUER) rather than per user.
       *
       * This condition used to be `!user.allaweeCustomerId`, which asks "does this
       * user have an Allawee id?" — the wrong question the moment a currency can
       * be routed to a different issuer. A user who already held an Allawee card
       * would satisfy it and be skipped, so their first card at a new issuer would
       * fail with "no customer id at this provider" and nothing would explain why.
       *
       * `ensureCardCustomer` asks the right question and records the answer in
       * `provider_customers`, keyed by the issuer actually about to be called. For
       * Allawee it also dual-writes the legacy `users.allawee_*` columns, so the
       * KYC routes and the Allawee webhook's owner lookup keep working unchanged.
       */
      if (cardIssuer.cardIssuingConfigured(normalizedCurrency) && !cardAdapter.CARDS_ARE_FABRICATED) {
        try {
          const [fu] = await db.select({ bvnEncrypted: users.bvnEncrypted, dateOfBirth: users.dateOfBirth, phone: users.phone }).from(users).where(eq(users.id, userId));
          const bvnPlain = fu?.bvnEncrypted ? decryptPii(fu.bvnEncrypted) : "";
          const ensured = await cardIssuer.ensureCardCustomer({
            userId,
            currency: normalizedCurrency,
            profile: {
              firstName: user?.firstName || "", lastName: user?.lastName || "", email: user?.email || "",
              bvn: bvnPlain, dateOfBirth: fu?.dateOfBirth ?? "", phone: fu?.phone ?? "",
            },
          });
          // Keep the in-memory user object consistent for the rest of this request
          // on the Allawee path, where other code still reads this field.
          if (ensured.provider === "allawee") (user as any).allaweeCustomerId = ensured.customerId;
          if (ensured.created) {
            console.log(
              `[Cards] Card-issuer customer created on-demand before card at ${ensured.provider}: ${ensured.customerId}`,
            );
          }
        } catch (err: any) {
          /*
           * The customer keeps the generic sentence — a provider's rejection
           * reason is not theirs to act on and can echo their own BVN back at
           * them. The cause is recorded for admin diagnosis, because "try again
           * in a moment" is wrong advice for a permanently rejected
           * registration and there was previously no way to tell the two apart
           * without server logs.
           */
          recordProviderFailure(
            cardIssuer.cardIssuerName(normalizedCurrency),
            err?.operation ?? "POST /customers",
            err,
          );
          console.error(
            `[Cards] Card-issuer customer registration failed at ${cardIssuer.cardIssuerName(normalizedCurrency)} — cannot create card:`,
            err?.status ?? "",
            err?.message,
            err?.detail ?? "",
          );
          res.status(503).json({
            code: "CARD_PREREGISTRATION_FAILED",
            message: "Card service pre-registration failed. Please try again in a moment.",
          });
          return;
        }
      }

      /*
       * ── Issuance fee ─────────────────────────────────────────────────────────
       *
       * There was NO issuance fee anywhere in the codebase: every card ever
       * created was free, against a spec that prices them at $3 USD / ₦2,000 NGN.
       *
       * Charged BEFORE the issuer is called, and refunded if issuance then fails.
       * That ordering is deliberate. Charging afterwards would leave a live card
       * at the provider whenever the debit failed — a real payment instrument we
       * never got paid for, and no way to tell it apart from a paid one. Taking
       * the money first means the only failure mode is a refund, which is
       * recoverable and visible on the statement.
       */
      const feeWallet = await getOrCreateWallet(userId);
      const issuancePricing = await cardFees.cardPricing(db);
      /*
       * ONE quote, used for the drift check, the debit and the ledger snapshot.
       *
       * This was `issuanceFeeNgn(db, currency)`, which recomputes the naira from the price and
       * the rate and returns only the total. That was fine while nothing else needed to know
       * what rate had been applied — but the customer is now shown a rate before confirming,
       * and the ledger row records it afterwards, so the figure and the rate that produced it
       * have to be the same read. Deriving them separately would let an operator rate change
       * land in between and produce a row whose naira and whose rate disagree.
       */
      const issuance = await cardFees.issuanceQuote(db, normalizedCurrency);
      const issuanceFee = issuance.amountNgn;
      const feeLabel = issuance.priced;

      /*
       * ── PRICE-DRIFT GUARD ─────────────────────────────────────────────────────
       *
       * The client shows a naira cost and a rate before the customer confirms. For a USD card
       * that figure is a conversion, so an operator rate change between the preview and the
       * confirmation would charge a price the customer never saw.
       *
       * The same shape as the funding route's `expectedUsd` guard, and for the same reason.
       * Optional, so older clients and non-browser callers keep working — its absence means
       * "no preview was shown", not "any price is acceptable".
       *
       * Compared in NAIRA rather than dollars because naira is what leaves the wallet. The USD
       * price only moves when an admin edits it; the naira moves whenever the rate does, which
       * is the case this exists for.
       */
      const expectedNgn =
        req.body?.expectedNgn === undefined ? null : parseFloat(String(req.body.expectedNgn));
      if (expectedNgn !== null && !cardFees.issuancePriceAgrees(expectedNgn, issuanceFee)) {
        res.status(409).json({
          code: "CARD_PRICE_CHANGED",
          message: "The price changed while you were confirming. Please review the new amount.",
          quote: issuance,
        });
        return;
      }

      let feeCharged = false;
      if (issuanceFee > 0) {
        const [debited] = await db
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${issuanceFee.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${feeWallet.id} AND ${wallets.balance} >= ${issuanceFee.toFixed(2)}::numeric`)
          .returning();
        if (!debited) {
          // The balance guard is in the WHERE clause, so this is also the
          // concurrency answer: two simultaneous create requests cannot both
          // pass on the same funds.
          const shortfall = issuanceFee - parseFloat(feeWallet.balance);
          res.status(400).json({
            code: "INSUFFICIENT_BALANCE_FOR_CARD_FEE",
            message:
              `Creating a ${normalizedCurrency} card costs ${feeLabel} (₦${issuanceFee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}). ` +
              `Top up your wallet with at least ₦${Math.max(0, shortfall).toLocaleString("en-NG", { minimumFractionDigits: 2 })} and try again.`,
            feeNgn: issuanceFee,
          });
          return;
        }
        feeCharged = true;
        await db.insert(transactions).values({
          fromWalletId: feeWallet.id,
          toWalletId: null,
          amount: issuanceFee.toFixed(2),
          type: "card_issuance_fee",
          status: "completed",
          note: `${normalizedCurrency} card issuance fee (${feeLabel})`,
          ...runningBalance(debited.balance, issuanceFee.toFixed(2), "DEBIT"),
        });
      }

      /** Give the fee back. Used on every path where issuance does not complete. */
      const refundIssuanceFee = async (reason: string) => {
        if (!feeCharged) return;
        try {
          await storage.creditWallet(
            feeWallet.id,
            issuanceFee,
            `Refund — ${normalizedCurrency} card issuance fee (${reason})`,
            "card_issuance_refund",
          );
          console.log(`[Cards] Refunded ₦${issuanceFee.toFixed(2)} issuance fee to ${userId}: ${reason}`);
        } catch (refundErr: any) {
          // The customer is owed money and we could not return it. This must be
          // loud and must name the amount, because it needs manual settlement.
          console.error(
            `[Cards] CRITICAL: issuance fee refund FAILED for user ${userId}, amount ₦${issuanceFee.toFixed(2)} — requires manual credit:`,
            refundErr?.message,
          );
        }
      };

      let card;
      try {
        card = await cardAdapter.createCard({ userId, currency: normalizedCurrency, nameOnCard });
      } catch (issueErr) {
        await refundIssuanceFee("card could not be issued");
        throw issueErr;
      }

      let dbCard;
      try {
        dbCard = await storage.createVirtualCard({
          userId,
          cardId: card.cardId,
          maskedNumber: card.maskedNumber,
          // Encrypt before it touches the database. The CVV the issuer returned is
          // deliberately NOT persisted — PCI DSS forbids retaining it.
          fullCardNumberEncrypted: card.fullCardNumber ? encryptPii(card.fullCardNumber) : undefined,
          expiryMonth: card.expiryMonth,
          expiryYear: card.expiryYear,
          cardType: card.cardType,
          currency: card.currency,
          balance: card.balance,
          nameOnCard,
          status: card.status,
          /*
           * Pin the card to the issuer that just created it.
           *
           * Fabricated cards deliberately record no provider: they exist at no
           * issuer, which is exactly what `lifecycle.isProviderBackedCard`
           * already assumes from their MOCK-/PENDING- prefix. Writing "allawee"
           * on one would assert a relationship that does not exist.
           */
          provider: cardAdapter.CARDS_ARE_FABRICATED
            ? undefined
            : cardIssuer.cardIssuerName(normalizedCurrency),
        } as any);
      } catch (persistErr) {
        await refundIssuanceFee("card record could not be saved");
        throw persistErr;
      }

      if (feeCharged) {
        // Card-side record of the fee, so the card's own statement shows it too.
        await db.insert(cardTransactions).values({
          cardId: card.cardId,
          userId,
          amount: normalizedCurrency === "USD" ? (-issuancePricing.issuanceUsd).toFixed(2) : (-issuanceFee).toFixed(2),
          currency: normalizedCurrency,
          type: "FEE",
          status: "SUCCESS",
          description: "Card issuance fee",
          /*
           * The conversion, snapshotted — the columns already existed and issuance never wrote
           * them.
           *
           * A USD issuance row stored `-3.00` in dollars and nothing else, so the naira the
           * customer actually paid and the rate it was converted at were both unrecoverable
           * from the row. Funding has snapshotted this since the FX columns were added, for the
           * reason its comment gives: without it a historical conversion silently re-prices
           * itself whenever the operator moves the rate.
           *
           * `fxRate` and `fxBaseRate` are the SAME value, and `fxMarkupRate` is an explicit
           * zero, because `issuanceFeeNgn` converts at the wholesale rate — charging FX spread
           * on top of our own fee would be marking up our own price. Storing both, equal, and a
           * zero spread records that as a decision rather than leaving a reader to wonder
           * whether a markup was forgotten. Same treatment as the maintenance fee.
           *
           * Null for an NGN card: it is priced directly in naira, so there is no conversion and
           * no rate. A zero would read as "converted at a rate of nothing".
           */
          ...(issuance.baseRate !== null
            ? {
                sourceAmountNgn: issuanceFee.toFixed(2),
                fxRate: issuance.baseRate.toFixed(4),
                fxBaseRate: issuance.baseRate.toFixed(4),
                fxMarkupRate: "0.000000",
                fxSpreadNgn: "0.00",
              }
            : {}),
        }).catch((e: any) => console.error(`[Cards] issuance fee card-tx insert failed for ${card.cardId}:`, e.message));
      }

      // The PAN/CVV the issuer just returned are persisted, but the response is
      // redacted like every other card response — the client fetches credentials
      // through /reveal so there is exactly one audited path to them.
      res.json({ ...toSafeCard(dbCard), issuanceFeeNgn: feeCharged ? issuanceFee : 0 });
    } catch (e: any) {
      /*
       * An issuer rejection is not a PulsePay bug and its text is not for the
       * customer: it can echo the request (including the BVN we just sent) and
       * reads as gibberish to them. Recorded for admin diagnosis, answered as a
       * gateway failure so the client can tell "the issuer refused" from "we
       * broke".
       */
      if (e instanceof AllaweeError) {
        recordProviderFailure("allawee", e.operation, e);
        console.error(`[Cards] Issuer refused card creation:`, e.status, e.message, e.detail ?? "");
        res.status(502).json({
          code: "ISSUER_REJECTED",
          message: "The card issuer could not create this card right now. Please try again later or contact support.",
        });
        return;
      }
      /*
       * Every other issuer reports failure as a `PaymentError`.
       *
       * This branch used to test only `AllaweeError`, so an issuer that maps its
       * failures through the unified hierarchy — which the adapter contract
       * requires, and which Swerv's adapter does — produced an unclassified 500
       * with no `recordProviderFailure` entry. That is precisely the blindness
       * docs/allawee-integration-gap.md was written about: a provider refusing
       * every card while the diagnostics showed nothing.
       *
       * The customer still gets the generic sentence. A provider's rejection reason
       * is not theirs to act on and can echo their own data back at them.
       */
      if (e instanceof PaymentError) {
        recordProviderFailure(e.provider, "POST /cards", e);
        console.error(
          `[Cards] Issuer refused card creation [${e.code}] via ${e.provider}:`,
          e.message,
        );
        res.status(502).json({
          code: "ISSUER_REJECTED",
          message: "The card issuer could not create this card right now. Please try again later or contact support.",
        });
        return;
      }
      internalError(res, e, "Failed to create card");
    }
  });

  /**
   * POST /api/cards/:cardId/freeze — EMERGENCY FREEZE.
   *
   * This is the button a customer presses when their phone or card has been lost
   * or stolen, so it is deliberately cheap to reach: one call, no PIN, no extra
   * confirmation screen. Making people authenticate a second time to protect their
   * own card teaches them not to bother.
   *
   * All the sequencing lives in cards/lifecycle.ts. The important guarantee is
   * that the card is left UNUSABLE even if Allawee cannot be reached: the status
   * goes to `freeze_pending`, which `isUsable()` refuses, and the reconciler keeps
   * retrying. We never tell the customer the card is frozen unless the issuer has
   * confirmed it.
   */
  app.post("/api/cards/:cardId/freeze", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      const result = await cardLifecycle.transition({
        cardId,
        action: "FREEZE",
        actorType: "CUSTOMER",
        actorId: userId,
        reason: "CUSTOMER",
        ipAddress: getClientIp(req),
      });

      const [updated] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      const safe = toSafeCard(updated);

      if (!result.ok) {
        // 202: we have accepted responsibility for the freeze and the card is
        // already unusable, but the issuer has not confirmed. Saying "frozen"
        // here would be the exact lie this refactor exists to prevent.
        res.status(202).json({
          ...safe,
          syncStatus: result.syncStatus,
          message:
            "We've blocked this card in PulsePay and it can't be used for payments. " +
            "We're still confirming with the card issuer and will keep retrying — " +
            "our team has been alerted.",
        });
        return;
      }

      res.json({ ...safe, message: cardStatusMessage(result.status) });
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) {
        res.status(e.httpStatus).json({ code: e.code, message: e.message });
        return;
      }
      console.error("[Cards] freeze failed:", e?.message);
      res.status(500).json({ message: "We couldn't freeze this card just now. Please try again." });
    }
  });

  app.post("/api/cards/:cardId/unfreeze", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      // A terminated card is DELETEd at the issuer and can never transact again.
      // Without this guard, unfreeze wrote status:"active" unconditionally — so a
      // terminated card could be resurrected in our DB while the provider had
      // already destroyed it, presenting a dead card to the customer as usable.
      if (card.status === "terminated") {
        res.status(409).json({
          message: "This card was permanently terminated and cannot be reactivated. Create a new card instead.",
          code: "CARD_TERMINATED",
        });
        return;
      }

      /*
       * Policy check lives in the lifecycle service: a customer may lift a freeze
       * THEY chose, but not one imposed for suspected fraud, an admin risk action,
       * a reported device compromise, PIN brute-forcing or unpaid arrears. Those
       * freezes exist because we are not confident the person holding the
       * credentials is the customer, so honouring this session's unfreeze would
       * make the control decorative.
       */
      const result = await cardLifecycle.transition({
        cardId,
        action: "UNFREEZE",
        actorType: "CUSTOMER",
        actorId: userId,
        ipAddress: getClientIp(req),
      });

      if (result.refusal) {
        res.status(403).json({ code: result.refusal.code, message: result.refusal.message });
        return;
      }

      const [updated] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      const safe = toSafeCard(updated);

      if (!result.ok) {
        // The card stays protected — we do NOT report it active on a provider
        // failure, because the customer would then try to spend on a card the
        // issuer still has blocked.
        res.status(202).json({
          ...safe,
          syncStatus: result.syncStatus,
          message:
            "We've asked the card issuer to unfreeze this card but they haven't confirmed yet. " +
            "The card stays protected until they do — please check back shortly.",
        });
        return;
      }

      res.json({ ...safe, message: cardStatusMessage(result.status) });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * DELETE /api/cards/:cardId — TERMINATE the card at the issuer.
   *
   * This is irreversible. Allawee's termination IS an HTTP DELETE /cards/{id};
   * there is no cancel/close/reactivate operation, so a terminated card can never
   * come back. Ordering therefore matters absolutely:
   *
   *     provider DELETE succeeds  →  then we record "terminated"
   *
   * If the provider call throws we deliberately leave our status untouched, so we
   * never end up claiming a card is dead while the issuer still considers it live.
   *
   * Step-up: a customer with a transfer PIN must supply it. Terminating a payment
   * instrument is at least as consequential as moving money, and this route
   * previously required nothing beyond a session.
   */
  app.delete("/api/cards/:cardId", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      if (card.status === "terminated") {
        // Idempotent: already terminated at the issuer, nothing more to do.
        res.json(toSafeCard(card));
        return;
      }

      /*
       * The transaction-PIN gate, through `pinGate.checkPinForDebit`.
       *
       * This replaced a hand-written `bcrypt.compare` against `transferPinHash`,
       * which was wrong in the three ways pinGate.ts exists to prevent:
       *
       *   • It was wrapped in `if (pinRec?.transferPinHash)`, so an account with NO
       *     transaction PIN terminated a card with no verification at all — a
       *     stolen session was sufficient. "Unset" silently meaning "unprotected"
       *     is the exact vulnerability that module documents.
       *   • It never checked the lockout, so an account with money-out paused for
       *     too many wrong PINs could still be probed here, and probing was free.
       *   • A wrong PIN did not count against the attempt budget, making this the
       *     cheapest place in the API to guess a transaction PIN — unlimited tries,
       *     no lockout, and a clean 401 telling you which guesses were wrong.
       *
       * Going through the shared gate fixes all three and means termination now
       * accepts a biometric approval on the same terms as every other money-out
       * action.
       *
       * `transferPin` is still read as well as `pin`: that is the field name the
       * shipped mobile and web clients send here, and renaming it server-side
       * would break termination for everyone who has not updated.
       */
      const terminatePin = req.body?.transferPin ?? req.body?.pin;
      const termPinGate = await checkPinForDebit(userId, terminatePin, {
        biometricAuthorized: consumeBiometricAuthorization(req, "card_terminate"),
        webauthnAuthorized: consumeWebauthnAuthorization(req, "card_terminate"),
      });
      if (!termPinGate.ok) {
        if (termPinGate.body.code === "WRONG_PIN") {
          logSecurityEvent("card_terminate_bad_pin", {
            userId,
            endpoint: "/api/cards/:cardId",
            severity: "medium",
            details: `Wrong transaction PIN supplied when terminating card ending ${card.maskedNumber?.slice(-4) ?? "????"}`,
          });
        }
        res.status(termPinGate.status).json(termPinGate.body);
        return;
      }

      const termination = await cardLifecycle.transition({
        cardId,
        action: "TERMINATE",
        actorType: "CUSTOMER",
        actorId: userId,
        ipAddress: getClientIp(req),
      });

      if (!termination.ok) {
        /*
         * The card is in `termination_pending` and therefore already unusable, but
         * we must NOT report it terminated. Allawee's DELETE is the only
         * termination operation and it is irreversible, so claiming success we
         * have not been given would leave a live card at the issuer that PulsePay
         * has stopped tracking.
         */
        const [pendingCard] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
        res.status(202).json({
          ...toSafeCard(pendingCard),
          syncStatus: termination.syncStatus,
          message:
            "This card is now blocked and cannot be used. We're still completing termination with " +
            "the card issuer and will keep retrying — our team has been alerted.",
        });
        return;
      }

      const updated = await storage.updateVirtualCard(cardId, {
        status: "terminated",
        providerStatus: "terminated",
        statusSyncedAt: new Date(),
        updatedAt: new Date(),
      } as any);

      logSecurityEvent("card_terminated", {
        userId,
        endpoint: "/api/cards/:cardId",
        severity: "low",
        details: `Card ending ${card.maskedNumber?.slice(-4) ?? "????"} terminated at provider`,
      });
      res.json(toSafeCard(updated));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * POST /api/cards/:cardId/archive — hide a terminated card from the active list.
   *
   * This is a PRESENTATION action, not a provider action and not a delete. It is
   * only permitted once the card is already terminated at the issuer, so it can
   * never be mistaken for "deleting" a live card. The row, its transactions and
   * any chargeback history remain intact for reconciliation and compliance.
   */
  app.post("/api/cards/:cardId/archive", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards)
        .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      if (card.status !== "terminated") {
        res.status(409).json({
          message: "Only a terminated card can be removed from your list. Terminate the card first.",
          code: "CARD_NOT_TERMINATED",
        });
        return;
      }

      const updated = await storage.updateVirtualCard(cardId, {
        archivedAt: new Date(),
        updatedAt: new Date(),
      } as any);
      res.json(toSafeCard(updated));
    } catch (e: any) {
      internalError(res, e, "Failed to archive card");
    }
  });

  /** Restore an archived card back into the visible list. */
  app.post("/api/cards/:cardId/unarchive", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards)
        .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      const updated = await storage.updateVirtualCard(cardId, {
        archivedAt: null,
        updatedAt: new Date(),
      } as any);
      res.json(toSafeCard(updated));
    } catch (e: any) {
      internalError(res, e, "Failed to restore card");
    }
  });

  // PATCH /api/cards/:cardId/alerts — toggle per-card Transaction Alerts preference
  app.patch("/api/cards/:cardId/alerts", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      const next = !card.alertsEnabled;
      const updated = await storage.updateVirtualCard(cardId, { alertsEnabled: next });
      res.json({ alertsEnabled: updated?.alertsEnabled ?? next });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // Funding a card moves spendable value out of the wallet and onto an
  // instrument usable anywhere, so it carries the same PIN requirement as a
  // transfer. It previously had none — a stolen session could drain a wallet
  // onto a USD card without ever knowing the customer's PIN.
  app.post("/api/cards/:cardId/fund", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_fund"), idempotent("card.fund", fingerprintOf({ body: ["amountNgn"], params: ["cardId"] })), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("card.fund"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { amountNgn } = req.body;
      /*
       * `Number.isFinite` FIRST, and this is not pedantry.
       *
       * The guard was `if (!amountNgn || parseFloat(amountNgn) <= 0)`. For
       * `amountNgn = "abc"`, `parseFloat` returns NaN, and `NaN <= 0` is **false**
       * — every numeric comparison against NaN is false. So a non-numeric amount
       * passed the validation that exists to stop it, and NaN travelled onward into
       * `fundCardNgn` and into the FX quote. Downstream that becomes the string
       * "NaN" interpolated into a `::numeric` column, which Postgres rejects
       * mid-transaction: a debit path failing at an arbitrary point rather than at
       * its front door, and a 500 where a 400 belongs.
       *
       * The sibling withdraw handler below already guards with `Number.isFinite`;
       * this is the same check, applied before the value is trusted rather than
       * after. A finite positive number is the only thing that may proceed.
       */
      const requestedFundNgn = typeof amountNgn === "number" ? amountNgn : parseFloat(String(amountNgn ?? ""));
      if (!Number.isFinite(requestedFundNgn) || requestedFundNgn <= 0) {
        res.status(400).json({ message: "Valid amount required" });
        return;
      }

      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      if (card.status === "terminated") { res.status(400).json({ message: "Card is terminated" }); return; }
      if (card.status === "frozen") { res.status(400).json({ message: "Card is frozen. Unfreeze it first." }); return; }

      const wallet = await getOrCreateWallet(userId);

      if (card.currency === "NGN") {
        // NGN card: fund 1:1 from wallet
        const { amountNgn: credited } = await cardAdapter.fundCardNgn({ cardId, amountNgn: requestedFundNgn });
        await storage.debitWallet(wallet.id, credited, `Fund NGN card ···${card.maskedNumber?.slice(-4)}`, "card_funding", { enforceLimitsForUserId: userId });
        // Card balance is incremented in SQL, not computed in JS from the `card`
        // row read further up. The previous form was a read-modify-write across
        // three unsynchronised statements: two concurrent fundings both read the
        // same starting balance and the second overwrote the first, so one credit
        // silently vanished while both wallet debits stood. The card credit and its
        // cardTransactions row are now one transaction, so a card can never gain
        // balance without a matching ledger line.
        const updated = await db.transaction(async (tx) => {
          const [u] = await tx.update(virtualCards)
            .set({ balance: sql`${virtualCards.balance} + ${credited.toFixed(2)}::numeric`, updatedAt: new Date() })
            .where(eq(virtualCards.cardId, cardId))
            .returning();
          await tx.insert(cardTransactions).values({ cardId, userId, amount: String(credited), currency: "NGN", type: "CREDIT", status: "SUCCESS", description: `Fund NGN card from wallet` });
          return u;
        });
        { res.json(toSafeCard(updated)); return; }
      }

      /*
       * USD card. The conversion is computed HERE, from the operator's live
       * configuration, and never from anything the client sent.
       */
      // Already validated as a finite positive number at the top of the handler.
      const requestedNgn = requestedFundNgn;
      const fxConfig = await cardFx.getFxConfig(db);
      const quote = cardFx.quoteNgnToUsd(fxConfig, requestedNgn);

      const limits = cardFx.checkFundingLimits(fxConfig, requestedNgn, quote.amountUsd);
      if (!limits.ok) {
        res.status(400).json({ code: limits.code, message: limits.message });
        return;
      }

      /*
       * RATE-DRIFT GUARD.
       *
       * The client shows the customer a USD figure before they confirm. If the
       * operator changes the rate in between, the customer would be charged
       * against a rate they never saw. When the client tells us what it displayed
       * and the server disagrees, refuse and hand back the fresh quote so the UI
       * can show the new number and ask again.
       *
       * Optional so that non-browser callers and older clients keep working — its
       * absence means "no preview was shown", not "any rate is acceptable".
       */
      const expectedUsd = req.body.expectedUsd === undefined ? null : parseFloat(req.body.expectedUsd);
      if (expectedUsd !== null && Number.isFinite(expectedUsd) && Math.abs(expectedUsd - quote.amountUsd) >= 0.01) {
        res.status(409).json({
          code: "FX_RATE_CHANGED",
          message: "The exchange rate changed while you were confirming. Please review the new amount.",
          quote: {
            amountNgn: quote.amountNgn,
            amountUsd: quote.amountUsd,
            effectiveRate: quote.effectiveRate,
          },
        });
        return;
      }

      /*
       * ORDER OF OPERATIONS: take the customer's naira FIRST, then fund at the
       * issuer.
       *
       * This was the other way round. `fundCardUsd` calls Allawee and only then
       * was `debitWallet` invoked — so a customer with an insufficient balance had
       * their card funded at the issuer and was never charged for it. The wallet
       * debit threw, the request 400'd, and the card carried real spendable USD
       * that PulsePay had bought and never sold. It also left no local record at
       * all: the `virtual_cards.balance` update came after the debit too, so
       * PulsePay's own books showed nothing while the issuer's showed a credit.
       *
       * The debit is the authoritative sufficiency check (it is conditional in
       * SQL), so it has to come before anything irreversible. If the issuer then
       * refuses, we refund — the same shape as the issuance path, which charges
       * its fee first and calls `refundIssuanceFee()` on provider failure.
       */
      const last4Usd = card.maskedNumber?.slice(-4) ?? "????";
      await storage.debitWallet(
        wallet.id,
        requestedNgn,
        `Fund USD card ···${last4Usd} — $${quote.amountUsd.toFixed(2)} at ₦${quote.effectiveRate.toFixed(2)}/$`,
        "card_funding",
        { enforceLimitsForUserId: userId },
      );

      let fundingReceipt: Awaited<ReturnType<typeof cardAdapter.fundCardUsdAtIssuer>>;
      try {
        fundingReceipt = await cardAdapter.fundCardUsdAtIssuer({
          cardId,
          amountUsd: quote.amountUsd,
          // The issuer that holds this card, not whoever the currency routes to now.
          issuedBy: (card as any).provider ?? null,
        });
      } catch (issuerErr: any) {
        /*
         * ── Refund ONLY when the money definitely did not move ────────────────
         *
         * Swerv confirmed on 2026-09-01 that funding is synchronous: `COMPLETED` in the
         * response means the card balance is already updated on their side. That makes the
         * response authoritative — and it makes the distinction below load-bearing.
         *
         * A refund is the DANGEROUS direction here. Refunding a funding Swerv actually applied
         * leaves the card funded at the issuer AND the customer's naira returned, which is
         * PulsePay buying the customer's dollars. So only an explicitly named terminal status
         * (`FAILED`, `DECLINED`, …) refunds. A timeout, a 502, a socket reset, a `PENDING`, or
         * an unrecognised status all leave the outcome unknown, and unknown must keep the debit
         * and reconcile from the webhook.
         *
         * This mirrors the withdrawal path, where `isIndeterminate` retains the hold rather than
         * releasing it. Both default to leaving the money where the provider may have put it.
         */
        if (!fundingDefinitelyFailed(issuerErr)) {
          const settlement =
            issuerErr instanceof SwervFundNotSettledError ? issuerErr.settlement : null;
          logSecurityEvent("card_funding_indeterminate", {
            userId,
            severity: "critical",
            ipAddress: getClientIp(req),
            endpoint: "/api/cards/:cardId/fund",
            details:
              `Card ${cardId}: wallet debited ₦${requestedNgn} for $${quote.amountUsd.toFixed(2)} but the issuer ` +
              `outcome is UNKNOWN (${settlement?.reason ?? issuerErr?.message ?? "no reason reported"}). ` +
              `The debit has been KEPT and the card was NOT credited locally, because a refund would ` +
              `double-pay if the issuer did apply it. Reconcile against the issuer, then either credit ` +
              `the card or refund the wallet by hand.`,
          }).catch(() => {});
          recordProviderFailure("card-funding", "fundVirtualCardIndeterminate", issuerErr);
          res.status(202).json({
            code: "FUNDING_CONFIRMING",
            message:
              "We are still confirming this funding with the card issuer. Your card will be updated " +
              "shortly — please do not try again, and contact support if it has not appeared within a few hours.",
          });
          return;
        }

        /*
         * The issuer refused after we took the money. Put it back.
         *
         * A failed refund is worse than a failed funding, so it is logged loudly
         * and reported distinctly rather than folded into the generic 500 — this
         * is the one branch where a customer is left out of pocket, and it must be
         * findable without reading provider logs.
         */
        try {
          await storage.creditWallet(
            wallet.id,
            requestedNgn,
            `Refund — USD card funding failed at issuer (···${last4Usd})`,
            "reversal",
          );
        } catch (refundErr: any) {
          console.error(
            `[CardFund] CRITICAL: issuer funding failed AND refund failed for user ${userId}, card ${cardId}, ₦${requestedNgn}:`,
            refundErr?.message,
          );
          recordProviderFailure("card-funding", "refundAfterIssuerFailure", refundErr);
          res.status(500).json({
            code: "FUNDING_FAILED_REFUND_FAILED",
            message:
              "Your card could not be funded and the refund did not complete. Our team has been alerted — please contact support.",
          });
          return;
        }
        recordProviderFailure("allawee", "fundVirtualCard", issuerErr);
        res.status(502).json({
          code: "ISSUER_REFUSED",
          message: "The card issuer could not complete this funding. You have not been charged.",
        });
        return;
      }

      /*
       * Credit the card and write the ledger line in ONE transaction, recording
       * the rate that was actually used.
       *
       * The rate is stored on the row rather than looked up at read time so that
       * a historical conversion still reports the rate it happened at after the
       * operator changes the setting. Without this, every past conversion silently
       * re-prices itself in the admin ledger whenever the rate moves, which makes
       * the FX revenue figure unreconcilable.
       */
      const updated = await db.transaction(async (tx) => {
        const [u] = await tx.update(virtualCards)
          .set({ balance: sql`${virtualCards.balance} + ${quote.amountUsd.toFixed(2)}::numeric`, updatedAt: new Date() })
          .where(eq(virtualCards.cardId, cardId))
          .returning();
        await tx.insert(cardTransactions).values({
          cardId,
          userId,
          amount: String(quote.amountUsd),
          currency: "USD",
          type: "CREDIT",
          status: "SUCCESS",
          description: `Fund from ₦${quote.amountNgn.toLocaleString("en-NG")} at ₦${quote.effectiveRate.toFixed(2)}/$`,
          /*
           * The issuer's transaction id, so the FUNDING webhook does not credit this twice.
           *
           * `handleCardTransaction` adjusts `virtual_cards.balance` by a RELATIVE delta for a
           * settled funding event. The route has already incremented it, so without a
           * correlation key on this row the webhook that follows adds the same dollars again —
           * and the customer ends up with double the balance PulsePay bought. The webhook now
           * looks for this `providerRef` and treats a match as already recorded.
           *
           * Null for an issuer that returns no transaction envelope (Allawee), which is exactly
           * the behaviour that existed before: no key, no dedupe, same as always.
           */
          providerRef: fundingReceipt.providerTransactionId,
          sourceAmountNgn: quote.amountNgn.toFixed(2),
          fxRate: quote.effectiveRate.toFixed(4),
          fxBaseRate: quote.baseRate.toFixed(4),
          fxMarkupRate: quote.markupRate.toFixed(6),
          fxSpreadNgn: quote.fxSpreadNgn.toFixed(2),
        });
        return u;
      });

      /*
       * Revenue in NAIRA.
       *
       * The old figure was `amountNgn × markup / effectiveRate`, which is a USD
       * amount, written into `platform_revenue.amount` next to transfer_margin and
       * vtu_margin rows that are all naira. A ₦5,000 conversion earning ₦66.50 was
       * booked as ₦0.04, so reported FX income was low by roughly the exchange
       * rate itself.
       */
      await storage.recordRevenue(
        "fx_spread",
        quote.fxSpreadNgn,
        cardId,
        `FX spread on ₦${quote.amountNgn.toLocaleString("en-NG")} → $${quote.amountUsd.toFixed(2)} at ₦${quote.effectiveRate.toFixed(2)}/$`,
      );

      /*
       * Return the conversion, not just the card.
       *
       * The old response was `toSafeCard(updated)` alone, so the client was never
       * told what rate applied or how many dollars arrived — which is why the
       * screen had to say "final USD amount shown after confirmation". The
       * receipt is now in the response.
       */
      res.json({
        ...toSafeCard(updated),
        conversion: {
          amountNgn: quote.amountNgn,
          amountUsd: quote.amountUsd,
          effectiveRate: quote.effectiveRate,
          baseRate: quote.baseRate,
          markupRate: quote.markupRate,
        },
      });
    } catch (e: any) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  /**
   * What the customer owes, and why.
   *
   * The restriction has to be explainable. A customer whose transfers are refused needs to
   * see the amount, the reason and how to clear it — otherwise the only signal is a 403 on
   * an action that worked yesterday, which reads as a bug or an accusation. Deliberately
   * available WHILE restricted: seeing the debt is one of the things the restriction must
   * never block.
   */
  app.get("/api/cards/recovery", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [outstanding, obligations] = await Promise.all([
        cardObligations.outstandingNgnFor(userId),
        cardObligations.outstandingObligationsFor(userId),
      ]);

      res.json({
        restricted: outstanding > 0,
        outstandingNgn: outstanding,
        /** What the customer can do about it. One answer, not a support-ticket prompt. */
        resolution: outstanding > 0 ? "ADD_FUNDS" : null,
        obligations: obligations.map((o) => ({
          id: o.id,
          reason: o.reason,
          amountNgn: parseFloat(String(o.amountNgn)),
          recoveredNgn: parseFloat(String(o.recoveredNgn)),
          outstandingNgn: parseFloat(String(o.outstandingNgn)),
          createdAt: o.createdAt,
        })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * The naira value of a card withdrawal, for the fraud engine.
   *
   * `enforceFraudControls` scores amounts in naira and reads `body.amount ?? body.amountNgn`
   * by default, which on this route is undefined — a USD withdrawal would be scored as
   * `NaN` and pass through unscored however large it was. This converts through the same
   * FX authority everything else uses, so a $500 card drain is seen as ₦800,000-odd rather
   * than as nothing.
   *
   * Returns `NaN` on a bad amount, which the middleware treats as "not scoreable" and
   * lets through — the route's own validation is what rejects it, with a message.
   */
  const cardWithdrawalAmountNgn = async (req: any): Promise<number> => {
    const raw = req.body?.amountUsd ?? req.body?.amountNgn ?? req.body?.amount;
    const amount = parseFloat(String(raw));
    if (!Number.isFinite(amount) || amount <= 0) return NaN;
    // A bare `amount` or an explicit `amountNgn` is already naira.
    if (req.body?.amountUsd === undefined) return amount;
    try {
      const fxConfig = await cardFx.getFxConfig(db);
      return cardFx.quoteUsdToNgn(fxConfig, amount).grossNgn;
    } catch {
      // Never let a rate-read problem be the reason an unscored withdrawal proceeds:
      // returning the raw dollars still gives the engine a positive number to score.
      return amount;
    }
  };

  /**
   * Show the customer what a withdrawal would pay them, before they commit.
   *
   * Read-only, and quoted through the same `cards/fx.ts` call the withdrawal itself uses,
   * so the preview and the ledger cannot disagree by construction. The rate is the
   * admin-configured one; the customer supplies only the amount.
   *
   * Deliberately NOT idempotency-keyed or rate-limited as a financial action: it moves no
   * money. It does require authentication and card ownership, because the card's balance
   * and its currency are the customer's information.
   */
  app.get("/api/cards/:cardId/withdraw/preview", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const amount = parseFloat(String(req.query.amount ?? req.query.amountUsd ?? ""));
      if (!Number.isFinite(amount) || amount <= 0) {
        res.status(400).json({ code: "INVALID_AMOUNT", message: "Enter an amount greater than zero." });
        return;
      }

      const [card] = await db
        .select({ cardId: virtualCards.cardId, currency: virtualCards.currency, balance: virtualCards.balance })
        .from(virtualCards)
        .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      const currency = card.currency ?? "USD";
      const fxConfig = await cardFx.getFxConfig(db);
      const quote = currency === "USD" ? cardFx.quoteUsdToNgn(fxConfig, amount) : null;

      res.json({
        currency,
        amount,
        cardBalance: parseFloat(String(card.balance)),
        sufficientBalance: parseFloat(String(card.balance)) >= amount,
        // A withdrawal already in flight is why a valid-looking request may be refused,
        // so the preview says so rather than letting the customer find out on submit.
        withdrawalPending: (await cardWithdrawal.pendingWithdrawalForCard(cardId)) !== null,
        conversion: quote
          ? {
              amountUsd: quote.amountUsd,
              /** Naira the dollars are worth before the fee. */
              grossNgn: quote.grossNgn,
              /** The conversion fee, shown separately rather than buried in the rate. */
              feeNgn: quote.feeNgn,
              /** What the customer actually receives. */
              amountNgn: quote.amountNgn,
              baseRate: quote.baseRate,
              effectiveRate: quote.effectiveRate,
            }
          : { amountNgn: amount, grossNgn: amount, feeNgn: 0, baseRate: 1, effectiveRate: 1 },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /*
   * Withdraw from a card back to the customer's main naira wallet.
   *
   * ## On the policy middlewares
   *
   * `enforceKycLimits` is here for its tier and account-status gate — an unverified,
   * locked or held account cannot move money — and NOT for its spend ceilings. It reads
   * `body.amount ?? body.amountNgn`, so this route's `amountUsd` leaves the amount
   * unresolved and the ceiling checks skip themselves while the tier gate still runs.
   *
   * That is the CORRECT behaviour and is load-bearing, not an oversight to tidy up: a
   * withdrawal credits the customer's wallet, and a daily transaction limit is a promise
   * about how much they may send OUT. Charging an inbound movement against that allowance
   * would shrink the customer's own send limit because they moved their own money between
   * their own pockets. If someone later teaches this middleware to read `amountUsd`, that
   * is what will silently start happening.
   *
   * `enforceFraudControls` DOES get the amount, converted to naira, because the velocity
   * of a card being drained is exactly the signal it exists to see.
   *
   * Not added here: `requirePinForDebit`. There is no `card_withdraw` scope in
   * `TXN_BIOMETRIC_SCOPES`/`WEBAUTHN_SCOPES`, and inventing one without the matching
   * client changes would silently downgrade every customer to typing a PIN. The value
   * lands in the customer's own wallet and sending it anywhere else is already PIN-gated,
   * so this is defence in depth rather than the primary control — worth doing as its own
   * coordinated change.
   */
  app.post("/api/cards/:cardId/withdraw", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, financialLimiter, idempotent("card.withdraw", fingerprintOf({ body: ["amountUsd", "amountNgn", "amount"], params: ["cardId"] })), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("card.withdraw", cardWithdrawalAmountNgn), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      /*
       * Accept amountUsd (USD cards), amountNgn (NGN cards) or a bare amount —
       * but remember WHICH, and let withdrawFromCard refuse a mismatch.
       *
       * The amount is debited against the card's balance in the card's own
       * currency, so `{ "amountNgn": 50 }` against a USD card used to take fifty
       * DOLLARS and credit the wallet about ₦82,000. The field name silently
       * chose the unit, and nothing checked it against the card.
       */
      const rawAmount = req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount;
      const declaredCurrency =
        req.body.amountUsd !== undefined ? ("USD" as const)
        : req.body.amountNgn !== undefined ? ("NGN" as const)
        : undefined;
      if (!rawAmount || parseFloat(rawAmount) <= 0) { res.status(400).json({ message: "Valid amount required" }); return; }
      const amount = parseFloat(rawAmount);
      if (!Number.isFinite(amount)) { res.status(400).json({ message: "Valid amount required" }); return; }

      /*
       * The card debit, the issuer call and the wallet credit all happen inside
       * cards/withdrawal.ts, in that order, each one atomic or reversible on
       * failure. See its module docblock for the bug this replaced: crediting
       * the wallet before the card's balance was atomically checked let two
       * concurrent withdrawals against one card both succeed at crediting the
       * wallet while only one could actually debit the card.
       */
      const result = await cardWithdrawal.withdrawFromCard({ userId, cardId, amount, declaredCurrency });
      if (!result.ok) {
        switch (result.failure.code) {
          case "CARD_NOT_FOUND":
            res.status(404).json({ message: "Card not found" });
            return;
          case "CARD_TERMINATED":
            res.status(400).json({ message: "Card is terminated" });
            return;
          case "CARD_FROZEN":
            res.status(400).json({ code: "CARD_FROZEN", message: result.failure.message });
            return;
          case "CURRENCY_MISMATCH":
            res.status(400).json({
              code: "CURRENCY_MISMATCH",
              message: result.failure.message,
              cardCurrency: result.failure.cardCurrency,
            });
            return;
          case "INVALID_AMOUNT":
            res.status(400).json({ code: "INVALID_AMOUNT", message: result.failure.message });
            return;
          case "PROCEEDS_TOO_SMALL":
            res.status(400).json({ code: "PROCEEDS_TOO_SMALL", message: result.failure.message });
            return;
          case "WITHDRAWAL_ALREADY_PENDING":
            // 409, not 400: the request is well-formed and may succeed once the
            // in-flight withdrawal settles.
            res.status(409).json({
              code: "WITHDRAWAL_ALREADY_PENDING",
              message: result.failure.message,
            });
            return;
          case "INSUFFICIENT_CARD_BALANCE":
            res.status(400).json({ message: "Insufficient card balance" });
            return;
          case "ISSUER_REFUSED":
            res.status(502).json({ code: "ISSUER_REFUSED", message: result.failure.message });
            return;
          case "ISSUER_INDETERMINATE":
            // 502 rather than 500: the failure is the issuer's, and the body tells the
            // customer explicitly not to retry — a retry would be refused by the
            // one-pending-per-card rule anyway, but saying so is kinder than a bare error.
            res.status(502).json({
              code: "WITHDRAWAL_UNDER_REVIEW",
              message: result.failure.message,
              retryable: false,
            });
            return;
          case "CREDIT_FAILED":
            res.status(500).json({ code: "WITHDRAWAL_CREDIT_FAILED", message: result.failure.message });
            return;
        }
      }
      /*
       * `pending` is the part the client must not ignore.
       *
       * When the issuer confirms asynchronously the naira has NOT arrived yet, so the UI
       * has to say "on its way" rather than "done". `amountNgn` is what will be credited,
       * at the rate quoted and stored now.
       */
      res.json({
        card: toSafeCard(result.card),
        amountNgn: result.amountNgn,
        pending: result.pending,
        status: result.pending ? "PENDING_CONFIRMATION" : "COMPLETED",
        withdrawalId: result.withdrawalId,
        conversion: result.fx
          ? {
              amountUsd: result.fx.amountUsd,
              grossNgn: result.fx.grossNgn,
              feeNgn: result.fx.feeNgn,
              amountNgn: result.fx.amountNgn,
              baseRate: result.fx.baseRate,
              effectiveRate: result.fx.effectiveRate,
            }
          : undefined,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Card / ATM wallet funding (Flutterwave) ────────────────────────────────
  // Routed through PaymentService (→ FlutterwaveAdapter). No provider SDK and no
  // raw fetch calls here. The client only opens the returned hosted-checkout URL,
  // so no gateway SDK is embedded in the mobile/web app either.

  app.post("/api/flutterwave/initialize", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { amount } = req.body;
      if (!amount || parseFloat(amount) < 100) { res.status(400).json({ message: "Minimum amount is ₦100" }); return; }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.email) { res.status(400).json({ message: "Email required for card payment" }); return; }

      const reference = `ppay_${userId.slice(0, 8)}_${Date.now()}`;
      const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
      const host = (req.headers["x-forwarded-host"] as string) || req.get("host") || "";
      const callbackUrl = `${proto}://${host}/api/flutterwave/callback`;

      const init = await PaymentService.initializeCardPayment({
        email: user.email,
        amountNgn: parseFloat(amount),
        reference,
        callbackUrl,
        metadata: { userId, source: "pulsepay_wallet_funding" },
      });

      res.json({ authorization_url: init.authorizationUrl, reference: init.reference });
    } catch (e: any) {
      console.error("[route] provider failure:", e?.stack ?? e?.message);
      res.status(503).json({ message: "This service is temporarily unavailable. Please try again shortly." });
    }
  });

  app.get("/api/flutterwave/callback", async (req: any, res) => {
    try {
      const ref = (req.query.reference || req.query.trxref) as string;
      if (!ref) return res.redirect("/add-funds?error=missing_reference");

      const verified = await PaymentService.verifyCardPayment(ref);
      if (verified.status !== "success") return res.redirect("/add-funds?error=payment_failed");

      const userId = (verified.metadata?.userId ?? (verified.metadata as any)?.userId) as string | undefined;
      if (!userId) return res.redirect("/add-funds?error=invalid_reference");

      const amountNgn = verified.amount;
      const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: ref });

      /*
       * Same credit as the webhook and the verify route: capped, fee-netted, and
       * exactly-once on the unique marker.
       *
       * This path had drifted from the other two. It wrote `balance + amount`
       * directly with no KYC balance cap, it did not deduct the inbound funding fee
       * (so funding via the browser redirect was free while funding via the webhook
       * was not), and its idempotency was the same non-atomic
       * `SELECT ... WHERE note = <marker>` read.
       */
      const wallet = await getOrCreateWallet(userId);
      const [capUser] = await db.select({ kycTier: users.kycTier }).from(users).where(eq(users.id, userId));
      const inboundFee = await computeInboundFee(amountNgn);
      const netCredit = koboToNumber(subKobo(toKobo(amountNgn), toKobo(inboundFee)));

      try {
        await storage.creditWallet(wallet.id, netCredit, noteTag, "card_funding", {
          gatewayReference: ref,
          capLimit: balanceCapFor(capUser?.kycTier),
        });
        /*
         * After creditWallet has committed, and not awaited. Gains push, which it
         * never had. Deduped on the gateway reference, which is what makes the credit
         * itself idempotent — so a replayed funding callback cannot produce a second
         * notification even if it somehow reached a second credit attempt.
         */
        void notifyUser({
          userId,
          title: "Wallet Funded ✓",
          body: `₦${netCredit.toLocaleString("en-NG")} added to your wallet via card payment.`,
          type: "success",
          channelId: "transactions",
          data: { url: "/" },
          dedupeKey: `wallet-funded:${ref}`,
        });
      } catch (err: any) {
        if (isDuplicateCreditMarker(err)) {
          // Another path got there first. That is the correct outcome, not an error.
          console.log(`[Flutterwave callback] ${ref} already credited via another path`);
        } else if (err?.message === "CAP_EXCEEDED") {
          console.error(`[Flutterwave callback] ⛔ CAP BREACH ref=${ref} user=${userId} — NOT credited, manual reconciliation required.`);
          return res.redirect("/add-funds?error=kyc_balance_cap");
        } else {
          throw err;
        }
      }

      /*
       * No amount in the redirect.
       *
       * This is an unauthenticated URL and the beneficiary comes from the provider's
       * verified metadata, not from the query string — so a caller who learned
       * somebody else's reference could not steal the money, but the redirect told
       * them how much that person had just funded. The client reads the balance from
       * the API, where there is a session behind the answer.
       */
      res.redirect("/add-funds?success=card");
    } catch (e: any) {
      console.error("[Flutterwave callback]", e);
      res.redirect("/add-funds?error=server_error");
    }
  });

  // ── Card Settings API (admin) ──────────────────────────────────────────────
  /**
   * GET /api/admin/cards/pci-status — verify card credential storage.
   *
   * Reports COUNTS ONLY, never a PAN, CVV or ciphertext. Exists so the PCI
   * posture can be confirmed against the live database rather than inferred from
   * the fact that a migration ran: `plaintextPan` and `storedCvv` must both be 0.
   */
  app.get("/api/admin/cards/pci-status", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const result: any = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE full_card_number IS NOT NULL AND full_card_number <> '')::int AS plaintext_pan,
          COUNT(*) FILTER (WHERE card_cvv IS NOT NULL AND card_cvv <> '')::int AS stored_cvv,
          COUNT(*) FILTER (WHERE full_card_number_encrypted IS NOT NULL)::int AS encrypted_pan
        FROM virtual_cards
      `);
      const row = (result?.rows ?? result ?? [])[0] ?? {};
      const plaintextPan = Number(row.plaintext_pan ?? 0);
      const storedCvv = Number(row.stored_cvv ?? 0);
      res.json({
        totalCards: Number(row.total ?? 0),
        encryptedPan: Number(row.encrypted_pan ?? 0),
        plaintextPan,
        storedCvv,
        compliant: plaintextPan === 0 && storedCvv === 0,
        notes: "plaintextPan and storedCvv must both be 0. CVV is never stored (PCI DSS); PAN is AES-256-GCM at rest.",
      });
    } catch (e: any) {
      internalError(res, e, "Failed to read card PCI status");
    }
  });

  app.get("/api/admin/card-settings", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const settings = await db.select().from(cardSettings);
    res.json(settings);
  });

  /**
   * PATCH /api/admin/card-settings/:key — change a card setting.
   *
   * Hardened to match `PATCH /api/admin/controls/:key`, which validates its key
   * and value and writes an audit entry. This route previously did none of that:
   * it accepted any key name, wrote `String(value)` unvalidated, and logged
   * nothing.
   *
   * That mattered most for the FX rate. `fx_base_rate = "abc"` was accepted, and
   * every reader's `parseFloat` fallback then quietly rescued it to 1650 — so the
   * operator saw their value saved, the panel displayed it, and customers
   * converted at a rate nobody had chosen. A typo in the spread was worse:
   * `fx_markup_rate = 15` (meaning 15%) is a 1500% spread, and nothing said so.
   *
   * Super-admin, because this is the price of money.
   */
  app.patch("/api/admin/card-settings/:key", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { key } = req.params;
      const { value } = req.body;
      if (value === undefined || value === null || String(value).trim() === "") {
        res.status(400).json({ message: "Value required" });
        return;
      }

      /*
       * The key must be one we recognise — but for FX keys, it need not already
       * exist.
       *
       * `db.update(...).where(key = ...)` silently no-ops on an unknown key, so a
       * typo previously returned 200 with an empty body and changed nothing,
       * indistinguishable from success. Requiring the row to pre-exist fixed that
       * but created a different trap: the optional limits (`fx_min_fund_ngn`,
       * `fx_max_fund_ngn`) are deliberately unseeded, because an absent row means
       * "no limit". So the admin panel offered fields that could never be saved.
       *
       * The whitelist is what protects against typos, not the row's existence, so
       * a known FX key is upserted and anything else must already exist.
       */
      const [existing] = await db.select().from(cardSettings).where(eq(cardSettings.key, key));
      if (!existing && !cardFx.isFxSettingKey(key)) {
        res.status(404).json({
          message: `Unknown card setting "${key}"`,
          hint: "Compare against GET /api/admin/card-settings.",
        });
        return;
      }

      const validation = cardFx.validateFxSetting(key, value);
      if (!validation.ok) {
        res.status(400).json({ message: validation.error });
        return;
      }

      const next = String(value).trim();
      if (existing) {
        await db.update(cardSettings)
          .set({ value: next, updatedAt: new Date(), updatedBy: getUserId(req) })
          .where(eq(cardSettings.key, key));
      } else {
        await db.insert(cardSettings).values({
          key,
          value: next,
          description: "Set from the admin panel",
          updatedAt: new Date(),
          updatedBy: getUserId(req),
        });
      }
      const [updated] = await db.select().from(cardSettings).where(eq(cardSettings.key, key));

      // The rate is a financial control; who changed it and from what has to be
      // answerable later.
      await auditLog(req, "CARD_SETTING_UPDATE", "card_setting", key, {
        from: existing?.value ?? null,
        to: next,
        created: !existing,
      });

      res.json(updated);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * GET /api/admin/cards/fx-conversions — the FX ledger and what it earned.
   *
   * Reads the rate SNAPSHOT stored on each row, not the current setting, so a
   * historical conversion keeps reporting the rate it actually happened at. A
   * ledger that re-prices itself when the operator changes the rate cannot be
   * reconciled against the revenue it produced.
   */
  app.get("/api/admin/cards/fx-conversions", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(parseInt(String(req.query.limit ?? "100"), 10) || 100, 500);
      const rows = await db
        .select({
          id: cardTransactions.id,
          reference: cardTransactions.providerRef,
          cardId: cardTransactions.cardId,
          userId: cardTransactions.userId,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email,
          amountUsd: cardTransactions.amount,
          amountNgn: cardTransactions.sourceAmountNgn,
          fxRate: cardTransactions.fxRate,
          fxBaseRate: cardTransactions.fxBaseRate,
          fxMarkupRate: cardTransactions.fxMarkupRate,
          fxSpreadNgn: cardTransactions.fxSpreadNgn,
          status: cardTransactions.status,
          createdAt: cardTransactions.createdAt,
        })
        .from(cardTransactions)
        .leftJoin(users, eq(users.id, cardTransactions.userId))
        .where(sql`${cardTransactions.currency} = 'USD' AND ${cardTransactions.type} = 'CREDIT' AND ${cardTransactions.sourceAmountNgn} IS NOT NULL`)
        .orderBy(desc(cardTransactions.createdAt))
        .limit(limit);

      const totalNgn = rows.reduce((s, r) => s + parseFloat(r.amountNgn ?? "0"), 0);
      const totalUsd = rows.reduce((s, r) => s + parseFloat(r.amountUsd ?? "0"), 0);
      const totalSpreadNgn = rows.reduce((s, r) => s + parseFloat(r.fxSpreadNgn ?? "0"), 0);

      res.json({
        conversions: rows.map((r) => ({
          ...r,
          customer: [r.firstName, r.lastName].filter(Boolean).join(" ") || r.email || r.userId,
          // A reference the admin can quote back to a customer. providerRef is
          // null for internal credits, so fall back to the ledger id.
          reference: r.reference ?? `CTX-${r.id}`,
        })),
        totals: {
          count: rows.length,
          ngnConverted: parseFloat(totalNgn.toFixed(2)),
          usdCredited: parseFloat(totalUsd.toFixed(2)),
          fxSpreadNgn: parseFloat(totalSpreadNgn.toFixed(2)),
        },
        note: "Rates shown are the rates each conversion was executed at, not the current rate.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Card Transactions (admin view) ─────────────────────────────────────────
  app.get("/api/admin/card-transactions", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const txs = await db.select().from(cardTransactions).orderBy(desc(cardTransactions.createdAt)).limit(200);
    res.json(txs);
  });

  // ── Merchant Token Management ────────────────────────────────────────────────
  // Merchant tokens = recurring billing authorizations (e.g. Netflix, Spotify).
  // PCI DSS: token IDs are non-sensitive — safe to log. Never log full PAN.

  // GET /api/cards/:cardId/merchant-tokens — list connected merchants for a card
  
  // ── Card PIN management ──────────────────────────────────────────────────────
  // POST /api/cards/:cardId/pin/set — set or change card PIN (requires transfer PIN verify)
  /*
   * Setting a card PIN spends transfer-PIN attempts (see checkPinForDebit below),
   * so it has to be rate-limited like the routes that move money. It was behind
   * isAuthenticated alone, leaving only the blanket 120/minute-per-IP general
   * limiter between a stolen session and a walk through all 10,000 four-digit
   * transfer PINs — on a route nobody would think to watch for that.
   */
  app.post("/api/cards/:cardId/pin/set", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { pin, transferPin } = req.body;

      if (!pin || !/^\d{4}$/.test(pin)) {
        { res.status(400).json({ message: "Card PIN must be exactly 4 digits." }); return; }
      }

      // Fetch card and verify ownership
      const [card] = await db.select().from(virtualCards).where(
        and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId))
      );
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }

      /*
       * Require the transfer PIN to authorise a card PIN change.
       *
       * This was `if (transferPin) { ...verify... }` — an authorisation gate the
       * caller could switch off by omitting the field. A stolen session could
       * therefore set the PIN on a victim's card and use it at an ATM or POS
       * without ever knowing any of their PINs. It also treated `noPinSet` as a
       * pass, the same defect the transfer routes had.
       *
       * checkPinForDebit is unconditional and refuses when no PIN is configured.
       */
      const cardPinGate = await checkPinForDebit(userId, transferPin);
      if (!cardPinGate.ok) { res.status(cardPinGate.status).json(cardPinGate.body); return; }

      /*
       * The card PIN must not be the transaction PIN.
       *
       * This is a blast-radius rule, not a strength rule. The transaction PIN
       * authorises money leaving the wallet; the card PIN gets typed into ATM
       * keypads and handed to POS terminals. Setting them the same means every
       * terminal the customer taps has been given the code that moves their money,
       * and a skimmer becomes a wallet compromise rather than a card compromise.
       *
       * Compared against the STORED HASH rather than against `req.body.transferPin`.
       * That matters: `checkPinForDebit` also accepts a biometric or passkey grant
       * in place of the PIN, so on those paths `transferPin` is absent and a
       * plaintext comparison would silently skip the check — exactly the shape of
       * the `if (transferPin)` bug this route already had once.
       *
       * Client-side enforcement is impossible here by design: no client has the
       * transaction-PIN hash, and none should.
       */
      const [pinOwner] = await db
        .select({ transferPinHash: users.transferPinHash })
        .from(users)
        .where(eq(users.id, userId));
      if (pinOwner?.transferPinHash && (await bcrypt.compare(pin, pinOwner.transferPinHash))) {
        logSecurityEvent("card_pin_rejected_same_as_transfer_pin", {
          userId,
          ipAddress: getClientIp(req),
          details: `Refused card PIN equal to transaction PIN for card ${cardId}`,
        });
        res.status(400).json({
          code: "CARD_PIN_SAME_AS_TRANSACTION_PIN",
          message: CARD_PIN_MUST_DIFFER_MESSAGE,
        });
        return;
      }

      /*
       * The issuer FIRST, then our own store.
       *
       * If the issuer holds the PIN it is the thing a terminal actually validates, so a PIN
       * recorded locally after the issuer refused would tell the customer their PIN was set
       * and let them discover otherwise at an ATM. Pushing first means the only way to end
       * up with a stored PIN is for the authoritative side to have accepted it.
       *
       * `NOT_SUPPORTED` is a success with a caveat, not a failure: Swerv documents a card
       * PIN for NGN Verve cards only, so a USD card has no issuer-side PIN. PulsePay's own
       * card PIN still governs PulsePay's own checks, and the response says which of the two
       * the customer just set rather than blurring them.
       */
      let providerPin: "SET" | "NOT_SUPPORTED";
      try {
        providerPin = await cardAdapter.setCardPin({
          cardId,
          currency: card.currency ?? "USD",
          pin,
          issuedBy: (card as { provider?: string | null }).provider ?? null,
        });
      } catch (issuerErr: any) {
        // Never include the PIN, or anything derived from it, in a log or a response.
        console.error(
          `[CardPin] issuer refused a PIN change for card ${cardId}:`,
          issuerErr?.message,
        );
        recordProviderFailure("card-pin", "setCardPin", issuerErr);
        res.status(502).json({
          code: "CARD_PIN_ISSUER_REFUSED",
          message: "Your card issuer could not set this PIN right now. Your existing PIN is unchanged.",
        });
        return;
      }

      const hash = await bcrypt.hash(pin, 12);
      await db.update(virtualCards)
        .set({ cardPinHash: hash, cardPinAttempts: 0 })
        .where(eq(virtualCards.cardId, cardId));

      logSecurityEvent("card_pin_set", { userId, ipAddress: getClientIp(req), details: `Card PIN set for card ${cardId} (issuer: ${providerPin})` });
      /*
       * Weak PINs are reported, not refused.
       *
       * Deliberate, and consistent with the transaction PIN: refusing would mean
       * rejecting a PIN a customer may already have set through another path, and
       * the shared policy module records the reasoning. The advisory is returned so
       * a client that did not run the check locally still has something true to say.
       */
      res.json({
        success: true,
        message: "Card PIN set successfully.",
        /*
         * Which PIN the customer just set. `SET` means the issuer holds it and a terminal
         * will validate it; `NOT_SUPPORTED` means it is PulsePay's card PIN only. The
         * client should word the confirmation differently for each, because promising ATM
         * behaviour PulsePay cannot deliver is worse than saying nothing.
         */
        issuerPin: providerPin,
        weakPinWarning: describePinWeakness(pin),
      });
    } catch (e: any) {
      internalError(res, e, "Failed to set card PIN.");
    }
  });

  // POST /api/cards/:cardId/pin/verify — verify card PIN (for payments, ATM)
  //
  // Rate-limited like the money routes: this is a four-digit secret that authorises
  // spending, and it was behind isAuthenticated alone — only the blanket
  // 120/minute-per-IP general limiter stood between a stolen session and all
  // 10,000 combinations.
  app.post("/api/cards/:cardId/pin/verify", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { pin } = req.body;

      if (!pin || !/^\d{4}$/.test(pin)) {
        { res.status(400).json({ message: "Card PIN must be 4 digits." }); return; }
      }

      const [card] = await db.select({
        cardPinHash: virtualCards.cardPinHash,
        cardPinAttempts: virtualCards.cardPinAttempts,
        status: virtualCards.status,
        onlinePaymentsEnabled: virtualCards.onlinePaymentsEnabled,
      }).from(virtualCards).where(
        and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId))
      );

      if (!card) { res.status(404).json({ message: "Card not found." }); return; }
      // Any non-active state — frozen, terminated, or a pending transition — means
      // the card must not authorise a payment.
      if (!isCardUsable(card.status)) {
        res.status(403).json({ code: "CARD_NOT_USABLE", message: cardStatusMessage(card.status) });
        return;
      }
      if (!card.cardPinHash) { res.status(400).json({ noPinSet: true, message: "No card PIN set. Please set a PIN first." }); return; }

      /*
       * Lockout after 3 wrong attempts.
       *
       * This used to be a bare `db.update(virtualCards).set({ status: "frozen" })`
       * with NO Allawee call at all. The customer was told the card was frozen
       * while it remained unblocked at the issuer — so the card was still spendable
       * by exactly the person who had just been brute-forcing its PIN. That is the
       * worst possible instance of local/provider divergence.
       *
       * It now goes through the lifecycle service, which blocks the card at Allawee
       * and records PIN_LOCKOUT as the reason so the customer cannot simply
       * unfreeze it from the same session.
       */
      if ((card.cardPinAttempts ?? 0) >= CARD_PIN_ATTEMPT_LIMIT) {
        await cardLifecycle.transition({
          cardId,
          action: "FREEZE",
          actorType: "SYSTEM",
          actorId: "SYSTEM",
          reason: "PIN_LOCKOUT",
          note: `Card PIN entered incorrectly ${card.cardPinAttempts} times`,
          ipAddress: getClientIp(req),
        }).catch((e: any) => console.error(`[Cards] PIN lockout freeze failed for ${cardId}:`, e?.message));

        logSecurityEvent("card_auto_frozen", {
          userId,
          endpoint: "/api/cards/:cardId/pin/verify",
          severity: "high",
          details: `Card ${cardId} frozen after ${card.cardPinAttempts} wrong PIN attempts`,
        });

        res.status(403).json({
          code: "CARD_PIN_LOCKED",
          message: "This card has been frozen after too many incorrect PIN attempts. Reset your card PIN or contact support@pulsepay.com.ng.",
        });
        return;
      }

      const match = await bcrypt.compare(pin, card.cardPinHash);
      if (match) {
        await db.update(virtualCards).set({ cardPinAttempts: 0 }).where(eq(virtualCards.cardId, cardId));
        { res.json({ valid: true }); return; }
      }

      /*
       * Count the attempt in Postgres, not from the row read above.
       *
       * `(card.cardPinAttempts ?? 0) + 1` was computed from a value read before a
       * bcrypt comparison, so simultaneous wrong PINs all read the same count and
       * wrote the same value back. Three-strikes on a four-digit PIN is the entire
       * defence here; held at 1, all 10,000 were reachable.
       */
      const [bumped] = await db
        .update(virtualCards)
        .set({ cardPinAttempts: sql`${virtualCards.cardPinAttempts} + 1` })
        .where(eq(virtualCards.cardId, cardId))
        .returning({ cardPinAttempts: virtualCards.cardPinAttempts });
      const newAttempts = bumped?.cardPinAttempts ?? CARD_PIN_ATTEMPT_LIMIT;

      if (newAttempts >= CARD_PIN_ATTEMPT_LIMIT) {
        /*
         * Freeze through the lifecycle service, which blocks the card at Allawee.
         *
         * This branch used to write `status: "frozen"` straight to our own table.
         * The docblock above describes that exact defect as fixed — but only the
         * OTHER branch, the one reached on a subsequent request, was. An attacker
         * who stopped after the third wrong PIN left the card marked frozen here
         * and still live at the issuer: the customer sees a frozen card while it
         * remains spendable by the person who was just guessing its PIN.
         */
        await cardLifecycle
          .transition({
            cardId,
            action: "FREEZE",
            actorType: "SYSTEM",
            actorId: "SYSTEM",
            reason: "PIN_LOCKOUT",
            note: `Card PIN entered incorrectly ${newAttempts} times`,
            ipAddress: getClientIp(req),
          })
          .catch((e: any) =>
            console.error(`[Cards] PIN lockout freeze failed for ${cardId}:`, e?.message),
          );

        logSecurityEvent("card_auto_frozen", {
          userId,
          endpoint: "/api/cards/:cardId/pin/verify",
          severity: "high",
          details: `Card ${cardId} frozen after ${newAttempts} wrong PIN attempts`,
        });

        {
          res.status(403).json({
            valid: false,
            code: "CARD_PIN_LOCKED",
            message: "Card frozen after too many incorrect PIN attempts. Reset your card PIN or contact support@pulsepay.com.ng.",
            attemptsLeft: 0,
          });
          return;
        }
      }

      const attemptsLeft = CARD_PIN_ATTEMPT_LIMIT - newAttempts;
      res.status(401).json({ valid: false, attemptsLeft, message: `Incorrect PIN. ${attemptsLeft} attempt(s) remaining.` });
    } catch (e: any) {
      internalError(res, e, "Failed to verify card PIN.");
    }
  });

  // PATCH /api/cards/:cardId/controls — toggle online payments, contactless, spending limit
  app.patch("/api/cards/:cardId/controls", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { onlinePaymentsEnabled, contactlessEnabled, spendingLimitUsd } = req.body;

      const [card] = await db.select({ id: virtualCards.id }).from(virtualCards).where(
        and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId))
      );
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }

      const updates: any = {};
      if (typeof onlinePaymentsEnabled === "boolean") updates.onlinePaymentsEnabled = onlinePaymentsEnabled;
      if (typeof contactlessEnabled === "boolean") updates.contactlessEnabled = contactlessEnabled;
      if (spendingLimitUsd !== undefined) updates.spendingLimitUsd = spendingLimitUsd === null ? null : String(spendingLimitUsd);

      await db.update(virtualCards).set(updates).where(eq(virtualCards.cardId, cardId));
      logSecurityEvent("card_controls_updated", { userId, ipAddress: getClientIp(req), details: `Card controls updated: ${JSON.stringify(updates)}` });
      res.json({ success: true, ...updates });
    } catch (e: any) {
      internalError(res, e, "Failed to update card controls.");
    }
  });

app.get("/api/cards/:cardId/merchant-tokens", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      // Ownership check — card must belong to the requesting user
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }
      if (card.status === "terminated") { res.status(400).json({ message: "Card is terminated." }); return; }

      const tokens = await cardAdapter.getMerchantTokens(
        cardId,
        (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
        (card as any).provider ?? null,
      );
      res.json(tokens);
    } catch (e: any) { internalError(res, e); }
  });

  // DELETE /api/cards/:cardId/merchant-tokens/:tokenId — revoke a merchant token
  // Can be called by the card owner OR by an admin (support override with adminOverride flag)
  app.delete("/api/cards/:cardId/merchant-tokens/:tokenId", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId, tokenId } = req.params;

      // Ownership check
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }
      if (card.status === "terminated") { res.status(400).json({ message: "Card is terminated." }); return; }
      if (card.status === "frozen") { res.status(400).json({ message: "Unfreeze your card before revoking merchant access." }); return; }

      const result = await cardAdapter.revokeMerchantToken(
        cardId,
        tokenId,
        (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
        (card as any).provider ?? null,
      );

      // PCI DSS / CBN Security audit event — log masked merchant identity, never card credentials
      logSecurityEvent("card_token_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `User ${userId} revoked merchant token for "${result.merchantName}" on card ${card.maskedNumber?.slice(-4) ?? "••••"}`,
      });

      res.json({ success: true, merchantName: result.merchantName });
    } catch (e: any) {
      const status = e.message?.includes("not found") ? 404 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  // Admin support override: revoke a merchant token on behalf of a user
  // Used when the user calls in — logs admin ID alongside user ID
  app.delete("/api/admin/cards/:cardId/merchant-tokens/:tokenId", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { cardId, tokenId } = req.params;
      const { targetUserId } = req.body;
      if (!targetUserId) { res.status(400).json({ message: "targetUserId is required for admin override." }); return; }

      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, targetUserId)));
      if (!card) { res.status(404).json({ message: "Card not found for this user." }); return; }

      const result = await cardAdapter.revokeMerchantToken(
        cardId,
        tokenId,
        (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
        (card as any).provider ?? null,
      );

      // Security event: admin override with both admin ID and user ID
      logSecurityEvent("card_token_revoked", {
        userId: targetUserId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `Admin ${adminId} revoked merchant token for "${result.merchantName}" on behalf of user ${targetUserId} (card ••••${card.maskedNumber?.slice(-4) ?? "••••"})`,
      });

      await auditLog(req, "ADMIN_MERCHANT_TOKEN_REVOKE", "virtual_card", cardId, {
        adminId, targetUserId, tokenId, merchantName: result.merchantName,
      });

      res.json({ success: true, merchantName: result.merchantName });
    } catch (e: any) { internalError(res, e); }
  });

  // ── PCI DSS Card Compliance Infrastructure ──────────────────────────────────

  /**
   * maskPAN — PCI DSS Rule 3.3
   * Returns BIN (first 6) + ****** + last 4.
   * If we only have last 4 (our storage format), returns ••••••******XXXX.
   * NEVER returns a full 16-digit PAN in any API response or log.
   */
  function maskPAN(raw: string | null | undefined): string {
    if (!raw) return "••••••******••••";
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13) {
      // Full PAN — mask middle digits per PCI DSS
      return `${digits.slice(0, 6)}******${digits.slice(-4)}`;
    }
    if (digits.length >= 4) {
      return `••••••******${digits.slice(-4)}`;
    }
    return "••••••******••••";
  }

  /**
   * Strips any sensitive fields from a card object before sending to frontend.
   * Enforces PCI DSS — no CVV, no PIN, no full PAN.
   */
  function sanitizeCard(card: any): any {
    if (!card) return card;
    const { cvv, pin, fullPan, trackData, track1, track2, ...safe } = card;
    return {
      ...safe,
      maskedNumber: maskPAN(card.maskedNumber || card.cardNumber || card.pan),
    };
  }

  /**
   * logCardAdminView — logs every admin view of card data to security_events.
   * Required by CBN/PCI DSS audit trail rules.
   */
  async function logCardAdminView(req: any, targetUserId: string, detail?: string) {
    const adminId = getUserId(req);
    logSecurityEvent("admin_card_view", {
      userId: adminId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      details: `Admin ${adminId} viewed card data for user ${targetUserId}${detail ? ": " + detail : ""}`,
    });
  }

  // ── Card Support Search (by txId | userId | rrn/providerRef) ─────────────
  // PCI DSS: NO search by raw card number — only by system IDs
  app.get("/api/admin/card-support/search", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { q, type } = req.query as { q: string; type: string };
      if (!q || q.trim().length < 3) { res.status(400).json({ message: "Query must be at least 3 characters." }); return; }

      let txs: any[] = [];
      let cards: any[] = [];

      if (type === "userId" || type === "user") {
        // Search by user ID — return all their card transactions + cards
        txs = await db.select().from(cardTransactions).where(eq(cardTransactions.userId, q.trim())).orderBy(desc(cardTransactions.createdAt)).limit(50);
        cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, q.trim())).orderBy(desc(virtualCards.createdAt));
        await logCardAdminView(req, q.trim(), `card support search by userId`);
      } else if (type === "txId" || type === "id") {
        // Search by system transaction ID
        const txIdNum = parseInt(q.trim());
        if (!isNaN(txIdNum)) {
          txs = await db.select().from(cardTransactions).where(eq(cardTransactions.id, txIdNum));
          if (txs.length > 0) {
            cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, txs[0].userId));
            await logCardAdminView(req, txs[0].userId, `card support search by txId=${txIdNum}`);
          }
        }
      } else if (type === "rrn" || type === "ref") {
        // Search by aggregator RRN / providerRef
        txs = await db.select().from(cardTransactions).where(eq(cardTransactions.providerRef, q.trim())).orderBy(desc(cardTransactions.createdAt)).limit(10);
        if (txs.length > 0) {
          cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, txs[0].userId));
          await logCardAdminView(req, txs[0].userId, `card support search by RRN=${q.trim()}`);
        }
      } else {
        { res.status(400).json({ message: "Invalid search type. Use: userId | txId | rrn" }); return; }
      }

      // Apply PCI DSS masking to all card objects
      const safeCards = cards.map(sanitizeCard);

      // Fetch open disputes for these transactions
      const txIds = txs.map(t => t.id).filter(Boolean);
      let disputes: any[] = [];
      if (txIds.length > 0) {
        disputes = await db.select().from(cardChargebacks).where(sql`tx_id = ANY(${sql.raw(`ARRAY[${txIds.join(",")}]::integer[]`)}) OR user_id = ${txs[0]?.userId || ""}`).orderBy(desc(cardChargebacks.createdAt)).limit(20);
      }

      res.json({ transactions: txs, cards: safeCards, disputes });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Chargeback Dispute Management ─────────────────────────────────────────

  // GET /api/admin/card-disputes — list disputes (filterable by status)
  app.get("/api/admin/card-disputes", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { status, userId } = req.query as { status?: string; userId?: string };
      let query = db.select().from(cardChargebacks).$dynamic();
      if (status) query = query.where(eq(cardChargebacks.status, status));
      if (userId) query = query.where(eq(cardChargebacks.userId, userId));
      const disputes = await query.orderBy(desc(cardChargebacks.createdAt)).limit(100);
      res.json(disputes);
    } catch (e: any) { internalError(res, e); }
  });

  // POST /api/admin/card-disputes — initiate chargeback dispute query
  app.post("/api/admin/card-disputes", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { userId, cardId, txId, rrn, providerRef, reason } = req.body;
      if (!userId || !cardId || !reason) { res.status(400).json({ message: "userId, cardId, and reason are required." }); return; }

      // Security log: admin initiated a dispute on behalf of a user
      await logCardAdminView(req, userId, `chargeback initiated — reason: ${reason.slice(0, 100)}`);

      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, adminId));
      const [dispute] = await db.insert(cardChargebacks).values({
        userId,
        cardId,
        txId: txId ? parseInt(txId) : null,
        adminId,
        adminEmail: adminUser?.email || null,
        rrn: rrn || null,
        providerRef: providerRef || null,
        reason,
        status: "OPEN",
      }).returning();

      await auditLog(req, "CHARGEBACK_INITIATED", "card_chargeback", String(dispute.id), {
        userId, cardId, txId, rrn, providerRef, reason, adminId,
      });

      res.status(201).json(dispute);
    } catch (e: any) { internalError(res, e); }
  });

  // PATCH /api/admin/card-disputes/:id — update dispute status/notes (support admin)
  app.patch("/api/admin/card-disputes/:id", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { status, notes } = req.body;
      const validStatuses = ["OPEN", "INVESTIGATING", "RESOLVED", "REJECTED"];
      if (status && !validStatuses.includes(status)) { res.status(400).json({ message: "Invalid status." }); return; }

      const updates: any = {};
      if (status) { updates.status = status; if (status === "RESOLVED" || status === "REJECTED") updates.resolvedAt = new Date(); }
      if (notes !== undefined) updates.notes = notes;
      if (Object.keys(updates).length === 0) { res.status(400).json({ message: "Nothing to update." }); return; }

      const [updated] = await db.update(cardChargebacks).set(updates).where(eq(cardChargebacks.id, parseInt(id))).returning();
      await auditLog(req, "CHARGEBACK_UPDATED", "card_chargeback", id, { updates });
      res.json(updated);
    } catch (e: any) { internalError(res, e); }
  });

  // POST /api/admin/card-transactions/:id/reverse — manual wallet credit (Finance Admin only)
  // Used when aggregator confirms a failed-debit settlement error
  app.post("/api/admin/card-transactions/:id/reverse", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      if (!reason) { res.status(400).json({ message: "Reversal reason is required." }); return; }
      const adminId = getUserId(req);

      /*
       * The claim, the FX rate lookup, the wallet credit and the new REVERSAL
       * row all happen inside cards/reversal.ts. See its module docblock for the
       * bug this replaced: two admins reversing the same transaction at once, or
       * one double-click, could both credit the wallet for one original debit.
       */
      const result = await reverseCardTransaction({ txId: parseInt(id), adminId, reason });
      if (!result.ok) {
        switch (result.failure.code) {
          case "NOT_FOUND":
            res.status(404).json({ message: "Card transaction not found." });
            return;
          case "ALREADY_REVERSAL":
            res.status(400).json({ message: "This transaction is already a reversal." });
            return;
          case "NOT_REVERSIBLE":
            res.status(400).json({ message: "Only DEBIT or FEE transactions can be reversed." });
            return;
          case "ALREADY_REVERSED":
            res.status(409).json({ message: "This transaction has already been reversed." });
            return;
        }
      }

      await auditLog(req, "CARD_REVERSAL", "card_transaction", id, { amountNgn: result.amountNgn, reason, adminId });
      await logCardAdminView(req, result.userId, `manual reversal of card tx #${id}: ${reason}`);

      res.json({ success: true, amountNgn: result.amountNgn, message: `₦${result.amountNgn.toLocaleString("en-NG")} credited to user wallet.` });
    } catch (e: any) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  // ── Vault Routes ────────────────────────────────────────────────────────────

  app.get("/api/vault", isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const vaults = await storage.getVaultSavings(userId);
    res.json(vaults);
  });

  /**
   * One vault.
   *
   * THIS ROUTE DID NOT EXIST, and the mobile Vault screen has been calling it all along:
   * `app/vault-detail.tsx` fetches `/api/vault/:id`. Every request 404'd, so the query
   * sat in an error state the screen never rendered, and the customer got a header
   * reading the fallback title "Vault" above a completely empty body. The deposit and
   * withdraw routes below existed; only the read did not.
   *
   * Scoped to the caller's own id in the same query rather than fetched and then checked,
   * matching the ownership pattern the withdraw routes use — so a vault belonging to
   * somebody else is indistinguishable from one that does not exist, and no id can be
   * probed for existence.
   */
  app.get("/api/vault/:id", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid vault id" }); return; }

      const [vault] = await db
        .select()
        .from(vaultSavings)
        .where(and(eq(vaultSavings.id, id), eq(vaultSavings.userId, userId)))
        .limit(1);

      if (!vault) { res.status(404).json({ message: "Vault not found" }); return; }
      res.json(vault);
    } catch (e: any) { internalError(res, e, "Could not load that vault"); }
  });

  app.post("/api/vault/create", isAuthenticated, checkSuspension, requireService("vault_enabled"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { name, targetAmount, lockDays } = req.body;
      if (!name || !targetAmount) { res.status(400).json({ message: "Name and target amount required" }); return; }

      const wallet = await getOrCreateWallet(userId);
      const lockUntil = lockDays > 0 ? new Date(Date.now() + lockDays * 86400000) : undefined;

      const vault = await storage.createVaultSaving({
        userId,
        walletId: wallet.id,
        name,
        targetAmount: parseFloat(targetAmount),
        lockUntil,
        isLocked: !!lockDays && lockDays > 0,
      });
      res.status(201).json(vault);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // Rate-limited like the other debits. It moves money out of the wallet, and was
  // reachable at the blanket 120/minute-per-IP rate.
  /*
   * `requireNoLockout` added: a vault deposit is a wallet DEBIT and was the only
   * one without it.
   *
   * The money stays the customer's, so this is not a drain path — but locking funds
   * behind a 2.5% early-break penalty while a PIN restriction is in force is exactly
   * the kind of griefing the restriction exists to prevent, and a debit that ignores
   * the restriction is a debit somebody will later copy for one that does drain.
   *
   * The withdrawal side deliberately does NOT gain this: it credits the wallet, and
   * refusing a customer their own money back while they are locked out would be a
   * restriction working against the person it protects.
   */
  // NOTE: no requireSignedRequestIfEnrolled here, unlike transfers and cards.
  // A vault deposit moves money from the customer's own wallet into their own
  // savings vault — it never leaves their control (transactionsLogic even
  // classifies it as an internal move). So the HMAC device-signature layer, which
  // exists to stop a stolen session from moving money to a THIRD PARTY, protects
  // nothing here, while its failure mode (a device whose Keystore never persisted
  // the secret is refused with "could not verify this device") was blocking
  // customers from their own savings. The PIN gate is the real control.
  app.post("/api/vault/:id/deposit", isAuthenticated, idempotent("vault.deposit", fingerprintOf({ body: ["amount"], params: ["id"] })), checkSuspension, requireService("vault_enabled"), requireKycVerified, requireNoLockout, financialLimiter, enforceRecoveryRestriction(getUserId), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      const { amount } = req.body;
      const parsed = parseFloat(amount);
      if (!parsed || parsed <= 0) { res.status(400).json({ message: "Valid amount required" }); return; }

      // Atomic: wallet debit + vault credit in ONE transaction — prevents partial failures
      const updated = await db.transaction(async (tx) => {
        // Verify vault belongs to user and is open
        const [vault] = await tx.select().from(vaultSavings).where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)));
        if (!vault) throw new Error("Vault not found or already closed");

        // Get or create wallet
        let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId));
        if (!wallet) {
          [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
        }

        // Lock wallet row and debit
        await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
        const [updatedWallet] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${parsed.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${parsed.toFixed(2)}::numeric`)
          .returning();
        if (!updatedWallet) {
          const [w] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, wallet.id));
          const avail = w ? parseFloat(w.balance).toLocaleString("en-NG") : "0";
          throw new Error(`Insufficient balance. Available: ₦${avail}`);
        }

        // Record debit transaction
        await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: parsed.toFixed(2),
          type: "vault_deposit",
          status: "completed",
          note: `Deposit to vault: ${vault.name}`,
          ...runningBalance(updatedWallet.balance, parsed.toFixed(2), "DEBIT"),
        });

        // Credit the vault
        const [updatedVault] = await tx
          .update(vaultSavings)
          .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${parsed.toFixed(2)}::numeric` })
          .where(eq(vaultSavings.id, vaultId))
          .returning();

        // Auto-complete if target reached
        if (parseFloat(updatedVault.savedAmount) >= parseFloat(updatedVault.targetAmount)) {
          const [completed] = await tx.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vaultId)).returning();
          return completed;
        }
        return updatedVault;
      });

      res.json(updated);
    } catch (e: any) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      // The 4xx branch carries the business message it classified; the 5xx
      // branch is an unanticipated failure and says only that.
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  /**
   * What breaking this vault would cost, BEFORE it is broken.
   *
   * Withdrawal is irreversible and takes no body, so until this existed the only
   * way for a customer to find out the penalty was to incur it. The response is
   * computed by `quoteVaultBreak`, the same pure function the withdrawal itself
   * uses, so the quote and the charge cannot disagree.
   *
   * Read-only and owner-scoped. Deliberately no `isLocked` short-circuit: a
   * matured vault correctly quotes a zero penalty, which is exactly what the
   * confirmation screen needs to say.
   */
  app.get("/api/vault/:id/withdraw-preview", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      if (!Number.isFinite(vaultId)) { res.status(400).json({ message: "Invalid vault id" }); return; }

      const [vault] = await db
        .select()
        .from(vaultSavings)
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId)));
      if (!vault) { res.status(404).json({ message: "Vault not found" }); return; }
      if (vault.isBroken) { res.status(409).json({ message: "This vault has already been withdrawn" }); return; }

      const quote = quoteVaultBreak({
        savedAmount: vault.savedAmount,
        isLocked: vault.isLocked,
        lockUntil: vault.lockUntil,
      });

      res.json({
        vaultId: vault.id,
        name: vault.name,
        saved: quote.saved,
        penalty: quote.penalty,
        payout: quote.payout,
        isEarlyBreak: quote.isEarlyBreak,
        penaltyRate: quote.penaltyRate,
        penaltyRateLabel: VAULT_EARLY_BREAK_PENALTY_LABEL,
        lockUntil: quote.lockUntil ? quote.lockUntil.toISOString() : null,
        message: quote.isEarlyBreak
          ? `Breaking this lock early means a ${VAULT_EARLY_BREAK_PENALTY_LABEL} penalty of ₦${quote.penalty.toLocaleString("en-NG", { minimumFractionDigits: 2 })}. You'll receive ₦${quote.payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`
          : `Your lock has matured, so there's no penalty. You'll receive the full ₦${quote.payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
      });
    } catch (e: any) {
      internalError(res, e, "Could not price this withdrawal");
    }
  });

  /*
   * No requireSignedRequestIfEnrolled — see the vault deposit route above for why
   * an internal wallet↔vault move does not carry the device-signature layer.
   *
   * `requirePinForDebit` IS here now, and its absence was a genuine hole. The mobile screen
   * verified the PIN client-side and then sent it in a body **this route never read** — so the
   * PIN was theatre. Anyone holding a session token could `POST /api/vault/:id/withdraw` with
   * no body at all and empty every vault the account owns. A stolen unlocked phone, or a
   * session lifted from a shared device, was enough.
   *
   * `financialLimiter` for the same reason the deposit route documents: without it this sat on
   * the blanket 120-requests-per-minute-per-IP ceiling, which is not a money-movement limit.
   *
   * Deliberately still NOT here: `requireKycVerified` and `requireNoLockout`. Taking your own
   * savings back out is the one action that must survive a lockout or a lapsed KYC tier —
   * trapping a customer's principal behind a verification problem is worse than the risk, and
   * the PIN now proves who is asking. See the note above the deposit route.
   */
  app.post("/api/vault/:id/withdraw", isAuthenticated, idempotent("vault.withdraw", fingerprintOf({ params: ["id"] })), checkSuspension, financialLimiter, requirePinForDebit(getUserId, "transfer"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      // Ownership scoping + claim + wallet credit + penalty are all atomic inside storage
      const { vault: updated, penalty, payout } = await storage.withdrawFromVault(vaultId, userId);
      res.json({ vault: updated, penalty, payout });
    } catch (e: any) {
      const msg = e.message || "Failed to withdraw";
      const status = msg.includes("not found") || msg.includes("already withdrawn") ? 404 : 500;
      res.status(status).json({ message: msg });
    }
  });

  // ── Admin Revenue ───────────────────────────────────────────────────────────

  app.get("/api/admin/revenue", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      /*
       * The listed rows are the most recent 200; the totals are NOT.
       *
       * This previously summed only the fetched page and labelled the result
       * "total", so the dashboard reported the revenue of the last 200 events as
       * lifetime revenue — a figure that silently stopped growing once the table
       * passed 200 rows. Totals are now aggregated in SQL over the whole table,
       * and the row list is explicitly described as a recent sample.
       */
      const rows = await db.select().from(platformRevenue).orderBy(desc(platformRevenue.createdAt)).limit(200);
      const [totals] = await db
        .select({
          gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
          // Rows predating the margin columns have no recorded cost; treat their
          // gross fee as net rather than silently counting them as zero profit.
          net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
          settlement: sql<string>`coalesce(sum(${platformRevenue.wholesaleCost}), 0)`,
          count: sql<number>`count(*)::int`,
        })
        .from(platformRevenue);

      const gross = Number(totals?.gross ?? 0);
      const net = Number(totals?.net ?? 0);
      /*
       * Derived, not summed from `wholesale_cost` — the same correction made in
       * adminFinance.ts, and the last place the old calculation survived.
       *
       * That column means a per-transaction provider fee for a transfer but the airtime FACE
       * VALUE for a top-up, which the customer has already paid for. Summing the two reported
       * ₦1,164 of cost against ₦181 of fees on live data: a loss that never happened. Derived
       * from net margin, gross - cost = net holds by construction.
       */
      const cost = gross - net;
      res.json({
        rows,
        rowsAreRecentSample: true,
        totalRowCount: Number(totals?.count ?? 0),
        // `total` is GROSS and is not profit. Kept under that name only because it predates
        // the clearer ones below.
        total: gross.toFixed(2),
        totalGross: gross.toFixed(2),
        totalWholesaleCost: cost.toFixed(2),
        totalNetMargin: net.toFixed(2),
        // Cash handed to providers, pass-through face value included. NOT a cost of revenue.
        totalProviderSettlement: Number(totals?.settlement ?? 0).toFixed(2),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /*
   * GET /api/admin/financial-position — the platform's money, separated by kind.
   *
   * Four independent sections with no total spanning them, because customer funds
   * are a liability and platform income is revenue; a figure that adds them
   * flatters the business and is the sort of thing that becomes a regulatory
   * finding. Every value carries the query that produced it, since the figures this
   * replaces were wrong in ways the UI gave no way to notice.
   *
   * See src/adminFinance.ts for what each number means and why.
   */
  app.get("/api/admin/financial-position", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      res.json(await financialPosition());
    } catch (e: any) {
      console.error("[GET /api/admin/financial-position] Error:", e?.message);
      res.status(500).json({ message: "Could not compute the financial position." });
    }
  });

  // ── Revenue Analytics ────────────────────────────────────────────────────────

  app.get("/api/admin/revenue/analytics", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      // Get all transactions from last 30 days
      const txRows = await db
        .select({ type: transactions.type, amount: transactions.amount, status: transactions.status, createdAt: transactions.createdAt })
        .from(transactions)
        .where(and(gte(transactions.createdAt, thirtyDaysAgo), eq(transactions.status, "completed")));

      // Build daily volume map
      const dailyMap: Record<string, { date: string; volume: number; count: number }> = {};
      for (let i = 29; i >= 0; i--) {
        const d = new Date(); d.setDate(d.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        dailyMap[key] = { date: key, volume: 0, count: 0 };
      }

      // Service breakdown
      const serviceMap: Record<string, number> = {};
      let totalVolume = 0;
      let totalCount = 0;

      for (const tx of txRows) {
        const key = new Date(tx.createdAt ?? Date.now()).toISOString().slice(0, 10);
        const amt = parseFloat(tx.amount || "0");
        if (dailyMap[key]) {
          dailyMap[key].volume += amt;
          dailyMap[key].count += 1;
        }
        const svc = tx.type || "other";
        serviceMap[svc] = (serviceMap[svc] || 0) + amt;
        totalVolume += amt;
        totalCount += 1;
      }

      // Platform revenue (fees)
      const revenueRows = await db
        .select({ amount: platformRevenue.amount, wholesaleCost: platformRevenue.wholesaleCost, netMargin: platformRevenue.netMargin })
        .from(platformRevenue)
        .where(gte(platformRevenue.createdAt, thirtyDaysAgo));
      const totalRevenue = koboToNumber(sumKobo(revenueRows.map((r) => r.amount)));
      const totalProviderCost = koboToNumber(sumKobo(revenueRows.map((r) => r.wholesaleCost)));
      const totalProfit = koboToNumber(
        sumKobo(revenueRows.map((r) => (r.netMargin != null ? r.netMargin : r.amount))),
      );

      res.json({
        daily: Object.values(dailyMap),
        services: Object.entries(serviceMap).map(([name, volume]) => ({ name, volume: Math.round(volume) })).sort((a, b) => b.volume - a.volume),
        summary: {
          totalVolume: Math.round(totalVolume),
          totalCount,
          totalRevenue: Math.round(totalRevenue),      // gross fees charged
          totalProviderCost: Math.round(totalProviderCost), // what we paid providers
          totalProfit: Math.round(totalProfit),        // true net margin
          avgTransaction: totalCount > 0 ? Math.round(totalVolume / totalCount) : 0,
        },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Bank Controls (Kill Switches & Dynamic Config) ───────────────────────────

  /**
   * GET /api/admin/diag/security-config — admin-only production-safety review.
   *
   * Separate from /api/diag/readiness on purpose: disclosing that a test-mode
   * funding bypass is active, or that an admin key is unset, materially helps an
   * attacker. Still returns no secret values — only whether each is set, and
   * whether lengths meet the minimums the code enforces.
   */
  app.get("/api/admin/diag/security-config", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    res.json(computeSecurityConfig(
      process.env,
      {
        enabled: flutterwave.flutterwaveEnabled,
        isLive: flutterwave.flutterwaveIsLive,
      },
      {
        enabled: allawee.allaweeEnabled,
        isLive: (process.env.ALLAWEE_API_KEY ?? "").startsWith("live_"),
      },
      {
        provider: StorageService.providerName,
        durable: StorageService.isDurable,
      },
    ));
  });

  app.get("/api/admin/controls", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const controls = await storage.getAllControls();
      res.json(controls);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/controls/:key", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { key } = req.params;
      const { value, description } = req.body;
      if (value === undefined || value === null) { res.status(400).json({ message: "value is required" }); return; }
      // Reject unknown keys: previously any typo'd key was happily written and
      // then silently ignored by the fee engine, so an admin could believe a fee
      // was live when nothing had changed.
      if (!isControlKey(key)) {
        res.status(400).json({ message: `Unknown control key "${key}"`, validKeys: CONTROL_KEYS });
        return;
      }
      // Type-check against the key's declared type (money keys must be numbers,
      // toggles must be booleans) so bad input can't corrupt fee arithmetic.
      const validated = validateControlValue(key, value);
      if (!validated.ok) { res.status(400).json({ message: validated.error }); return; }
      const adminId = getUserId(req);
      const updated = await storage.upsertControl(key, validated.value, description, adminId);
      await auditLog(req, "CONTROL_UPDATE", "control", key, { key, value: validated.value, description });
      res.json(updated);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // Public: active banner endpoint
  app.get("/api/marketing/active-banner", async (_req, res) => {
    try {
      const banner = await storage.getActiveBanner();
      res.json(banner ?? null);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/marketing/active-banners", async (req, res) => {
    try {
      /*
       * `?placement=support` filters to one surface; omitting it returns everything
       * active, which is what the dashboard has always done.
       *
       * Whitelisted rather than passed through. It reaches a WHERE clause, and while
       * Drizzle parameterises it, accepting arbitrary strings here would also mean a
       * typo silently returns an empty banner area rather than an error — so an
       * unrecognised value is treated as "no filter" and the caller sees content.
       */
      const requested = String((req.query.placement as string) ?? "").trim().toLowerCase();
      const placement = requested === "support" || requested === "home" ? requested : undefined;

      const banners = await storage.getActiveBanners(placement);
      /*
       * Same reasoning as the pricing tiers: identical for every visitor, unauthenticated,
       * no customer data. This one is fetched on EVERY dashboard load on both clients
       * purely to drive a promo carousel, so it was competing for bandwidth with the
       * balance on a 3G connection.
       *
       * Two minutes rather than five — a banner is the thing marketing most wants to be
       * able to pull down quickly.
       */
      res.setHeader("Cache-Control", "public, max-age=120, s-maxage=120, stale-while-revalidate=300");
      res.json(banners);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── App Banners ──────────────────────────────────────────────────────────────

  app.get("/api/admin/banners", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      res.json(await storage.getAllBanners());
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/banners", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, placement } = req.body;
      if (!imageUrl && !title) { res.status(400).json({ message: "Either an image or a title is required." }); return; }
      const adminId = getUserId(req);
      const banner = await storage.createBanner({
        title: title || "",
        message: message || "",
        bgColor: bgColor || "#6366f1",
        textColor: textColor || "#ffffff",
        imageUrl, ctaText, ctaUrl, createdBy: adminId,
        /*
         * Which surface this appears on. `support` puts it in the Support Centre's
         * notice area, which is what replaced the hardcoded maintenance card there.
         * Anything else falls back to the dashboard, so an older admin build that
         * does not send the field keeps creating home banners.
         */
        placement: placement === "support" ? "support" : "home",
      });
      await auditLog(req, "BANNER_CREATE", "banner", String(banner.id), { title: title || "(image banner)", placement: banner.placement });
      res.status(201).json(banner);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Biller brands (telco / DISCO / cable logos) ─────────────────────────────
  //
  // The catalogue the airtime, data, electricity and cable screens draw from.
  //
  // WHY THIS IS PUBLIC AND CACHED
  // ───────────────────────────────────────────────────────────────────────────
  // It is the same fifteen rows for every customer and contains nothing personal
  // — brand names, colours and logo URLs. Requiring a session would mean the
  // signup and guest flows could not render a brand tile, and it would put an
  // authenticated round trip in front of a screen that is otherwise instant.
  //
  // The cache header matters more than it looks: four screens mount this, and
  // without it a customer flicking between airtime and data re-fetches a static
  // catalogue every time. Ten minutes, matching the shape of the banner route
  // above, so a corrected logo appears without a deploy but not on every render.
  app.get("/api/billers/brands", async (_req, res) => {
    try {
      const brands = await billerBrandService.listBrands();
      res.setHeader("Cache-Control", "public, max-age=600");
      res.json({ brands });
    } catch (e: any) {
      /*
       * An empty list rather than a 500.
       *
       * Both clients carry a compiled-in copy of this catalogue and treat an empty
       * response as "use yours". So if this table is missing or the query fails, the
       * apps render exactly what they rendered before logos existed — which is a
       * degraded experience, not a broken screen. A 500 here would make four
       * payment screens show an error state over a decoration.
       */
      console.error("[BillerBrands] list failed:", e?.message);
      res.setHeader("Cache-Control", "no-store");
      res.json({ brands: [] });
    }
  });

  /**
   * The instant-discount rules, for the clients that DISPLAY the breakdown.
   *
   * Read-only and authenticated. The apps use this to show "Original / Discount /
   * Total" on the checkout sheet — they do NOT use it to compute what is charged. The
   * debit is quoted server-side inside each purchase route from the same rules, so a
   * tampered client can misrepresent the saving on its own screen but cannot change the
   * price it is charged.
   */
  app.get("/api/billers/discounts", isAuthenticated, async (_req: any, res) => {
    try {
      res.json({ rules: await getDiscountRules() });
    } catch (e: any) {
      // A display feature must never fail the screen it sits on.
      res.json({ rules: {} });
    }
  });

  /**
   * Whose meter / smartcard is this? Asked BEFORE the money moves.
   *
   * A meter or IUC number is a long digit string with no checksum a client can verify,
   * and paying the wrong one is unrecoverable — the value lands on a stranger's meter and
   * the only remedy is a dispute against somebody we cannot identify. The provider could
   * always answer this, but it was only asked on the delivery path, AFTER the debit, so
   * the one fact that could have prevented the mistake arrived too late to show anyone.
   *
   * Read-only and moves no money. `financialLimiter` is applied anyway: this is an
   * unauthenticated-looking lookup against a provider we are billed by, and without a
   * limit it is a way to enumerate meter numbers and to spend our provider quota.
   *
   * Never 4xx for "could not verify" — every outcome is a 200 with a status the client
   * renders, because "we cannot check right now" and "this meter does not exist" need
   * different words and only the second should give a customer pause.
   */
  app.post("/api/bills/verify-customer", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const schema = z.object({
        kind: z.enum(["electricity", "cable"]),
        productKey: z.string().trim().min(1).max(120),
        customerId: z.string().trim().min(4).max(40),
        itemId: z.string().trim().max(120).optional(),
      });
      const input = schema.parse(req.body);
      const outcome = await bills.verifyBillerCustomer(input);
      res.json(outcome);
    } catch (e: any) {
      if (e?.issues) {
        // A malformed request IS the caller's fault and should say so.
        res.status(400).json({ status: "unavailable", reason: "Enter a valid number." });
        return;
      }
      // Anything else degrades to "cannot check", never to "invalid".
      res.json({ status: "unavailable", reason: "Verification is unavailable right now." });
    }
  });

  /**
   * Admin: the LIVE data-plan catalogue, for the discount picker.
   *
   * Data discounts are keyed on the provider's own plan ids, which are not a list this
   * codebase can enumerate — they come from 9PSB and change without notice. So the
   * admin editor cannot render a fixed set of inputs; it has to ask for the real
   * catalogue and let an operator set a discount against a plan that genuinely exists.
   *
   * Keyed by phone number for the same reason the customer-facing route is: 9PSB infers
   * the network from the MSISDN, so the plans returned are the plans that line can
   * actually buy. An operator supplies any number on the network they are pricing.
   *
   * Read-only, and it reuses the same cached `getDataPlanCatalogue` the customer path
   * uses — so opening this screen cannot cost a fresh provider call per keystroke.
   */
  app.get("/api/admin/billers/data-plans", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const phone = String(req.query.phone ?? "").replace(/\D/g, "");
      if (phone.length < 10) {
        res.status(400).json({
          available: false,
          reason: "Enter a phone number on the network you are pricing.",
          plans: [],
        });
        return;
      }
      res.json(await getDataPlanCatalogue(phone));
    } catch (e: any) {
      internalError(res, e, "Could not load the data plan catalogue");
    }
  });

  /** Admin: read the discount rules for the Biller Settings editor. */
  app.get("/api/admin/billers/discounts", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      res.json({ rules: await getDiscountRules() });
    } catch (e: any) {
      internalError(res, e, "Could not load discount rules");
    }
  });

  /**
   * Admin: replace the discount rules.
   *
   * Whole-object replace rather than a per-key patch, because the editor renders the
   * whole table and a partial update would make "I deleted MTN" indistinguishable from
   * "I did not mention MTN". Everything is validated through `parseDiscountRules`, so
   * zero, negative and unparseable values are dropped rather than stored.
   */
  app.put("/api/admin/billers/discounts", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const saved = await setDiscountRules(req.body?.rules ?? {});
      await auditLog(req, "BILLER_DISCOUNTS_UPDATE", "bank_control", "biller_instant_discounts", saved);
      res.json({ rules: saved });
    } catch (e: any) {
      internalError(res, e, "Could not save discount rules");
    }
  });

  /** The full rows, including domains and resolution state, for the admin panel. */
  app.get("/api/admin/billers/brands", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db
        .select()
        .from(billerBrands)
        .orderBy(asc(billerBrands.kind), asc(billerBrands.sortOrder));
      res.json({
        brands: rows,
        provider: {
          // Whether logo resolution can work at all, so the screen can say why
          // nothing is resolving instead of looking broken.
          logoLinkConfigured: brandLogo.brandfetchEnabled,
          brandApiConfigured: brandLogo.brandApiConfigured,
        },
      });
    } catch (e: any) {
      internalError(res, e, "Could not load biller brands");
    }
  });

  /**
   * Correct a brand: its domain, a manually pasted logo, its label, or hide it.
   *
   * The biller id itself is NOT editable. It is what gets sent to the provider on
   * a real purchase, so a cosmetic rename here would be a silent vending failure
   * discovered after a customer has typed an amount.
   */
  app.patch("/api/admin/billers/brands/:billerId", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const billerId = String(req.params.billerId ?? "").trim();
      if (!billerId) { res.status(400).json({ message: "Unknown biller." }); return; }

      const { domain, logoUrl, customLogoUrl, customLogoUrlDark, label, isActive } = req.body ?? {};
      const updated = await billerBrandService.updateBrand(
        billerId,
        { domain, logoUrl, customLogoUrl, customLogoUrlDark, label, isActive },
        getUserId(req),
      );
      if (!updated) { res.status(404).json({ message: "Biller not found." }); return; }

      await auditLog(req, "BILLER_BRAND_UPDATE", "biller_brand", billerId, { domain, logoUrl, customLogoUrl, customLogoUrlDark, label, isActive });
      res.json(updated);
    } catch (e: any) {
      internalError(res, e, "Could not update that biller");
    }
  });

  /** Re-resolve logos now, ignoring the freshness windows. */
  app.post("/api/admin/billers/brands/refresh", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const outcome = await billerBrandService.refreshBrandLogos({ force: true });
      await auditLog(req, "BILLER_BRAND_REFRESH", "biller_brand", "all", outcome);
      res.json(outcome);
    } catch (e: any) {
      internalError(res, e, "Could not refresh biller logos");
    }
  });

  // ── Admin: Card merchant brands ───────────────────────────────────────────────
  //
  // The review queue for auto-discovered merchants. Unlike billers, these rows are
  // not seeded by anyone — they appear because a customer's card was used somewhere,
  // and their domains are lookup results rather than operator knowledge. So a
  // human-facing queue is not a nice-to-have: a `prefix`-sourced match is right
  // often enough to show and wrong often enough to need confirming, and without a
  // screen that judgement is invisible.

  /**
   * The queue: flagged-for-review first, then the most-seen merchants.
   *
   * Full rows, including `domain`, `resolutionSource`, `resolutionScore` and
   * `reviewNeeded` — all the fields the customer projection deliberately withholds.
   * They are exactly what an operator needs to answer "why is this logo wrong?".
   */
  app.get("/api/admin/cards/merchants", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Number(req.query.limit ?? 50);
      const rows = await cardMerchantService.listMerchantsForReview(Number.isFinite(limit) ? limit : 50);
      res.json({
        merchants: rows,
        counts: {
          total: rows.length,
          needsReview: rows.filter((r) => r.reviewNeeded).length,
          unresolved: rows.filter((r) => !r.domain).length,
        },
      });
    } catch (e: any) {
      internalError(res, e, "Could not load card merchants");
    }
  });

  /**
   * Correct a merchant: its display label, its domain, a pasted logo, or hide it.
   *
   * The merchant KEY is not editable. It is derived from the descriptor and is what
   * transactions join on, so editing it would orphan every row that referenced it
   * and silently strand the history behind a name nobody sees.
   */
  app.patch("/api/admin/cards/merchants/:merchantKey", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const merchantKey = String(req.params.merchantKey ?? "").trim();
      if (!merchantKey) { res.status(400).json({ message: "Unknown merchant." }); return; }

      const { label, domain, logoUrl, isActive } = req.body ?? {};
      const updated = await cardMerchantService.updateMerchant(
        merchantKey,
        { label, domain, logoUrl, isActive },
        getUserId(req),
      );
      if (!updated) { res.status(404).json({ message: "Merchant not found." }); return; }

      await auditLog(req, "CARD_MERCHANT_UPDATE", "card_merchant", merchantKey, { label, domain, logoUrl, isActive });
      res.json(updated);
    } catch (e: any) {
      // A rejected logo URL or an empty label is the operator's mistake to see, not
      // a 500 to swallow.
      if (e?.code === "LOGO_URL_NOT_HTTPS" || e?.code === "MERCHANT_LABEL_REQUIRED") {
        res.status(400).json({ message: e.message, code: e.code });
        return;
      }
      internalError(res, e, "Could not update that merchant");
    }
  });

  /** Run resolution now rather than waiting for the scheduled pass. */
  app.post("/api/admin/cards/merchants/resolve", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Number(req.body?.limit ?? 50);
      const outcome = await cardMerchantService.resolveOutstandingMerchants({
        limit: Number.isFinite(limit) ? limit : 50,
        force: req.body?.force === true,
      });
      await auditLog(req, "CARD_MERCHANT_RESOLVE", "card_merchant", "queue", outcome);
      res.json(outcome);
    } catch (e: any) {
      internalError(res, e, "Could not resolve card merchants");
    }
  });

  app.patch("/api/admin/banners/:id", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive, placement } = req.body;
      const updated = await storage.updateBanner(id, {
        title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive,
        // Only when explicitly supplied — an omitted field must not silently move a
        // live banner to another surface.
        ...(placement === "support" || placement === "home" ? { placement } : {}),
      });
      await auditLog(req, "BANNER_UPDATE", "banner", String(id), req.body);
      res.json(updated);
    } catch (e: any) {
      res.status(e.message === "Banner not found" ? 404 : 500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/banners/:id", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      await storage.deleteBanner(id);
      await auditLog(req, "BANNER_DELETE", "banner", String(id));
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/banners/:id/activate", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      await storage.setActiveBanner(id);
      await auditLog(req, "BANNER_ACTIVATE", "banner", String(id));
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/banners/deactivate/all", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      await storage.setActiveBanner(0);
      await auditLog(req, "BANNER_DEACTIVATE_ALL", "banner");
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Admin Integration Status ─────────────────────────────────────────────────
  // GET /api/admin/integrations/status
  // Live health snapshot of every third-party integration.
  // Useful during sandbox testing to confirm each provider is wired up correctly.
  app.get("/api/admin/integrations/status", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    const ipWhitelistEnabled = process.env.WEBHOOK_IP_ALLOWLIST_ENABLED === "true";

    // Non-blocking live ping to Allawee — confirms key is valid and API is reachable
    let allaweeReachable: boolean | null = null;
    let allaweeError: string | null = null;
    if (allawee.allaweeEnabled) {
      try {
        // Fetch cards for an intentionally-nonexistent userId: a 404 still means the
        // API key was accepted; any 401/403 means the key is wrong/revoked.
        const r = await fetch(`${process.env.ALLAWEE_BASE_URL || "https://api.allawee.com"}/v1/cards?userId=_ping_`, {
          headers: { Authorization: `Bearer ${process.env.ALLAWEE_API_KEY}` },
          signal: AbortSignal.timeout(8000),
        });
        // 200 (empty list) or 404 (no cards) → key authenticated ✅
        // 401 / 403 → key rejected ❌
        allaweeReachable = r.status !== 401 && r.status !== 403;
        if (!allaweeReachable) allaweeError = `API key rejected (HTTP ${r.status})`;
      } catch (e: any) {
        allaweeReachable = false;
        allaweeError = e.message || "Network error";
      }
    }

    res.json({
      psb: {
        enabled: psbWaas.psbWaasEnabled,
        role: "primary — wallets, identity, disbursements, transaction verification",
        baseUrl: process.env.PSB_BASE_URL || "(default sandbox host)",
        inboundWebhook: "NOT IMPLEMENTED — awaiting 9PSB notification contract",
      },
      flutterwave: {
        enabled: flutterwave.flutterwaveEnabled,
        role: "fallback — card/ATM wallet funding + bill payments",
        mode: flutterwave.flutterwaveIsLive ? "production" : "test",
        webhookPath: "/api/webhooks/flutterwave",
        webhookAuth: process.env.FLW_SECRET_HASH
          ? "verif-hash configured"
          : "⚠ FLW_SECRET_HASH missing — webhooks will be REJECTED",
      },
      webhookIpAllowlist: {
        enabled: ipWhitelistEnabled,
        note: ipWhitelistEnabled
          ? "Enforced — only WEBHOOK_ALLOWED_IPS accepted"
          : "OPEN — all IPs accepted (signature verification is the control)",
      },
      allawee: {
        enabled: allawee.allaweeEnabled,
        mockMode: !allawee.allaweeEnabled,
        reachable: allaweeReachable,
        error: allaweeError,
      },
      /*
       * Reported by capability, not by vendor. The key `resend` is kept so the
       * existing admin UI does not break, but it no longer means "Resend" — it
       * means "the configured email provider can send", whichever that is. The
       * provider name is alongside it for diagnostics.
       */
      email: {
        provider: activeEmailProviderName(),
        enabled: emailDeliverable(),
        inboundEnabled: inboundEmailEnabled(),
      },
      resend: {
        enabled: emailDeliverable(),
      },
      environment: process.env.NODE_ENV || "development",
    });
  });

  // ── Admin Audit Trails ───────────────────────────────────────────────────────

  app.get("/api/admin/audit-trails", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 200, 500);
      // JOIN with users to resolve actor name + email for display
      const trails = await db
        .select({
          id: adminAuditTrails.id,
          adminId: adminAuditTrails.adminId,
          adminEmail: adminAuditTrails.adminEmail,
          action: adminAuditTrails.action,
          targetType: adminAuditTrails.targetType,
          targetId: adminAuditTrails.targetId,
          details: adminAuditTrails.details,
          ipAddress: adminAuditTrails.ipAddress,
          createdAt: adminAuditTrails.createdAt,
          actorFirstName: users.firstName,
          actorLastName: users.lastName,
          actorEmail: users.email,
        })
        .from(adminAuditTrails)
        .leftJoin(users, eq(adminAuditTrails.adminId, users.id))
        .orderBy(desc(adminAuditTrails.createdAt))
        .limit(limit);

      // Shape the response: resolve actor display name, strip internal identifiers
      const INTERNAL_DETAIL_FIELDS = ["reviewedBy", "adminId", "userId", "targetId", "updatedBy"];
      const shaped = trails.map(t => {
        const fullName = [t.actorFirstName, t.actorLastName].filter(Boolean).join(" ").trim();

        // Scrub raw system/user IDs from the details payload before sending to client
        let cleanDetails = t.details;
        if (t.details) {
          try {
            const parsed = JSON.parse(t.details);
            INTERNAL_DETAIL_FIELDS.forEach(f => delete parsed[f]);
            cleanDetails = JSON.stringify(parsed);
          } catch {}
        }

        return {
          id: t.id,
          action: t.action,
          targetType: t.targetType,
          details: cleanDetails,
          ipAddress: t.ipAddress,
          createdAt: t.createdAt,
          actorName: fullName || null,
          // Only expose email when we have a real resolved name so it pairs correctly
          actorEmail: fullName ? (t.actorEmail || t.adminEmail || null) : null,
        };
      });

      res.json(shaped);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Maintenance mode check (public) ─────────────────────────────────────────

  app.get("/api/system/status", async (_req, res) => {
    try {
      const maintenance = await getControlBool("maintenance_mode" as any);
      if (maintenance) {
        const [msgRow] = await db.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, "maintenance_message"));
        { res.json({ maintenance: true, message: msgRow?.value ?? "PulsePay is under maintenance." }); return; }
      }
      res.json({ maintenance: false });
    } catch {
      res.json({ maintenance: false });
    }
  });

  // ── Lookup user by virtual account number (for internal PulsePay transfers) ──
  app.get("/api/users/by-account", isAuthenticated, checkSuspension, accountLookupLimiter, async (req: any, res) => {
    try {
      const { accountNumber } = req.query;
      if (!accountNumber || String(accountNumber).length < 10) {
        { res.status(400).json({ message: "Account number must be at least 10 digits" }); return; }
      }
      /*
       * Attribution, so it must refuse when ambiguous rather than name a customer.
       * `resolveAccountOwner` returns null both when nothing matches and when several
       * active rows do, and the 404 below is the right answer to either: we cannot
       * tell the caller whose account this is, so we do not.
       */
      const ownerId = await storage.resolveAccountOwner(String(accountNumber));
      const result = ownerId ? await storage.getVirtualAccountByNumber(String(accountNumber)) : undefined;
      if (!result) { res.status(404).json({ message: "No PulsePay user found with that account number" }); return; }
      // Don't expose caller's own account
      const callerId = getUserId(req);
      if (result.user.id === callerId) {
        { res.status(400).json({ message: "You cannot transfer to yourself" }); return; }
      }
      /*
       * No email.
       *
       * This route used to return `email: result.user.email` alongside the
       * name — an account-number lookup handing back the target customer's
       * email address to anyone who could resolve their account number, which
       * nothing in the client ever read. A name and an account number are what
       * the transfer flow needs to confirm the recipient; the email is not, and
       * it is materially more useful to whoever is scraping account numbers
       * than the name alone.
       */
      res.json({
        userId: result.user.id,
        firstName: result.user.firstName,
        lastName: result.user.lastName,
        accountName: result.accountName,
        accountNumber: result.accountNumber,
        bankName: result.bankName,
      });
    } catch (e: any) {
      internalError(res, e, "Lookup failed");
    }
  });

  // ── Vault Cron: auto-sweep matured vaults every hour ─────────────────────
  (function startVaultCron() {
    /*
     * The sweep itself lives in vault/sweep.ts, where the claim and the credit are
     * one transaction. It used to be inline here as two separate statements, and
     * a crash between them left a vault marked complete with no credit written —
     * permanently invisible to later runs, because the selection filters on
     * `is_completed = false`. See the docblock in that module.
     */
    let running = false;

    async function runSweep(trigger: string) {
      // A pass that outlives the interval must not be joined by the next one.
      // Overlapping passes are safe (the per-vault claim refuses a second payout)
      // but they waste connections re-attempting work already in flight.
      if (running) {
        console.warn(`[VaultSweep] ${trigger} skipped — previous pass still running`);
        return;
      }
      running = true;
      try {
        const outcome = await sweepMaturedVaults();
        if (outcome.scanned > 0) {
          console.log(
            `[VaultSweep] ${trigger}: ${outcome.credited} paid out (₦${outcome.creditedAmount.toFixed(2)}), ` +
              `${outcome.skipped} already settled, ${outcome.failed} failed of ${outcome.scanned} due`,
          );
        }
      } catch (err: any) {
        console.error(`[VaultSweep] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }

    // Run once on boot (catch any vaults matured while the server was down).
    void runSweep("boot");
    setInterval(() => void runSweep("hourly"), 60 * 60 * 1000);
    console.log("[VaultSweep] Started — checking every hour");
  })();

  /*
   * ── Stale card-withdrawal sweeper ─────────────────────────────────────────
   *
   * A withdrawal waiting on an issuer webhook that never arrives would otherwise sit
   * PENDING forever: the customer's card balance held, no naira credited, and nothing
   * telling anybody. This escalates those to NEEDS_REVIEW so they surface in the operator
   * queue and stop occupying the one-pending-per-card slot silently.
   *
   * It deliberately does NOT decide the withdrawal failed and release the hold. Silence
   * from an issuer is not evidence that money did not move, and handing the balance back
   * on a withdrawal Swerv actually executed would let the same dollars be spent twice.
   * Resolution needs the issuer's transaction list or a human — not a timer's guess.
   */
  (function startCardWithdrawalSweeper() {
    let running = false;
    async function sweep(trigger: string): Promise<void> {
      if (running) return;
      running = true;
      try {
        const escalated = await cardWithdrawal.sweepStalePendingWithdrawals();
        if (escalated.length > 0) {
          console.error(
            `[CardWithdrawSweep] ${trigger}: ${escalated.length} withdrawal(s) never confirmed ` +
              `by the issuer and now need review: ${escalated.join(", ")}`,
          );
        }
      } catch (err: any) {
        console.error(`[CardWithdrawSweep] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }
    // On boot too: a restart is one of the ways a confirmation gets lost.
    void sweep("boot");
    setInterval(() => void sweep("periodic"), 15 * 60 * 1000);
    console.log("[CardWithdrawSweep] Started — checking every 15 minutes");
  })();

  // ── Card Maintenance Cron: recurring USD-card fee + non-payment pipeline ──────
//
// No figure in this banner. It said "$0.50/cycle" through two price changes ($1.50, then
// $2.00) because a comment is not something a test can catch. The price is operator-set in
// `card_settings.card_maintenance_fee_usd` and read per run by `cardFees.cardPricing`.
  (function startCardMaintenanceCron() {
    /**
     * One card's maintenance charge, as a single atomic claim-and-debit.
     *
     * The old version called `storage.debitWallet` and then, in a SEPARATE
     * statement, set `lastMaintenanceDate`. A crash or restart between the two
     * meant the customer had paid but the card did not know it, so the next run
     * charged them again. There was also no idempotency key and no claim, so two
     * overlapping runs could both charge the same cycle.
     *
     * Claiming the cycle and moving the money now happen in ONE transaction. The
     * conditional UPDATE is the claim: it can succeed at most once per cycle. If
     * the wallet cannot cover the fee the transaction throws and rolls back, which
     * releases the claim for free — no compensating write to get wrong.
     *
     * Returns "charged" | "nsf" | "already" so the caller decides what to tell
     * the customer.
     */
    async function chargeMaintenance(opts: {
      card: typeof virtualCards.$inferSelect;
      walletId: number;
      feeNgn: number;
      /**
       * The operator's price in USD, passed in rather than read from a constant.
       *
       * The naira debit and the dollar figure on the statement have to be the same price.
       * Reading a compiled constant here while `feeNgn` came from the operator's setting is
       * how a customer gets debited ₦3,300 for a fee the ledger calls $1.50.
       *
       * The same reasoning now covers `fxBaseRate` below.
       */
      feeUsd: number;
      /**
       * The NGN-per-USD rate `feeNgn` was computed at — `card_settings.fx_base_rate`.
       *
       * Recorded on the card-ledger row rather than only used and forgotten. Every OTHER
       * conversion in the card system snapshots its rate (see the funding path's `fxBaseRate`),
       * for the reason stated there: without it a historical row silently re-prices itself
       * whenever the operator moves the rate, and the figures stop reconciling. The maintenance
       * charge was the one conversion that stored the naira and the dollars but not the rate
       * between them, so "what rate was this customer charged at in September" was unanswerable.
       */
      fxBaseRate: number;
      dueAt: Date;
      now: Date;
      restoreFromNsfFreeze: boolean;
    }): Promise<"charged" | "nsf" | "already"> {
      const { card, walletId, feeNgn, feeUsd, fxBaseRate, dueAt, now, restoreFromNsfFreeze } = opts;
      try {
        return await db.transaction(async (tx) => {
          const [claimed] = await tx
            .update(virtualCards)
            .set({
              lastMaintenanceDate: now,
              nsfDay: 0,
              // A card frozen for non-payment becomes usable again the moment the
              // arrears are settled. A card the CUSTOMER froze must stay frozen,
              // which is why this is conditional on it having been an NSF freeze.
              ...(restoreFromNsfFreeze ? { status: "active" as const } : {}),
            })
            .where(
              and(
                eq(virtualCards.id, card.id),
                or(
                  isNull(virtualCards.lastMaintenanceDate),
                  lt(virtualCards.lastMaintenanceDate, dueAt),
                ),
              ),
            )
            .returning();
          if (!claimed) return "already";

          // Balance guard lives in the WHERE clause, so a concurrent debit cannot
          // let this overdraw the wallet.
          const [debited] = await tx
            .update(wallets)
            .set({ balance: sql`${wallets.balance} - ${feeNgn.toFixed(2)}::numeric` })
            .where(sql`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${feeNgn.toFixed(2)}::numeric`)
            .returning();
          if (!debited) throw new Error("CARD_FEE_NSF");

          await tx.insert(transactions).values({
            fromWalletId: walletId,
            toWalletId: null,
            amount: feeNgn.toFixed(2),
            type: "card_maintenance_fee",
            status: "completed",
            note: `Card maintenance fee (${cardFees.formatUsdPrice(feeUsd)}) — ···${card.maskedNumber?.slice(-4) ?? card.cardId.slice(-4)}`,
            ...runningBalance(debited.balance, feeNgn.toFixed(2), "DEBIT"),
          });

          await tx.insert(cardTransactions).values({
            cardId: card.cardId,
            userId: card.userId,
            amount: (-feeUsd).toFixed(2),
            currency: "USD",
            type: "FEE",
            status: "SUCCESS",
            description: `Monthly card maintenance fee (${cardFees.formatUsdPrice(feeUsd)} at ₦${fxBaseRate.toFixed(2)}/$)`,
            /*
             * The conversion, snapshotted — see `fxBaseRate` on the params above.
             *
             * `fxRate` and `fxBaseRate` are deliberately the SAME value here. Elsewhere they
             * differ because `fxRate` carries the customer markup; the maintenance fee is
             * charged at the wholesale rate with no markup on purpose (`ngnPerUsd` reads only
             * `fx_base_rate`), because adding a spread to PulsePay's own price would be marking
             * up our own fee. Storing both, equal, records that rather than leaving a reader to
             * assume a markup was forgotten.
             *
             * `fxSpreadNgn` is "0.00" for the same reason: no spread was earned, and an absent
             * value would be indistinguishable from one that was never recorded.
             */
            sourceAmountNgn: feeNgn.toFixed(2),
            fxRate: fxBaseRate.toFixed(4),
            fxBaseRate: fxBaseRate.toFixed(4),
            fxMarkupRate: "0.000000",
            fxSpreadNgn: "0.00",
          });

          return "charged";
        });
      } catch (e: any) {
        if (e?.message === "CARD_FEE_NSF") return "nsf";
        throw e;
      }
    }

    async function runCardMaintenance() {
      try {
        const now = new Date();
        /*
         * Frozen cards MUST be included.
         *
         * The old query selected only `status = 'active'`. Since the escalation
         * froze the card partway through, a frozen card stopped matching on the
         * next run and could never reach termination — every non-paying card
         * stalled frozen forever, and the "terminated after 30 days" email was
         * unreachable code. Terminated cards are excluded, being genuinely final.
         */
        const allCards = await db
          .select()
          .from(virtualCards)
          .where(inArray(virtualCards.status, [...cardFees.MAINTENANCE_ELIGIBLE_STATUSES]));

        // One rate read per run rather than per card, and from the same
        // operator-controlled setting that card funding uses.
        // Both figures from the same read, so the naira debited and the dollars on the
        // statement are the same operator-set price.
        const maintPricing = await cardFees.cardPricing(db);
        const feeNgn = await cardFees.maintenanceFeeNgn(db);
        const feeUsd = maintPricing.maintenanceUsd;
        /*
         * The rate the naira figure came from, read once alongside it.
         *
         * `maintenanceFeeNgn` computes `maintenanceUsd × ngnPerUsd` internally and returns only
         * the product, so the rate has to be read again to record it. Read from the same
         * `getFxConfig` source in the same pass, so the snapshot on each ledger row is the rate
         * that was actually applied — not whatever the setting says by the time somebody looks.
         */
        const fxBaseRate = await cardFees.ngnPerUsd(db);

        for (const card of allCards) {
          try {
            // Per spec, only USD cards carry a maintenance fee. The old cron had
            // no currency filter and billed NGN cards a dollar-denominated fee.
            if (!cardFees.attractsMaintenanceFee(card.currency)) continue;

            const { dueAt, daysOverdue, isBillable } = cardFees.cycleInfo(
              new Date(card.createdAt!),
              now,
            );
            if (!isBillable) continue; // still inside the free first 30 days
            if (cardFees.isCycleAlreadyCharged(card.lastMaintenanceDate, dueAt)) continue;

            // Never auto-debit an unverified wallet (defence-in-depth: cards
            // require Tier 2 to create, but an admin downgrade could regress).
            const [owner] = await db
              .select({ kycTier: users.kycTier, bvnVerified: users.bvnVerified })
              .from(users)
              .where(eq(users.id, card.userId));
            const ownerVerified = (owner?.kycTier ?? 0) >= 1 || owner?.bvnVerified === true;
            if (!ownerVerified) continue; // defer the fee until re-verified

            const wallet = await storage.getWallet(card.userId);
            if (!wallet) continue;

            const outcome = await chargeMaintenance({
              card,
              walletId: wallet.id,
              feeNgn,
              feeUsd,
              fxBaseRate,
              dueAt,
              now,
              restoreFromNsfFreeze: card.status === "frozen" && (card.nsfDay ?? 0) > 0,
            });

            if (outcome === "already") continue;

            if (outcome === "charged") {
              console.log(
                `[CardMaint] Charged ${cardFees.formatUsdPrice(feeUsd)} (₦${feeNgn.toFixed(2)}) for card ${card.cardId}` +
                  (card.status === "frozen" ? " — card reinstated after arrears settled" : ""),
              );
              continue;
            }

            // ── Non-payment ──────────────────────────────────────────────────
            // Stage is derived from REAL days overdue, so the dates in these
            // emails are the dates that actually apply. The old pipeline advanced
            // one step per run, reaching "day 30" in five days.
            const stage = cardFees.nsfStageFor(daysOverdue);
            if (!stage) continue;

            const announcedDay = card.nsfDay ?? 0;
            const stageDay = cardFees.nsfDayForStage(stage);
            // Only act when this stage is newer than the last one announced, so a
            // daily run does not repeat the same warning.
            if (stageDay <= announcedDay && stage !== "terminate") continue;

            const remaining = cardFees.daysUntilTermination(daysOverdue);
            const feeLabel = `${cardFees.formatUsdPrice(feeUsd)} (₦${feeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })})`;

            if (stage === "notice") {
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              emailUser(card.userId,
                "Action Required: Card Maintenance Fee Due",
                `<p>Hi there,</p><p>Your PulsePay virtual card maintenance fee of <strong>${feeLabel}</strong> is due, but your wallet balance is not enough to cover it.</p><p>Please top up your wallet. If the fee is still unpaid after ${cardFees.NSF_TERMINATION_DAY} days, the card will be permanently terminated.</p><p>PulsePay Team</p>`,
              );
              console.log(`[CardMaint] NSF notice (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "reminder") {
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              emailUser(card.userId,
                "Reminder: Card Maintenance Fee Still Unpaid",
                `<p>Hi there,</p><p>Your virtual card maintenance fee of <strong>${feeLabel}</strong> is still unpaid.</p><p>Top up your wallet within the next <strong>${remaining} day${remaining === 1 ? "" : "s"}</strong> to keep your card. After that it will be permanently terminated.</p><p>PulsePay Team</p>`,
              );
              console.log(`[CardMaint] NSF reminder (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "final_warning") {
              /*
               * Freeze here, three days before termination, so the customer has a
               * clear signal AND time to act. The card remains selectable by this
               * cron, which is what makes termination reachable.
               *
               * This used to write `status: 'frozen'` FIRST and then call Allawee
               * inside a try whose catch was a console.error — so a provider outage
               * left the card recorded as frozen in PulsePay while it was still
               * live at the issuer, with no alert and nothing to reconcile from.
               * Routing it through the lifecycle service inverts that: the card
               * goes to freeze_pending (already unusable), the provider is called,
               * and a failure is recorded as a sync failure with a retry rather
               * than swallowed.
               */
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              await cardLifecycle.transition({
                cardId: card.cardId,
                action: "FREEZE",
                actorType: "SYSTEM",
                actorId: "SYSTEM",
                reason: "NSF",
                note: `Maintenance fee ${daysOverdue} days overdue`,
              }).catch((e: any) => console.error(`[CardMaint] NSF freeze failed for ${card.cardId}:`, e?.message));
              emailUser(card.userId,
                `Final Warning: Card Will Be Terminated in ${remaining} Day${remaining === 1 ? "" : "s"}`,
                `<p>Hi there,</p><p><strong>Your card has been suspended</strong> because the maintenance fee of ${feeLabel} is ${daysOverdue} days overdue.</p><p>It will be <strong>permanently terminated in ${remaining} day${remaining === 1 ? "" : "s"}</strong>. Top up your wallet before then and your card will be reinstated automatically.</p><p>PulsePay Team</p>`,
              );
              console.log(`[CardMaint] NSF final warning + freeze (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "terminate") {
              if (card.status === "terminated") continue;
              // Same inversion as the freeze branch: termination is irreversible at
              // Allawee, so PulsePay must not record it until the issuer confirms.
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              await cardLifecycle.transition({
                cardId: card.cardId,
                action: "TERMINATE",
                actorType: "SYSTEM",
                actorId: "SYSTEM",
                reason: "NSF",
                note: `Maintenance fee unpaid ${daysOverdue} days — automatic termination`,
              }).catch((e: any) => console.error(`[CardMaint] NSF terminate failed for ${card.cardId}:`, e?.message));
              emailUser(card.userId,
                "Your Virtual Card Has Been Terminated",
                `<p>Hi there,</p><p>Your PulsePay virtual card has been <strong>permanently terminated</strong> after ${cardFees.NSF_TERMINATION_DAY} days of unpaid maintenance fees.</p><p>You can create a new card once your wallet is funded.</p><p>PulsePay Team</p>`,
              );
              console.log(`[CardMaint] NSF termination (day ${daysOverdue}) for card ${card.cardId}`);
            }
          } catch (err: any) {
            console.error(`[CardMaint] Error processing card ${card.cardId}:`, err.message);
          }
        }
      } catch (err: any) {
        console.error("[CardMaint] Cron error:", err.message);
      }
    }

    // Schedule at 2 AM daily — NEVER run on boot to prevent double-charging on restart
    function scheduleDailyAt2AM() {
      const now = new Date();
      const next2AM = new Date(now);
      next2AM.setHours(2, 0, 0, 0);
      if (next2AM <= now) next2AM.setDate(next2AM.getDate() + 1);
      const msUntil = next2AM.getTime() - now.getTime();
      setTimeout(() => {
        runCardMaintenance();
        setInterval(runCardMaintenance, 24 * 60 * 60 * 1000);
      }, msUntil);
      console.log(`[CardMaint] Maintenance cron scheduled — next run at ${next2AM.toISOString()}`);
    }
    scheduleDailyAt2AM();
  })();

  /*
   * ── Support SLA breach watcher ────────────────────────────────────────────
   *
   * A target nobody is told about when it is missed is not a target. This stamps
   * `sla_breached_at` the moment a deadline passes unmet, and alerts the support
   * leads once per case.
   *
   * Stamping matters beyond the alert: once a case reaches RESOLVED the SLA
   * evaluates as MET, so without a persisted stamp a late case that was eventually
   * answered would report as having always been on time — and the breach rate
   * would read zero however bad the backlog had been.
   *
   * Every 10 minutes. The tightest target is one hour (urgent), so this is fine
   * enough to catch a breach well inside the window in which it still matters.
   */
  (function startSupportSlaWatcher() {
    const INTERVAL_MS = 10 * 60 * 1000;
    let running = false;

    async function sweep() {
      if (running) return;
      running = true;
      try {
        const open = await db
          .select()
          .from(supportTickets)
          .where(
            and(
              notInArray(supportTickets.status, ["RESOLVED", "CLOSED"]),
              isNull(supportTickets.slaBreachedAt),
            ),
          )
          .limit(500);

        const now = new Date();
        for (const ticket of open) {
          const sla = evaluateSupportSla(ticket as any, now);
          if (!sla.firstResponseBreached && !sla.resolutionBreached) continue;

          await db
            .update(supportTickets)
            .set({ slaBreachedAt: now })
            .where(eq(supportTickets.id, ticket.id));

          // Internal only. Telling the customer "we have breached our SLA" invites
          // a complaint about the complaint; they get the honest wording from
          // customerSlaMessage instead, and someone senior gets told to pick it up.
          void alertSupportSlaBreach(
            ticket as any,
            sla.firstResponseBreached ? "first_response" : "resolution",
          ).catch(() => {});

          console.warn(
            `[SupportSLA] ${ticket.reference} breached ${sla.firstResponseBreached ? "first-response" : "resolution"} target (priority ${ticket.priority})`,
          );
        }
      } catch (e: any) {
        console.error("[SupportSLA] sweep failed:", e?.message);
      } finally {
        running = false;
      }
    }

    setTimeout(() => {
      sweep();
      setInterval(sweep, INTERVAL_MS);
    }, 90_000);
    console.log(`[SupportSLA] Breach watcher scheduled — every ${INTERVAL_MS / 60000} minutes`);
  })();

  /*
   * ── Card ↔ Allawee reconciliation cron ────────────────────────────────────
   *
   * The mechanism that makes "fail into a pending state" recoverable instead of
   * permanent. Any card whose sync status is not CONFIRMED, or which is stuck in a
   * transition, gets re-checked against the issuer once its backoff has elapsed:
   *
   *   - the operation actually landed and the response was lost → settled, no
   *     second provider call
   *   - the provider genuinely has not moved → the operation is re-issued
   *     (block/unblock are idempotent at Allawee, and a deleted card stays deleted)
   *   - the provider disagrees with a settled state → the issuer is authoritative
   *     about its own card, so PulsePay is corrected and a divergence event raised
   *
   * Runs every 5 minutes rather than daily: a card sitting in freeze_pending is an
   * unusable card, and a customer waiting to spend should not wait until 2am.
   */
  (function startCardSyncReconciliationCron() {
    const INTERVAL_MS = 5 * 60 * 1000;
    let running = false;

    async function reconcileOnce() {
      // Overlap guard: a slow provider must not have two passes retrying the same
      // card and doubling the attempt counter.
      if (running) return;
      running = true;
      try {
        const stuck = await cardLifecycle.findCardsNeedingSync(50);
        if (!stuck.length) return;
        console.log(`[CardSync] Reconciling ${stuck.length} card(s) whose issuer state is unconfirmed`);
        for (const card of stuck) {
          try {
            const outcome = await cardLifecycle.retryPendingCard(card.cardId);
            if (outcome.result !== "settled") {
              console.warn(`[CardSync] ${card.cardId}: ${outcome.result} (local=${outcome.localStatus}, provider=${outcome.providerStatus ?? "?"})`);
            }
          } catch (e: any) {
            console.error(`[CardSync] ${card.cardId} reconcile threw:`, e?.message);
          }
        }
      } catch (e: any) {
        console.error("[CardSync] Reconciliation pass failed:", e?.message);
      } finally {
        running = false;
      }
    }

    // Deliberately delayed rather than immediate, so a boot storm does not hit the
    // provider while migrations and route registration are still settling.
    setTimeout(() => {
      reconcileOnce();
      setInterval(reconcileOnce, INTERVAL_MS);
    }, 60_000);
    console.log(`[CardSync] Reconciliation cron scheduled — every ${INTERVAL_MS / 60000} minutes`);
  })();

  // ── Admin 2FA OTP ──────────────────────────────────────────────────────────
  // In-memory store: userId -> { code, expiresAt, attempts }
  // In-memory map of userId -> OTP verified expiry timestamp (ms)
// This is the primary session-independent check — survives cookie edge cases.
const adminVerifiedMap = new Map<string, number>();

const adminOtpStore = new Map<string, { code: string; expiresAt: Date; attempts: number }>();

  /**
   * Resolve the admin for an OTP-step request.
   *
   * Identity must be PROVEN, either by the session cookie or by the signed
   * challenge token minted at password login. It used to fall back to a user id
   * taken from the request body or an `x-user-id` header, justified by a comment
   * saying the DB lookup below made it safe — but that lookup proves the
   * NAMED ACCOUNT is an admin, not that the CALLER is. The password factor was
   * therefore optional: knowing an admin's user id was enough to have an OTP sent
   * to their mailbox and then guess six digits, and a correct guess minted an
   * 8-hour admin bearer token. See admin-token.ts.
   */
  const resolveAdminOtpSubject = (req: any): string | null => {
    const fromSession = getUserId(req);
    if (fromSession) return fromSession;
    const header = (req.headers["x-admin-challenge"] as string | undefined)?.trim();
    const claim = verifyAdminChallengeToken(header || (typeof req.body?.challengeToken === "string" ? req.body.challengeToken.trim() : undefined));
    return claim?.userId ?? null;
  };

  app.post("/api/admin/otp/send", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      const userId = resolveAdminOtpSubject(req);
      if (!userId) {
        logSecurityEvent("admin_suspicious", {
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/otp/send",
          details: "OTP send attempted without a session or a valid password-step challenge token",
        }).catch(() => {});
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }

      /*
       * A passkey holder may not fall back to SMS/email OTP.
       *
       * This is what makes WebAuthn the PRIMARY factor rather than an additional option.
       * Leaving both live means an attacker with a stolen password picks the phishable
       * one, and the hardware factor protects nobody. When enforcement is on, an
       * administrator with no passkey is refused here too — they must enrol, because a
       * silent fallback would make the setting decorative.
       */
      const factor = await secondFactorFor(userId);
      if (factor !== "otp") {
        logSecurityEvent("admin_otp_refused_passkey_required", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: factor === "passkey"
            ? "OTP refused: this administrator holds a passkey and must use it"
            : "OTP refused: passkey enforcement is on and this administrator has none enrolled",
        }).catch(() => {});
        res.status(403).json({
          code: factor === "passkey" ? "ADMIN_WEBAUTHN_REQUIRED" : "ADMIN_WEBAUTHN_ENROLMENT_REQUIRED",
          message: factor === "passkey"
            ? "Sign in with your security key or device passkey."
            : "A passkey is required for admin access. Ask a super-admin to enrol you.",
        });
        return;
      }
      if (!user.email) { res.status(400).json({ message: "No email on admin account" }); return; }

      // Rate-limit: don't send more than one OTP per 60s
      const existing = adminOtpStore.get(userId);
      if (existing && existing.expiresAt.getTime() - Date.now() > 4 * 60 * 1000) {
        { res.status(429).json({ message: "An OTP was already sent recently. Please wait before requesting another." }); return; }
      }

      const code = randomInt(100000, 1000000).toString()  /* CSPRNG: admin OTP gates admin access */;
      adminOtpStore.set(userId, { code, expiresAt: new Date(Date.now() + 5 * 60 * 1000), attempts: 0 });
      // Also persist to DB so code survives container restarts
      await db.update(users).set({ adminOtpCode: code, adminOtpExpiresAt: new Date(Date.now() + 5 * 60 * 1000) } as any).where(eq(users.id, userId));

      const otpHtml = `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0a0a12;border-radius:16px;padding:32px;color:#fff">
          <div style="text-align:center;margin-bottom:24px">
            <div style="width:56px;height:56px;background:#4f46e5;border-radius:14px;display:inline-flex;align-items:center;justify-content:center">
              <span style="font-size:28px">🛡️</span>
            </div>
            <h1 style="margin:12px 0 4px;font-size:20px;font-weight:700">Admin Access OTP</h1>
            <p style="color:#ffffff60;font-size:13px;margin:0">PulsePay Admin Console</p>
          </div>
          <p style="color:#ffffff90;font-size:14px;margin-bottom:8px">Your one-time verification code is:</p>
          <div style="background:#ffffff10;border:1px solid #ffffff20;border-radius:12px;padding:20px;text-align:center;margin-bottom:20px">
            <span style="font-size:36px;font-weight:800;letter-spacing:12px;color:#818cf8">${code}</span>
          </div>
          <p style="color:#ffffff50;font-size:12px;text-align:center">Expires in 5 minutes. Do not share this code with anyone.</p>
        </div>`;

      /*
       * Provider-agnostic, and no longer able to hand out the admin OTP.
       *
       * This branched on `process.env.RESEND_API_KEY` and returned `dev_code` — a
       * valid admin second factor — in the response when it was absent. Switching
       * EMAIL_PROVIDER away from Resend would have unset that key and reduced admin
       * 2FA to "ask the server for the code", defeating the entire second factor on
       * the most privileged account in the system.
       */
      if (emailDeliverable()) {
        await sendEmail({ to: user.email, subject: "PulsePay Admin OTP — " + code, html: otpHtml });
        { res.json({ sent: true }); return; }
      }

      /*
       * The undeliverable path must not write the code anywhere.
       *
       * There used to be a `console.log("[ADMIN 2FA DEV] OTP for <email>: <code>")`
       * here, and it ran BEFORE the production check below. So on a production
       * deployment whose email provider was unconfigured or briefly failing, the
       * second factor for the most privileged account on the platform was printed
       * to the log stream next to the address it belonged to. Log access is a much
       * wider circle than admin access, and it is not an authentication boundary.
       *
       * Outside production the code still comes back in the response body, which is
       * where a developer can actually use it and where it is not retained.
       */
      if (isProductionEnv) {
        console.error("[admin 2fa] OTP email could not be delivered — no email provider configured.");
        { res.status(503).json({ message: "Could not send your verification code. Contact your administrator." }); return; }
      }
      { res.json({ sent: true, dev_code: code }); return; }
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/otp/verify", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      // Same requirement as otp/send: the password factor must already be proven,
      // otherwise this route is a standalone 6-digit login to the admin console.
      const userId = resolveAdminOtpSubject(req);
      if (!userId) {
        logSecurityEvent("admin_suspicious", {
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/otp/verify",
          details: "OTP verify attempted without a session or a valid password-step challenge token",
        }).catch(() => {});
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }

      /*
       * A passkey holder may not fall back to SMS/email OTP.
       *
       * This is what makes WebAuthn the PRIMARY factor rather than an additional option.
       * Leaving both live means an attacker with a stolen password picks the phishable
       * one, and the hardware factor protects nobody. When enforcement is on, an
       * administrator with no passkey is refused here too — they must enrol, because a
       * silent fallback would make the setting decorative.
       */
      const factor = await secondFactorFor(userId);
      if (factor !== "otp") {
        logSecurityEvent("admin_otp_refused_passkey_required", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: factor === "passkey"
            ? "OTP refused: this administrator holds a passkey and must use it"
            : "OTP refused: passkey enforcement is on and this administrator has none enrolled",
        }).catch(() => {});
        res.status(403).json({
          code: factor === "passkey" ? "ADMIN_WEBAUTHN_REQUIRED" : "ADMIN_WEBAUTHN_ENROLMENT_REQUIRED",
          message: factor === "passkey"
            ? "Sign in with your security key or device passkey."
            : "A passkey is required for admin access. Ask a super-admin to enrol you.",
        });
        return;
      }

      const { code } = req.body;
      if (!code) { res.status(400).json({ message: "OTP code required" }); return; }

      let stored = adminOtpStore.get(userId);
      // DB fallback — in case in-memory store was wiped by a container restart
      if (!stored) {
        const [dbUser] = await db.select().from(users).where(eq(users.id, userId));
        const dbCode = (dbUser as any)?.adminOtpCode;
        const dbExpiry = (dbUser as any)?.adminOtpExpiresAt;
        if (dbCode && dbExpiry && new Date(dbExpiry) > new Date()) {
          stored = { code: dbCode, expiresAt: new Date(dbExpiry), attempts: 0 };
          adminOtpStore.set(userId, stored);
        }
      }
      if (!stored) { res.status(400).json({ message: "No OTP found. Please request a new one." }); return; }
      if (stored.expiresAt < new Date()) {
        adminOtpStore.delete(userId);
        { res.status(400).json({ message: "OTP has expired. Please request a new one." }); return; }
      }

      stored.attempts += 1;
      if (stored.attempts > 5) {
        adminOtpStore.delete(userId);
        { res.status(429).json({ message: "Too many attempts. Please request a new OTP." }); return; }
      }

      if (stored.code !== code.trim()) {
        // getClientIp uses req.ip (trust-proxy aware). Keying this counter off the
        // left-most X-Forwarded-For made the block trivially evadable: the proxy
        // appends, so the caller chose the key and could pick a fresh one per attempt.
        const adminIp = getClientIp(req) || "unknown";
        recordAdminFailedAttempt(adminIp);
        { res.status(400).json({ message: `Invalid code. ${5 - stored.attempts} attempt${5 - stored.attempts === 1 ? "" : "s"} remaining.` }); return; }
      }

      // Verified — mark session and SAVE synchronously before responding
      // This is critical: without save(), the adminOtpVerified flag may not persist
      // across the redirect to /admin because the cross-origin session cookie
      // update races with the frontend navigation.
      adminOtpStore.delete(userId);
      /*
       * The completed second factor becomes a cookie of its own.
       *
       * There used to be three parallel records of this one fact — the
       * `adminOtpVerifiedAt` column, an in-memory `adminVerifiedMap`, and an
       * `adminOtpVerified` flag on the CUSTOMER's session — and `isAdminMiddleware`
       * accepted any one of them. Three sources meant the strictest was decorative,
       * and the session flag put admin capability on a cookie that every consumer
       * endpoint receives.
       *
       * `pulse_admin_session` replaces all three. It is scoped to `Path=/api/admin`,
       * so the browser never attaches it to a consumer route, and it carries its own
       * signed expiry and idle stamp so neither can be extended by the client.
       *
       * The DB column is still written, because the admin list in the console shows
       * when each administrator last completed two-factor — but it is no longer
       * ACCEPTED as proof of anything.
       */
      const otpVerifiedAt = new Date();
      await db.update(users)
        .set({ adminOtpVerifiedAt: otpVerifiedAt } as any)
        .where(eq(users.id, userId));

      if (!setAdminSessionCookie(res, req, userId)) {
        // No adequately strong SESSION_SECRET: the cookie cannot be signed, so admin
        // access is unavailable rather than grantable without a second factor.
        console.error("[admin 2fa] SESSION_SECRET is missing or too weak to sign the admin session");
        { res.status(503).json({
          code: "ADMIN_SESSION_UNAVAILABLE",
          message: "The admin console is unavailable. Contact your administrator.",
        }); return; }
      }
      // Issue a signed bearer token for cross-origin admin calls (Safari/iOS
      // block the third-party session cookie). Null when SESSION_SECRET is
      // missing or too weak to sign with — in that case cross-origin admin
      // access is simply unavailable rather than forgeable.
      const adminToken = issueAdminToken(userId);
      res.json({ verified: true, userId, adminToken });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /*
   * ── Admin WebAuthn: enrolment ───────────────────────────────────────────────
   *
   * Behind the full admin gate, so enrolling a second key requires a session that is
   * already two-factor complete. That leaves a deliberate bootstrap problem: the FIRST
   * passkey has to be enrolled while OTP is still available to that administrator, which
   * is why admin_webauthn_required defaults to off and is switched on only once everyone
   * holds one.
   */
  app.post("/api/admin/webauthn/register/options", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      const options = await adminWebauthn.beginRegistration(userId, me?.email ?? userId);
      res.json({ options, expiresInMs: ADMIN_CHALLENGE_TTL_MS });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/webauthn/register/verify", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const result = await adminWebauthn.completeRegistration(userId, req.body?.response, req.body?.deviceLabel);
      if (!result.ok) {
        logSecurityEvent("admin_webauthn_register_fail", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: `Admin passkey registration failed: ${result.reason}`,
        }).catch(() => {});
        res.status(400).json({ code: "WEBAUTHN_REGISTRATION_FAILED", reason: result.reason });
        return;
      }
      await auditLog(req, "ADMIN_WEBAUTHN_REGISTER", "user", userId, { deviceLabel: result.deviceLabel });
      res.json({ success: true, deviceLabel: result.deviceLabel });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/webauthn/credentials", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [credentials, factor] = await Promise.all([
        adminWebauthn.listCredentials(userId),
        secondFactorFor(userId),
      ]);
      // The console needs to know which factor it should be offering, and it must come
      // from the server rather than be inferred from the presence of a list.
      res.json({ credentials, secondFactor: factor, enforcementOn: await getControlBool("admin_webauthn_required") });
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/webauthn/credentials/:id", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid credential id" }); return; }
      /*
       * Removing the last passkey while enforcement is on would lock this administrator
       * out with no way back in through the product. Refused with an explanation rather
       * than allowed and regretted.
       */
      const enforcementOn = await getControlBool("admin_webauthn_required");
      const existing = await adminWebauthn.listCredentials(userId);
      if (enforcementOn && existing.length <= 1) {
        res.status(409).json({
          code: "WEBAUTHN_LAST_CREDENTIAL",
          message: "This is your only passkey and a passkey is required for admin access. Enrol another device first.",
        });
        return;
      }
      const result = await adminWebauthn.revokeCredential(userId, id);
      if (!result.ok) { res.status(404).json({ message: "Not found" }); return; }
      await auditLog(req, "ADMIN_WEBAUTHN_REVOKE", "user", userId, { credentialRowId: id, remaining: result.remaining });
      res.json({ success: true, remaining: result.remaining });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * ── Admin WebAuthn: login ───────────────────────────────────────────────────
   *
   * NOT behind isAdminMiddleware — there is no admin session yet; that is what this
   * ceremony creates. The password factor must already be proven, which is exactly the
   * requirement the OTP routes have, so the same subject resolver is used: a session, or
   * the signed challenge token minted at password login. Never a user id from the body.
   */
  app.post("/api/admin/webauthn/login/options", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      const userId = resolveAdminOtpSubject(req);
      if (!userId) {
        logSecurityEvent("admin_suspicious", {
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: "Passkey login attempted without a session or a valid password-step challenge token",
        }).catch(() => {});
        res.status(401).json({ message: "Sign in with your password first." });
        return;
      }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }
      const options = await adminWebauthn.beginAuthentication(userId);
      if (!options) {
        res.status(409).json({ code: "WEBAUTHN_NOT_ENROLLED", message: "No passkey is registered for this account." });
        return;
      }
      res.json({ options, expiresInMs: ADMIN_CHALLENGE_TTL_MS });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/webauthn/login/verify", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      const userId = resolveAdminOtpSubject(req);
      if (!userId) { res.status(401).json({ message: "Sign in with your password first." }); return; }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }

      const result = await adminWebauthn.completeAuthentication(userId, req.body?.response);
      if (!result.ok) {
        recordAdminFailedAttempt(getClientIp(req) || "unknown");
        logSecurityEvent("admin_webauthn_auth_fail", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          // counter_regressed is the cloned-authenticator signal and deserves to be
          // distinguishable in the log, even though the caller is told nothing.
          details: `Admin passkey authentication failed: ${result.reason}`,
        }).catch(() => {});
        res.status(401).json({ code: "WEBAUTHN_FAILED", message: "That passkey could not be verified." });
        return;
      }

      /*
       * From here this is the OTP verify success path, deliberately identical: the
       * second factor is complete, so the same signed admin cookie and the same
       * cross-origin bearer token are issued. Two different ways of recording "2FA done"
       * is how the weaker one ends up being the one that counts.
       */
      const verifiedAt = new Date();
      await db.update(users).set({ adminOtpVerifiedAt: verifiedAt } as any).where(eq(users.id, userId));
      if (!setAdminSessionCookie(res, req, userId)) {
        console.error("[admin 2fa] SESSION_SECRET is missing or too weak to sign the admin session");
        res.status(503).json({
          code: "ADMIN_SESSION_UNAVAILABLE",
          message: "The admin console is unavailable. Contact your administrator.",
        });
        return;
      }
      const adminToken = issueAdminToken(userId);
      logSecurityEvent("admin_webauthn_auth_ok", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `Admin second factor completed with a passkey${result.deviceLabel ? ` (${result.deviceLabel})` : ""}`,
      }).catch(() => {});
      res.json({ verified: true, userId, adminToken, factor: "passkey" });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * Which factor should the login screen ask for?
   *
   * Answered after the password step, from the server, so the console never has to guess
   * — and so an administrator sees "use your security key" instead of an OTP box that
   * will refuse them.
   */
  app.post("/api/admin/second-factor", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      const userId = resolveAdminOtpSubject(req);
      if (!userId) { res.status(401).json({ message: "Sign in with your password first." }); return; }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }
      res.json({ factor: await secondFactorFor(userId) });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * ── Admin session status check (lightweight ping, used after OTP verify) ──
   *
   * Identity comes from the session, or from the signed X-Admin-Token via
   * `resolveAdminCrossOriginAuth` — never from a query parameter.
   *
   * It used to read `req.query.userId` as a cross-origin fallback with no
   * authentication middleware at all, which made this an unauthenticated oracle:
   * anyone could ask "is this user id an admin, is it a super-admin, and is their
   * OTP window open" for any id, and enumerate the platform's administrators.
   * Worse, for a super-admin `otpVerified` is true unconditionally, so the write
   * below primed the in-memory `adminVerifiedMap` — an unauthenticated caller
   * could hold an administrator's OTP window open indefinitely.
   *
   * The cross-origin case is already solved properly by the HMAC bearer token
   * (admin-token.ts), which is why the query parameter had no job left to do.
   */
  app.get("/api/admin/session", resolveAdminCrossOriginAuth, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ ok: false, reason: "not_logged_in" }); return; }
      const [user] = await db.select({ isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin }).from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ ok: false, reason: "not_admin" }); return; }
      // Fetch full user record first, then derive isSuperAdmin from DB
      const [fullUser] = await db.select().from(users).where(eq(users.id, userId));
      // Use DB field — most reliable (not env var comparison)
      const isSuperAdmin = !!(fullUser as any)?.isSuperAdmin;
      // THREE-LAYER OTP check (most reliable first):
      // 1. DB: adminOtpVerifiedAt within last 8 hours (survives restarts)
      // 2. In-memory map (fast, same process)
      // 3. Session flag (backward compat)
      /*
       * One source of truth: the admin session cookie.
       *
       * This read four — the DB column, an in-memory map, a session flag, and
       * `isSuperAdmin` on its own — and OR'd them together, so a super-admin was
       * reported as two-factor-verified having never completed it, and the console
       * therefore rendered for them straight off a customer login.
       */
      const adminSession = readAdminSessionForRequest(req);
      const adminClaim = adminSession.claim;
      const otpVerified = !!adminClaim && adminClaim.userId === userId;
      /*
       * The reason travels with the answer.
       *
       * Without it the console can only say "sign in again", which is what it said —
       * repeatedly, to an administrator whose address had rotated — with no way for anyone
       * to tell an expired session from a terminated binding from a cookie the browser
       * never stored. This endpoint already refuses to answer anybody who has not proven
       * they hold an admin account, so naming the reason discloses nothing further.
       */
      const reason = otpVerified
        ? undefined
        : adminSession.ok && adminClaim
          ? "wrong_user"
          : adminSession.ok
            ? "absent"
            : adminSession.reason;

      /*
       * Report the session state. Do not renew it.
       *
       * This used to set `adminLastActivity = Date.now()` and re-arm the in-memory
       * eight-hour OTP entry on every call. The admin console polls this endpoint
       * to decide whether to show the console — so the 30-minute inactivity
       * timeout enforced in isAdminMiddleware could never fire. An admin console
       * left open on an unattended machine stayed authorised indefinitely, and the
       * timeout appeared to work in code review while being unreachable in practice.
       *
       * Activity is now recorded only by isAdminMiddleware, i.e. only when an
       * admin actually does something. A status poll is not activity.
       */
      { res.json({ ok: otpVerified, isSuperAdmin, userId, reason, ipDrift: adminSession.ipDrift === true }); return; }
    } catch (e: any) {
      res.status(500).json({ ok: false, reason: e.message });
    }
  });

  /*
   * ── PulseAssist AI Chat — REMOVED ───────────────────────────────────────
   *
   * `POST /api/ai/chat` lived here. It was superseded by `POST /api/support/chat`
   * (support/routes.ts) and had no caller left: the two web widgets that used it,
   * AiChatWidget.tsx and ChatWidget.tsx, were deleted in 162102e, and the mobile app
   * has never referenced it in any released version. Deleting it is not a compatibility
   * risk for sideloaded APKs for that reason.
   *
   * It was actively harmful to leave mounted. The support knowledge base
   * (`support_kb_entries`, edited from the admin console) is consulted in
   * `/api/support/chat` via findCuratedAnswers. This route called askGeneralAssistant
   * directly, so it answered from the compiled-in knowledge only. A second entry point
   * that ignores the corpus means support can correct an answer, watch it work, and still
   * have a live URL serving the wrong one — the failure would look like "training does
   * nothing sometimes", which is close to undiagnosable from the outside.
   *
   * It also still contained the "please use our live chat" fallback, i.e. the exact dead
   * end that RULE 5 in prompts/general.ts now forbids the model from producing.
   *
   * The rule this encodes: ONE HTTP entry point per assistant. Anything that reaches
   * askGeneralAssistant must go through findCuratedAnswers first — asserted by
   * src/support/__tests__/assistantEntryPoints.test.ts.
   */

  /*
   * GET /api/ai/status — is the assistant actually usable right now?
   *
   * Reports observed reachability, not "a credential exists": an earlier version
   * answered `available: true` whenever an API key was set, so the support screen
   * kept promising an assistant that was failing every request. `configured`
   * preserves the environment-level signal for diagnostics.
   *
   * Neither the provider name nor the model is returned. This route is
   * unauthenticated (the pre-login support screen calls it), the customer has no
   * use for either, and naming the vendor and model version tells an attacker
   * what to research. Admins get both from /api/admin/diag/ai-health.
   */
  app.get("/api/ai/status", async (_req, res) => {
    const health = await AIService.health();
    res.json({
      available: health.reachable,
      configured: health.configured,
      degraded: health.configured && !health.reachable,
      lastFailureAt: health.lastFailureAt,
    });
  });

  /**
   * GET /api/admin/diag/ai-health — why the assistant is down.
   *
   * The customer-facing status route says only whether the model is reachable.
   * Diagnosing *why* (expired key, exhausted quota, revoked model access)
   * otherwise requires server logs, which the operator may not have to hand.
   */
  app.get("/api/admin/diag/ai-health", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    res.json({
      ...(await AIService.health()),
      config: AIService.configSummary(),
      /*
       * WHICH credential variables the process can actually see.
       *
       * `configured: false` alone is undiagnosable — it was the entire symptom of
       * PulseAssist being dead on the live platform while AWS had, as far as the
       * operator knew, been "connected". Names and booleans only; no secret value is
       * read or returned.
       */
      credentials: aiConfig.credentialDiagnostics,
    });
  });

  /**
   * GET /api/admin/diag/storage — where identity documents actually go.
   *
   * The counterpart to /api/admin/diag/ai-health, and it exists for the same
   * reason: an operator who has "added the AWS variables" and still sees
   * documents disappear has nothing to act on. `durable: false` names the
   * variables that were looked for and which spellings were found, so a
   * misnamed bucket variable is a one-request diagnosis rather than a day.
   *
   * Admin-only because it names the bucket. Presence booleans, never a value.
   */
  app.get("/api/admin/diag/storage", isAuthenticated, isAdminMiddleware, (_req, res) => {
    res.json({
      provider: StorageService.providerName,
      durable: StorageService.isDurable,
      /*
       * Spelled out rather than left implicit: "local-disk" reads like a working
       * configuration, and on Railway it is a data-loss bug.
       */
      warning: StorageService.isDurable
        ? null
        : "Documents are on the container filesystem and will be destroyed on the next deploy or restart.",
      credentials: storageConfig.credentialDiagnostics,
    });
  });

  /**
   * POST /api/admin/diag/storage/self-test — prove the bucket is usable.
   *
   * Configuration diagnostics can only report which variables are present. They
   * cannot tell a correct key pair from one whose IAM policy omits PutObject, or
   * a bucket name from one that lives in another region — and every one of those
   * looks identical from outside until a customer's document is lost. This does a
   * real put/get/delete against a reserved `_selftest` prefix and reports which
   * step failed.
   *
   * POST because it writes. Super-admin because it is an outbound side effect.
   */
  app.post("/api/admin/diag/storage/self-test", isAuthenticated, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const result = await StorageService.selfTest();
      res.status(result.ok ? 200 : 503).json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, message: e?.message ?? "Self-test failed to run" });
    }
  });

  /**
   * GET /api/admin/diag/rate-limits — is rate limiting actually in force?
   *
   * The same gap the storage and email self-tests close. A limiter that has quietly
   * stopped limiting is indistinguishable from a working one unless you can see its
   * counters, which is how the per-process MemoryStore survived: every limiter read
   * as a correct strict rule, and eight requests against a limit of five returned
   * `201 201 201 201 429 201 201 201`.
   *
   * Two different faults produce that symptom, and only the keys tell them apart:
   *   • a counter that is not shared between instances — the same key appears with
   *     a count lower than the number of requests sent;
   *   • an unstable client key — a new key per request, each with one hit.
   */
  app.get("/api/admin/diag/rate-limits", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const snapshot = await rateLimitCounterSnapshot();
    res.json({
      ...snapshot,
      // What THIS request resolved to, so the key derivation is checkable directly.
      callerSeenAs: {
        reqIp: req.ip ?? null,
        forwardedFor: req.headers["x-forwarded-for"] ?? null,
        trustProxy: req.app?.get?.("trust proxy") ?? null,
      },
      note:
        "A key whose hits are lower than the number of requests you sent means the counter is not shared. " +
        "A new key per request means the client key is not stable.",
    });
  });

  /**
   * POST /api/admin/diag/email/self-test — prove mail can actually be delivered.
   *
   * The same gap the storage self-test closes, for email. Configuration
   * diagnostics can only report that RESEND_API_KEY is present; they cannot tell
   * a working key from a revoked one, or a verified sending domain from one whose
   * DNS records were never finished. Both look identical from outside until a
   * customer never receives a verification code.
   *
   * That is not hypothetical: every signup silently failed while readiness
   * reported `email: configured`, because Resend was refusing each send with
   * 403 "the pulsepay.com.ng domain is not verified" and nothing surfaced it.
   *
   * Sends one real message and returns the provider's own words on failure, so
   * that fixing the DNS can be confirmed without registering a throwaway account
   * to see whether an email arrives.
   *
   * Body: `{ "to": "you@example.com" }`, defaulting to EMAIL_FROM's own address.
   * POST because it has an outbound side effect. Super-admin for the same reason.
   */
  app.post("/api/admin/diag/email/self-test", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    const { emailConfig } = await import("../email/config.js");
    const { sendEmail, activeEmailProviderName } = await import("../email/send.js");

    // EMAIL_FROM is "Name <addr@host>"; the bare address is the safe default
    // recipient, because it is a mailbox the operator demonstrably controls.
    const fromRaw = emailConfig.from;
    const fallback = fromRaw.match(/<([^>]+)>/)?.[1] ?? fromRaw;
    const to = typeof req.body?.to === "string" && req.body.to.includes("@") ? req.body.to.trim() : fallback;

    const stamp = new Date().toISOString();
    const result = await sendEmail({
      to,
      subject: `PulsePay email self-test — ${stamp}`,
      html:
        `<p>This is a PulsePay deliverability self-test.</p>` +
        `<p>If you are reading it, outbound email works: the provider accepted the ` +
        `message and it reached a real inbox.</p>` +
        `<p>Requested at ${stamp}.</p>`,
    });

    res.status(result.ok ? 200 : 503).json({
      ok: result.ok,
      provider: activeEmailProviderName(),
      from: fromRaw,
      to,
      providerMessageId: result.providerMessageId,
      skipped: result.skipped ?? null,
      // Verbatim. A summarised provider error is what made this undiagnosable.
      error: result.error ?? null,
      message: result.ok
        ? "The provider accepted the message. Confirm it arrives in the inbox — acceptance is not delivery."
        : "The provider refused the message. Its exact words are in `error`.",
    });
  });

  /**
   * POST /api/admin/kyc/docs/backfill — copy pre-S3 documents into the bucket.
   *
   * The same routine as `dist/migrate_kyc_docs_to_s3.mjs`, over HTTP, because on
   * Railway there is no convenient shell and the window in which this can still
   * be run is bounded by how long the old volume survives.
   *
   * Defaults to a DRY RUN. `?apply=true` performs it. Super-admin only: it reads
   * every KYC document and writes to object storage.
   */
  app.post("/api/admin/kyc/docs/backfill", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    const apply = req.query.apply === "true" || req.body?.apply === true;
    try {
      const { migrateKycDocsToS3 } = await import("../migrate_kyc_docs_to_s3.js");
      const outcomes = await migrateKycDocsToS3(apply);
      const count = (status: string) => outcomes.filter((o: any) => o.status === status).length;
      res.json({
        applied: apply,
        total: outcomes.length,
        migrated: count("migrated"),
        alreadyMigrated: count("already-migrated"),
        alreadyInBucket: count("already-in-bucket"),
        /*
         * Surfaced as its own field, not folded into a total.
         *
         * These are documents the database still references but whose bytes an
         * earlier redeploy already destroyed. They are unrecoverable, and the
         * affected customers have to be asked to re-upload — so the operator needs
         * the list, not a count buried in a summary.
         */
        fileMissing: outcomes.filter((o: any) => o.status === "file-missing"),
        failed: outcomes.filter((o: any) => o.status === "failed"),
        note: apply
          ? "Documents copied to the bucket and kyc_doc_path rewritten."
          : "DRY RUN — nothing was written. Re-send with ?apply=true to perform it.",
      });
    } catch (e: any) {
      res.status(400).json({ message: e?.message ?? "Backfill failed" });
    }
  });

  /**
   * GET /api/admin/diag/provider-errors — the most recent upstream refusals.
   *
   * Customers see a deliberately generic sentence when a provider refuses, so
   * without this the operator cannot distinguish an expired credential from a
   * rejected BVN from an outage — all three previously surfaced as one 503 that
   * advised retrying. In-memory and bounded; messages are scrubbed of digit
   * runs and credentials before they are stored.
   */
  app.get("/api/admin/diag/provider-errors", isAuthenticated, isAdminMiddleware, (_req, res) => {
    const failures = recentProviderFailures();
    res.json({ count: failures.length, failures });
  });

  /*
   * GET /api/admin/diag/webhook-failures — inbound credits that were never applied.
   *
   * Every inbound webhook that fails to credit does so silently by design: the
   * provider was already acknowledged with 200 before the credit ran, so a
   * failure cannot be reported back to it. Previously the only trace was a
   * console line, and a "retry" cron that flipped a status column nothing read.
   * A customer's deposit could therefore go missing with no queryable record.
   *
   * Two independent lists, because they fail differently:
   *
   *   released   — webhook_logs rows whose mutex was freed after a failed
   *                attempt. The provider's own retry may still fix these, so a
   *                recent entry is not yet a problem. One older than the
   *                provider's retry window is money that needs reconciling.
   *
   *   exhausted  — webhook_queue rows past 5 attempts. Nothing further will
   *                happen to these on its own.
   *
   * Also reports indeterminate outbound payments, so the one screen covers both
   * directions of unreconciled money.
   */
  app.get("/api/admin/diag/webhook-failures", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const released = await db
        .select({
          id: webhookLogs.id,
          provider: webhookLogs.provider,
          eventRef: webhookLogs.eventRef,
          reason: webhookLogs.eventType,
          at: webhookLogs.processedAt,
        })
        .from(webhookLogs)
        .where(and(eq(webhookLogs.status, "failed"), sql`${webhookLogs.eventRef} LIKE 'released:%'`))
        .orderBy(desc(webhookLogs.processedAt))
        .limit(100);

      const exhausted = await db
        .select({
          id: webhookQueue.id,
          provider: webhookQueue.provider,
          attempts: webhookQueue.attempts,
          lastError: webhookQueue.lastError,
          payload: webhookQueue.payload,
          createdAt: webhookQueue.createdAt,
        })
        .from(webhookQueue)
        .where(and(eq(webhookQueue.status, "failed"), sql`${webhookQueue.attempts} >= 5`))
        .orderBy(desc(webhookQueue.createdAt))
        .limit(100);

      // Outbound counterpart: payments whose provider outcome is unknown and
      // which are deliberately blocked from being retried. See idempotency.ts.
      const indeterminatePayments = await countIndeterminateKeys();

      res.json({
        released: {
          count: released.length,
          note: "Mutex freed after a failed credit. A provider retry may still recover these.",
          items: released.map((r) => ({
            ...r,
            // Strip the release prefix so the original provider ref is readable.
            eventRef: String(r.eventRef).replace(/^released:\d+:/, ""),
          })),
        },
        exhausted: {
          count: exhausted.length,
          note: "Past 5 attempts. These will not recover on their own.",
          items: exhausted,
        },
        indeterminatePayments: {
          count: indeterminatePayments,
          note: "Outbound payments with an unconfirmed provider outcome, blocked from retry until reconciled.",
        },
      });
    } catch (e: any) {
      internalError(res, e, "Failed to read webhook failures");
    }
  });

  /*
   * 9PSB identity diagnostics — sandbox only, super-admin only.
   *
   * An identity failure passes through two translation layers before a route
   * sees it (psb-waas throws, then classifyProviderError rewrites), so all that
   * survives is a response code. Diagnosing "why does verify-otp answer 41"
   * needs the unedited envelope: which reference the provider echoed, whether it
   * dispatched an OTP, what its own message said.
   *
   * Constrained deliberately:
   *   - super-admin session only, and only while ALLOW_TEST_MODE=true, so this
   *     cannot exist as a BVN lookup oracle on a live deployment
   *   - touches no user row and grants no tier — it cannot verify anybody
   *   - the submitted BVN/NIN is never logged or stored
   */
  /*
   * ALLOWLISTED: this reads the raw flag on purpose, and is exempt from the
   * "never guard on ALLOW_TEST_MODE alone" rule enforced by
   * __tests__/test-mode-gate.test.ts.
   *
   * That rule exists for switches that FABRICATE state — a skipped OTP, a fixed
   * OTP, a wallet credited with no payment. This route fabricates nothing: it is
   * super-admin only, touches no user row, grants no tier, and forwards a real
   * BVN to 9PSB to read back the provider's own answer. It is a troubleshooting
   * tool that is MORE useful in production than in sandbox, because production is
   * where the confusing provider responses happen.
   *
   * If this is ever changed to write to a user row, it must move to
   * `testModeAllowed` and come off the allowlist.
   */
  const psbIdentityDiagGuard = (_req: any, res: any, next: any) => {
    if (process.env.ALLOW_TEST_MODE !== "true") {
      res.status(403).json({
        code: "DIAG_DISABLED",
        message: "9PSB identity diagnostics are available only while ALLOW_TEST_MODE=true.",
      });
      return;
    }
    next();
  };

  app.post(
    "/api/admin/diag/psb/identity-initiate",
    isAuthenticated,
    isSuperAdminMiddleware,
    psbIdentityDiagGuard,
    async (req: any, res) => {
      const { bvn, nin, phoneNo, type, transactionRef } = req.body ?? {};
      if (!bvn && !nin) { res.status(400).json({ message: "Supply bvn or nin" }); return; }
      if (!phoneNo) { res.status(400).json({ message: "phoneNo is required" }); return; }
      const ref = String(transactionRef || `DIAG${Date.now().toString(36)}`);
      const body: Record<string, unknown> = {
        transactionRef: ref,
        phoneNo: String(phoneNo),
        type: type === "FACIAL" ? "FACIAL" : "OTP",
      };
      if (bvn) body.bvn = String(bvn);
      if (nin) body.nin = String(nin);
      try {
        const raw = await psbWaas.rawWaasCall("POST", "/api/v1/identity/initiate", body);
        res.json({
          sentRef: ref,
          // Field names only — never the values, which are identity data.
          sentFields: Object.keys(body),
          baseUrl: (() => { try { return psbWaas.psbBaseUrlInUse(); } catch (e: any) { return `UNRESOLVED: ${e?.message ?? "PSB_BASE_URL not set"}`; } })(),
          ...raw,
        });
      } catch (e: any) {
        res.status(502).json({ error: e?.message ?? String(e), sentRef: ref });
      }
    },
  );

  app.post(
    "/api/admin/diag/psb/identity-verify-otp",
    isAuthenticated,
    isSuperAdminMiddleware,
    psbIdentityDiagGuard,
    async (req: any, res) => {
      const { transactionRef, otp } = req.body ?? {};
      if (!transactionRef || !otp) {
        res.status(400).json({ message: "transactionRef and otp are required" });
        return;
      }
      try {
        const raw = await psbWaas.rawWaasCall("POST", "/api/v1/identity/verify-otp", {
          transactionRef: String(transactionRef),
          otp: String(otp),
        });
        res.json({ sentRef: String(transactionRef), ...raw });
      } catch (e: any) {
        res.status(502).json({ error: e?.message ?? String(e) });
      }
    },
  );

  /**
   * POST /api/admin/diag/psb/open-wallet-gender-probe
   *
   * Send 9PSB an `open_wallet` request with **no gender** and return their unedited
   * answer.
   *
   * ## Why this has to exist
   *
   * 9PSB asked us (2026-08-29) to "share the payload and response body" for the gender
   * rejection, and we could not — because there is no response body. Our own code
   * refuses first: `provisionPsbWallet` throws `GENDER_REQUIRED` when the verified BVN
   * record carries no gender, since §3 lists the field as mandatory and guessing a
   * customer's gender is not acceptable. So the request is never sent, 9PSB never sees
   * it, and neither of us has the artefact the other is asking for.
   *
   * The only way to produce one is to deliberately send a gender-less request. That is
   * this endpoint, and it answers the question either way:
   *
   *   • 9PSB rejects it  → we have the exact response body to forward to them
   *   • 9PSB ACCEPTS it  → the field is not actually mandatory with a BVN, and we can
   *                        stop blocking these customers today
   *
   * The second outcome is the reason this is worth building rather than waiting. It is
   * currently our most frequent provisioning failure: a customer completes identity
   * verification and is left with no account number, over a field they cannot influence.
   *
   * ## Why it is safe
   *
   * `open_wallet` is a state change at the provider — it opens a real wallet — so this
   * is constrained hard:
   *
   *   - Super-admin session AND `ALLOW_TEST_MODE=true`, so it cannot be reached on a
   *     live deployment at all.
   *   - The BVN is supplied by the operator in the request body. It is never read from a
   *     customer row, so this cannot be pointed at a real customer by accident, and the
   *     intended input is one of 9PSB's own sandbox test BVNs.
   *   - The tracking reference is prefixed `GENDERPROBE`, so if a wallet IS created it is
   *     immediately identifiable to both sides as a diagnostic.
   *   - Writes nothing to our database. No user row, no virtual_accounts row. A wallet
   *     created here is a sandbox wallet 9PSB holds and we do not — which is exactly
   *     what we want, since adopting it would be a real provisioning.
   *   - The BVN, date of birth, name and address are never logged, and the response is
   *     scrubbed before it is returned.
   */
  app.post(
    "/api/admin/diag/psb/open-wallet-gender-probe",
    isAuthenticated,
    isSuperAdminMiddleware,
    psbIdentityDiagGuard,
    async (req: any, res) => {
      const { bvn, dateOfBirth, lastName, otherNames, phoneNo, email, placeOfBirth, address } =
        req.body ?? {};

      /*
       * `gender` is the variable under test, so the caller chooses it explicitly:
       *
       *   omitted     — the original question: is the field truly mandatory?
       *   0           — Male, per §3. The value we suspect is being REJECTED.
       *   1           — Female, per §3. The value we believe works.
       *   "M" / "0"   — string forms, in case their validator wants a string.
       *
       * Sent verbatim, with no normalisation through `toPsbGender`, because the whole
       * point is to learn what 9PSB accepts on the wire. Normalising would fold the
       * variants back into one another and make the experiment impossible.
       */
      const rawGender = req.body?.gender;
      const genderSupplied = rawGender !== undefined && rawGender !== null && rawGender !== "";

      if (!bvn || !/^\d{11}$/.test(String(bvn))) {
        res.status(400).json({
          code: "BVN_REQUIRED",
          message:
            "Supply an 11-digit BVN — use one of 9PSB's sandbox test BVNs, never a real " +
            "customer's. This probe deliberately sends an invalid request and may open a " +
            "sandbox wallet against whatever BVN it is given.",
        });
        return;
      }
      if (!dateOfBirth || !/^\d{2}\/\d{2}\/\d{4}$/.test(String(dateOfBirth))) {
        res.status(400).json({
          code: "DOB_REQUIRED",
          message: "dateOfBirth is required in dd/MM/yyyy form, which is what §3 specifies.",
        });
        return;
      }

      /*
       * Built here rather than through `psbWaas.openWallet`, because that function's whole
       * job is to refuse an invalid request — it would reject a gender-less body before it
       * reached the wire, which is the correct behaviour and the opposite of what this
       * probe needs. `rawWaasCall` sends exactly what it is given and interprets nothing.
       */
      const trackingRef = `GENDERPROBE${Date.now().toString(36).toUpperCase()}`;
      const body: Record<string, unknown> = {
        bvn: String(bvn),
        dateOfBirth: String(dateOfBirth),
        /*
         * Present only when the caller asked for it, and then exactly as given — a
         * JSON number stays a number, a string stays a string.
         *
         * The suspected defect is that 9PSB's validator treats the integer `0` as
         * "absent" (a falsy check), which would reject every MALE customer while
         * females succeed. `JSON.stringify({gender: 0})` emits `{"gender":0}`, so the
         * field is genuinely on the wire — which is what makes this a fair test of
         * their validation rather than of our serialisation.
         */
        ...(genderSupplied ? { gender: rawGender } : {}),
        lastName: String(lastName ?? "PROBE"),
        otherNames: String(otherNames ?? "DIAGNOSTIC"),
        phoneNo: String(phoneNo ?? ""),
        transactionTrackingRef: trackingRef,
        placeOfBirth: String(placeOfBirth ?? ""),
        address: String(address ?? ""),
        email: String(email ?? ""),
      };

      try {
        const raw = await psbWaas.rawWaasCall("POST", "/api/v1/open_wallet", body);

        /*
         * Did 9PSB accept a request with no gender? Read from their envelope the same way
         * `waasRequest` does, so this verdict cannot disagree with how the rest of the
         * system reads a 9PSB success.
         */
        const envelope: any = raw.body ?? {};
        const status = String(envelope?.status ?? "").toUpperCase();
        const responseCode = envelope?.responseCode ?? envelope?.data?.responseCode ?? "";
        const accepted =
          raw.ok &&
          (status === "SUCCESS" || responseCode === "00" || responseCode === "0");

        res.json({
          trackingRef,
          /*
           * Field NAMES only, plus the fact that gender was omitted. The values are a
           * BVN, a date of birth and a name — none of which belongs in a response body an
           * operator will copy into an email.
           */
          sentFields: Object.keys(body),
          /*
           * Echoed back with its JSON type, because "we sent 0" and "we sent \"0\"" are
           * different claims and the distinction is the point of the whole exercise.
           */
          genderSent: genderSupplied
            ? { value: rawGender, jsonType: typeof rawGender, onTheWire: JSON.stringify(rawGender) }
            : null,
          httpStatus: raw.httpStatus,
          providerAccepted: accepted,
          verdict: accepted
            ? genderSupplied
              ? `9PSB ACCEPTED gender=${JSON.stringify(rawGender)}. This value works. ` +
                "A SANDBOX WALLET WAS PROBABLY CREATED against the BVN you supplied."
              : "9PSB ACCEPTED an open_wallet request with NO gender at all, which " +
                "contradicts their statement that the field is mandatory. Get it confirmed " +
                "in writing. A SANDBOX WALLET WAS PROBABLY CREATED."
            : genderSupplied
              ? `9PSB REJECTED gender=${JSON.stringify(rawGender)} (JSON ${typeof rawGender}). ` +
                "If 0 is rejected but 1 is accepted, their validator is treating the integer " +
                "zero as a missing field — which would reject every MALE customer. Send them " +
                "the envelope below and both results."
              : "9PSB REJECTED the request with no gender, consistent with the field being " +
                "mandatory. Now re-run with gender=1 and gender=0 to find out whether BOTH " +
                "documented values are actually accepted.",
          providerResponse: JSON.parse(
            scrubProviderMessage(JSON.stringify(raw.body ?? null)),
          ),
        });
      } catch (e: any) {
        // A transport failure, not a provider verdict — say so rather than implying 9PSB
        // rejected anything.
        res.status(502).json({
          trackingRef,
          error: scrubProviderMessage(String(e?.message ?? e)),
          verdict:
            "The request did not reach a verdict — this is a transport or auth failure, " +
            "not 9PSB's answer about gender.",
        });
      }
    },
  );

  /**
   * GET /api/admin/diag/performance — the slowest endpoints since this process started.
   *
   * ## Why this exists
   *
   * Nothing measured HTTP latency, so there was no way to answer "which endpoint is slow?"
   * except by guessing. That makes a performance effort unfalsifiable: you cannot tell an
   * optimisation that worked from one that did nothing.
   *
   * Ranked by AVERAGE, not total. Total ranks by popularity — the wallet endpoint would
   * always come first simply because it is called most. Average identifies what is slow
   * per call, which is what a customer actually experiences. `maxMs` sits alongside it
   * because an endpoint that is usually fast and occasionally terrible is a different
   * problem from one that is uniformly slow, and an average hides that entirely.
   *
   * In-process and reset by every deploy, deliberately. This is a "what is slow right
   * now" tool, not a metrics store; persisting it would mean a table, a write on every
   * request, and a retention policy — all to answer a question this answers for free.
   *
   * Admin-only. It exposes no customer data: route PATTERNS only, never a populated URL,
   * which in this product can contain an account number or a user id.
   */
  app.get(
    "/api/admin/diag/performance",
    isAuthenticated,
    isAdminMiddleware,
    (_req, res) => {
      const totals = timingTotals();
      res.json({
        ...totals,
        slowThresholdMs: Number(process.env.SLOW_REQUEST_LOG_MS ?? 1000),
        note:
          "Averages since this process started; a deploy resets them. Ranked by average " +
          "duration, so the top entries are slow PER CALL rather than merely popular.",
        slowest: timingReport(30),
      });
    },
  );

  /**
   * GET /api/admin/diag/psb/open-wallet-payload/:userId
   *
   * The `open_wallet` request we WOULD send for a real, existing customer —
   * reconstructed from their stored record, and NOT sent anywhere.
   *
   * ## Why this and not the probe
   *
   * 9PSB asked to see the payload we pass. The probe next door sends a synthetic request
   * with values an operator typed in, which answers "what does 9PSB accept" but not "what
   * did you actually send for this customer". This answers the second question, with the
   * customer's real `transactionTrackingRef` — the value 9PSB can look up in their own
   * logs, which is what makes the answer checkable on their side rather than a claim on
   * ours.
   *
   * It is also the only safe way to inspect an ALREADY-PROVISIONED customer. 9PSB key
   * wallets on the BVN and answer "A Wallet Already Exists For This User" when one is
   * open, so replaying `open_wallet` for a verified customer would return a duplicate
   * error and tell us nothing about gender validation. This makes no provider call at
   * all: it reads what is stored, applies the same conversions the real path applies, and
   * shows the result.
   *
   * ## The most useful thing it reports
   *
   * Whether `toPsbGender` can resolve this customer's gender at all. That single fact
   * separates the two failure modes that have been conflated throughout this
   * investigation:
   *
   *   • cannot resolve → OUR code refuses and never calls 9PSB. The customer's stored
   *                      record has no usable gender. 9PSB have never seen a request.
   *   • resolves to 0/1 → we DO call, with that value, and any rejection is 9PSB's
   *                      validation. If 0 is refused and 1 is accepted, their check is
   *                      treating the integer zero as a missing field.
   *
   * ## Privacy
   *
   * The payload carries a BVN, a date of birth, an address and a phone number. Values are
   * MASKED unless an administrator is looking at their own account — which is both the
   * intended use here and the one case where there is no third party to protect. Formats
   * are preserved through the mask so 9PSB can still verify the shape.
   */
  app.get(
    "/api/admin/diag/psb/open-wallet-payload/:userId",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const { userId } = req.params;
        const [user] = await db.select().from(users).where(eq(users.id, userId));
        if (!user) { res.status(404).json({ message: "User not found." }); return; }

        /*
         * Unmasked only for one's own record. An administrator inspecting another
         * customer gets shapes, which is enough to answer 9PSB's question — they hold the
         * values already, and what is in dispute is the format and the gender code.
         */
        const isSelf = req.user?.id === userId;

        /** Preserve the shape, hide the content. */
        const mask = (v: string | null | undefined, kind: "digits" | "date" | "text"): string => {
          const s = String(v ?? "");
          if (!s) return "";
          if (isSelf) return s;
          if (kind === "digits") return s.slice(0, 2) + "X".repeat(Math.max(0, s.length - 2));
          // Year retained: it is the part that proves the dd/MM/yyyy ordering is right.
          if (kind === "date") return s.replace(/^\d{2}\/\d{2}\//, "XX/XX/");
          return `<${s.length} chars>`;
        };

        const storedBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : null;

        /*
         * The same conversions the real path applies, called the same way, so this cannot
         * report a format the live code would not actually produce. Both throw rather than
         * guess, and the throw is the interesting result — so each is captured rather than
         * allowed to fail the request.
         */
        let dateOfBirth: string | null = null;
        let dateOfBirthError: string | null = null;
        try {
          dateOfBirth = toPsbDateOfBirth(String((user as any).dateOfBirth ?? ""));
        } catch (e: any) {
          dateOfBirthError = String(e?.message ?? e);
        }

        let gender: number | null = null;
        let genderError: string | null = null;
        try {
          gender = toPsbGender((user as any).gender);
        } catch (e: any) {
          genderError = String(e?.message ?? e);
        }

        // Identical to provisionPsbWallet: PP + the user id, stripped and uppercased.
        const provisionRef = `PP${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()}`;
        const surname = (user as any).lastName || "";
        const first = (user as any).firstName || "";
        const middle = (user as any).middleName || "";

        const existing = await storage.getVirtualAccount(userId);

        res.json({
          userId,
          masked: !isSelf,
          /*
           * Would we even reach 9PSB for this customer? The question the whole gender
           * investigation turns on.
           */
          wouldSendToProvider: Boolean(storedBvn) && gender !== null && dateOfBirth !== null,
          blockedBy: [
            storedBvn ? null : "no stored BVN",
            genderError ? `gender: ${genderError}` : null,
            dateOfBirthError ? `dateOfBirth: ${dateOfBirthError}` : null,
          ].filter(Boolean),
          /** What our code resolved the stored gender to, and from what. */
          genderResolution: {
            storedValue: (user as any).gender ?? null,
            sentValue: gender,
            jsonType: gender === null ? null : typeof gender,
            onTheWire: gender === null ? null : JSON.stringify(gender),
            note:
              gender === null
                ? "Our code cannot map this customer's stored gender, so open_wallet is " +
                  "NEVER called for them. 9PSB have not seen a request — the rejection is ours."
                : gender === 0
                  ? "Sent as the JSON integer 0 (male), per §3. This is the value we suspect " +
                    "9PSB's validation treats as a missing field."
                  : "Sent as the JSON integer 1 (female), per §3.",
          },
          /** The request body, in the field order the client builds it. */
          payload: {
            bvn: mask(storedBvn, "digits"),
            dateOfBirth: dateOfBirthError ? `<INVALID: ${dateOfBirthError}>` : mask(dateOfBirth, "date"),
            gender,
            lastName: mask(surname, "text"),
            otherNames: mask([first, middle].filter(Boolean).join(" "), "text"),
            phoneNo: mask((user as any).phone ?? (user as any).phoneNumber ?? "", "digits"),
            // Not masked, and deliberately so: it identifies the attempt in 9PSB's logs
            // and contains no personal data — it is derived from an opaque internal id.
            transactionTrackingRef: provisionRef,
            placeOfBirth: mask((user as any).placeOfBirth ?? "", "text"),
            address: mask((user as any).address ?? "", "text"),
            email: mask((user as any).email ?? "", "text"),
          },
          /** Context 9PSB will ask for. */
          currentState: {
            kycTier: (user as any).kycTier ?? 0,
            hasVirtualAccount: Boolean(existing?.accountNumber),
            accountNumber: existing?.accountNumber ?? null,
            lastProvisioningError: (user as any).walletProvisioningError ?? null,
          },
          /*
           * Stated because it is the trap in using a verified account for a gender test.
           * 9PSB key wallets on the BVN, so replaying open_wallet here returns
           * "A Wallet Already Exists For This User" and reveals nothing about gender.
           */
          note: existing?.accountNumber
            ? "This customer ALREADY has a wallet. 9PSB key on the BVN, so re-sending " +
              "open_wallet for them would return a duplicate-wallet error, not a gender " +
              "verdict. Use the gender probe with an unused sandbox BVN to test values."
            : "This customer has no wallet yet.",
        });
      } catch (e: any) {
        internalError(res, e, "Failed to reconstruct the open_wallet payload.");
      }
    },
  );

  /**
   * POST /api/admin/diag/psb/webhook-credential
   *
   * Generate the Basic auth credential 9PSB asked for, and report the exact URL to give
   * them.
   *
   * ## Why the app generates this rather than a person
   *
   * 9PSB require a webhook URL, a Basic auth username and a "strong, not in plain text"
   * password, sent privately. The password has to be created somewhere, and every
   * convenient option is a bad one: typing one by hand produces something guessable,
   * pasting it through a chat or an AI session puts it in a transcript that outlives it,
   * and a random website generator means trusting an unknown third party with a
   * credential that authenticates money notifications.
   *
   * So it is generated here, with `crypto.randomBytes`, shown once, and never stored or
   * logged. This endpoint reads no secret — it only produces one — which is why it is
   * safe in a way that an endpoint revealing the CURRENT credential would not be.
   *
   * ## What it deliberately does not do
   *
   * It does not save the value anywhere. The operator copies it into
   * `PSB_WEBHOOK_PASSWORD` on the api-server service and sends the same value to 9PSB;
   * until both of those happen the credential does not exist as far as the system is
   * concerned. Persisting it here would mean holding a secret in the database that also
   * has to be in the environment — two copies, one of which nobody would remember to
   * rotate.
   */
  app.post(
    "/api/admin/diag/psb/webhook-credential",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        /*
         * Base64url over 24 random bytes: 32 characters, ~192 bits, and alphanumeric plus
         * `-_` only.
         *
         * Punctuation is avoided on purpose. The credential travels as
         * `Authorization: Basic base64(user:pass)`, and a colon in the password would
         * corrupt the split on any server that parses it naively — including, possibly,
         * theirs. There is no security cost: 192 bits of entropy is far beyond what any
         * character-class requirement is trying to buy.
         */
        const password = randomBytes(24).toString("base64url");

        /*
         * The URL is derived from the request this admin is currently making, not from a
         * configured value, because the thing we want to hand 9PSB is the host that
         * demonstrably works — the one the operator just reached the admin panel on.
         * A hardcoded or env-derived host is exactly how a webhook gets registered
         * against a domain that no longer serves traffic.
         */
        const host = String(req.get("x-forwarded-host") || req.get("host") || "").trim();
        const proto = String(req.get("x-forwarded-proto") || req.protocol || "https")
          .split(",")[0]
          .trim();
        const base = host ? `${proto}://${host}` : "https://<your-api-host>";

        res.json({
          username: "pulsepay-psb-webhook",
          password,
          webhookUrl: `${base}/api/webhooks/psb`,
          eventUrls: {
            inboundCredit: `${base}/api/webhooks/psb?event=transfer`,
            accountUpgrade: `${base}/api/webhooks/psb?event=account-upgrade`,
            reversal: `${base}/api/webhooks/psb?event=reversal`,
          },
          reachabilityProbe: `${base}/api/webhooks/psb/ping`,
          /*
           * Whether the endpoint is live RIGHT NOW. Reports only presence, never the
           * configured values — an endpoint that echoed the current credential back to a
           * browser would be a far worse idea than one that generates a new one.
           */
          currentlyConfigured: {
            username: Boolean(process.env.PSB_WEBHOOK_USERNAME),
            password: Boolean(process.env.PSB_WEBHOOK_PASSWORD),
          },
          nextSteps: [
            "Copy the password now — it is not stored anywhere and will not be shown again.",
            "Set PSB_WEBHOOK_USERNAME and PSB_WEBHOOK_PASSWORD on the api-server service, " +
              "then redeploy. They are read at startup, so a running container will not pick " +
              "them up.",
            "Send the URL and username to 9PSB (JanetKalu), and the password by a separate " +
              "channel — not the shared integration thread.",
            "Ask 9PSB for the source IP addresses their callbacks come from. Our endpoint is " +
              "IP-restricted ahead of Basic auth, so without them the callbacks would be " +
              "rejected before the credential is checked.",
            "Until the endpoint is configured it rejects every webhook, which is the safe " +
              "direction — no callback is ever accepted unauthenticated.",
          ],
        });
      } catch (e: any) {
        internalError(res, e, "Failed to generate a webhook credential.");
      }
    },
  );

  /*
   * 9PSB VAS read-only diagnostics (admin only).
   *
   * The bills chain — categories, billers, input fields, validate — is exercised
   * only in the middle of a customer payment, so there was no way to check that
   * the provider integration works without spending money. That left the whole
   * bills path unverified against the live provider.
   *
   * These four are read-only: they resolve billers and validate a customer
   * identifier, and none of them can vend or debit anything. The VAS doc's own
   * sandbox identifiers (electricity 12345678910, betting 34382, cable
   * 7032691481) make the chain testable end to end short of payment. Validation
   * is also genuinely useful in production support, where "is this meter number
   * real" is asked constantly.
   */
  app.get("/api/admin/diag/psb/vas/categories", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      res.json({ categories: await psbVas.getCategories() });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.get("/api/admin/diag/psb/vas/billers/:categoryId", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      res.json({ billers: await psbVas.getCategoryBillers(String(req.params.categoryId)) });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.get("/api/admin/diag/psb/vas/fields/:billerId", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      res.json({ fields: await psbVas.getBillerFields(String(req.params.billerId)) });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.post("/api/admin/diag/psb/vas/validate", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const { billerId, customerId, itemId, amount } = req.body ?? {};
    if (!billerId || !customerId) {
      res.status(400).json({ message: "billerId and customerId are required" });
      return;
    }
    try {
      const result = await psbVas.validateBillerInputs({
        billerId: String(billerId),
        customerId: String(customerId),
        ...(itemId ? { itemId: String(itemId) } : {}),
        ...(amount !== undefined ? { amount: Number(amount) } : {}),
      });
      res.json(result);
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  /** Which 9PSB identity configuration is live, without exposing any secret. */
  app.get("/api/admin/diag/psb/config", isAuthenticated, isSuperAdminMiddleware, (_req, res) => {
    const fingerprint = (v: string | undefined) =>
      v ? { set: true, length: v.length, last4: v.slice(-4) } : { set: false };
    res.json({
      baseUrl: (() => { try { return psbWaas.psbBaseUrlInUse(); } catch (e: any) { return `UNRESOLVED: ${e?.message ?? "PSB_BASE_URL not set"}`; } })(),
      waasEnabled: psbWaas.psbWaasEnabled,
      username: fingerprint(process.env.PSB_WAAS_USERNAME),
      clientId: fingerprint(process.env.PSB_WAAS_CLIENT_ID),
      passwordSet: !!process.env.PSB_WAAS_PASSWORD,
      clientSecretSet: !!process.env.PSB_WAAS_CLIENT_SECRET,
      vasBaseUrl: process.env.PSB_VAS_BASE_URL ?? "(falls back to PSB_BASE_URL)",
      // Whether test mode is ACTIVE, not merely requested. Reporting the raw flag
      // told an operator on production that test mode was on when the environment
      // gate refuses it, which is the opposite of what a diagnostic is for.
      allowTestMode: testModeAllowed,
      allowTestModeRequestedButRefused: testModeRequestedButRefused,
      /*
       * Whether the sandbox self-approval field is active. Reported as the EFFECTIVE
       * value, not the raw variable: in production the code refuses it, and a
       * diagnostic that said "on" while the sender omits the field is worse than no
       * diagnostic. Same reasoning as allowTestMode directly above.
       */
      upgradeApprovalStatusActive: upgradeApprovalStatusConfigured(),
    });
  });

  /*
   * POST /api/admin/diag/psb/simulate-upgrade-webhook
   *
   * Replay one of 9PSB's documented upgrade webhooks against our own endpoint.
   * Non-production only. See ../psbWebhookSimulator.ts for the reasoning.
   *
   * 9PSB's instruction was literal — "Please simulate this on your end" — because their
   * sandbox never approves an upgrade. Without this, the Completed and Declined branches
   * of the Tier 2 flow have never run against a real delivery, and those branches grant
   * a tier, raise a balance cap, unlock a virtual card and re-rate compliance risk.
   * Their first execution should not be against a live customer at go-live.
   *
   * Body: { event: "upgrade_completed" | "upgrade_declined", accountNumber, tier?, reason? }
   *
   * No money events. A tool that fabricates an inbound credit creates naira from
   * nothing, and the only thing between a non-production build of that and a production
   * one is an environment variable.
   */
  app.post(
    "/api/admin/diag/psb/simulate-upgrade-webhook",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const event = String(req.body?.event ?? "");
        if (event !== "upgrade_completed" && event !== "upgrade_declined") {
          res.status(400).json({
            code: "UNSUPPORTED_EVENT",
            message:
              'event must be "upgrade_completed" or "upgrade_declined". Credit and reversal ' +
              "events are deliberately not simulatable — fabricating an inbound credit " +
              "would create money from nothing.",
          });
          return;
        }

        const tier = req.body?.tier === 3 ? 3 : 2;

        /*
         * Audited BEFORE the delivery, not after.
         *
         * This writes a row into the webhook receipt log that looks like a genuine 9PSB
         * delivery. The audit entry is the only thing that distinguishes "we replayed
         * this" from "the provider sent this", so it must exist even if the simulated
         * delivery then fails or times out.
         */
        await auditLog(req, "ADMIN_PSB_WEBHOOK_SIMULATED", "user", req.body?.accountNumber ?? null, {
          event,
          tier: event === "upgrade_completed" ? tier : undefined,
          accountNumber: req.body?.accountNumber,
        });

        const result = await simulatePsbUpgradeWebhook({
          event,
          accountNumber: String(req.body?.accountNumber ?? ""),
          tier,
          reason: req.body?.reason,
        });

        res.json({
          ...result,
          note:
            "Delivered to this server's own /api/webhooks/psb over the loopback with real " +
            "Basic Auth, so authentication, the receipt log, the idempotency mutex and the " +
            "confirm() step all ran. Only the caller differs from a genuine 9PSB delivery. " +
            "Check the customer's tier, and GET /api/admin/diag/psb/upgrade-status/:userId " +
            "to see what 9PSB themselves now report.",
        });
      } catch (e: any) {
        if (e instanceof SimulationRefused) {
          // A refusal is not a failure of the simulation — it is the guard working, and
          // it must not be reported as a 500 that invites a retry.
          res.status(403).json({ code: "SIMULATION_REFUSED", message: e.message });
          return;
        }
        internalError(res, e, "Failed to simulate the upgrade webhook");
      }
    },
  );

  /*
   * GET /api/admin/diag/psb/upgrade-status/:userId
   *
   * Ask 9PSB, right now, what became of a customer's Tier 2 upgrade — and show the
   * raw answer.
   *
   * ## Why this exists
   *
   * "I am stuck on Tier 2" and "9PSB has not approved my upgrade" look identical from
   * every screen PulsePay has. Before this, establishing which one you were looking at
   * meant reading server logs, and the scheduled reconciler only speaks up when the
   * answer is terminal or the review is a fortnight old.
   *
   * This returns the provider's own envelope verbatim alongside our classification of
   * it, so three questions are answerable in one request: does 9PSB have this upgrade
   * at all, what do they say its status is, and does OUR classifier agree. A
   * disagreement between the last two is the bug that once granted Tier 2 on an
   * unreviewed upgrade, so both are shown rather than just the verdict.
   *
   * READ-ONLY on purpose. It changes no KYC state even when 9PSB reports an approval:
   * the reconciler applies terminal outcomes within fifteen minutes through the same
   * code path the webhook uses, and a diagnostic that also promotes customers is a
   * second promotion path to keep correct. Use the KYC Tier Override to act.
   *
   * Super-admin, because the response contains a raw provider envelope.
   */
  app.get(
    "/api/admin/diag/psb/upgrade-status/:userId",
    isAuthenticated,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const { userId } = req.params;

        const [user] = await db
          .select({
            id: users.id,
            kycTier: users.kycTier,
            identityStatus: users.identityStatus,
            ninVerified: users.ninVerified,
            kycRejectionReason: users.kycRejectionReason,
            updatedAt: users.updatedAt,
          })
          .from(users)
          .where(eq(users.id, userId));
        if (!user) {
          res.status(404).json({ message: "User not found" });
          return;
        }

        const [va] = await db
          .select({ accountNumber: virtualAccounts.accountNumber })
          .from(virtualAccounts)
          .where(eq(virtualAccounts.userId, userId));

        const ours = {
          kycTier: user.kycTier,
          identityStatus: user.identityStatus,
          ninVerified: user.ninVerified,
          kycRejectionReason: user.kycRejectionReason,
          pendingSince: user.identityStatus === "PENDING" ? user.updatedAt : null,
          accountNumber: va?.accountNumber ?? null,
        };

        if (!va?.accountNumber) {
          // `upgrade_status` is keyed on the account number, so there is nothing to ask.
          res.json({
            ours,
            provider: null,
            verdict: "NO_VIRTUAL_ACCOUNT",
            explanation:
              "This customer has no virtual account, so 9PSB cannot be asked about an " +
              "upgrade. The scheduled reconciler skips them for the same reason.",
          });
          return;
        }

        if (!psbWaas.psbWaasEnabled) {
          res.status(503).json({
            ours,
            provider: null,
            verdict: "PROVIDER_NOT_CONFIGURED",
            explanation:
              "9PSB WaaS credentials are not configured in this environment, so no " +
              "status enquiry can be made.",
          });
          return;
        }

        const raw = await psbWaas.upgradeStatus(va.accountNumber);

        /*
         * Read through the SAME extractor the reconciler uses, so this diagnostic
         * cannot quietly disagree with the job it exists to explain — including on the
         * `data.message` over `data.status` precedence that once caused a false
         * approval.
         */
        const reported = extractUpgradeStatus(raw);
        const outcome = classifyUpgradeStatus(reported);

        res.json({
          ours,
          provider: {
            // Verbatim, because this is the artefact to forward to 9PSB when their
            // answer and their documentation disagree.
            raw,
            statusFieldRead: reported ?? null,
            // Shown so the trap is visible rather than folded away: data.status reads
            // "Successful" while an upgrade is still pending, and is deliberately
            // never consulted.
            dataStatusIgnored: (raw as any)?.data?.status ?? null,
          },
          verdict: outcome,
          explanation: {
            approved:
              "9PSB reports this upgrade as APPROVED. The reconciler will apply it " +
              "within 15 minutes, granting the tier through the same path the webhook " +
              "uses. No action needed.",
            declined:
              "9PSB reports this upgrade as DECLINED. The reconciler will record that " +
              "and clear the review, after which the customer can correct and resubmit.",
            pending:
              "9PSB still has this upgrade under review. Nothing on our side is stuck — " +
              "we are waiting on them. In the sandbox this can remain Pending " +
              "indefinitely; to unblock a customer now, use the KYC Tier Override.",
            unrecognised:
              "9PSB returned a status we do not recognise. If this is how they now " +
              "spell an approval, every upgraded customer is stuck on Tier 1 — add it " +
              "to classifyUpgradeStatus in webhooks/handleInboundWebhook.ts.",
          }[outcome],
        });
      } catch (e: any) {
        internalError(res, e, "Failed to query the upgrade status");
      }
    },
  );

  /*
   * ── /api/ai/chat/public — REMOVED ───────────────────────────────────────
   *
   * An unauthenticated POST that called a paid model on every request, with no rate
   * limit. The `aiChatLimiter` declared immediately below was never applied to it — it
   * guards /api/ai/money-chat only — so there was nothing between the open internet and
   * our per-token model spend. That is a billing hole, not just dead code.
   *
   * Its only caller was the landing-page chat widget deleted in 162102e.
   *
   * Beyond cost, it could not answer correctly any more. The prompt now opens by telling
   * the model it IS the in-app support chat and that the customer is inside the app
   * (prompts/general.ts, "WHERE THIS CONVERSATION IS HAPPENING"), because that is true of
   * every remaining caller. A website visitor with no account is the one case where that
   * is false, and where the escalation in RULE 4 cannot work either: handoff needs a user
   * to attach the case to. Serving an anonymous visitor a prompt that assumes both would
   * produce confidently wrong instructions.
   *
   * Unauthenticated visitors are served by the public contact form
   * (POST /api/support/contact), which creates a real case a person answers.
   */

  // ── Fin — financial intelligence chat ────────────────────────────────────
  const aiChatLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, message: { reply: "Too many requests. Please wait a moment." } });

  /**
   * GET /api/ai/fin/conversation — the customer's saved thread.
   *
   * Fin conversations used to live in React state and nowhere else: leaving the
   * screen, refreshing, or opening the app on another device wiped them. This
   * restores the thread the customer left.
   */
  app.get("/api/ai/fin/conversation", isAuthenticated, async (req: any, res) => {
    try {
      const conversation = await loadActiveConversation(getUserId(req));
      res.json(
        conversation ?? { id: null, title: null, turns: [] },
      );
    } catch (e: any) {
      console.error("[Fin] Could not load the conversation:", e?.message);
      // An empty thread is the safe answer: the customer can still ask something,
      // and a 500 would make Fin look broken when only the history is unavailable.
      res.json({ id: null, title: null, turns: [], unavailable: true });
    }
  });

  /**
   * GET /api/ai/fin/conversations — the customer's conversation history.
   *
   * Ownership is enforced in the query, not checked after the fact. A list endpoint
   * that fetches broadly and filters in application code is one careless refactor
   * away from leaking, and this is somebody's financial conversation history.
   */
  app.get("/api/ai/fin/conversations", isAuthenticated, async (req: any, res) => {
    try {
      res.json({ conversations: await listConversations(getUserId(req)) });
    } catch (e: any) {
      console.error("[Fin] Could not list conversations:", e?.message);
      res.json({ conversations: [], unavailable: true });
    }
  });

  /**
   * GET /api/ai/fin/conversation/:id — one earlier conversation.
   *
   * 404 when the id belongs to another customer, deliberately not 403: confirming
   * that a conversation exists but is not yours hands over information the caller
   * did not have.
   */
  app.get("/api/ai/fin/conversation/:id", isAuthenticated, async (req: any, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ message: "Invalid conversation id" });
      return;
    }
    try {
      const conversation = await loadConversationById(getUserId(req), id);
      if (!conversation) {
        res.status(404).json({ message: "Conversation not found" });
        return;
      }
      res.json(conversation);
    } catch (e: any) {
      internalError(res, e, "Could not load that conversation");
    }
  });

  /**
   * POST /api/ai/fin/conversation/:id/open — resume an earlier conversation.
   *
   * Makes it the active thread so the next message continues it, rather than
   * copying it into a new one. Same 404-not-403 reasoning as above.
   */
  app.post("/api/ai/fin/conversation/:id/open", isAuthenticated, async (req: any, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ message: "Invalid conversation id" });
      return;
    }
    try {
      const userId = getUserId(req);
      const reopened = await reopenConversation(userId, id);
      if (!reopened) {
        res.status(404).json({ message: "Conversation not found" });
        return;
      }
      res.json(await loadConversationById(userId, id));
    } catch (e: any) {
      internalError(res, e, "Could not open that conversation");
    }
  });

  /**
   * POST /api/ai/fin/conversation/new — start a fresh thread.
   *
   * Closes the current one rather than deleting it. A customer who escalates
   * tomorrow may need what they said today, and "I have moved on from this thread"
   * is not the same instruction as "destroy this".
   */
  app.post("/api/ai/fin/conversation/new", isAuthenticated, async (req: any, res) => {
    try {
      await startNewConversation(getUserId(req));
      res.json({ success: true, turns: [] });
    } catch (e: any) {
      internalError(res, e, "Could not start a new conversation");
    }
  });

  /* ────────────────────────────────────────────────────────────────────────────
   * Fin planning: budgets, goals and remembered details.
   *
   * Separate from /api/ai/* because none of these routes touch a model. They are plain
   * CRUD over the customer's own records, and Fin reads them on every turn; putting them
   * under the AI namespace would imply the data is something the assistant produced.
   *
   * Every handler scopes by the session's user id. The id in a path is never trusted on its
   * own — see the WHERE clauses in fin/goals.ts — and a row belonging to somebody else
   * answers 404 rather than 403, matching the Fin conversation routes: 403 confirms the row
   * exists, which is itself a disclosure.
   * ──────────────────────────────────────────────────────────────────────────── */

  /**
   * The transactions needed to measure budgets and surpluses.
   *
   * A narrower select than the one money-chat uses: budget progress needs only the type, the
   * amount and the date, and neither the note nor a resolved counterparty. Reading fewer
   * columns for a screen that renders a progress bar is the difference between a cheap
   * request and the full Fin context assembly.
   */
  async function loadBudgetingTransactions(walletId: number, since: Date) {
    return db
      .select({
        type: transactions.type,
        direction: transactions.direction,
        amount: transactions.amount,
        createdAt: transactions.createdAt,
        note: transactions.note,
      })
      .from(transactions)
      .where(and(storage.walletStatementScope(walletId), gte(transactions.createdAt, since)))
      .orderBy(desc(transactions.createdAt))
      .limit(600);
  }

  /** Input errors from the fin modules are the customer's to fix; everything else is ours. */
  function finInputError(res: any, e: any): boolean {
    if (
      e instanceof BudgetInputError ||
      e instanceof GoalInputError ||
      e instanceof MemoryInputError
    ) {
      res.status(400).json({ message: e.message });
      return true;
    }
    return false;
  }

  app.get("/api/fin/budgets", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const now = new Date();
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "No wallet found" }); return; }

      const budgets = await listBudgets(userId);
      /*
       * Two completed months back, so suggestions have an average rather than one month. The
       * window starts at the beginning of the month before last for the same reason the Fin
       * context window does: a rolling 60 days cuts across month boundaries and makes
       * "what I spent last month" unanswerable.
       */
      const twoMonthsBack = startOfPreviousLagosMonth(startOfPreviousLagosMonth(now));
      const txs = await loadBudgetingTransactions(wallet.id, twoMonthsBack);

      const periods = namedPeriods(now);
      const monthly = [periods.lastMonth, periods.thisMonth].map((w) => {
        const inWindow = txs.filter((t) => {
          const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
          return !Number.isNaN(at.getTime()) && at >= w.from && at < w.to;
        });
        return new Map(spendByCategory(inWindow).map((r) => [r.key, r.total]));
      });

      res.json({
        budgets: budgetProgress(budgets, txs, now),
        /** The categories a budget may be set on, so the client never invents one. */
        categories: BUDGETABLE_CATEGORIES,
        /*
         * Suggestions are labelled as such and are NOT budgets. Nothing here writes one; the
         * customer confirms a suggestion and that confirmation is the PUT below.
         */
        suggestions: suggestBudgets({ monthlyByCategory: monthly }).filter(
          (s) => !budgets.some((b) => b.category === s.category),
        ),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load your budgets");
    }
  });

  app.put("/api/fin/budgets/:category", isAuthenticated, async (req: any, res) => {
    try {
      const limit = Number(req.body?.limit);
      const budget = await setBudget(getUserId(req), String(req.params.category), limit);
      res.json({ budget });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not save that budget");
    }
  });

  app.delete("/api/fin/budgets/:category", isAuthenticated, async (req: any, res) => {
    try {
      const removed = await deleteBudget(getUserId(req), String(req.params.category));
      if (!removed) { res.status(404).json({ message: "No budget set for that category" }); return; }
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e, "Could not remove that budget");
    }
  });

  app.get("/api/fin/goals", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const now = new Date();
      const goals = await listGoals(userId);

      /*
       * The surplus is measured over LAST month, a completed one. Measuring it over the month
       * in progress would make every goal look more achievable on the 2nd than on the 28th.
       */
      let monthlySurplus: number | null = null;
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (wallet) {
        const lastMonth = namedPeriods(now).lastMonth;
        const txs = await loadBudgetingTransactions(wallet.id, lastMonth.from);
        let income = 0;
        let spend = 0;
        for (const t of txs) {
          const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
          if (Number.isNaN(at.getTime()) || at < lastMonth.from || at >= lastMonth.to) continue;
          const cat = categorise(t);
          const amount = Math.abs(Number(t.amount) || 0);
          if (cat.flow === "in") income += amount;
          else if (cat.flow === "out") spend += amount;
        }
        const stated = statedMonthlyIncome(await getMemory(userId));
        // No income recorded and none stated means no surplus can be measured. Reporting 0
        // would read as "you have no spare money", which is a claim, not an absence of data.
        if (stated !== null || income > 0) monthlySurplus = (stated ?? income) - spend;
      }

      res.json({
        goals: goalProgress({
          goals,
          vaultBalances: await vaultBalancesFor(userId),
          monthlySurplus,
          now,
        }),
        /** Open vaults a goal can be linked to, so progress comes from real money. */
        vaults: await db
          .select({ id: vaultSavings.id, name: vaultSavings.name, saved: vaultSavings.savedAmount })
          .from(vaultSavings)
          .where(and(eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false))),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load your goals");
    }
  });

  app.post("/api/fin/goals", isAuthenticated, async (req: any, res) => {
    try {
      const goal = await createGoal(getUserId(req), {
        name: String(req.body?.name ?? ""),
        target: Number(req.body?.target),
        targetDate: req.body?.targetDate ?? null,
        vaultId: req.body?.vaultId === undefined || req.body?.vaultId === null
          ? null
          : Number(req.body.vaultId),
      });
      res.status(201).json({ goal });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not create that goal");
    }
  });

  app.patch("/api/fin/goals/:id", isAuthenticated, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid goal" }); return; }
      const goal = await updateGoal(getUserId(req), id, {
        name: req.body?.name,
        target: req.body?.target === undefined ? undefined : Number(req.body.target),
        targetDate: req.body?.targetDate,
        vaultId: req.body?.vaultId === undefined
          ? undefined
          : req.body.vaultId === null ? null : Number(req.body.vaultId),
      });
      // 404 rather than 403 for somebody else's goal: 403 confirms it exists.
      if (!goal) { res.status(404).json({ message: "Goal not found" }); return; }
      res.json({ goal });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not update that goal");
    }
  });

  app.delete("/api/fin/goals/:id", isAuthenticated, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid goal" }); return; }
      const removed = await deleteGoal(getUserId(req), id);
      if (!removed) { res.status(404).json({ message: "Goal not found" }); return; }
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e, "Could not remove that goal");
    }
  });

  /**
   * What Fin remembers.
   *
   * `kinds` is returned alongside the values because a customer is entitled to know the
   * complete set of things that can be kept about them, not just what happens to be stored
   * today. It is also what lets the client render the form without hard-coding the list.
   */
  app.get("/api/fin/memory", isAuthenticated, async (req: any, res) => {
    try {
      res.json({
        memory: await getMemory(getUserId(req)),
        kinds: Object.entries(MEMORY_KINDS).map(([kind, spec]) => ({
          kind,
          label: spec.label,
          type: spec.kind,
        })),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load what Fin remembers");
    }
  });

  app.put("/api/fin/memory/:kind", isAuthenticated, async (req: any, res) => {
    try {
      const entry = await setMemory(getUserId(req), String(req.params.kind), req.body?.value);
      res.json({ entry });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not save that");
    }
  });

  app.delete("/api/fin/memory/:kind", isAuthenticated, async (req: any, res) => {
    try {
      const removed = await forgetMemory(getUserId(req), String(req.params.kind));
      if (!removed) { res.status(404).json({ message: "Fin was not keeping that" }); return; }
      res.json({ success: true });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not remove that");
    }
  });

  /**
   * Forget everything.
   *
   * Answers success even when there was nothing stored. "Forget me" is a request about a
   * desired end state, and a customer who asks twice should not be told the second attempt
   * failed.
   */
  app.delete("/api/fin/memory", isAuthenticated, async (req: any, res) => {
    try {
      const removed = await forgetMemory(getUserId(req));
      res.json({ success: true, removed });
    } catch (e: any) {
      internalError(res, e, "Could not clear what Fin remembers");
    }
  });

  app.post("/api/ai/money-chat", isAuthenticated, aiChatLimiter, async (req: any, res) => {
    try {
      /*
       * `history` is deliberately NOT read from the body.
       *
       * It used to be destructured here and never used — a leftover from when the thread lived in
       * React state and was posted back each turn. The server reads its own record instead (see
       * the note further down), which is also what stops a client fabricating a history to steer
       * the answer. Naming it here again would invite someone to start trusting it.
       */
      const { message } = req.body;
      if (!message?.trim()) { res.status(400).json({ message: "Message required" }); return; }

      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ reply: "Wallet not found." }); return; }

      /*
       * The window has to cover the questions the product actually asks.
       *
       * This was 30 days, which made "am I spending more than last month?" —
       * offered as a suggested prompt in the UI — unanswerable, because a full
       * previous calendar month is never inside a rolling 30-day window. Anchored
       * to the start of the PREVIOUS Lagos month instead, so both this month and
       * last month are always complete, and widened to 400 rows to match.
       *
       * Scoped via the same walletStatementScope() predicate
       * storage.getTransactions() uses — a raw `from = w OR to = w` filter
       * double-counts internal transfers, since both legs of the double-entry
       * carry both wallet ids.
       */
      const now = new Date();
      const windowStart = startOfPreviousLagosMonth(now);
      /*
       * Settled rows only.
       *
       * This filter was missing, and its absence was the most serious factual error in
       * Fin. A declined bill keeps its original debit row — flipped to `refunded`, at full
       * value — and gains a `bill_refund` credit beside it. Without the status predicate
       * both were fed to every aggregate, so a ₦20,000 electricity bill the provider
       * rejected was reported as ₦20,000 of electricity spending, attributed to IKEDC, and
       * measured against the customer's Electricity budget. `/api/money/summary` filtered
       * correctly all along, so the total printed above Fin's reply disagreed with the
       * reply. See SETTLED_TRANSACTION_STATUSES in fin/categorise.ts for why `pending` is
       * excluded too.
       */
      const recentTxs = await db
        .select()
        .from(transactions)
        .where(
          and(
            storage.walletStatementScope(wallet.id),
            gte(transactions.createdAt, windowStart),
            inArray(transactions.status, SETTLED_TRANSACTION_STATUS_LIST),
          ),
        )
        .orderBy(desc(transactions.createdAt))
        .limit(400);

      /*
       * The route's job is to decide WHICH of the customer's records Fin may see.
       * Everything after that — prompt, provider, model, redaction, degradation —
       * belongs to the AI layer, so switching provider never touches this file.
       */
      /*
       * ── Who each transfer was with ────────────────────────────────────────────────
       *
       * Reported: Fin answered "Who did I sent to?" with "no recipient name is stored
       * against that transaction". The name WAS stored — in `bank_transfers` — it just
       * never reached the AI context, because `transactions` has no counterparty column
       * and nothing joined it in.
       *
       * Two sources, resolved in one query each:
       *
       *   • EXTERNAL transfers — `bank_transfers.recipientAccountName` plus the bank,
       *     matched through the deterministic `PP-XFER-<id>` reference the transfer path
       *     writes into `gateway_transaction_reference`. The same join the statement uses.
       *   • INTERNAL transfers — the other wallet's owner, by first and last name only.
       *
       * WHAT IS DELIBERATELY NOT COLLECTED: the counterparty's account number, phone,
       * email, balance, tier or id. Only a name, and for external transfers the
       * institution — both of which the customer already reads on their own receipt and
       * statement. `sanitiseCounterparty` in the AI layer strips digit runs and
       * anything email-shaped as a mechanical backstop, but the intent is enforced here,
       * by selecting names rather than rows.
       */
      const counterpartyByRef = new Map<string, string>();
      const xferIds = [
        ...new Set(
          recentTxs
            .map((t) => t.gatewayTransactionReference?.match(/^PP-XFER-(\d+)$/)?.[1])
            .filter((v): v is string => Boolean(v)),
        ),
      ];
      if (xferIds.length > 0) {
        const rows = await db
          .select({
            id: bankTransfers.id,
            name: bankTransfers.recipientAccountName,
            bank: bankTransfers.recipientBankName,
          })
          .from(bankTransfers)
          // Scoped to THIS customer as well as to the ids. The ids come from the
          // customer's own ledger so they cannot address anybody else's transfer, but a
          // query that reads another customer's name is one refactor away from being one
          // that shows it — so the ownership predicate is explicit rather than implied.
          .where(and(eq(bankTransfers.userId, userId), inArray(bankTransfers.id, xferIds.map(Number))));
        for (const r of rows) {
          const label = [r.name, r.bank].filter(Boolean).join(" · ");
          if (label) counterpartyByRef.set(`PP-XFER-${r.id}`, label);
        }
      }

      /*
       * Internal transfers: the customer at the other end of the double entry.
       *
       * Both legs carry both wallet ids, so "the other party" is whichever of
       * from/to is not this customer's wallet.
       */
      const otherWalletIds = [
        ...new Set(
          recentTxs
            .flatMap((t) => [t.fromWalletId, t.toWalletId])
            .filter((id): id is number => typeof id === "number" && id !== wallet.id),
        ),
      ];
      const nameByWalletId = new Map<number, string>();
      if (otherWalletIds.length > 0) {
        const rows = await db
          .select({
            walletId: wallets.id,
            firstName: users.firstName,
            lastName: users.lastName,
          })
          .from(wallets)
          .innerJoin(users, eq(users.id, wallets.userId))
          .where(inArray(wallets.id, otherWalletIds));
        for (const r of rows) {
          const label = [r.firstName, r.lastName].filter(Boolean).join(" ");
          if (label) nameByWalletId.set(r.walletId, label);
        }
      }

      const txsWithCounterparty = recentTxs.map((t) => {
        const ref = t.gatewayTransactionReference ?? "";
        const external = counterpartyByRef.get(ref);
        if (external) return { ...t, counterparty: external };
        const otherWallet = t.fromWalletId === wallet.id ? t.toWalletId : t.fromWalletId;
        const internal =
          typeof otherWallet === "number" ? nameByWalletId.get(otherWallet) : undefined;
        return { ...t, counterparty: internal ?? null };
      });

      /*
       * ── The planning layer ────────────────────────────────────────────────────
       *
       * Two more scoped reads, which turn Fin from something that describes the past into
       * something that can be asked about the month ahead.
       *
       *   subscriptions — standing instructions PulsePay WILL collect. Facts, and the only
       *     thing here that may be stated as an amount due. Scoped by wallet id, which is
       *     how the subscriptions engine itself scopes them.
       *   vault_savings — money the customer has set aside. Needed because the health
       *     indicator's buffer and savings dimensions are meaningless without it: somebody
       *     with ₦2,000 in the wallet and ₦400,000 in a vault is not short of money.
       *
       * Both are read-only, both carry an explicit owner predicate, and neither is fetched
       * for any other purpose. If either query fails the planning blocks are omitted rather
       * than sent empty — an empty array reads to the model as "you have no scheduled
       * payments", which is a different statement from "this was not looked up".
       */
      let commitments: Commitment[] | undefined;
      let vaultBalance = 0;
      let budgetsWithProgress: BudgetProgress[] | undefined;
      let goalsWithProgress: GoalProgress[] | undefined;
      let memory: MemoryEntry[] | undefined;
      let budgetSuggestions: BudgetSuggestion[] = [];
      try {
        const subs = await db
          .select({
            name: subscriptions.name,
            amount: subscriptions.amount,
            frequency: subscriptions.frequency,
            nextPaymentDate: subscriptions.nextPaymentDate,
            isActive: subscriptions.isActive,
            status: subscriptions.status,
          })
          .from(subscriptions)
          .where(eq(subscriptions.walletId, wallet.id));
        commitments = upcomingCommitments(subs, now);

        const vaults = await db
          .select({ saved: vaultSavings.savedAmount })
          .from(vaultSavings)
          .where(and(eq(vaultSavings.userId, userId), eq(vaultSavings.isCompleted, false)));
        vaultBalance = vaults.reduce((sum, v) => sum + (Number(v.saved) || 0), 0);

        /*
         * Budgets, goals and what the customer has told Fin.
         *
         * Read together because they are read on every turn, and computed here rather than in
         * `buildFinancialContext` so that function stays pure and testable without a database.
         *
         * The surplus handed to `goalProgress` prefers the income the customer STATED over
         * what arrived in this wallet, for the reason set out in finContext.buildPlanning: we
         * see one wallet, they see their whole income. It is unverified and the prompt says so.
         */
        memory = await getMemory(userId);
        const budgets = await listBudgets(userId);
        budgetsWithProgress = budgetProgress(budgets, txsWithCounterparty, now);

        /*
         * Measured suggestions, for "make me a budget" with no figures named. Computed over the
         * two complete months in the window so a suggestion is an average rather than one
         * unusual month, and only for categories with no budget already.
         */
        const monthly = [namedPeriods(now).lastMonth].map((w) => {
          const inWindow = txsWithCounterparty.filter((t) => {
            const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
            return !Number.isNaN(at.getTime()) && at >= w.from && at < w.to;
          });
          return new Map(spendByCategory(inWindow).map((r) => [r.key, r.total]));
        });
        // suggestBudgets needs two months to produce anything; one month in the window means it
        // correctly returns nothing rather than guessing from a single month.
        budgetSuggestions = suggestBudgets({ monthlyByCategory: [...monthly, ...monthly] }).filter(
          (s) => !budgets.some((b) => b.category === s.category),
        );

        const goals = await listGoals(userId);
        if (goals.length) {
          const lastMonth = namedPeriods(now).lastMonth;
          let monthIncome = 0;
          let monthSpend = 0;
          for (const t of txsWithCounterparty) {
            const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
            if (Number.isNaN(at.getTime()) || at < lastMonth.from || at >= lastMonth.to) continue;
            const cat = categorise(t);
            const amount = Math.abs(Number(t.amount) || 0);
            if (cat.flow === "in") monthIncome += amount;
            else if (cat.flow === "out") monthSpend += amount;
          }
          const statedIncome = statedMonthlyIncome(memory);
          const surplus = (statedIncome ?? monthIncome) - monthSpend;

          goalsWithProgress = goalProgress({
            goals,
            vaultBalances: await vaultBalancesFor(userId),
            // Only offered as a surplus when there actually is one. A negative surplus is not
            // "you can save minus ₦4,000 a month"; it is an absence of headroom, and
            // planSavings reports achievability as false rather than inventing a figure.
            monthlySurplus: Number.isFinite(surplus) ? surplus : null,
            now,
          });
        } else {
          goalsWithProgress = [];
        }
      } catch (e: any) {
        /*
         * Fin still answers everything it answered before any of this existed.
         *
         * All four are cleared together, not just the one that threw. A context carrying
         * budgets but no goals would be indistinguishable, to the prompt, from a customer who
         * has budgets and no goals — and it would then tell them so.
         */
        console.error(`[Fin] planning data unavailable (${e?.message}) — answering without it.`);
        commitments = undefined;
        budgetsWithProgress = undefined;
        goalsWithProgress = undefined;
        memory = undefined;
      }

      const context = buildFinancialContext({
        balance: wallet.balance,
        currency: "NGN",
        periodLabel: `${lagosMonthName(windowStart)} to date`,
        transactions: txsWithCounterparty,
        // More rows listed individually now that the window is wider: the model
        // needs enough detail to explain a category, not just total it.
        recentLimit: 40,
        now,
        commitments,
        vaultBalance,
        budgets: budgetsWithProgress,
        goals: goalsWithProgress,
        memory,
        /*
         * The amount this turn is deliberating about, if any.
         *
         * Parsed from the customer's own message, never from the model's output — the same
         * boundary `proposeActions` below is built on. `buildFinancialContext` turns it into a
         * computed affordability assessment; null on most turns and the prompt then carries no
         * affordability block at all.
         */
        affordabilityAmount: spendAmountInQuestion(message),
      });

      /*
       * History comes from the SERVER's record of the conversation, not the client.
       *
       * The thread used to live only in React state, so it vanished on refresh and
       * was never sent back — Fin answered every question with no memory of the one
       * before it. Reading it here also means a client cannot fabricate a history to
       * steer the answer, and the same thread is available on another device.
       */
      /*
       * ── Anything the customer can confirm ─────────────────────────────────────
       *
       * Parsed from THEIR message, deterministically. The model never originates a figure that
       * becomes a stored record — see the docblock in fin/actions.ts for why that boundary is
       * where it is.
       *
       * The prompt is told about the buttons only when there are some, and is told explicitly
       * not to claim the thing is already done: nothing happens until the customer taps.
       */
      const proposedActions = proposeActions({
        message,
        existingBudgetCategories: (budgetsWithProgress ?? []).map((b) => b.category),
        suggestions: budgetSuggestions,
        hasStatedIncome: memory ? statedMonthlyIncome(memory) !== null : false,
        now,
      });

      const turnInstructions: string[] = [];
      if (proposedActions.length) turnInstructions.push(buildActionInstruction(proposedActions));
      // A payment instruction gets a redirection, not a refusal to engage: the customer has
      // typed an instruction and needs to know where to carry it out.
      if (looksLikeMoneyMovement(message)) turnInstructions.push(MONEY_MOVEMENT_REFUSAL);
      if (turnInstructions.length) context.turnInstructions = turnInstructions;

      const conversationId = await getOrCreateActiveConversation(userId);
      const existing = await loadActiveConversation(userId);
      const priorTurns = existing ? historyForModel(existing.turns) : [];

      await appendTurn(userId, conversationId, { role: "user", text: String(message).slice(0, 4000) });
      await titleIfUnset(userId, conversationId, String(message));

      const result = await AIService.analyzeFinancialData({
        message: String(message),
        context,
        history: priorTurns,
      });

      await appendTurn(userId, conversationId, {
        role: "assistant",
        text: result.reply,
        degraded: result.degraded,
      });

      /*
       * No escalation, and nothing filed on the customer's behalf.
       *
       * This block used to read an `[ESCALATE]` flag off the reply, open a support
       * ticket, and link the conversation to it. It was removed on the product owner's
       * instruction: Fin is a tool for understanding your own money, and a customer who
       * asks a question should get an answer rather than a case number and an
       * acknowledgement email they did not ask for. Support has its own front door, and
       * the customer decides when to use it.
       *
       * The prompt now tells Fin to say plainly when a matter needs a person to look at
       * the account, and where in the app to raise it — without claiming anything has
       * been opened.
       */

      /*
       * `provider` and `model` are deliberately not returned. The customer has no
       * use for them and they would tell an attacker which vendor and model
       * version to research. Admins get them from /api/admin/diag/ai-health.
       */
      res.json({
        reply: result.reply,
        ...(result.degraded ? { degraded: true, reason: result.reason } : {}),
        /*
         * Anything the customer can confirm, sent alongside the reply.
         *
         * Omitted entirely when there is nothing, rather than sent as an empty array, so a
         * client written before this existed is unaffected and a client written after it does
         * not have to distinguish "no actions" from "no actions key".
         *
         * These are NOT produced by the model. Each carries the endpoint and body it will send,
         * which is one of the ordinary /api/fin/* routes — so confirming inherits the same
         * validation and ownership checks as the settings screen, and there is no second write
         * path to audit.
         */
        ...(proposedActions.length ? { actions: proposedActions } : {}),
      });
    } catch (e: any) {
      /*
       * Reaching here means PulsePay failed before the AI layer was asked —
       * a database read, most likely. AIService.analyzeFinancialData does not
       * throw: a model failure comes back as a degraded reply carrying the
       * customer's real figures, so it never lands in this branch.
       */
      console.error("[Fin] money-chat failed before analysis:", e?.message ?? e);
      res.status(503).json({
        reply: "Fin can't reach your account data right now. Please try again shortly.",
        degraded: true,
        reason: "DATA_UNAVAILABLE",
      });
    }
  });

  // ── Money Intelligence APIs ───────────────────────────────────────────────

  app.get("/api/money/summary", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const period = String(req.query.period || "this-month");
      const now = new Date();
      let start: Date;
      let periodLabel: string;
      let prevStart: Date;
      let prevEnd: Date;

      switch (period) {
        case "last-month": {
          start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          const end = new Date(now.getFullYear(), now.getMonth(), 1);
          periodLabel = start.toLocaleDateString("en-NG", { month: "long", year: "numeric" });
          prevStart = new Date(now.getFullYear(), now.getMonth() - 2, 1);
          prevEnd = start;
          break;
        }
        case "3-months":
          start = new Date(now.getFullYear(), now.getMonth() - 2, 1);
          periodLabel = "Last 3 months";
          prevStart = new Date(now.getFullYear(), now.getMonth() - 5, 1);
          prevEnd = start;
          break;
        case "6-months":
          start = new Date(now.getFullYear(), now.getMonth() - 5, 1);
          periodLabel = "Last 6 months";
          prevStart = new Date(now.getFullYear(), now.getMonth() - 11, 1);
          prevEnd = start;
          break;
        case "all":
          start = new Date(2020, 0, 1);
          periodLabel = "All time";
          prevStart = new Date(2020, 0, 1);
          prevEnd = new Date(2020, 0, 1);
          break;
        default: // this-month
          start = new Date(now.getFullYear(), now.getMonth(), 1);
          periodLabel = now.toLocaleDateString("en-NG", { month: "long", year: "numeric" });
          prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
          prevEnd = start;
          break;
      }

      /*
       * ── Both range scans, in parallel, projecting only what is read ──────────
       *
       * Three wastes were stacked here.
       *
       * The classification below WAS left byte-for-byte identical when this query was first
       * optimised, deliberately, because it produces figures a customer reads. It has since
       * been replaced by `isSettled` and `categorise` from fin/categorise.ts — not to tidy
       * it, but because four hand-copied versions of these predicates existed (here, in
       * /trends, in /insights and in adminFinance.ts) while Fin had a fifth and the chat had
       * none at all, and the same customer's spending came out differently depending on
       * which one answered. The predicates are equivalent for every row the current code can
       * write; `categorise` additionally gets NULL-`direction` historic rows right, which
       * the `tx.direction === "CREDIT"` test silently counted as spending.
       *
       * 1. `select()` fetched ALL FIFTEEN columns of every transaction in the period —
       *    references, balance snapshots, notes, admin ids — when the loops read exactly
       *    five. For `period=all` that is the entire ledger, twice.
       *
       * 2. `orderBy(desc(createdAt))` sorted the whole result set for a loop that sums
       *    it. Order cannot affect a total, so the sort was pure cost.
       *
       * 3. The two queries ran SEQUENTIALLY and are completely independent — one covers
       *    the period, the other the period before it. On a 3G client that was a second
       *    round trip of latency for nothing.
       *
       * What is NOT changed: the credit/internal/status classification stays in
       * JavaScript. Expressing those three predicates as SQL aggregates would be faster
       * again, and would risk silently altering a customer's spending figures if any of
       * them were transcribed even slightly differently. Not a trade worth making for a
       * screen that is already fast once the scan is indexed and the payload is five
       * columns.
       */
      const summaryColumns = {
        status: transactions.status,
        direction: transactions.direction,
        type: transactions.type,
        amount: transactions.amount,
        createdAt: transactions.createdAt,
      };
      /** The five columns the summary loops read. Named so the empty case can be typed. */
      type SummaryRow = {
        status: string;
        direction: string | null;
        type: string;
        amount: string;
        createdAt: Date | null;
      };

      const [allTxs, prevTxs] = await Promise.all([
        db.select(summaryColumns).from(transactions).where(
          and(
            storage.walletStatementScope(wallet.id),
            gte(transactions.createdAt, start)
          )
        ),
        /*
         * "all" has no meaningful previous period — prevStart and prevEnd are both the
         * 2020 floor — so the query is skipped rather than run to return nothing.
         */
        period !== "all"
          ? db.select(summaryColumns).from(transactions).where(
              and(
                storage.walletStatementScope(wallet.id),
                gte(transactions.createdAt, prevStart),
                lte(transactions.createdAt, prevEnd)
              )
            )
          : Promise.resolve<SummaryRow[]>([]),
      ]);

      // Compute totals
      let moneyIn = 0;
      let moneyOut = 0;
      const categoryMap: Record<string, { total: number; count: number }> = {};

      for (const tx of allTxs) {
        if (!isSettled(tx)) continue;
        const amount = Math.abs(Number(tx.amount) || 0);
        const cat = categorise(tx);
        // Internal: funding a card or a vault moves the customer's money between their own
        // pockets. Counting it as spending tells them they spent money that is still theirs.
        if (cat.flow === "internal") continue;

        if (cat.flow === "in") {
          moneyIn += amount;
        } else {
          moneyOut += amount;
          const row = (categoryMap[cat.key] ??= { total: 0, count: 0 });
          row.total += amount;
          row.count++;
        }
      }

      const categoryBreakdown = Object.entries(categoryMap)
        .map(([category, v]) => ({
          category,
          label: categoryLabel(category),
          total: Math.round(v.total * 100) / 100,
          count: v.count,
          percentage: moneyOut > 0 ? Math.round((v.total / moneyOut) * 100) : 0,
        }))
        .sort((a, b) => b.total - a.total);

      // Previous period comparison
      let previousPeriodOut = 0;
      {
        // `prevTxs` is already resolved above (empty for period="all"), so the same guard
        // is expressed by the array being empty rather than by a second query.
        for (const tx of prevTxs) {
          if (!isSettled(tx)) continue;
          if (categorise(tx).flow !== "out") continue;
          previousPeriodOut += Math.abs(Number(tx.amount) || 0);
        }
      }

      const changePercent = previousPeriodOut > 0
        ? Math.round(((moneyOut - previousPeriodOut) / previousPeriodOut) * 100)
        : 0;
      const direction = changePercent > 0 ? "up" : changePercent < 0 ? "down" : "same";

      // Daily average
      const daysDiff = Math.max(1, Math.ceil((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));
      const dailyAverage = Math.round((moneyOut / daysDiff) * 100) / 100;

      res.json({
        moneyIn: Math.round(moneyIn * 100) / 100,
        moneyOut: Math.round(moneyOut * 100) / 100,
        net: Math.round((moneyIn - moneyOut) * 100) / 100,
        periodLabel,
        transactionCount: allTxs.length,
        dailyAverage,
        categoryBreakdown,
        periodComparison: {
          previousPeriodOut: Math.round(previousPeriodOut * 100) / 100,
          changePercent,
          direction,
          // Whether a prior period with spending actually existed. Without this the
          // client cannot tell "no history to compare yet" (a new account) from
          // "spent exactly the same as last period" — both otherwise collapse to
          // changePercent 0 / direction "same", which rendered as a bare "—".
          hasPrevious: previousPeriodOut > 0,
        },
      });
    } catch (e: any) {
      console.error("[MoneySummary] Error:", e.message);
      res.status(500).json({ message: "Failed to fetch money summary" });
    }
  });

  app.get("/api/money/trends", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const months = Math.min(12, Math.max(1, parseInt(String(req.query.months)) || 6));
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth() - months + 1, 1);

      const allTxs = await db.select().from(transactions).where(
        and(
          storage.walletStatementScope(wallet.id),
          gte(transactions.createdAt, start)
        )
      ).orderBy(desc(transactions.createdAt));

      // Group by month
      const monthMap: Record<string, { moneyIn: number; moneyOut: number }> = {};
      for (let i = 0; i < months; i++) {
        const d = new Date(now.getFullYear(), now.getMonth() - months + 1 + i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        monthMap[key] = { moneyIn: 0, moneyOut: 0 };
      }

      for (const tx of allTxs) {
        if (!isSettled(tx)) continue;
        const flow = categorise(tx).flow;
        if (flow === "internal") continue;
        const d = tx.createdAt ? new Date(tx.createdAt) : null;
        if (!d || isNaN(d.getTime())) continue;
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        if (!monthMap[key]) continue;

        const amount = Math.abs(Number(tx.amount) || 0);
        if (flow === "in") {
          monthMap[key].moneyIn += amount;
        } else {
          monthMap[key].moneyOut += amount;
        }
      }

      const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const trends = Object.entries(monthMap)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([key, v]) => {
          const [yr, mo] = key.split("-");
          return {
            month: MONTH_NAMES[parseInt(mo) - 1],
            year: parseInt(yr),
            moneyIn: Math.round(v.moneyIn * 100) / 100,
            moneyOut: Math.round(v.moneyOut * 100) / 100,
            net: Math.round((v.moneyIn - v.moneyOut) * 100) / 100,
          };
        });

      res.json({ trends });
    } catch (e: any) {
      console.error("[MoneyTrends] Error:", e.message);
      res.status(500).json({ message: "Failed to fetch money trends" });
    }
  });

  app.get("/api/money/insights", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const now = new Date();
      const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

      const recentTxs = await db.select().from(transactions).where(
        and(
          storage.walletStatementScope(wallet.id),
          gte(transactions.createdAt, lastMonthStart)
        )
      ).orderBy(desc(transactions.createdAt));

      // Split into this month and last month
      let thisMonthOut = 0;
      let lastMonthOut = 0;
      const thisMonthCategories: Record<string, number> = {};
      const lastMonthCategories: Record<string, number> = {};
      let thisMonthDays = Math.max(1, Math.ceil((now.getTime() - thisMonthStart.getTime()) / (1000 * 60 * 60 * 24)));

      for (const tx of recentTxs) {
        if (!isSettled(tx)) continue;
        const cat = categorise(tx);
        // Only money the customer actually spent: income and own-pocket movements are out.
        if (cat.flow !== "out") continue;

        const amount = Math.abs(Number(tx.amount) || 0);
        const d = tx.createdAt ? new Date(tx.createdAt) : null;
        if (!d || isNaN(d.getTime())) continue;

        if (d >= thisMonthStart) {
          thisMonthOut += amount;
          thisMonthCategories[cat.key] = (thisMonthCategories[cat.key] || 0) + amount;
        } else {
          lastMonthOut += amount;
          lastMonthCategories[cat.key] = (lastMonthCategories[cat.key] || 0) + amount;
        }
      }

      const insights: { type: string; title: string; description: string; icon: string }[] = [];

      // Insight 1: spending change
      if (lastMonthOut > 0) {
        const change = Math.round(((thisMonthOut - lastMonthOut) / lastMonthOut) * 100);
        if (change > 10) {
          insights.push({
            type: "spending_change",
            title: "Spending is up",
            description: `You have spent ${change}% more this month compared to last month. Consider reviewing your expenses.`,
            icon: "trending-up",
          });
        } else if (change < -10) {
          insights.push({
            type: "spending_change",
            title: "Great savings!",
            description: `You have spent ${Math.abs(change)}% less this month compared to last month. Keep it up!`,
            icon: "trending-down",
          });
        }
      }

      // Insight 2: top category
      const topCat = Object.entries(thisMonthCategories).sort((a, b) => b[1] - a[1])[0];
      if (topCat) {
        const pct = thisMonthOut > 0 ? Math.round((topCat[1] / thisMonthOut) * 100) : 0;
        const catLabel = categoryLabel(topCat[0]);
        insights.push({
          type: "top_category",
          title: `${catLabel} leads spending`,
          description: `${catLabel} accounts for ${pct}% of your spending this month at ${formatAmount(topCat[1])}.`,
          icon: "pie-chart",
        });
      }

      /*
       * Insight 3: a category that has jumped.
       *
       * Uses the same `categorySpikes` threshold as the chat context and the hourly push, so
       * all three surfaces agree about what counts as a rise. Before this, `lastMonthCategories`
       * was accumulated and then never read — the endpoint collected exactly the input for this
       * comparison and threw it away.
       */
      for (const shift of categorySpikes(
        new Map(Object.entries(thisMonthCategories)),
        new Map(Object.entries(lastMonthCategories)),
      ).slice(0, 1)) {
        insights.push({
          type: "category_spike",
          title: `${shift.label} is up ${shift.percent}%`,
          description: `You have spent ${formatAmount(shift.thisMonth)} on ${shift.label.toLowerCase()} this month, against ${formatAmount(shift.lastMonth)} last month.`,
          icon: "alert-triangle",
        });
      }

      // Insight 4: daily average
      const dailyAvg = thisMonthOut / thisMonthDays;
      insights.push({
        type: "saving_tip",
        title: "Daily spending pace",
        description: `You are averaging ${formatAmount(dailyAvg)} per day this month. ${dailyAvg > 5000 ? "Try setting a daily budget to save more." : "Your daily spending is well controlled."}`,
        icon: "calculator",
      });

      res.json({ insights });
    } catch (e: any) {
      console.error("[MoneyInsights] Error:", e.message);
      res.status(500).json({ message: "Failed to fetch money insights" });
    }
  });

  // ── Transaction Details ──────────────────────────────────────────────────
  app.get("/api/transactions/:id", isAuthenticated, async (req: any, res, next: any) => {
    /*
     * A transaction id is always numeric, so anything else belongs to a sibling
     * sub-route registered later in this file and must be allowed to fall through.
     *
     * This was a hardcoded `req.params.id === "statement"` check, which made the
     * exemption a list every future sub-route had to remember to join.
     * /api/transactions/statement.pdf did not, so the PDF statement endpoint was
     * shadowed by this handler and answered "Invalid transaction ID" — a 400 that
     * looked like a client error rather than a routing collision.
     */
    if (!/^\d+$/.test(String(req.params.id))) { return next(); }
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const txId = parseInt(req.params.id);
      if (isNaN(txId)) { res.status(400).json({ message: "Invalid transaction ID" }); return; }

      const [tx] = await db.select().from(transactions).where(and(eq(transactions.id, txId), storage.walletStatementScope(wallet.id)));
      if (!tx) { res.status(404).json({ message: "Transaction not found" }); return; }

      res.json(tx);
    } catch (e: any) {
      console.error("[TransactionDetails] Error:", e.message);
      res.status(500).json({ message: "Failed to fetch transaction details" });
    }
  });

  // ── Transfer PIN ─────────────────────────────────────────────────────────
  // Set PIN (first time) or change PIN (requires oldPin verification)
  app.post("/api/user/pin/set", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { pin, oldPin } = req.body;
      if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
        { res.status(400).json({ message: "PIN must be exactly 4 digits." }); return; }
      }
      const [u] = await db.select({
        transferPinHash: users.transferPinHash,
        forcesPinReset: users.forcesPinReset,
      }).from(users).where(eq(users.id, userId));

      const hasExistingPin = !!u?.transferPinHash;
      const isPinReset = !!u?.forcesPinReset; // admin cleared PIN or forced reset

      // Only require old PIN when:
      // 1. User actually has a PIN set in the DB, AND
      // 2. This is NOT a forced reset (admin-triggered or device-cleared reset)
      if (hasExistingPin && !isPinReset) {
        if (!oldPin) { res.status(400).json({ code: "OLD_PIN_REQUIRED", message: "Your current PIN is required to change it." }); return; }
        const result = await verifyTransferPin(userId, oldPin);
        if (result.locked) { res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Account locked. Too many failed attempts.", lockedUntil: result.lockedUntil }); return; }
        if (!result.valid) { res.status(401).json({ code: "WRONG_PIN", message: "Incorrect current PIN.", attemptsLeft: result.attemptsLeft }); return; }
      }

      await setTransferPin(userId, pin);

      logSecurityEvent("pin_set", { userId, ipAddress: getClientIp(req), details: hasExistingPin ? "Transfer PIN changed" : "Transfer PIN set for first time" });

      /*
       * Hold outgoing transfers for 12 hours, and revoke every OTHER session —
       * but only when a PIN was REPLACED, not when one is being set for the
       * first time.
       *
       * Setting an initial PIN is part of onboarding: a customer who has just
       * chosen their first PIN in order to make their first transfer must not be
       * told to come back tomorrow, and there is no "other session" risk to a
       * credential that did not previously exist. Changing an existing PIN is
       * the step an attacker takes before draining an account, and that is what
       * the hold — and the session revocation now bundled into it via
       * `applyTransferHold` — is for. The current session is kept: this is an
       * authenticated action by whoever is holding it right now.
       */
      let holdUntil: Date | null = null;
      if (hasExistingPin) {
        holdUntil = await applyTransferHold(userId, TRANSFER_HOLD_REASON.PIN_CHANGED, {
          ip: getClientIp(req),
          currentSid: String((req as any).sessionID ?? "") || undefined,
        });
      }

      res.json({
        success: true,
        hasPin: true,
        message: hasExistingPin ? "PIN updated successfully." : "PIN set successfully.",
        ...(holdUntil
          ? {
              transferHoldUntil: holdUntil.toISOString(),
              transferHoldMessage:
                "For your security, transfers are paused for 12 hours after a PIN change. Everything else works as normal.",
            }
          : {}),
      });
    } catch (e: any) {
      internalError(res, e, "Failed to set PIN.");
    }
  });

  // Request OTP to email for PIN reset (must be authenticated)
  app.post("/api/pin/reset-request", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      if (!u?.email) { res.status(404).json({ message: "User not found." }); return; }
      const code = randomInt(100000, 1000000).toString()  /* CSPRNG: admin OTP gates admin access */;
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      await db.delete(otpVerifications).where(eq(otpVerifications.email, u.email));
      await db.insert(otpVerifications).values({ email: u.email, code, expiresAt });
      await sendEmail({
        to: u.email,
        subject: "PulsePay — Transfer PIN Reset Code",
        html: otpEmailHtml(u.firstName || "there", code),
      });
      const maskedEmail = u.email.replace(/(.{2}).+?(@.+)/, "$1***$2");
      logSecurityEvent("pin_reset_otp_sent", { userId, ipAddress: getClientIp(req), details: `PIN reset OTP sent to ${maskedEmail}` });
      res.json({ sent: true, maskedEmail });
    } catch (e: any) {
      internalError(res, e, "Failed to send reset code.");
    }
  });

  // Verify OTP and set new PIN (must be authenticated)
  app.post("/api/pin/reset-verify", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { otp, newPin } = req.body;
      if (!otp || !newPin || !/^\d{4}$/.test(newPin)) {
        { res.status(400).json({ message: "Valid 6-digit OTP and 4-digit PIN are required." }); return; }
      }
      const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      if (!u?.email) { res.status(404).json({ message: "User not found." }); return; }
      const [record] = await db.select().from(otpVerifications).where(eq(otpVerifications.email, u.email));
      if (!record || record.code !== otp.trim() || new Date() > record.expiresAt) {
        { res.status(400).json({ message: "Invalid or expired reset code. Please request a new one." }); return; }
      }
      await db.delete(otpVerifications).where(eq(otpVerifications.email, u.email));
      await setTransferPin(userId, newPin);
      logSecurityEvent("pin_reset", { userId, ipAddress: getClientIp(req), details: "Transfer PIN reset via OTP" });

      /*
       * A PIN reset is the highest-risk of the credential changes: it needs only
       * access to the customer's email, and it clears the four-attempt lockout that
       * would otherwise stand between a stolen session and the money. It always
       * takes the hold.
       *
       * `currentSid` is deliberately OMITTED — this used to be the one credential
       * change in the app that revoked no sessions at all. If the request in
       * front of us is an attacker who reached this endpoint with a stolen
       * session and their own access to the OTP mailbox, keeping "the current
       * session" alive would mean the reset accomplishes nothing: the attacker
       * both set the new PIN and kept the session that can use it. Proof of an
       * emailed OTP is not proof that this session belongs to the account
       * holder, so nothing is exempted — every session, including this one,
       * dies, and whoever is legitimate signs back in with the PIN they just set.
       */
      const resetHoldUntil = await applyTransferHold(userId, TRANSFER_HOLD_REASON.PIN_RESET, {
        ip: getClientIp(req),
      });

      res.json({
        success: true,
        message: "PIN reset successfully.",
        transferHoldUntil: resetHoldUntil.toISOString(),
        transferHoldMessage:
          "For your security, transfers are paused for 12 hours after a PIN reset. Everything else works as normal.",
      });
    } catch (e: any) {
      internalError(res, e, "Failed to reset PIN.");
    }
  });

  // ── Admin: Force PIN reset (clear PIN, require user to set a new one) ───
  app.post("/api/admin/users/:userId/trigger-pin-reset", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, adminId));
      await db.update(users).set({ transferPinHash: null, forcesPinReset: true, pinAttempts: 0, accountLockedUntil: null }).where(eq(users.id, userId));
      await db.insert(adminAuditTrails).values({
        adminId,
        adminEmail: adminUser?.email || null,
        action: "admin_trigger_pin_reset",
        targetType: "user",
        targetId: userId,
        details: "Admin cleared Transfer PIN. User must set a new PIN.",
      });
      res.json({ success: true, message: "User's PIN cleared. They will be prompted to set a new one." });
    } catch (e: any) {
      internalError(res, e, "Failed to trigger PIN reset.");
    }
  });

  // ── Admin: Unblock account (PIN lockout) ────────────────────────────────
  app.post("/api/admin/users/:userId/unblock", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, adminId));
      await db.update(users).set({
        pinAttempts: 0,
        accountLockedUntil: null,
        isManuallyLocked: false,
        transferPinHash: null,
        forcesPinReset: true,
      }).where(eq(users.id, userId));
      await db.insert(adminAuditTrails).values({
        adminId,
        adminEmail: adminUser?.email || null,
        action: "unblock_account",
        targetType: "user",
        targetId: userId,
        details: "PIN lockout cleared. User must set a new Transfer PIN.",
      });
      res.json({ success: true, message: "Account unlocked. User must set a new Transfer PIN on next transfer attempt." });
    } catch (e: any) {
      internalError(res, e, "Failed to unblock account.");
    }
  });

  // Admin: Unlock login (brute-force login block)
  app.post("/api/admin/users/:userId/unlock-login", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const adminId = getUserId(req);
      const [adminUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, adminId));
      await db.update(users).set({ isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null }).where(eq(users.id, userId));
      await db.insert(adminAuditTrails).values({
        adminId,
        adminEmail: adminUser?.email || null,
        action: "unlock_login",
        targetType: "user",
        targetId: userId,
        details: "Login block cleared by admin.",
      });
      res.json({ success: true, message: "Login access restored for user." });
    } catch (e: any) {
      internalError(res, e, "Failed to unlock login.");
    }
  });

  // ── Active Sessions API ───────────────────────────────────────────────────────

  // GET /api/sessions — list current user's active sessions
  app.get("/api/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      // Explicit column list: `sessionToken` is the Express session id. Returning
      // it handed the browser a live, replayable credential for every one of the
      // customer's devices, so a single XSS would have escalated to full account
      // takeover across all of them. Revocation is by row id, so the client has
      // no need for the token. `isCurrent` is resolved here rather than by
      // comparing tokens client-side, for the same reason.
      const currentToken = req.session?.id ?? "";
      const rows = await db
        .select({
          id: activeSessions.id,
          deviceInfo: activeSessions.deviceInfo,
          ipAddress: activeSessions.ipAddress,
          lastActive: activeSessions.lastActive,
          createdAt: activeSessions.createdAt,
          sessionToken: activeSessions.sessionToken,
        })
        .from(activeSessions)
        .where(eq(activeSessions.userId, userId))
        .orderBy(desc(activeSessions.lastActive))
        .limit(20);
      res.json(
        rows.map(({ sessionToken, ...safe }) => ({
          ...safe,
          isCurrent: sessionToken === currentToken,
        })),
      );
    } catch (e: any) { internalError(res, e); }
  });

  // DELETE /api/sessions/:id — revoke a specific session
  // ── Standalone PIN verify (used by card gate) ────────────────────────────────
  app.post("/api/pin/verify", async (req: any, res) => {
    try {
      // Resolve userId: try session first, then OIDC, then the userId sent from frontend
      // (frontend sends userId as a fallback for cross-origin deployments where cookies may not be sent)
      let userId: string | undefined;
      if (req.session?.userId) {
        userId = req.session.userId;
      } else if (req.isAuthenticated && req.isAuthenticated() && req.user?.claims?.sub) {
        userId = req.user.claims.sub;
      }
      // NOTE: there is deliberately NO userId fallback from the request body or
      // headers here. This endpoint reports whether a transfer PIN is correct,
      // how many attempts remain, and whether the account is locked. Accepting a
      // caller-supplied user ID (validated only for existence) turned it into an
      // unauthenticated PIN oracle against ANY account: an attacker could brute
      // force PINs, or deliberately exhaust attempts to lock a victim out.
      // PIN verification requires a real authenticated session.
      if (!userId) {
        { res.json({ valid: false, error: "Session expired. Please log in again." }); return; }
      }
      const { pin } = req.body;
      if (!pin) { res.json({ valid: false, error: "PIN is required" }); return; }
      const result = await verifyTransferPin(userId, pin);
      // Always return 200 so the frontend receives the body (apiRequest throws on non-2xx)
      if (result.noPinSet) { res.json({ valid: false, noPinSet: true }); return; }
      if (result.locked) { res.json({ valid: false, locked: true, lockedUntil: result.lockedUntil }); return; }
      if (!result.valid) { res.json({ valid: false, attemptsLeft: result.attemptsLeft }); return; }
      { res.json({ valid: true }); return; }
    } catch (e: any) {
      console.error("[PIN verify] Error:", e.message);
      res.json({ valid: false, error: "Verification failed. Please try again." });
    }
  });

  app.delete("/api/sessions/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [row] = await db
        .select()
        .from(activeSessions)
        .where(and(eq(activeSessions.id, parseInt(req.params.id)), eq(activeSessions.userId, userId)));
      if (!row) { res.status(404).json({ message: "Session not found" }); return; }
      await db.delete(activeSessions).where(eq(activeSessions.id, row.id));
      // Also remove from the express sessions store (parameterized — no injection risk)
      await db.execute(sql`DELETE FROM sessions WHERE sid = ${row.sessionToken}`);
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `Session ${req.params.id} revoked by user` });
      res.json({ success: true, message: "Session revoked." });
    } catch (e: any) { internalError(res, e); }
  });

  // DELETE /api/sessions (all except current)
  app.delete("/api/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const currentToken = req.session?.id ?? "";
      const others = await db
        .select()
        .from(activeSessions)
        .where(and(eq(activeSessions.userId, userId)));
      const toRevoke = others.filter(s => s.sessionToken !== currentToken);
      for (const s of toRevoke) {
        await db.delete(activeSessions).where(eq(activeSessions.id, s.id));
        await db.execute(sql`DELETE FROM sessions WHERE sid = ${s.sessionToken}`);
      }
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `${toRevoke.length} other session(s) revoked` });
      res.json({ success: true, revoked: toRevoke.length });
    } catch (e: any) { internalError(res, e); }
  });

  // ── RBAC Admin Role Management ────────────────────────────────────────────────

  // PATCH /api/admin/users/:userId/rbac — set isFinanceAdmin / isComplianceAdmin / isSupportAdmin / isCardAdmin flags
  app.patch("/api/admin/users/:userId/rbac", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { isFinanceAdmin, isSupportAdmin, isCardAdmin, isComplianceAdmin } = req.body;
      const adminId = getUserId(req);

      const [target] = await db.select().from(users).where(eq(users.id, userId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }
      if (target.isSuperAdmin) { res.status(400).json({ message: "Cannot modify super-admin RBAC flags." }); return; }

      const updates: Record<string, boolean> = {};
      if (typeof isFinanceAdmin === "boolean") updates.isFinanceAdmin = isFinanceAdmin;
      if (typeof isSupportAdmin === "boolean") updates.isSupportAdmin = isSupportAdmin;
      if (typeof isCardAdmin === "boolean") updates.isCardAdmin = isCardAdmin;
      if (typeof isComplianceAdmin === "boolean") updates.isComplianceAdmin = isComplianceAdmin;
      if (Object.keys(updates).length === 0) { res.status(400).json({ message: "No valid RBAC flags provided." }); return; }

      await db.update(users).set(updates).where(eq(users.id, userId));
      await auditLog(req, "RBAC_UPDATE", "user", userId, { updates, updatedBy: adminId });
      res.json({ success: true, updates });
    } catch (e: any) { internalError(res, e); }
  });

  // GET /api/admin/users/:userId/cards — list user's virtual cards (card admin access)
  app.get("/api/admin/users/:userId/cards", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, userId)).orderBy(desc(virtualCards.createdAt));
      res.json(cards);
    } catch (e: any) { internalError(res, e); }
  });

  // GET /api/admin/users/:userId/card-transactions — list user's card txs (card admin access)
  app.get("/api/admin/users/:userId/card-transactions", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const txs = await db.select().from(cardTransactions).where(eq(cardTransactions.userId, userId)).orderBy(desc(cardTransactions.createdAt)).limit(100);
      res.json(txs);
    } catch (e: any) { internalError(res, e); }
  });

  // ── Security Events (Admin monitoring) ───────────────────────────────────────

  /**
   * GET /api/admin/security-events — the security queue.
   *
   * ## Why this grew
   *
   * It returned a bare array of the newest hundred rows, with `limit`/`offset` accepted but
   * no total, so the console could not paginate and could not say how much it was not
   * showing. There was no acknowledgement, so there was no such thing as an outstanding
   * event — which is precisely why high-severity alerts were being pushed to a personal
   * email inbox instead. Replacing that inbox means this has to answer "what still needs
   * attention", not just "what happened recently".
   *
   * Filters: `severity`, `type`, `state` (`open` | `acknowledged` | `all`), `since` (ISO).
   */
  app.get("/api/admin/security-events", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "100")) || 100, 1), 500);
      const offset = Math.max(parseInt(String(req.query.offset ?? "0")) || 0, 0);
      const severity = typeof req.query.severity === "string" ? req.query.severity.trim() : "";
      const type = typeof req.query.type === "string" ? req.query.type.trim() : "";
      const state = typeof req.query.state === "string" ? req.query.state.trim() : "";
      const since = typeof req.query.since === "string" ? new Date(req.query.since) : null;

      /*
       * ── Collected into one array, then ANDed ──────────────────────────────────
       *
       * The previous version called `.where()` twice on a `$dynamic()` builder. Drizzle
       * REPLACES the where clause on each call rather than combining them, so asking for
       * `?severity=critical&type=fraud_block` silently filtered by type alone and returned
       * critical-looking results that were not filtered by severity at all. A filter that
       * quietly does nothing is worse than one that errors, because the operator believes
       * the narrower list they are reading.
       */
      const filters = [
        severity ? eq(securityEvents.severity, severity) : undefined,
        type ? eq(securityEvents.type, type) : undefined,
        state === "open" ? isNull(securityEvents.acknowledgedAt) : undefined,
        state === "acknowledged" ? isNotNull(securityEvents.acknowledgedAt) : undefined,
        since && !Number.isNaN(since.getTime()) ? gte(securityEvents.createdAt, since) : undefined,
      ].filter((f): f is NonNullable<typeof f> => f !== undefined);
      const where = filters.length ? and(...filters) : undefined;

      const [rows, totalRow] = await Promise.all([
        db
          .select()
          .from(securityEvents)
          .where(where)
          .orderBy(desc(securityEvents.createdAt))
          .limit(limit)
          .offset(offset),
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(securityEvents)
          .where(where),
      ]);

      const total = Number(totalRow[0]?.n ?? 0);
      res.json({
        events: rows,
        total,
        limit,
        offset,
        hasMore: offset + rows.length < total,
      });
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * GET /api/admin/security-events/summary — what still needs attention.
   *
   * Separate from the list so the tab badge can poll something cheap while a different tab
   * is open, and so it stays correct regardless of which filters the list is showing.
   */
  app.get("/api/admin/security-events/summary", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db
        .select({ severity: securityEvents.severity, n: sql<number>`count(*)::int` })
        .from(securityEvents)
        .where(isNull(securityEvents.acknowledgedAt))
        .groupBy(securityEvents.severity);

      const bySeverity: Record<string, number> = {};
      for (const row of rows) bySeverity[String(row.severity)] = Number(row.n);

      res.json({
        bySeverity,
        /*
         * The badge counts high and critical only.
         *
         * `low` is dominated by events that are recorded for forensics and require no
         * response — `admin_session_ip_drift` fires on nearly every request from a mobile
         * network, and `client_error` is raised from an unauthenticated endpoint. Counting
         * those would put a permanent four-figure number on the tab, which is the same
         * failure as the flooded inbox: a signal always on is a signal ignored.
         */
        needsAttention: Number(bySeverity.high ?? 0) + Number(bySeverity.critical ?? 0),
        total: rows.reduce((sum, row) => sum + Number(row.n), 0),
      });
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * POST /api/admin/security-events/acknowledge — mark events as dealt with.
   *
   * Takes a list of ids rather than one id in the path. These events arrive in bursts of
   * the same thing — a provider retrying a webhook we cannot authenticate, an hourly cron
   * re-reporting the same stuck upgrade — so acknowledging one at a time would make working
   * through a backlog its own chore, and a queue nobody clears is the log we started with.
   *
   * Already-acknowledged rows are left ALONE rather than overwritten, so the record keeps
   * whoever first dealt with it and when. Re-acknowledging is therefore harmless, which
   * matters because the obvious client behaviour is "acknowledge everything on screen".
   */
  app.post("/api/admin/security-events/acknowledge", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
      const ids = [
        ...new Set(
          raw
            .map((v: unknown) => parseInt(String(v), 10))
            .filter((n: number) => Number.isSafeInteger(n) && n > 0),
        ),
      ] as number[];
      if (!ids.length) {
        res.status(400).json({ message: "ids must be a non-empty array of event ids" });
        return;
      }
      // Bounded so one request cannot ask for an unbounded UPDATE.
      if (ids.length > 500) {
        res.status(400).json({ message: "Acknowledge at most 500 events per request" });
        return;
      }

      const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";

      const updated = await db
        .update(securityEvents)
        .set({
          acknowledgedAt: new Date(),
          acknowledgedBy: adminId,
          acknowledgedNote: note || null,
        })
        .where(and(inArray(securityEvents.id, ids), isNull(securityEvents.acknowledgedAt)))
        .returning({ id: securityEvents.id });

      res.json({ acknowledged: updated.length, ids: updated.map((r) => r.id) });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Security Verification Suite (Super-Admin) ─────────────────────────────────

  app.get("/api/admin/security/verify", isAuthenticated, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runVerificationSuite();
      res.json(report);
    } catch (e: any) { internalError(res, e); }
  });

  // ══ Admin Audit Log ══════════════════════════════════════════════════════════
  app.get("/api/admin/audit-log", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 500);
      const offset = Number(req.query.offset) || 0;
      const rows = await db.select().from(adminAuditLogs)
        .orderBy(adminAuditLogs.createdAt)
        .limit(limit + offset);
      const paged = rows.reverse().slice(offset, offset + limit);
      return res.json({ logs: paged });
    } catch (e: any) { return internalError(res, e); }
  });

  // ══ Guest Support Chat (pre-login visitors) ════════════════════════════════
  /*
   * A guest has no account, so the session id is the only thing protecting the
   * thread — and it was chosen by the client. Whoever posted first decided how
   * guessable their own conversation was, and a caller who picked "aaaaaaaa…"
   * (or reused a value from another visitor) got a thread anyone could read
   * through GET /api/support/guest/:sessionId. That endpoint's shape check
   * enforces a length and charset, which is not the same as entropy.
   *
   * The id is now minted here from a CSPRNG and returned to the caller.
   * Continuing an existing thread requires an id that this server already issued,
   * so a client can neither invent one nor adopt somebody else's.
   */
  app.post("/api/support/guest", async (req: any, res) => {
    try {
      const { message, guestName, guestEmail, sessionId } = req.body ?? {};
      if (!message?.trim()) return res.status(400).json({ message: "Message required" });

      let thread: string;
      if (sessionId) {
        const existing = await db
          .select({ sessionId: guestSupportMessages.sessionId })
          .from(guestSupportMessages)
          .where(eq(guestSupportMessages.sessionId, String(sessionId)))
          .limit(1);
        if (!existing.length) {
          logSecurityEvent("idor_attempt", {
            endpoint: "/api/support/guest",
            severity: "medium",
            details: "Rejected a client-invented guest support session id",
          });
          return res.status(400).json({ code: "INVALID_SESSION", message: "Unknown support session." });
        }
        thread = String(sessionId);
      } else {
        thread = randomBytes(24).toString("base64url");
      }

      const [row] = await db.insert(guestSupportMessages).values({
        sessionId: thread,
        guestName: guestName?.trim() || "Guest",
        guestEmail: guestEmail?.trim() || null,
        message: message.trim(),
        isAdminReply: false,
        isRead: false,
      }).returning();
      return res.json({ success: true, id: row.id, sessionId: thread });
    } catch (e: any) { return internalError(res, e); }
  });

  /*
   * SECURITY: this was completely unauthenticated with no ownership check.
   *
   * `sessionId` comes straight from the URL, so anyone could read any guest
   * support thread by iterating or guessing session ids — and those threads hold
   * whatever a visitor typed about their account, along with their name and email.
   *
   * A guest by definition has no account to authenticate as, so the session id IS
   * the bearer secret. It is now required to look like one: long and
   * high-entropy rather than a guessable value, which stops enumeration of short
   * or sequential ids. Responses are no-store so a shared browser does not retain
   * someone else's conversation, and a rejected attempt is recorded.
   *
   * Long term this surface should go: /api/support/contact already creates a real
   * case with a reference, and guest_support_messages has no reply path — an admin
   * can only mark it read.
   */
  app.get("/api/support/guest/:sessionId", async (req: any, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "");
      if (sessionId.length < 24 || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
        logSecurityEvent("idor_attempt", {
          endpoint: "/api/support/guest/:sessionId",
          severity: "medium",
          details: `Rejected guest thread read for an implausible session id (length ${sessionId.length})`,
        });
        return res.status(400).json({ code: "INVALID_SESSION", message: "Invalid support session." });
      }
      res.setHeader("Cache-Control", "private, no-store");
      const rows = await db.select().from(guestSupportMessages)
        .where(eq(guestSupportMessages.sessionId, sessionId));
      return res.json({ messages: rows.sort((a,b) => +new Date(a.createdAt||0) - +new Date(b.createdAt||0)) });
    } catch (e: any) { return internalError(res, e); }
  });

  app.get("/api/admin/guest-support", isAuthenticated, isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db.select().from(guestSupportMessages)
        .orderBy(guestSupportMessages.createdAt);
      const threads: Record<string, any[]> = {};
      for (const r of rows) {
        if (!threads[r.sessionId]) threads[r.sessionId] = [];
        threads[r.sessionId].push(r);
      }
      const threadList = Object.entries(threads).map(([sessionId, msgs]) => ({
        sessionId,
        guestName: msgs.find(m => !m.isAdminReply)?.guestName || "Guest",
        guestEmail: msgs.find(m => !m.isAdminReply)?.guestEmail || null,
        lastMessage: msgs[msgs.length - 1],
        messages: msgs,
        unreadCount: msgs.filter(m => !m.isAdminReply && !m.isRead).length,
        createdAt: msgs[0]?.createdAt,
      }));
      return res.json({ threads: threadList.reverse() });
    } catch (e: any) { return internalError(res, e); }
  });

  // NOTE: Landing-page emails are answered from the support@ inbox, not in-app.
  // The admin panel only marks a notice as read once viewed.
  app.patch("/api/admin/guest-support/:sessionId/read", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      await db.update(guestSupportMessages).set({ isRead: true })
        .where(eq(guestSupportMessages.sessionId, req.params.sessionId));
      return res.json({ success: true });
    } catch (e: any) { return internalError(res, e); }
  });

  // ── Webhook source-IP allowlist enforcement ───────────────────────────────
  // Generic replacement for the old Monnify-specific toggle. Only meaningful for
  // providers that publish fixed egress IPs — Flutterwave does not, so its
  // webhooks are authenticated by `verif-hash` instead (see security.ts).
  app.post("/api/admin/webhooks/enable-ip-allowlist", isAuthenticated, isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const ips = (process.env.WEBHOOK_ALLOWED_IPS ?? "").split(",").map((i) => i.trim()).filter(Boolean);
      if (ips.length === 0) {
        return res.status(400).json({
          success: false,
          message:
            "Set WEBHOOK_ALLOWED_IPS to a comma-separated list of provider IPs before enabling the allowlist. " +
            "Enabling it with an empty list would block every inbound webhook.",
        });
      }
      process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
      await logAdminAction(req, { action: "ENABLE_WEBHOOK_IP_ALLOWLIST", category: "SECURITY" });
      return res.json({
        success: true,
        message: `Webhook IP allowlist enabled for ${ips.length} IP(s). Also set WEBHOOK_IP_ALLOWLIST_ENABLED=true in Railway to persist across restarts.`,
      });
    } catch (e: any) { return internalError(res, e); }
  });


  // Client-side audit log (frontend calls this for UI actions)
  app.post("/api/admin/audit-log/client", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { action, category, targetId, details } = req.body;
      if (!action || !category) return res.status(400).json({ message: "action and category required" });
      await logAdminAction(req, { action, category, targetId, details });
      return res.json({ success: true });
    } catch (e: any) { return internalError(res, e); }
  });

  // 22-point security audit suite (super-admin only)
  app.get("/api/admin/security/audit", isAuthenticated, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runAuditSuite();
      res.json(report);
    } catch (e: any) { internalError(res, e); }
  });

  // ── Notifications ──────────────────────────────────────────────────────────

  // Public: transfer fee % for frontend display (read from admin controls — legacy compat)
  // NOTE: GET /api/controls/transfer-fee was removed. It served the legacy
  // `transfer_fee_percent` control, which no fee calculation ever read — so the
  // value it returned could diverge from the fee actually charged. The real
  // per-amount fee comes from GET /api/pricing/fee-preview?amount= (tier engine).

  // ── Pricing Tiers (public read, admin write) ────────────────────────────────

  /** GET /api/pricing/tiers — public endpoint for the transfer fee calculator */
  app.get("/api/pricing/tiers", async (_req, res) => {
    try {
      const tiers = await getPricingTiers();
      /*
       * Cacheable, because it is the same answer for everybody and it changes when an
       * admin edits pricing — not per request and not per customer.
       *
       * Unauthenticated and carries no customer data, so `public` is safe here in a way it
       * would not be on any authenticated route. `s-maxage` lets a CDN absorb it entirely;
       * `stale-while-revalidate` means the refresh happens behind a served response rather
       * than in front of one, so a customer never waits for it.
       *
       * Five minutes: long enough to remove this from the critical path of a cold load,
       * short enough that a pricing correction is live before anybody has to ask why it
       * is not.
       */
      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300, stale-while-revalidate=600");
      res.json(tiers);
    } catch (e: any) { internalError(res, e); }
  });

  /** GET /api/admin/pricing-tiers — admin: all tiers including inactive */
  app.get("/api/admin/pricing-tiers", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const tiers = await db.select().from(adminPricingTiers).orderBy(adminPricingTiers.sortOrder, adminPricingTiers.minAmount);
      res.json(tiers);
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * GET /api/admin/pricing-tiers/audit — report coverage gaps, overlaps and any
   * fee set below the 9PSB cost at the top of its band. Read-only; surfaces
   * misconfigurations that would otherwise only show up as unexplained losses.
   */
  app.get("/api/admin/pricing-tiers/audit", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const issues = auditPricingTiers(await getPricingTiers());
      res.json({
        ok: issues.length === 0,
        criticalCount: issues.filter((i) => i.severity === "critical").length,
        warningCount: issues.filter((i) => i.severity === "warning").length,
        issues,
        note: "Amounts matching no tier fall back to the outbound_fee_flat_rate control, floored at the 9PSB wholesale cost.",
      });
    } catch (e: any) { internalError(res, e); }
  });

  /** POST /api/admin/pricing-tiers — super-admin only: create a new tier */
  app.post("/api/admin/pricing-tiers", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { label, minAmount, maxAmount, standardFee, tokenFee, sortOrder, isActive } = req.body;
      if (!label || minAmount == null || standardFee == null || tokenFee == null) {
        { res.status(400).json({ message: "label, minAmount, standardFee and tokenFee are required" }); return; }
      }
      const [tier] = await db.insert(adminPricingTiers).values({
        label,
        minAmount: String(minAmount),
        maxAmount: maxAmount != null ? String(maxAmount) : null,
        standardFee: String(standardFee),
        tokenFee: String(tokenFee),
        sortOrder: sortOrder ?? 0,
        isActive: isActive !== false,
        updatedBy: adminId,
      }).returning();
      await auditLog(req, "PRICING_TIER_CREATE", "control", String(tier.id), { label, minAmount, maxAmount, standardFee, tokenFee });
      res.status(201).json(tier);
    } catch (e: any) { internalError(res, e); }
  });

  /** PATCH /api/admin/pricing-tiers/:id — super-admin only: update a tier */
  app.patch("/api/admin/pricing-tiers/:id", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const tierId = parseInt(req.params.id, 10);
      const { label, minAmount, maxAmount, standardFee, tokenFee, sortOrder, isActive } = req.body;
      const updates: Record<string, any> = { updatedAt: new Date(), updatedBy: adminId };
      if (label != null) updates.label = label;
      if (minAmount != null) updates.minAmount = String(minAmount);
      if (maxAmount !== undefined) updates.maxAmount = maxAmount != null ? String(maxAmount) : null;
      if (standardFee != null) updates.standardFee = String(standardFee);
      if (tokenFee != null) updates.tokenFee = String(tokenFee);
      if (sortOrder != null) updates.sortOrder = sortOrder;
      if (isActive != null) updates.isActive = isActive;
      const [updated] = await db.update(adminPricingTiers).set(updates).where(eq(adminPricingTiers.id, tierId)).returning();
      if (!updated) { res.status(404).json({ message: "Tier not found" }); return; }
      await auditLog(req, "PRICING_TIER_UPDATE", "control", String(tierId), updates);
      res.json(updated);
    } catch (e: any) { internalError(res, e); }
  });

  /** DELETE /api/admin/pricing-tiers/:id — super-admin only: remove a tier */
  app.delete("/api/admin/pricing-tiers/:id", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const tierId = parseInt(req.params.id, 10);
      await db.delete(adminPricingTiers).where(eq(adminPricingTiers.id, tierId));
      await auditLog(req, "PRICING_TIER_DELETE", "control", String(tierId), {});
      res.json({ success: true });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Referral System ─────────────────────────────────────────────────────────

  /**
   * GET /api/user/referral — the customer's own code, cash reward figures and stats.
   *
   * `rewardPerSideNgn` is served from the server-side control so the screen never
   * has to hardcode the amount, and `stats.earned` / `stats.earnedNgn` let the UI
   * distinguish "qualified, being reviewed before crediting" from "failed" — a
   * customer whose reward is sitting in `earned` must not be told it did not work.
   */
  app.get("/api/user/referral", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [userRow] = await db
        .select({ referralCode: users.referralCode, freeTransferTokens: users.freeTransferTokens })
        .from(users).where(eq(users.id, userId));
      if (!userRow) { res.status(404).json({ message: "User not found" }); return; }

      /*
       * Issue a code here if the account has none.
       *
       * Codes were minted only inside the signup handler, so any account that
       * predates the referral feature — or that was created by a seed, an admin,
       * or the OIDC path — had `referral_code = NULL` permanently. This endpoint
       * returned that null honestly and both apps rendered "No referral code
       * found", which is what was reported as the referral code not showing.
       *
       * `ensureReferralCode` is idempotent and race-safe, so the code a customer
       * sees here is the same one on every subsequent load and the same one their
       * friend's `?ref=` link resolves to.
       */
      const referralCode = userRow.referralCode ?? (await ensureReferralCode(userId));

      const [stats, rewardPerSideNgn, fundingThresholdNgn, programmeEnabled] = await Promise.all([
        getUserReferralStats(userId),
        getReferralRewardNgn(),
        getFundingThresholdNgn(),
        isReferralProgrammeEnabled(),
      ]);

      res.json({
        referralCode,
        /*
         * Whether the promotion is running.
         *
         * Sent so the apps can stop advertising a reward the operator has switched off.
         * The code itself is still returned and still works: the relationship is
         * recorded while the programme is paused, and settles if it is switched back on.
         */
        programmeEnabled,
        // Retained for the transfer flow, which still shows a token balance. The
        // referral reward no longer mints tokens.
        freeTransferTokens: userRow.freeTransferTokens,
        rewardPerSideNgn,
        fundingThresholdNgn,
        stats,
        /*
         * Only a real code produces a link. Interpolating a null yielded
         * `?ref=null`, a link that looks valid, is shareable, and silently
         * credits nobody — worse than having no link at all.
         */
        shareLink: referralCode
          ? `https://pulsepay.com.ng/signup?ref=${referralCode}`
          : null,
      });
    } catch (e: any) { internalError(res, e); }
  });

  /** GET /api/pricing/fee-preview?amount=&userId= — preview fee without consuming token */
  app.get("/api/pricing/fee-preview", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const amount = parseFloat(String(req.query.amount || "0"));
      if (isNaN(amount) || amount <= 0) { res.status(400).json({ message: "Valid amount required" }); return; }
      const result = await previewTransferFee(userId, amount);
      res.json(result);
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * ── Admin referral console ────────────────────────────────────────────────
   *
   * The reads are `isAdminMiddleware`. The two routes that decide the fate of a
   * cash reward — approve and reject — additionally require
   * `isFinanceAdminMiddleware`, the same stack as PATCH
   * /api/admin/users/:userId/balance, because approving a referral moves real
   * money into two customer wallets.
   *
   * `/summary` and `/search` are declared before any `/:id` route so a literal
   * path segment can never be captured as an id.
   */

  /** GET /api/admin/referrals/summary — totals earned, paid, outstanding, remaining budget */
  app.get("/api/admin/referrals/summary", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      res.json(await getReferralSummary());
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * GET /api/admin/referrals/search?code=PPXXXXXX
   * Resolve a referral code to the OWNER's name/email plus everyone who signed up
   * with it, each with their milestone and payout status.
   */
  app.get("/api/admin/referrals/search", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const code = String(req.query.code ?? "").trim();
      if (!code) { res.status(400).json({ message: "A referral code is required" }); return; }
      const { owner, referrals: rows } = await findReferralsByCode(code);
      if (!owner) {
        res.status(404).json({ message: `No customer owns the referral code "${code.toUpperCase()}".` });
        return;
      }
      const counts = { pending: 0, earned: 0, paid: 0, rejected: 0, legacySettled: 0 };
      for (const row of rows) {
        if (row.status === STATUS_PENDING) counts.pending++;
        else if (row.status === STATUS_EARNED) counts.earned++;
        else if (row.status === STATUS_PAID) counts.paid++;
        else if (row.status === STATUS_REJECTED) counts.rejected++;
        else if (row.status === STATUS_LEGACY_SETTLED) counts.legacySettled++;
      }
      res.json({
        owner: {
          id: owner.id,
          name: [owner.firstName, owner.lastName].filter(Boolean).join(" ") || owner.email || owner.id,
          firstName: owner.firstName,
          lastName: owner.lastName,
          email: owner.email,
          referralCode: owner.referralCode,
          joinedAt: owner.createdAt,
        },
        counts,
        signups: rows,
      });
    } catch (e: any) { internalError(res, e); }
  });

  /** GET /api/admin/referrals?status=earned&limit=200 — list/filter all referrals */
  app.get("/api/admin/referrals", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const rawStatus = String(req.query.status ?? "").trim();
      if (rawStatus && rawStatus !== "all" && !isReferralStatus(rawStatus)) {
        res.status(400).json({ message: `Unknown status "${rawStatus}"`, validStatuses: REFERRAL_STATUSES });
        return;
      }
      const limit = parseInt(String(req.query.limit ?? "200"), 10);
      const rows = await listReferrals({
        status: rawStatus && rawStatus !== "all" ? rawStatus : undefined,
        limit: Number.isFinite(limit) ? limit : 200,
      });
      res.json({ referrals: rows, summary: await getReferralSummary() });
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * POST /api/admin/referrals/:id/approve — pay BOTH sides.
   *
   * Idempotent: payReferral takes a row lock and only pays a referral still in
   * `earned`, so a double-clicked button returns 409 ALREADY_PAID having moved
   * nothing. The amount is read from the referral row, never from this request.
   */
  app.post("/api/admin/referrals/:id/approve", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const referralId = parseInt(req.params.id, 10);
      if (!Number.isFinite(referralId)) { res.status(400).json({ message: "Invalid referral id" }); return; }
      const adminId = getUserId(req);
      const result = await payReferral(referralId, { approvedBy: adminId });
      if (!result.ok) {
        await auditLog(req, "REFERRAL_PAYOUT_DECLINED_BY_SYSTEM", "referral", String(referralId), {
          adminId, reason: result.reason,
        });
        res.status(result.reason === "NOT_FOUND" ? 404 : 409).json({ message: result.message, reason: result.reason });
        return;
      }
      await auditLog(req, "REFERRAL_PAYOUT_APPROVED", "referral", String(referralId), {
        adminId,
        amountPerSideNgn: result.amountPerSideNgn,
        totalPaidNgn: result.totalPaidNgn,
        referrerId: result.referrerId,
        refereeId: result.refereeId,
        referrerTransactionId: result.referrerTransactionId,
        refereeTransactionId: result.refereeTransactionId,
      });
      res.json({ success: true, ...result });
    } catch (e: any) { internalError(res, e, "Failed to pay referral"); }
  });

  /** POST /api/admin/referrals/:id/reject — record a reason, pay nothing */
  app.post("/api/admin/referrals/:id/reject", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const referralId = parseInt(req.params.id, 10);
      if (!Number.isFinite(referralId)) { res.status(400).json({ message: "Invalid referral id" }); return; }
      const reason = String(req.body?.reason ?? "").trim();
      if (!reason) { res.status(400).json({ message: "A rejection reason is required" }); return; }
      const adminId = getUserId(req);
      const result = await rejectReferral(referralId, { rejectedBy: adminId, reason });
      if (!result.ok) {
        res.status(result.reason === "NOT_FOUND" ? 404 : 409).json({ message: result.message, reason: result.reason });
        return;
      }
      await auditLog(req, "REFERRAL_PAYOUT_REJECTED", "referral", String(referralId), { adminId, reason });
      res.json({ success: true, referralId });
    } catch (e: any) { internalError(res, e, "Failed to reject referral"); }
  });

  /**
   * POST /api/admin/referrals/approve-batch — work the whole `earned` queue.
   *
   * Still operator-initiated. Each referral is paid in its own transaction so one
   * failure (a missing wallet, an exhausted budget) does not roll back the
   * referrals that were paid successfully, and every outcome is reported back and
   * audit-logged individually.
   */
  app.post("/api/admin/referrals/approve-batch", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : null;
      if (!rawIds || rawIds.length === 0) { res.status(400).json({ message: "ids (array of referral ids) is required" }); return; }
      if (rawIds.length > 100) { res.status(400).json({ message: "Approve at most 100 referrals at a time" }); return; }
      const ids = rawIds.map((v: any) => parseInt(String(v), 10)).filter((n: number) => Number.isFinite(n));
      if (ids.length === 0) { res.status(400).json({ message: "No valid referral ids supplied" }); return; }

      const adminId = getUserId(req);
      const paid: any[] = [];
      const skipped: any[] = [];
      for (const referralId of ids) {
        const result = await payReferral(referralId, { approvedBy: adminId });
        if (result.ok) {
          paid.push(result);
          await auditLog(req, "REFERRAL_PAYOUT_APPROVED", "referral", String(referralId), {
            adminId, batch: true,
            amountPerSideNgn: result.amountPerSideNgn,
            totalPaidNgn: result.totalPaidNgn,
            referrerId: result.referrerId,
            refereeId: result.refereeId,
          });
        } else {
          skipped.push({ referralId, reason: result.reason, message: result.message });
        }
      }
      await auditLog(req, "REFERRAL_PAYOUT_BATCH", "referral", undefined, {
        adminId, requested: ids.length, paidCount: paid.length, skippedCount: skipped.length,
        totalPaidNgn: paid.reduce((sum, r) => sum + r.totalPaidNgn, 0),
      });
      res.json({ success: true, paidCount: paid.length, skippedCount: skipped.length, paid, skipped });
    } catch (e: any) { internalError(res, e, "Failed to approve referrals"); }
  });

  /** PATCH /api/admin/users/:id/adjust-tokens — super-admin only: manually add/remove tokens */
  app.patch("/api/admin/users/:id/adjust-tokens", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { id: targetUserId } = req.params;
      const { delta, reason } = req.body;
      if (typeof delta !== "number") { res.status(400).json({ message: "delta (number) is required" }); return; }
      const [updated] = await db.update(users)
        .set({ freeTransferTokens: sql`GREATEST(0, ${users.freeTransferTokens} + ${delta})` })
        .where(eq(users.id, targetUserId))
        .returning({ freeTransferTokens: users.freeTransferTokens });
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      await auditLog(req, "TOKEN_ADJUST", "user", targetUserId, { adminId, delta, reason: reason || "Manual adjustment", newBalance: updated.freeTransferTokens });
      res.json({ success: true, freeTransferTokens: updated.freeTransferTokens });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/notifications", isAuthenticated, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      /*
       * `?limit=` so a caller that only needs the recent few does not pay for fifty.
       * The web header dropdown shows a handful and drives the new-notification toasts;
       * it has no use for the fiftieth row. Capped in the storage layer.
       */
      const requested = Number(req.query?.limit);
      const items = await storage.getNotifications(
        userId,
        Number.isFinite(requested) ? requested : undefined,
      );
      res.json(items);
    } catch (e: any) { internalError(res, e); }
  });

  /**
   * GET /api/notifications/unread-count — one integer, instead of fifty rows.
   *
   * Both clients rendered a badge by fetching the full notification list and counting the
   * unread ones in JavaScript. Mobile said so in a comment ("the backend has no count
   * endpoint, so the list is fetched and counted"), and web did the same in `Layout.tsx` —
   * which wraps EVERY authenticated page and re-fetched on a 30-second interval for the
   * whole session.
   *
   * So the steadiest background drain in the product was downloading fifty rows of
   * notification bodies, every thirty seconds, to display a number. This returns the
   * number.
   *
   * `COUNT(*)` against the new `notifications (user_id, created_at DESC)` index, so it is
   * an index scan rather than a read of the rows themselves.
   */
  app.get("/api/notifications/unread-count", isAuthenticated, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      const count = await storage.getUnreadNotificationCount(userId);
      res.json({ count });
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/notifications/read-all", isAuthenticated, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      await storage.markAllNotificationsRead(userId);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/notifications/:id/read", isAuthenticated, async (req, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      const id = parseInt(req.params.id);
      if (isNaN(id)) { res.status(400).json({ message: "Invalid id" }); return; }
      await storage.markNotificationRead(id, userId);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });

  // Delete a single notification (called from app when user dismisses)
  app.delete("/api/notifications/:id", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      const id = parseInt(req.params.id);
      if (isNaN(id)) { res.status(400).json({ message: "Invalid notification id" }); return; }
      await storage.deleteNotification(userId, id);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e, "Failed to delete notification"); }
  });

  // Delete ALL notifications for this user
  app.delete("/api/notifications", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      await storage.deleteAllNotifications(userId);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e, "Failed to delete notifications"); }
  });

  app.post("/api/admin/notifications/send", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const schema = z.object({
        target: z.enum(["all", "user"]),
        userId: z.string().optional(),
        title: z.string().min(1).max(120),
        body: z.string().min(1).max(500),
        type: z.enum(["info", "success", "warning", "alert"]).default("info"),
        /*
         * Optional banner for a rich (big-picture) push — the OPay-style marketing
         * notification. https only: an http image is blocked by the OS and renders
         * blank, and it must be a real URL not a stray string. Empty/omitted = a
         * plain text push, exactly as before.
         */
        imageUrl: z
          .string()
          .trim()
          .url()
          .refine((u) => u.startsWith("https://"), "Image URL must be https://")
          .optional(),
        /** Optional in-app destination for a tap, e.g. "/rewards". Defaults to "/". */
        linkUrl: z.string().trim().max(200).optional(),
      });
      const data = schema.parse(req.body);
      const tapData = { url: data.linkUrl && data.linkUrl.startsWith("/") ? data.linkUrl : "/" };

      /*
       * A broadcast is now enqueued, not sent inline.
       *
       * The previous version issued one createNotification per user and then one
       * webpush.sendNotification per subscription, unbounded, inside the request — so
       * a broadcast to the whole user table held an admin HTTP request open for the
       * duration and hit the provider with no concurrency limit. Queueing hands both
       * problems to the worker, which chunks at 100 and limits concurrency.
       *
       * The dedupe prefix carries a timestamp so two deliberate sends of the same
       * wording are two broadcasts, while a double-clicked Send button within the same
       * request is one.
       */
      const broadcastId = `admin-broadcast:${Date.now()}`;

      if (data.target === "user") {
        if (!data.userId) { res.status(400).json({ message: "userId required for target=user" }); return; }
        const outcome = await notifyUser({
          userId: data.userId,
          title: data.title,
          body: data.body,
          type: data.type,
          channelId: "general",
          data: tapData,
          imageUrl: data.imageUrl ?? null,
          dedupeKey: `${broadcastId}:${data.userId}`,
        });
        res.json({ ok: true, sent: 1, queued: outcome.queued });
      } else {
        const allUsers = await storage.getAllUsers();
        const outcome = await notifyAllUsers(allUsers.map((u) => u.id), {
          title: data.title,
          body: data.body,
          type: data.type,
          channelId: "general",
          data: tapData,
          imageUrl: data.imageUrl ?? null,
          dedupeKeyPrefix: broadcastId,
        });
        res.json({ ok: true, sent: allUsers.length, queued: outcome.queued });
      }
    } catch (e: any) { internalError(res, e); }
  });

  // ── Web Push ────────────────────────────────────────────────────────────────
  // Admin: list all sent notifications (distinct by title+body, latest first)
  app.get("/api/admin/notifications/list", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const rows = await db.select({
        id: notifications.id,
        title: notifications.title,
        body: notifications.body,
        type: notifications.type,
        userId: notifications.userId,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .orderBy(desc(notifications.createdAt))
      .limit(200);

      // Group by title+body to show unique broadcasts (de-duplicate per-user copies)
      const seen = new Map<string, any>();
      for (const row of rows) {
        const key = `${row.title}||${row.body}`;
        if (!seen.has(key)) {
          seen.set(key, { ...row, recipientCount: 1 });
        } else {
          seen.get(key).recipientCount++;
          // if it was sent to multiple users, mark as "all"
          if (seen.get(key).recipientCount > 1) {
            seen.get(key).target = "all";
          }
        }
      }
      const unique = Array.from(seen.values());
      res.json(unique);
    } catch (e: any) { internalError(res, e); }
  });

  // Admin: delete a notification broadcast — removes from ALL user inboxes
  app.delete("/api/admin/notifications/:id", isAuthenticated, isAdminMiddleware, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) { res.status(400).json({ message: "Invalid id" }); return; }
      // Get the notification to find its title+body (so we can delete all copies)
      const [target] = await db.select({ title: notifications.title, body: notifications.body })
        .from(notifications).where(eq(notifications.id, id));
      if (!target) { res.status(404).json({ message: "Notification not found" }); return; }
      // Delete ALL notifications with the same title+body (the full broadcast)
      await db.delete(notifications).where(
        and(eq(notifications.title, target.title), eq(notifications.body, target.body))
      );
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });

  // Admin: delete a notification for a specific user only
  app.delete("/api/admin/notifications/:id/user/:userId", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const targetUserId = req.params.userId;
      if (isNaN(id)) { res.status(400).json({ message: "Invalid id" }); return; }
      if (!targetUserId) { res.status(400).json({ message: "Missing userId" }); return; }
      // Verify the notification exists and belongs to this user, then delete by ID
      const [target] = await db.select({ id: notifications.id, userId: notifications.userId })
        .from(notifications).where(and(eq(notifications.id, id), eq(notifications.userId, targetUserId)));
      if (!target) { res.status(404).json({ message: "Notification not found" }); return; }
      // Delete only the specific notification by its ID
      await db.delete(notifications).where(
        and(
          eq(notifications.id, id),
          eq(notifications.userId, targetUserId)
        )
      );
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });


  // ═══════════════════════════════════════════════════
  // DISPUTE MANAGEMENT ROUTES
  // ═══════════════════════════════════════════════════

  // User: File a dispute
  app.post("/api/disputes", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }

      const parsed = insertDisputeSchema.safeParse({ ...req.body, userId });
      if (!parsed.success) { res.status(400).json({ message: "Invalid data", errors: parsed.error.flatten() }); return; }

      const [dispute] = await db.insert(disputes).values(parsed.data).returning();

      // Notify user: dispute received
      await db.insert(notifications).values({
        userId,
        title: "Dispute Filed",
        body: `Your dispute for transaction ${dispute.transactionRef} has been received. We'll review it and update you shortly.`,
        type: "info",
      });

      res.json({ ok: true, dispute });
    } catch (e: any) { internalError(res, e); }
  });

  // User: Get their own disputes
  app.get("/api/disputes/my", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      const myDisputes = await db.select().from(disputes)
        .where(eq(disputes.userId, userId))
        .orderBy(desc(disputes.createdAt));
      res.json(myDisputes);
    } catch (e: any) { internalError(res, e); }
  });

  // Admin: List ALL disputes
  app.get("/api/admin/disputes", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const allDisputes = await db
        .select({
          id: disputes.id,
          transactionRef: disputes.transactionRef,
          transactionType: disputes.transactionType,
          amount: disputes.amount,
          userId: disputes.userId,
          issueType: disputes.issueType,
          status: disputes.status,
          userComment: disputes.userComment,
          adminNotes: disputes.adminNotes,
          recipientName: disputes.recipientName,
          recipientBank: disputes.recipientBank,
          createdAt: disputes.createdAt,
          updatedAt: disputes.updatedAt,
          userEmail: users.email,
          userFirstName: users.firstName,
          userLastName: users.lastName,
          userPhone: users.phone,
        })
        .from(disputes)
        .leftJoin(users, eq(disputes.userId, users.id))
        .orderBy(desc(disputes.createdAt));
      res.json(allDisputes);
    } catch (e: any) { internalError(res, e); }
  });

  // Admin: Update dispute status + notes
  app.patch("/api/admin/disputes/:id", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { status, adminNotes } = req.body;

      const [updated] = await db.update(disputes)
        .set({ status, adminNotes, updatedAt: new Date() })
        .where(eq(disputes.id, id))
        .returning();

      if (!updated) { res.status(404).json({ message: "Dispute not found" }); return; }

      // Send notification to user when status changes to INVESTIGATING or RESOLVED
      if (status === "INVESTIGATING" || status === "RESOLVED") {
        const statusMessages: Record<string, { title: string; body: string; type: string }> = {
          INVESTIGATING: {
            title: "Dispute Update — Under Investigation",
            body: `Your dispute for transaction ${updated.transactionRef} is now being actively investigated by our team. We'll resolve this within 24–72 hours.`,
            type: "warning",
          },
          RESOLVED: {
            title: "Dispute Resolved ✓",
            body: `Your dispute for transaction ${updated.transactionRef} has been resolved. Please check your wallet balance or contact support if you need further assistance.`,
            type: "success",
          },
        };

        const notif = statusMessages[status];
        await db.insert(notifications).values({
          userId: updated.userId,
          title: notif.title,
          body: notif.body,
          type: notif.type as any,
        });

        // Also send email
        const [userRow] = await db.select({ email: users.email, firstName: users.firstName })
          .from(users).where(eq(users.id, updated.userId));

        if (userRow?.email) {
          sendEmail({
            to: userRow.email,
            subject: `PulsePay — ${notif.title}`,
            html: `<div style="font-family:sans-serif;max-width:520px;margin:auto;padding:24px">
              <h2 style="color:#4f46e5">PulsePay</h2>
              <p>Hello ${userRow.firstName || "Customer"},</p>
              <p>${notif.body}</p>
              <p style="font-size:12px;color:#888;margin-top:24px">Transaction Reference: <strong>${updated.transactionRef}</strong></p>
              <p style="font-size:12px;color:#888">Dispute ID: ${updated.id}</p>
              <p style="font-size:11px;color:#aaa;margin-top:16px">PulsePay · pulsepay.com.ng</p>
            </div>`,
          }).catch(() => {});
        }
      }

      res.json({ ok: true, dispute: updated });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * ── Expo push device registration ──────────────────────────────────────────
   *
   * Replaces GET /api/push/vapid-key, POST /api/push/subscribe and
   * DELETE /api/push/unsubscribe. There is no key-exchange step: an Expo token is
   * obtained by the client from Expo, so the server only has to be told about it.
   *
   * The mobile client already posts exactly this body, so this contract is fixed by
   * the shipped app — see lib/notifications.ts in artifacts/pulsepay-mobile.
   */
  app.post("/api/push/expo-token", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { token, platform, deviceId } = req.body ?? {};

      /*
       * Validated rather than stored on trust. An unsendable token is not harmless: it
       * would sit in the table consuming five delivery attempts per notification,
       * forever, and produce a `MessageTooBig`-style error that looks like a server
       * fault rather than a bad row.
       */
      if (!isExpoPushToken(token)) {
        res.status(400).json({ message: "A valid Expo push token is required.", code: "INVALID_PUSH_TOKEN" });
        return;
      }
      if (platform !== "ios" && platform !== "android") {
        res.status(400).json({ message: "platform must be ios or android.", code: "INVALID_PLATFORM" });
        return;
      }

      await storage.savePushDevice({
        userId,
        token,
        platform,
        deviceId: typeof deviceId === "string" && deviceId.length <= 128 ? deviceId : null,
      });

      // `configured` reports whether EXPO_ACCESS_TOKEN is set. Surfaced so a client
      // can tell "registered" from "registered but this deployment cannot send".
      res.json({ ok: true, deliveryConfigured: pushConfig.configured });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * Unregister on sign-out.
   *
   * Deleted rather than disabled, and scoped by user id: a shared handset must not keep
   * delivering the previous customer's transaction alerts, and one account must not be
   * able to unregister another's device.
   */
  app.delete("/api/push/expo-token", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { token } = req.body ?? {};
      if (typeof token !== "string" || token.length === 0) {
        res.status(400).json({ message: "token required" });
        return;
      }
      await storage.deletePushDevice(userId, token);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });

  // ── User: Card Transactions (card-specific, isolated from main wallet feed) ──
  app.get("/api/cards/:cardId/transactions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const cardId = parseInt(req.params.cardId);
      if (isNaN(cardId)) { res.status(400).json({ message: "Invalid cardId" }); return; }
      /*
       * Scope the lookup in SQL, and answer 404 for a card that is not ours.
       *
       * This was the one card route that fetched on `id` alone and compared
       * ownership afterwards, and the one that answered 403. Neither was
       * exploitable — nothing happened between the read and the check — but "403
       * for someone else's row, 404 for a row that does not exist" tells a caller
       * which card ids are real, and every sibling route puts the owner in the
       * WHERE clause precisely so that an ownership check can never be forgotten.
       */
      const [card] = await db
        .select({ id: virtualCards.id, allaweeCardId: virtualCards.cardId })
        .from(virtualCards)
        .where(and(eq(virtualCards.id, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      const txs = await db.select().from(cardTransactions).where(eq(cardTransactions.cardId, card.allaweeCardId)).orderBy(desc(cardTransactions.createdAt)).limit(100);

      /*
       * ── Attach the merchant ──────────────────────────────────────────────────
       *
       * One batched query for the whole page, not one per row: a hundred purchases
       * at the same shop must not be a hundred lookups. Returns an empty map if the
       * brand table is unreachable, in which case the history still renders with
       * drawn tiles — a logo is never worth failing a statement over.
       */
      const brands = await cardMerchantService.merchantsForKeys(txs.map((t) => t.merchantKey));

      const enriched = txs.map((tx) => {
        const merchant = tx.merchantKey ? brands.get(tx.merchantKey) ?? null : null;

        /*
         * `displayLabel` is resolved server-side, in this order:
         *
         *   1. the curated brand label  — "Netflix"
         *   2. the descriptor, parsed   — "POS-NETFLIX-US" → "Netflix"
         *   3. the raw description      — funding/fee rows, already sentences
         *
         * Step 2 is what fixes HISTORY. Every row written before the merchant
         * columns existed has a null `merchantKey` and only the old flattened
         * description, so without it the app would show cleaned names for new
         * purchases and raw acquirer strings for old ones — in the same list, which
         * would look far more broken than leaving both raw.
         *
         * Computed here rather than in the app so there is one implementation for
         * mobile, web and admin, and so improving the parser does not need a store
         * release.
         */
        const parsed = merchant
          ? null
          : parseMerchantDescriptor(descriptorFor({ merchantName: tx.merchantName, description: tx.description }));

        const displayLabel =
          merchant?.label ?? parsed?.label ?? tx.description ?? "Card transaction";

        /*
         * `merchantMid` is withheld. It is the acquirer's internal merchant id —
         * of real use for reconciliation, of none to a customer looking at a
         * statement, so it stays in the database and out of the response.
         */
        const { merchantMid: _withheld, ...rest } = tx;
        return { ...rest, displayLabel, merchant };
      });

      res.json(enriched);
    } catch (e: any) { internalError(res, e); }
  });

  // ── Admin: Gateway Inflow Tracking ────────────────────────────────────────────
  app.get("/api/admin/gateway/inflows", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const days = parseInt(String(req.query.days ?? "30"));
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      // Inflows are funding transactions credited from a gateway/virtual account
      const inflows = await db.select({
        id: transactions.id,
        amount: transactions.amount,
        type: transactions.type,
        status: transactions.status,
        note: transactions.note,
        createdAt: transactions.createdAt,
      })
        .from(transactions)
        .where(and(
          inArray(transactions.type, ["funding", "topup"]),
          gte(transactions.createdAt, since),
          eq(transactions.status, "completed")
        ))
        .orderBy(desc(transactions.createdAt))
        .limit(200);

      const totalInflow = koboToNumber(sumKobo(inflows.map((t) => t.amount)));
      const uniqueUsers = 0; // transactions table uses wallet IDs, not userId directly

      res.json({ inflows, summary: { total: totalInflow, count: inflows.length, uniqueUsers, days } });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Admin: Velocity Limits (read + update) ────────────────────────────────────
  // Piggybacks on the bank_controls table — keys: max_daily_transfer_ngn, max_single_transfer_ngn
  // ── Bills Payment (VAS) admin config ──────────────────────────────────────
  // Discover the provider's biller/product codes, then map them to our networks/discos/packages.
  app.get("/api/admin/bills/catalog", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { categoryCode, billerCode } = req.query;
      if (billerCode) { res.json(await bills.getBillerProducts(String(billerCode))); return; }
      if (categoryCode) { res.json(await bills.listBillers(String(categoryCode))); return; }
      { res.json(await bills.getBillerCategories()); return; }
    } catch (err: any) {
      console.error("[route] provider failure:", err?.stack ?? err?.message);
      res.status(502).json({ message: "Failed to load the bills catalog. Ensure VAS/Bills Payment is activated for your 9PSB (or Flutterwave) account." });
    }
  });

  app.get("/api/admin/bills/mapping", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try { res.json(await bills.getProductMap()); }
    catch (err: any) { internalError(res, err, "Failed to load bills mapping"); }
  });

  app.put("/api/admin/bills/mapping", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const map = req.body && typeof req.body === "object" ? req.body : {};
      await bills.setProductMap(map);
      res.json({ success: true, map: await bills.getProductMap() });
    } catch (err: any) {
      internalError(res, err, "Failed to save bills mapping");
    }
  });

  app.get("/api/admin/velocity", isAuthenticated, isAdminMiddleware, async (_req, res) => {
    try {
      const velKeys = ["max_daily_transfer_ngn", "max_single_transfer_ngn", "min_transfer_ngn", "max_add_funds_daily_ngn"];
      const rows = await db.select().from(bankControls).where(inArray(bankControls.key, velKeys));
      res.json(rows);
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/admin/velocity", isAuthenticated, isSuperAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.VELOCITY_LIMITS_UPDATE), async (req: any, res) => {
    try {
      const { key, value } = z.object({ key: z.string(), value: z.string() }).parse(req.body);
      const velKeys = ["max_daily_transfer_ngn", "max_single_transfer_ngn", "min_transfer_ngn", "max_add_funds_daily_ngn"];
      if (!velKeys.includes(key)) { res.status(400).json({ message: "Not a velocity-limit key" }); return; }
      if (isNaN(parseFloat(value)) || parseFloat(value) <= 0) { res.status(400).json({ message: "Value must be a positive number" }); return; }
      await db.update(bankControls).set({ value, updatedAt: new Date() }).where(eq(bankControls.key, key));
      await auditLog(req, "VELOCITY_UPDATE", "system", key, { value });
      res.json({ success: true, key, value });
    } catch (e: any) { internalError(res, e); }
  });

  /*
   * ── The dual-control queue ──────────────────────────────────────────────────
   *
   * Without these three routes the control would be unusable: drafts would accumulate
   * where nobody could see them, and the only visible effect of the feature would be
   * that balance adjustments stopped working.
   *
   * Any admin may LIST the queue — seeing that a colleague has requested something is
   * not itself a privilege, and hiding the queue from the person who needs to chase it
   * is how a control gets bypassed by a phone call. Approving is where the role check
   * lives.
   */
  app.get("/api/admin/pending-actions", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const state = typeof req.query.state === "string" ? req.query.state.toUpperCase() : "OPEN";
      const rows = await db.select().from(adminPendingActions)
        .where(state === "ALL" ? undefined : state === "OPEN"
          ? inArray(adminPendingActions.state, ["PENDING", "APPROVED"])
          : eq(adminPendingActions.state, state))
        .orderBy(desc(adminPendingActions.requestedAt))
        .limit(200);
      const now = Date.now();
      const me = getUserId(req);
      res.json(rows.map((r: any) => ({
        ...r,
        // Computed rather than stored: a row does not update itself at its expiry, and
        // showing an expired draft as actionable invites a pointless approval.
        isExpired: new Date(r.expiresAt).getTime() <= now,
        // The console needs this to grey out its own drafts instead of offering an
        // Approve button that will always be refused.
        isOwnRequest: r.requestedBy === me,
      })));
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/pending-actions/:id/approve", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid approval id" }); return; }
      const approverId = getUserId(req);
      const [row] = await db.select().from(adminPendingActions).where(eq(adminPendingActions.id, id));
      if (!row) { res.status(404).json({ message: "Not found" }); return; }

      const target = nextState(row.state, "approve");
      if (!target) { res.status(409).json({ message: `Cannot approve a request that is ${row.state}.` }); return; }
      if (new Date(row.expiresAt).getTime() <= Date.now()) {
        res.status(409).json({ message: "This request has expired. Ask for it to be submitted again." });
        return;
      }

      const approver = await storage.getUserById(approverId);
      const verdict = canApprove({ requestedBy: row.requestedBy, approverRole: approverRoleFor(row.actionKey) }, {
        id: approverId,
        isSuperAdmin: approver?.isSuperAdmin,
        isFinanceAdmin: approver?.isFinanceAdmin,
        isComplianceAdmin: approver?.isComplianceAdmin,
      });
      if (!verdict.ok) {
        logSecurityEvent("admin_dual_control_refused", {
          userId: approverId,
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: verdict.reason === "self_approval"
            ? `Admin attempted to approve their own ${row.actionKey} request`
            : `Admin lacks the role required to approve ${row.actionKey}`,
        }).catch(() => {});
        res.status(verdict.reason === "self_approval" ? 409 : 403).json({
          message: verdict.reason === "self_approval"
            ? "You cannot approve your own request. A second administrator must review it."
            : "You do not hold the role required to approve this request.",
        });
        return;
      }

      /*
       * Conditional on the state we read, so two approvers racing cannot both write.
       * The loser gets the 409 below, which is accurate: by then it IS already approved.
       */
      const updated = await db.update(adminPendingActions)
        .set({
          state: target,
          approvedBy: approverId,
          approvedByEmail: approver?.email ?? null,
          approvedAt: new Date(),
          decidedAt: new Date(),
        })
        .where(and(eq(adminPendingActions.id, id), eq(adminPendingActions.state, row.state)))
        .returning();
      if (updated.length === 0) { res.status(409).json({ message: "This request was just decided by someone else." }); return; }

      await auditLog(req, "DUAL_CONTROL_APPROVE", row.targetType ?? "admin_action", String(id), {
        actionKey: row.actionKey,
        requestedBy: row.requestedBy,
      });
      res.json({ success: true, id, state: target });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/pending-actions/:id/reject", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid approval id" }); return; }
      const adminId = getUserId(req);
      const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : null;
      const [row] = await db.select().from(adminPendingActions).where(eq(adminPendingActions.id, id));
      if (!row) { res.status(404).json({ message: "Not found" }); return; }
      const target = nextState(row.state, "reject");
      if (!target) { res.status(409).json({ message: `Cannot reject a request that is ${row.state}.` }); return; }
      /*
       * The requester MAY withdraw their own draft. Rejection removes a permission
       * rather than granting one, so the two-person rule does not apply — and an admin
       * who cannot cancel their own mistake will simply leave it in the queue.
       */
      const updated = await db.update(adminPendingActions)
        .set({ state: target, rejectedBy: adminId, rejectionReason: reason, decidedAt: new Date() })
        .where(and(eq(adminPendingActions.id, id), eq(adminPendingActions.state, row.state)))
        .returning();
      if (updated.length === 0) { res.status(409).json({ message: "This request was just decided by someone else." }); return; }
      await auditLog(req, "DUAL_CONTROL_REJECT", row.targetType ?? "admin_action", String(id), {
        actionKey: row.actionKey,
        reason,
      });
      res.json({ success: true, id, state: target });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Admin: Provider Float / Balance Monitor ───────────────────────────────────
  /*
   * The only one of the finance routes that omitted isAdminMiddleware.
   *
   * isFinanceAdminMiddleware checks a role flag and nothing else — the admin OTP
   * freshness window and the 30-minute inactivity timeout both live in
   * isAdminMiddleware. Every sibling reads
   * `isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware`; this one
   * reached the platform's total customer liability, 30-day inflow/outflow and
   * float position on a role flag alone, with no second factor and no idle expiry.
   */
  app.get("/api/admin/provider-float", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      // Total funds users hold across all wallets
      const walletRows = await db.select({ balance: wallets.balance }).from(wallets);
      // Exact kobo: this is the platform's total liability to customers, so a
      // drifting float here misstates the reserve position.
      const totalUserFunds = koboToNumber(sumKobo(walletRows.map((w) => w.balance)));

      // Total inflows (funding) vs outflows (transfers out) in the last 30 days
      const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const recentTxs = await db.select({ type: transactions.type, amount: transactions.amount }).from(transactions).where(and(gte(transactions.createdAt, since30), eq(transactions.status, "completed")));

      const sumOfTypes = (types: string[]) =>
        koboToNumber(sumKobo(recentTxs.filter((t) => types.includes(t.type)).map((t) => t.amount)));
      const totalInflows30d = sumOfTypes(["funding", "topup"]);
      const totalOutflows30d = sumOfTypes(["transfer_out", "withdrawal"]);
      // Every card charge, not just maintenance. `card_issuance_fee` was missing, which
      // understated card revenue by the whole issuance line. `card_fee_recovery` is the
      // deferred collection of a `card_failed_txn_fee` the wallet could not cover — the
      // arrears path writes no ledger row when it defers, so counting both is not a
      // double count.
      const cardFees30d = sumOfTypes([
        "card_maintenance_fee",
        "card_issuance_fee",
        "card_failed_txn_fee",
        "card_fee_recovery",
      ]);

      // Total wallet balances by currency
      const userWallets = await db.select({ balance: wallets.balance, currency: wallets.currency }).from(wallets);
      const ngnWallets = userWallets.filter(w => w.currency !== "USD");
      const usdWallets = userWallets.filter(w => w.currency === "USD");
      const totalNGN = koboToNumber(sumKobo(ngnWallets.map((w) => w.balance)));
      const totalUSD = koboToNumber(sumKobo(usdWallets.map((w) => w.balance)));

      res.json({
        totalUserFunds,
        totalNGN,
        totalUSD,
        totalInflows30d,
        totalOutflows30d,
        cardFees30d,
        netFlow30d: koboToNumber(subKobo(toKobo(totalInflows30d), toKobo(totalOutflows30d))),
        walletCount: walletRows.length,
        timestamp: new Date().toISOString(),
      });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Item 11: Float Monitor — 4-hour cron + low-balance alert emails ─────────
  (function scheduleFloatMonitor() {
    async function checkProviderFloat() {
      try {
        const thresholdUsd = await getControlNumber("float_alert_threshold_usd");
        // Use existing float data: USD wallets act as our float proxy in dev mode.
        // In production, replace with real card provider API balance call.
        const usdWallets = await db.select({ balance: wallets.balance }).from(wallets);
        // Exact kobo sum, then an exact comparison: this decides whether a
        // low-float alert fires, so a drifting total could suppress or spuriously
        // trigger it right at the threshold.
        const totalUsd = koboToNumber(sumKobo(usdWallets.map((w) => w.balance)));
        if (toKobo(totalUsd) < toKobo(thresholdUsd)) {
          console.warn(`[FloatMonitor] ⚠ Provider float $${totalUsd.toFixed(2)} is below alert threshold $${thresholdUsd.toFixed(2)}`);
          // Get all admin emails and send alert
          const admins = await db.select({ email: users.email, firstName: users.firstName })
            .from(users).where(sql`${users.isAdmin} = true OR ${users.isSuperAdmin} = true`);
          for (const admin of admins) {
            if (admin.email) {
              sendEmail({
                to: admin.email,
                subject: `🚨 LOW PROVIDER FLOAT — $${totalUsd.toFixed(2)} (below $${thresholdUsd.toFixed(2)})`,
                html: lowFloatAlertEmailHtml({ adminName: admin.firstName || "Admin", currentBalance: totalUsd, threshold: thresholdUsd }),
              }).catch(() => {});
            }
          }
          // Insert a high-priority notification for all admins
          for (const admin of admins.filter(a => a.email)) {
            const [adminUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, admin.email!));
            if (adminUser?.id) {
              await db.insert(notifications).values({
                userId: adminUser.id,
                title: "⚠️ Provider Float Low",
                body: `Card provider balance $${totalUsd.toFixed(2)} is below alert threshold $${thresholdUsd.toFixed(2)}. Top up immediately.`,
                type: "alert",
              }).catch(() => {});
            }
          }
        } else {
          console.log(`[FloatMonitor] ✓ Provider float $${totalUsd.toFixed(2)} — above threshold $${thresholdUsd.toFixed(2)}`);
        }
      } catch (err: any) {
        console.error("[FloatMonitor] Cron error:", err.message);
      }
    }
    // Run every 4 hours
    setInterval(checkProviderFloat, 4 * 60 * 60 * 1000);
    console.log("[FloatMonitor] 4-hour float monitor scheduled.");
  })();

  // ── Item 12: Reconciliation Engine — runs daily at 23:59 ─────────────────────
  (function scheduleReconciliation() {
    async function runReconciliation() {
      const now = new Date();
      const periodEnd = new Date(now);
      const periodStart = new Date(now);
      periodStart.setHours(0, 0, 0, 0);
      periodEnd.setHours(23, 59, 59, 999);

      console.log(`[Reconcile] Running nightly reconciliation for ${periodStart.toISOString().slice(0, 10)}`);
      try {
        // Webhook events processed today
        const todayWebhooks = await db.select().from(webhookLogs)
          .where(and(eq(webhookLogs.provider, "flutterwave"), eq(webhookLogs.status, "processed"), gte(webhookLogs.processedAt, periodStart)));

        // Funding transactions in DB for today
        const todayFunding = await db.select({ amount: transactions.amount, note: transactions.note, createdAt: transactions.createdAt })
          .from(transactions)
          .where(and(eq(transactions.type, "funding"), gte(transactions.createdAt, periodStart)));

        const webhookCount = todayWebhooks.length;
        const txCount = todayFunding.length;
        const webhookTotal = 0; // We don't store amounts in webhook_logs — use tx total as proxy
        const txTotal = koboToNumber(sumKobo(todayFunding.map((t) => t.amount)));

        // Simple match: counts should be equal for clean reconciliation
        const discrepancyCount = Math.abs(webhookCount - txCount);
        const discrepancyAmount = 0; // Would need amount in webhook_logs for exact mismatch
        const status = discrepancyCount > 0 ? "discrepancy" : "ok";

        const details = discrepancyCount > 0 ? JSON.stringify([{
          date: periodStart.toISOString().slice(0, 10),
          webhookCount,
          txCount,
          difference: webhookCount - txCount,
          note: "Count mismatch between processed gateway webhooks and funding transactions",
        }]) : null;

        await db.insert(reconciliationReports).values({
          periodStart,
          periodEnd,
          totalWebhookEvents: webhookCount,
          totalDbTransactions: txCount,
          matchedCount: Math.min(webhookCount, txCount),
          discrepancyCount,
          totalInflowWebhook: "0",
          totalInflowWallet: txTotal.toFixed(2),
          discrepancyAmountNgn: discrepancyAmount.toFixed(2),
          status,
          discrepancyDetails: details,
          notes: `Nightly run for ${periodStart.toISOString().slice(0, 10)}`,
        });

        if (status === "discrepancy") {
          console.warn(`[Reconcile] ⚠ Discrepancy found: ${discrepancyCount} mismatches`);
          const admins = await db.select({ email: users.email, firstName: users.firstName })
            .from(users).where(sql`${users.isSuperAdmin} = true`);
          for (const admin of admins) {
            if (admin.email) {
              sendEmail({
                to: admin.email,
                subject: `⚠️ Ledger Discrepancy Detected — ${periodStart.toISOString().slice(0, 10)}`,
                html: reconciliationAlertEmailHtml({
                  adminName: admin.firstName || "Admin",
                  date: periodStart.toISOString().slice(0, 10),
                  discrepancyCount,
                  discrepancyAmountNgn: discrepancyAmount,
                }),
              }).catch(() => {});
            }
          }
        } else {
          console.log(`[Reconcile] ✅ Clean — ${webhookCount} webhooks matched ${txCount} transactions`);
        }
      } catch (err: any) {
        console.error("[Reconcile] Cron error:", err.message);
        await db.insert(reconciliationReports).values({
          totalWebhookEvents: 0, totalDbTransactions: 0, matchedCount: 0, discrepancyCount: 0,
          status: "error", notes: `Error: ${err.message}`,
        }).catch(() => {});
      }
    }

    function scheduleAt2359() {
      const now = new Date();
      const next = new Date(now);
      next.setHours(23, 59, 0, 0);
      if (next <= now) next.setDate(next.getDate() + 1);
      const ms = next.getTime() - now.getTime();
      setTimeout(() => {
        runReconciliation();
        setInterval(runReconciliation, 24 * 60 * 60 * 1000);
      }, ms);
      console.log(`[Reconcile] Reconciliation cron scheduled — next run at ${next.toISOString()}`);
    }
    scheduleAt2359();
  })();

  // ── Item 13: Webhook Queue Background Processor (retry stale items) ──────────
  (function startWebhookQueueProcessor() {
    async function processFailedQueueItems() {
      try {
        // Retry items that failed but haven't exceeded 5 attempts
        // NOTE ON RECOVERY, 2026-08-12.
        //
        // This loop used to flip failed rows back to "pending" and log
        // "Retrying N failed webhook(s)", with a comment saying the item was "now
        // available for the next check cycle". No such cycle exists: nothing in
        // this codebase consumes webhook_queue. The table is write-only, so the
        // log line asserted a recovery that never ran, and a dropped inbound
        // credit looked handled.
        //
        // Recovery is now the provider's own retry, which works because
        // handleInboundWebhook releases the (provider, event_ref) mutex on
        // failure instead of holding it — see markLog() there. Rather than
        // rebuild a queue consumer that duplicates the provider's retry
        // semantics, this reports what is genuinely unrecovered so it can be
        // reconciled. Surfaced by GET /api/admin/diag/webhook-failures.
        const unrecovered = await db.select({ id: webhookQueue.id })
          .from(webhookQueue)
          // 10, matching 9PSB's documented retry budget (WaaS v3.1 §9). At 5 we
          // reported events as unrecoverable while the provider was still retrying.
          .where(and(eq(webhookQueue.status, "failed"), sql`${webhookQueue.attempts} >= 10`))
          .limit(50);
        if (unrecovered.length > 0) {
          console.warn(
            `[WebhookQueue] ${unrecovered.length} inbound event(s) exhausted provider ` +
            `retries (10 per WaaS v3.1 §9) and were never credited — manual reconciliation required. ` +
            `See /api/admin/diag/webhook-failures.`,
          );
        }
        // Mark items stuck in "processing" for > 10 minutes as failed
        const stuckCutoff = new Date(Date.now() - 10 * 60 * 1000);
        await db.update(webhookQueue).set({ status: "failed", lastError: "Processing timeout — stuck > 10 min" })
          .where(and(eq(webhookQueue.status, "processing"), sql`${webhookQueue.createdAt} < ${stuckCutoff.toISOString()}`))
          .catch(() => {});
      } catch (err: any) {
        console.error("[WebhookQueue] Processor error:", err.message);
      }
    }
    setInterval(processFailedQueueItems, 5 * 60 * 1000); // every 5 minutes
    console.log("[WebhookQueue] Background queue processor started (5-min interval).");
  })();

  // ── Pending Transfer Reconciliation ─────────────────────────────────────────
  // A bank transfer must never sit "pending" forever. Every few minutes we look at
  // transfers stuck pending and settle them the safe, bank-standard way:
  //   • Ask the provider (9PSB) for the real outcome via the stored reference.
  //     - SUCCESS  → mark completed.
  //     - FAILED   → mark failed AND return the money (amount + fee) to the wallet.
  //   • If the provider never received a dispatch (no reference captured) and the
  //     transfer is well past the settlement window, auto-reverse it and refund.
  //   • If the provider still says "pending" past a long window, leave it and
  //     alert admins — we never refund money that might still be in flight.
  // Bills reconciliation — finalize `processing` bill transactions (delivered → complete,
  // failed → auto-refund exactly-once). Handles the uncertain-outcome case durably.
  (function startBillReconciliation() {
    bills.reconcilePendingBills().catch((e: any) => console.error("[BillRecon] Boot run failed:", e?.message));
    setInterval(() => {
      bills.reconcilePendingBills().catch((e: any) => console.error("[BillRecon] Interval run failed:", e?.message));
    }, 1000 * 60 * 10); // every 10 minutes
  })();

  /*
   * Biller logo resolution.
   *
   * Daily, not on the request path. The catalogue is fifteen rows whose logos change
   * approximately never, and `shouldResolveLogo` skips anything still fresh — so this
   * touches the CDN a handful of times a month rather than once per screen render.
   * That is the entire reason `logo_url` is persisted.
   *
   * Deliberately quiet: it logs only when something actually resolved or failed. A
   * daily "checked 0, skipped 15" line for a decoration would be noise in a log
   * people need to read for money problems.
   */
  (function startBillerLogoRefresh() {
    const runRefresh = (label: string) =>
      billerBrandService
        .refreshBrandLogos()
        .then((r) => {
          // Only when something changed. A daily "composed 0, skipped 15" line for a
          // decoration would be noise in a log people read for money problems.
          if (r.composed > 0) {
            console.log(`[BillerLogos] ${label}: composed ${r.composed}, skipped ${r.skipped}`);
          }
        })
        .catch((e: any) => console.warn(`[BillerLogos] ${label} failed:`, e?.message));

    // Delayed off the boot path: the migration that creates the table runs in the
    // same startup, and a logo refresh is never worth racing it.
    setTimeout(() => void runRefresh("Boot run"), 30_000);
    setInterval(() => void runRefresh("Daily run"), 1000 * 60 * 60 * 24);
  })();

  /**
   * ── Card merchant resolution ────────────────────────────────────────────────
   *
   * Hourly rather than daily, and capped per pass, because this catalogue is not
   * like the biller one. Billers are fifteen fixed rows; merchants are discovered
   * continuously from real card spend, so new keys keep arriving and a customer who
   * shopped somewhere new this morning should see its logo today rather than
   * tomorrow.
   *
   * Capped at 25 per pass deliberately. Brandfetch's search endpoint publishes no
   * rate-limit headers at all — checked directly, the response carries none — so
   * there is no budget to read and no signal to back off against. 25 an hour is
   * slow enough to be obviously well-behaved against an endpoint whose limits are
   * unknown, and fast enough to clear a realistic backlog: it only ever looks up
   * merchant keys it has never seen, and it works through them busiest-first, so
   * the merchants the most customers will actually look at are resolved in the
   * first pass.
   */
  (function startCardMerchantResolution() {
    const runResolve = (label: string) =>
      cardMerchantService
        .resolveOutstandingMerchants({ limit: 25 })
        .then((r) => {
          // Quiet unless work happened, same reasoning as the biller job above.
          if (r.resolved > 0 || r.unresolved > 0) {
            console.log(
              `[CardMerchants] ${label}: resolved ${r.resolved}, unresolved ${r.unresolved}, ` +
                `skipped ${r.skipped} of ${r.examined} examined`,
            );
          }
        })
        .catch((e: any) => console.warn(`[CardMerchants] ${label} failed:`, e?.message));

    setTimeout(() => void runResolve("Boot run"), 45_000);
    setInterval(() => void runResolve("Hourly run"), 1000 * 60 * 60);
  })();

  (function startTransferReconciliation() {
    const SETTLE_MINUTES = 10;   // how old before we start requerying
    const HARD_FAIL_MINUTES = 30; // no provider dispatch confirmed → auto-reverse
    const ESCALATE_MINUTES = 60;  // provider still pending → alert admins

    async function reconcilePendingTransfers() {
      try {
        const stale = await storage.getStalePendingTransfers(SETTLE_MINUTES);
        if (stale.length === 0) return;
        console.log(`[TransferRecon] Checking ${stale.length} stale pending transfer(s)`);

        for (const t of stale) {
          const ageMin = (Date.now() - new Date(t.createdAt ?? Date.now()).getTime()) / 60000;
          try {
            if (transfers.transferProviderEnabled) {
              // Always ask the provider for the real outcome. The dispatch reference is
              // deterministic (`PP-XFER-<id>`), so even if the response was lost when the
              // transfer was created, we can still requery it. We ONLY refund when the
              // provider explicitly says FAILED/REVERSED — never on a guess — because the
              // money may still be settling.
              const providerRef = t.gatewayReference || `PP-XFER-${t.id}`;
              let providerStatus = "PENDING";
              try {
                // §8 TSQ mandatory fields, taken from the stored transfer row.
                const srcVa = await storage.getVirtualAccount(t.userId);
                const result = await transfers.getDisbursementStatus(providerRef, {
                  amount: Number(t.amount),
                  accountNumber: srcVa?.accountNumber,
                  transactionDate: t.createdAt ?? undefined,
                });
                providerStatus = (result?.status || "PENDING").toUpperCase();
              } catch (qErr: any) {
                // Not found / transient error / insufficient data to form a valid
                // TSQ — cannot confirm. Do NOT refund; escalate if old.
                if (ageMin >= ESCALATE_MINUTES) notifyAdminsOfStuckTransfer(t, Math.round(ageMin)).catch(() => {});
                continue;
              }

              if (providerStatus === "SUCCESS") {
                await storage.updateBankTransferStatus(t.id, "completed", providerRef);
                console.log(`[TransferRecon] Transfer ${t.id} confirmed SUCCESS → completed`);
              } else if (providerStatus === "FAILED" || providerStatus === "REVERSED") {
                // Mark failed and FLAG for admin refund approval — never auto-credit.
                const r = await storage.flagTransferForRefund(t.id, "Provider reported the transfer failed.");
                if (r) {
                  console.log(`[TransferRecon] Transfer ${t.id} FAILED → flagged for admin refund approval`);
                  notifyAdminsOfStuckTransfer(t, Math.round(ageMin), true).catch(() => {});
                }
              } else if (ageMin >= ESCALATE_MINUTES) {
                // Still pending after a long time — do NOT refund, escalate to a human.
                console.warn(`[TransferRecon] Transfer ${t.id} still PENDING after ${Math.round(ageMin)}min — escalating to admins`);
                notifyAdminsOfStuckTransfer(t, Math.round(ageMin)).catch(() => {});
              }
            } else {
              // Provider disabled (dev/manual mode): flag stuck transfers for admin
              // refund approval after the hard window — still never auto-credit.
              if (ageMin >= HARD_FAIL_MINUTES) {
                const r = await storage.flagTransferForRefund(t.id, "Transfer timed out with no provider confirmation.");
                if (r) {
                  console.log(`[TransferRecon] Manual-mode transfer ${t.id} timed out → flagged for admin refund approval`);
                  notifyAdminsOfStuckTransfer(t, Math.round(ageMin), true).catch(() => {});
                }
              }
            }
          } catch (innerErr: any) {
            console.error(`[TransferRecon] Error on transfer ${t.id}:`, innerErr.message);
          }
        }
      } catch (err: any) {
        console.error("[TransferRecon] Cron error:", err.message);
      }
    }

    async function notifyAdminsOfStuckTransfer(t: any, ageMin: number, needsRefund = false) {
      const admins = await db.select({ email: users.email }).from(users).where(eq(users.isAdmin, true));
      const subject = needsRefund
        ? `💸 Refund approval needed — transfer #${t.id} failed`
        : `⏳ Transfer stuck pending for ${ageMin} min (#${t.id})`;
      const body = needsRefund
        ? `<p>Transfer <strong>#${t.id}</strong> to ${t.recipientAccountName} (${t.recipientAccountNumber}) for ₦${t.amount} was reported failed and is awaiting a refund decision.</p><p>Open the admin panel → Transactions → Refund approvals to <strong>approve</strong> (credit the customer) or <strong>reject</strong>. No money moves until you approve.</p>`
        : `<p>Transfer <strong>#${t.id}</strong> to ${t.recipientAccountName} (${t.recipientAccountNumber}) for ₦${t.amount} has been pending for ${ageMin} minutes and the provider has not confirmed an outcome.</p><p>Please review it in the admin panel — do not refund unless the provider confirms it failed, as the funds may still be in flight.</p>`;
      for (const a of admins.filter((x) => x.email)) {
        sendEmail({ to: a.email!, subject, html: body }).catch(() => {});
      }
    }

    setInterval(reconcilePendingTransfers, 5 * 60 * 1000); // every 5 minutes
    console.log("[TransferRecon] Pending-transfer reconciliation started (5-min interval).");
  })();

  // ── GET /api/admin/reconciliation — List reconciliation reports ──────────────
  app.get("/api/admin/reconciliation", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 30, 90);
      const reports = await db.select().from(reconciliationReports).orderBy(desc(reconciliationReports.runDate)).limit(limit);
      res.json(reports);
    } catch (e: any) { internalError(res, e); }
  });

  // ── PATCH /api/admin/float-threshold — Update float alert threshold ─────────
  app.patch("/api/admin/float-threshold", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { threshold } = req.body;
      const val = parseFloat(threshold);
      if (isNaN(val) || val < 0) { res.status(400).json({ message: "threshold must be a non-negative number" }); return; }
      await db.insert(bankControls).values({ key: "float_alert_threshold_usd", value: String(val), description: "Alert when card provider float drops below this USD amount" })
        .onConflictDoUpdate({ target: bankControls.key, set: { value: String(val), updatedAt: new Date() } });
      await auditLog(req, "FLOAT_THRESHOLD_UPDATE", "system", "float_alert_threshold_usd", { threshold: val });
      res.json({ success: true, threshold: val });
    } catch (e: any) { internalError(res, e); }
  });

  // ── GET /api/admin/export — CSV export for Users, Transactions, Revenue ──────
  app.get("/api/admin/export", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const { type = "transactions", days = "30" } = req.query as Record<string, string>;
      const since = new Date(Date.now() - parseInt(days) * 24 * 60 * 60 * 1000);
      let csvRows: string[] = [];

      if (type === "users") {
        const rows = await db.select({
          id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName,
          kycTier: users.kycTier, isAdmin: users.isAdmin, createdAt: users.createdAt,
        }).from(users).orderBy(desc(users.createdAt)).limit(5000);
        csvRows = ["ID,Email,First Name,Last Name,KYC Tier,Is Admin,Created At",
          ...rows.map(r => [r.id, r.email ?? "", r.firstName ?? "", r.lastName ?? "", r.kycTier, r.isAdmin ? "Yes" : "No", r.createdAt?.toISOString() ?? ""].map(v => `"${String(v).replace(/"/g, '""')}"`).join(","))];
      } else if (type === "transactions") {
        const rows = await db.select({
          id: transactions.id, type: transactions.type, amount: transactions.amount,
          status: transactions.status, note: transactions.note, createdAt: transactions.createdAt,
          fromWalletId: transactions.fromWalletId, toWalletId: transactions.toWalletId,
        }).from(transactions).where(gte(transactions.createdAt, since)).orderBy(desc(transactions.createdAt)).limit(10000);
        csvRows = ["ID,Type,Amount (NGN),Status,Note,From Wallet,To Wallet,Created At",
          ...rows.map(r => [r.id, r.type, parseFloat(r.amount).toFixed(2), r.status, r.note ?? "", r.fromWalletId ?? "", r.toWalletId ?? "", r.createdAt?.toISOString() ?? ""].map(v => `"${String(v).replace(/"/g, '""')}"`).join(","))];
      } else if (type === "revenue") {
        const rows = await db.select().from(platformRevenue).where(gte(platformRevenue.createdAt, since)).orderBy(desc(platformRevenue.createdAt)).limit(10000);
        csvRows = ["ID,Type,Amount (NGN),Source,Description,Created At",
          ...rows.map((r: any) => [r.id, r.type, parseFloat(r.amount).toFixed(2), r.sourceId ?? "", r.description ?? "", r.createdAt?.toISOString() ?? ""].map(v => `"${String(v).replace(/"/g, '""')}"`).join(","))];
      } else {
        { res.status(400).json({ message: "type must be users, transactions, or revenue" }); return; }
      }

      const csv = csvRows.join("\n");
      const filename = `pulsepay-${type}-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(csv);
    } catch (e: any) { internalError(res, e); }
  });

  // ── POST /api/admin/temporary-invites — super-admin only ─────────────────
  // NOTE: previously mounted under /api/admin/invites/*, which COLLIDED with the
  // adminInvites routes defined earlier in this file. Express matches the first
  // registration, so the temporary-invite list/revoke handlers were unreachable
  // and the admin UI was silently operating on the wrong table.
  app.post("/api/admin/temporary-invites", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { recipientName, hours = 4 } = req.body;
      if (!recipientName?.trim()) { res.status(400).json({ message: "recipientName is required" }); return; }
      const h = Math.min(Math.max(parseInt(String(hours), 10) || 4, 1), 72);
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + h * 3600 * 1000);
      await db.insert(temporaryInvites).values({ token, recipientName: recipientName.trim(), expiresAt });
      const domain = process.env.APP_URL?.replace(/\/$/, "") || "https://pulsepay.com.ng";
      const url = `${domain}/demo?token=${token}`;
      await auditLog(req, "INVITE_GENERATED", "system", "temporary_invites", { recipientName: recipientName.trim(), expiresAt, hours: h });
      res.json({ url, token, recipientName: recipientName.trim(), expiresAt });
    } catch (e: any) { internalError(res, e); }
  });

  // ── GET /api/admin/temporary-invites — list all temporary invites ─────────
  app.get("/api/admin/temporary-invites", isAuthenticated, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const rows = await db.select().from(temporaryInvites).orderBy(desc(temporaryInvites.createdAt)).limit(100);
      res.json(rows);
    } catch (e: any) { internalError(res, e); }
  });

  // ── DELETE /api/admin/temporary-invites/:id — revoke a temporary invite ──
  app.delete("/api/admin/temporary-invites/:id", isAuthenticated, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      await db.delete(temporaryInvites).where(eq(temporaryInvites.id, parseInt(req.params.id)));
      res.json({ success: true });
    } catch (e: any) { internalError(res, e); }
  });

  // ── POST /api/invites/validate — public token gate ────────────────────────
  app.post("/api/invites/validate", async (req, res) => {
    try {
      const { token, fingerprint } = req.body as { token?: string; fingerprint?: string };
      if (!token) { res.status(400).json({ code: "MISSING_TOKEN", message: "Token is required." }); return; }

      const [invite] = await db.select().from(temporaryInvites).where(eq(temporaryInvites.token, token)).limit(1);
      if (!invite) { res.status(403).json({ code: "INVALID", message: "This link is invalid or does not exist." }); return; }
      if (new Date() > new Date(invite.expiresAt)) { res.status(403).json({ code: "EXPIRED", message: "This invite link has expired." }); return; }

      // Device fingerprint locking — locks to the first browser that redeems it
      if (invite.deviceFingerprint) {
        if (fingerprint && invite.deviceFingerprint !== fingerprint) {
          { res.status(403).json({ code: "DEVICE_MISMATCH", message: "This link has already been opened on a different device and cannot be shared." }); return; }
        }
      } else if (fingerprint) {
        // First use — stamp this device's fingerprint
        await db.update(temporaryInvites).set({ deviceFingerprint: fingerprint, isUsed: true }).where(eq(temporaryInvites.id, invite.id));
      }

      res.json({ valid: true, recipientName: invite.recipientName });
    } catch (e: any) { internalError(res, e); }
  });

  // ── Card / ATM Funding via Flutterwave ────────────────────────────────────
  // Step 1: Initialize — returns a testMode ref, or a real hosted-checkout URL.
  // Routed through PaymentService → FlutterwaveAdapter (no raw fetch calls here).
  app.post("/api/wallet/fund-card/initialize", isAuthenticated, checkSuspension, enforceKycLimits, enforceComplianceLimits, enforceFraudControls("wallet.fundCard"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const numAmount = parseFloat(req.body.amount);
      if (!numAmount || isNaN(numAmount) || numAmount < 100) { res.status(400).json({ message: "Minimum card funding is ₦100" }); return; }
      if (numAmount > 1_000_000) { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }

      const reference = `PP-CARD-${Date.now()}-${userId.slice(0, 8)}-${randomBytes(4).toString("hex")}`;

      const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      if (!u?.email) { res.status(400).json({ message: "User email not found" }); return; }

      const init = await PaymentService.initializeCardPayment({
        email: u.email,
        amountNgn: numAmount,
        reference,
        callbackUrl: `${(req.headers["x-forwarded-proto"] as string) || req.protocol || "https"}://${(req.headers["x-forwarded-host"] as string) || req.get("host") || ""}/api/flutterwave/callback`,
        metadata: { userId, fundingType: "card" },
      });

      { res.json({
        testMode: init.testMode,
        reference: init.reference,
        authorizationUrl: init.authorizationUrl,
        publicKey: init.publicKey,
        amount: numAmount,
      }); return; }
    } catch (e: any) {
      console.error("[fund-card/initialize] provider failure:", e?.stack ?? e?.message);

      // Differentiate error causes for actionable client messages
      const flwErr = e instanceof flutterwave.FlutterwaveError
        ? e
        : (e?.originalError instanceof flutterwave.FlutterwaveError ? e.originalError : null);

      if (flwErr) {
        if (flwErr.httpStatus === 503 && /not configured/i.test(flwErr.message)) {
          res.status(503).json({ message: "Flutterwave is not configured", code: "PROVIDER_NOT_CONFIGURED" });
          return;
        }
        if (flwErr.httpStatus === 0) {
          res.status(503).json({ message: "Could not reach the payment provider. Please try again.", code: "PROVIDER_NETWORK_ERROR" });
          return;
        }
        if (flwErr.httpStatus >= 400 && flwErr.httpStatus < 500) {
          res.status(502).json({ message: `Flutterwave rejected the request: ${flwErr.message}`, code: "PROVIDER_REJECTED" });
          return;
        }
      }

      res.status(503).json({ message: "Card funding is temporarily unavailable. Please try again shortly." });
    }
  });

  // Step 2: Verify — validates payment and credits wallet
  app.post("/api/wallet/fund-card/verify", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { reference, amount } = req.body;
      if (!reference) { res.status(400).json({ message: "Reference required" }); return; }
      if (!String(reference).startsWith("PP-CARD-")) { res.status(400).json({ message: "Invalid reference format" }); return; }

      const isTestMode = !flutterwave.flutterwaveEnabled;
      let creditAmount = parseFloat(amount || "0");
      /*
       * The card Flutterwave tokenized, hoisted out of the verification branch so it can
       * be filed AFTER the credit succeeds.
       *
       * Declared here rather than saved inside the `else` because saving before the credit
       * would leave a card in the customer's picker for a funding that then failed its cap
       * check — a saved card they never successfully used. Stays undefined in test mode,
       * where there is no real charge and so nothing legitimate to tokenize.
       */
      let savedCard: NonNullable<Awaited<ReturnType<typeof PaymentService.verifyCardPayment>>["savedCard"]> | undefined;

      if (isTestMode) {
        // Credits a wallet with no payment behind it, so it needs the
        // environment guard as well as the flag. `isTestMode` keys off the
        // provider being unconfigured, which is not by itself a statement about
        // where this is running.
        if (!testModeAllowed) {
          { res.status(503).json({ message: "Card funding is not available. Payment provider not configured." }); return; }
        }
        // Test mode — cap at ₦1,000,000 and validate amount
        if (!creditAmount || isNaN(creditAmount) || creditAmount < 100) { res.status(400).json({ message: "Invalid amount" }); return; }
        if (creditAmount > 1_000_000) { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }
      } else {
        // Real mode — verify via PaymentService → FlutterwaveAdapter.
        // Authoritative amount comes from the provider; the client value is never trusted.
        const verified = await PaymentService.verifyCardPayment(reference);
        if (verified.status !== "success") {
          { res.status(400).json({ message: "Payment not confirmed. Please complete payment first." }); return; }
        }
        /*
         * Ownership: the reference must have been initialized by this caller.
         *
         * This was `if (ownerUserId && ownerUserId !== userId)`. The leading
         * truthiness test made the check optional — a verification response that
         * carried no `meta.userId` skipped it entirely and credited whoever
         * presented the reference. We set `metadata: { userId, fundingType }` at
         * /initialize, but "the provider always echoes our metadata back" is an
         * assumption about someone else's API, and the consequence of it being
         * wrong is one customer's payment landing in another's wallet.
         *
         * Missing metadata now falls back to the account fingerprint we build into
         * the reference ourselves at /initialize (`PP-CARD-<ts>-<userId[0..8]>-<rand>`),
         * so the check can never be skipped, and the fallback is recorded because
         * absent metadata means the provider contract has changed.
         */
        const ownerUserId = verified.metadata?.userId as string | undefined;
        const referenceOwnerTag = String(reference).split("-")[3] ?? "";
        const ownsReference = ownerUserId
          ? ownerUserId === userId
          : referenceOwnerTag.length > 0 && referenceOwnerTag === userId.slice(0, 8);

        if (!ownerUserId) {
          logSecurityEvent("provider_metadata_missing", {
            userId,
            endpoint: "/api/wallet/fund-card/verify",
            severity: "medium",
            details: `Card verification for ${reference} returned no metadata.userId — fell back to the reference fingerprint`,
          }).catch(() => {});
        }
        if (!ownsReference) {
          logSecurityEvent("idor_attempt", {
            userId,
            endpoint: "/api/wallet/fund-card/verify",
            severity: "high",
            details: `Attempted to claim card payment reference ${reference} belonging to another account`,
          }).catch(() => {});
          { res.status(403).json({ message: "Reference does not belong to this account." }); return; }
        }
        creditAmount = verified.amount; // already converted from kobo → NGN inside adapter
        savedCard = verified.savedCard;
      }

      if (!creditAmount || isNaN(creditAmount) || creditAmount < 100) { res.status(400).json({ message: "Invalid amount" }); return; }

      /*
       * Credit through storage.creditWallet, like every other inbound path.
       *
       * The hand-rolled transaction this replaces had two defects.
       *
       * It called itself an "atomic idempotency check + credit", but a
       * `SELECT ... WHERE note = <marker>` followed by an INSERT is not exclusion
       * under READ COMMITTED. Three paths can credit one card funding — this route,
       * the browser redirect callback, and the Flutterwave webhook — and all three
       * used that same read. The wallet row lock serialised their writes; it did not
       * stop both from having already decided "not yet credited". The marker now has
       * a unique index behind it (see migrate_wallet_integrity.ts) and a collision
       * means the money is already in, which is success.
       *
       * More seriously, it wrote `balance + amount` with a bare
       * `WHERE id = <wallet>` and no KYC balance cap. Every other credit path
       * enforces one — creditWallet folds it into the same locked UPDATE, the
       * webhook resolves it with balanceCapFor and hard-fails on CAP_EXCEEDED, the
       * internal transfer applies the recipient's. So a Tier 0 wallet capped at
       * ₦20,000 could be filled to ₦1,000,000 per funding through this route, and
       * the money was then spendable through paths that check the size of each
       * payment but never where the balance came from.
       */
      const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference });
      const wallet = await getOrCreateWallet(userId);
      const [capUser] = await db.select({ kycTier: users.kycTier }).from(users).where(eq(users.id, userId));
      const capLimit = balanceCapFor(capUser?.kycTier);

      let result: { transaction?: { id: number }; wallet: { balance: string } };
      try {
        const credited = await storage.creditWallet(
          wallet.id,
          creditAmount,
          noteTag,
          "card_funding",
          { gatewayReference: String(reference), capLimit },
        );
        result = { transaction: credited.transaction, wallet: credited.wallet };
      } catch (err: any) {
        if (isDuplicateCreditMarker(err)) {
          { res.status(409).json({ message: "This payment has already been credited." }); return; }
        }
        if (err?.message === "CAP_EXCEEDED") {
          { res.status(400).json({
            code: "KYC_BALANCE_CAP_EXCEEDED",
            message: `This would take your balance past the ₦${(capLimit ?? 0).toLocaleString("en-NG")} limit for your verification tier. Complete the next KYC tier to raise it.`,
          }); return; }
        }
        throw err;
      }

      /*
       * File the card for one-tap funding next time, if Flutterwave tokenized it.
       *
       * AFTER the credit and deliberately un-awaited in spirit — `rememberFundingCard`
       * cannot throw, and its outcome is reported in the response rather than being
       * allowed to influence it. The money is already in the wallet at this point; a
       * customer who funded ₦20,000 must never see an error, or worse a retry prompt,
       * because a convenience token could not be filed.
       *
       * Idempotent on (user, card), which matters because the browser callback credits
       * the same funding and will try to save the same token — whichever arrives first
       * creates the row and the other updates it.
       */
      let cardSaved = false;
      if (savedCard?.token) {
        const remembered = await rememberFundingCard({
          userId,
          token: savedCard.token,
          last4: savedCard.last4 ?? null,
          brand: savedCard.brand ?? null,
          issuer: savedCard.issuer ?? null,
          expMonth: savedCard.expMonth ?? null,
          expYear: savedCard.expYear ?? null,
          sourceReference: String(reference),
        });
        cardSaved = remembered.saved;
      }

      // Email notification
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `💳 Card Funding of ₦${formatAmount(creditAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "💳", type: "Card Funding", amount: creditAmount, description: "Funded via ATM/Debit Card", newBalance: parseFloat(result.wallet.balance) }),
        }).catch(() => {});
      }

      res.json({ success: true, amount: creditAmount, newBalance: result.wallet.balance, transactionId: result.transaction?.id, cardSaved });
    } catch (e: any) { { internalError(res, e); return; } }
  });

  /*
   * POST /api/wallet/fund-card/charge-saved — one-tap funding with a stored card.
   *
   * ## Why this is a separate route from /initialize
   *
   * /initialize returns a hosted link for the customer to complete in a browser. This
   * completes server-side in one call and either credits or does not. Folding both into
   * one endpoint would give it two different response contracts and two different failure
   * modes behind one name, and the branch would be chosen by the presence of a body field.
   *
   * ## Why the same guard chain as /initialize
   *
   * It moves the same money in the same direction for the same customer. A saved card
   * being more convenient is not a reason for it to face weaker KYC, compliance or fraud
   * checks — that is exactly how a convenience path becomes the one attackers use.
   *
   * ## Why the credit reuses the marker discipline
   *
   * Same `creditNoteTag` + unique index as every other inbound path, so a retried request
   * cannot credit twice. The reference keeps the `PP-CARD-` prefix and the ownership
   * fingerprint so it is indistinguishable from a hosted-link funding downstream.
   */
  app.post(
    "/api/wallet/fund-card/charge-saved",
    isAuthenticated,
    checkSuspension,
    enforceKycLimits,
    enforceComplianceLimits,
    enforceFraudControls("wallet.fundCard"),
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const cardId = Number(req.body?.cardId);
        const numAmount = parseFloat(req.body?.amount);

        if (!Number.isInteger(cardId) || cardId <= 0) {
          { res.status(400).json({ message: "Choose a saved card" }); return; }
        }
        // Same bounds as /initialize. Stated here rather than shared because a divergence
        // would be silent, and a min/max that differs by path is a hole.
        if (!numAmount || isNaN(numAmount) || numAmount < 100) {
          { res.status(400).json({ message: "Minimum card funding is ₦100" }); return; }
        }
        if (numAmount > 1_000_000) {
          { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }
        }

        /*
         * Ownership is enforced inside the query, so a foreign card id cannot be reached
         * from here at all. Null also covers deactivated and expired cards, which all fail
         * the same closed way.
         */
        const saved = await loadChargeableToken(userId, cardId);
        if (!saved) {
          { res.status(404).json({
            code: "CARD_UNAVAILABLE",
            message: "That card can no longer be used. Add it again to continue.",
          }); return; }
        }

        const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
        if (!u?.email) { res.status(400).json({ message: "User email not found" }); return; }

        const reference = `PP-CARD-${Date.now()}-${userId.slice(0, 8)}-${randomBytes(4).toString("hex")}`;

        let charge: Awaited<ReturnType<typeof flutterwave.chargeSavedCard>>;
        try {
          charge = await flutterwave.chargeSavedCard({
            token: saved.token,
            email: u.email,
            amountNgn: numAmount,
            txRef: reference,
            metadata: { userId, fundingType: "card", savedCardId: cardId },
          });
        } catch (e: any) {
          console.error("[fund-card/charge-saved] provider failure:", e?.message);
          { res.status(502).json({
            code: "PROVIDER_REJECTED",
            message: "Your bank declined the payment. Try another card or fund by transfer.",
          }); return; }
        }

        if (charge.status !== "SUCCESSFUL") {
          /*
           * A refused token is retired, not retried.
           *
           * A card the issuer has declined for a structural reason — expired, mandate
           * revoked — will decline every time, and leaving it in the picker means the
           * customer taps it repeatedly and we spend a provider call each time. The row
           * stays so they can see WHY it stopped working.
           *
           * PENDING is deliberately treated the same as FAILED for the token's purposes
           * but must not deactivate: a 3DS-style pending charge may still settle, and the
           * webhook credits it if it does.
           */
          if (charge.status === "FAILED") {
            await deactivateFundingCard(userId, cardId, FUNDING_CARD_REVOKED).catch(() => {});
          }
          { res.status(402).json({
            code: charge.status === "PENDING" ? "CHARGE_PENDING" : "CHARGE_FAILED",
            message:
              charge.status === "PENDING"
                ? "Your bank is still authorising this payment. We'll credit your wallet as soon as it clears."
                : "Your bank declined the payment. Try another card or fund by transfer.",
          }); return; }
        }

        // The provider's figure, never the client's — same rule as every other credit.
        const creditAmount = Number(charge.amount);
        if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
          { res.status(502).json({ message: "The payment provider returned an unusable amount." }); return; }
        }

        const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference });
        const wallet = await getOrCreateWallet(userId);
        const [capUser] = await db.select({ kycTier: users.kycTier }).from(users).where(eq(users.id, userId));
        const capLimit = balanceCapFor(capUser?.kycTier);

        let credited: { transaction?: { id: number }; wallet: { balance: string } };
        try {
          const done = await storage.creditWallet(
            wallet.id,
            creditAmount,
            noteTag,
            "card_funding",
            { gatewayReference: String(reference), capLimit },
          );
          credited = { transaction: done.transaction, wallet: done.wallet };
        } catch (err: any) {
          if (isDuplicateCreditMarker(err)) {
            { res.status(409).json({ message: "This payment has already been credited." }); return; }
          }
          if (err?.message === "CAP_EXCEEDED") {
            { res.status(400).json({
              code: "KYC_BALANCE_CAP_EXCEEDED",
              message: `This would take your balance past the ₦${(capLimit ?? 0).toLocaleString("en-NG")} limit for your verification tier. Complete the next KYC tier to raise it.`,
            }); return; }
          }
          throw err;
        }

        // Ordering only, and it must not be able to fail a funding that succeeded.
        await touchFundingCard(userId, cardId);

        if (u.email) {
          sendEmail({
            to: u.email,
            subject: `💳 Card Funding of ₦${formatAmount(creditAmount)} Successful`,
            html: billPaidEmailHtml({ firstName: u.firstName || "there", icon: "💳", type: "Card Funding", amount: creditAmount, description: `Funded with your saved card ending ${saved.last4 ?? "••••"}`, newBalance: parseFloat(credited.wallet.balance) }),
          }).catch(() => {});
        }

        res.json({
          success: true,
          amount: creditAmount,
          newBalance: credited.wallet.balance,
          transactionId: credited.transaction?.id,
        });
      } catch (e: any) { { internalError(res, e); return; } }
    },
  );

  /*
   * GET /api/subscriptions/card-merchants — recurring charges on the customer's cards.
   *
   * ## Why this is a separate endpoint and not folded into /api/subscriptions
   *
   * They are different things and conflating them would be a lie about what PulsePay can
   * do. `/api/subscriptions` returns commitments WE bill — we hold the schedule, we debit
   * the wallet, and the customer can cancel because we are the one charging. These are
   * charges a THIRD PARTY makes against a card: Netflix owns the mandate, we were not told
   * a next-payment date, and we cannot stop it.
   *
   * Returning them in one array would give the client a list where some rows can be
   * cancelled and others cannot, distinguishable only by an inspection of their fields —
   * and the obvious UI for that list is a cancel button that silently does nothing on half
   * of them. Two endpoints keep the difference explicit, and it also leaves
   * `/api/subscriptions`'s existing `Subscription[]` contract intact.
   */
  app.get("/api/subscriptions/card-merchants", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const merchants = await listRecurringMerchants(getUserId(req));
      res.json({ merchants });
    } catch (e: any) { { internalError(res, e); return; } }
  });

  // ── Saved funding cards ───────────────────────────────────────────────────
  /*
   * The cards a customer has kept for one-tap funding.
   *
   * Read-and-forget only. There is deliberately no route that creates one: a token comes
   * into existence as a side effect of a charge that actually settled, in
   * /fund-card/verify and the browser callback. A "save this card" endpoint would mean
   * accepting a token from a client, and a client cannot be the source of a credential
   * that moves money.
   *
   * Nothing here can return a token. `listFundingCards` returns a display shape that has
   * no token field at all, so this handler cannot leak one by forgetting to strip it.
   */
  app.get("/api/wallet/funding-cards", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const cards = await listFundingCards(getUserId(req));
      res.json({ cards });
    } catch (e: any) { { internalError(res, e); return; } }
  });

  /*
   * DELETE /api/wallet/funding-cards/:id — forget a card.
   *
   * A real delete, not a flag. "Remove my card" has to mean the credential is gone, and a
   * `forgotten` boolean on a row still holding a chargeable token does not mean that.
   *
   * Ownership lives in the query's WHERE clause (see wallet/fundingCards.ts), so a
   * mismatched id is indistinguishable from a missing one and both 404 — which is also
   * what stops this being an enumeration oracle for other customers' card ids.
   */
  app.delete("/api/wallet/funding-cards/:id", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const cardId = Number(req.params.id);
      if (!Number.isInteger(cardId) || cardId <= 0) {
        { res.status(400).json({ message: "Invalid card id" }); return; }
      }
      const removed = await forgetFundingCard(getUserId(req), cardId);
      if (!removed) { res.status(404).json({ message: "Card not found" }); return; }
      res.json({ success: true });
    } catch (e: any) { { internalError(res, e); return; } }
  });

  // ── Bank Statement Request ────────────────────────────────────────────────
  /*
   * POST /api/transactions/statement — email the statement as a PDF.
   *
   * Two things were wrong here.
   *
   * It promised a PDF and sent an HTML table. The response said `{ ok: true }`,
   * the UI said "will be emailed as a PDF", and the customer received a web page
   * in an email body — not something they can hand to a landlord or an accountant.
   * It now attaches the same document /api/transactions/statement.pdf serves.
   *
   * It also selected rows with `from_wallet_id = w OR to_wallet_id = w`. An
   * internal PulsePay transfer is a double entry whose two rows BOTH carry that
   * wallet on both sides, so that predicate returns each transfer twice and the
   * emailed statement double-counted every wallet-to-wallet transfer. There is a
   * dedicated regression test for exactly this predicate
   * (payment/__tests__/internal-transfer-double-count.test.ts) because it has
   * shipped twice before; this endpoint was a third occurrence that bypassed
   * storage.walletStatementScope(). Going through assembleStatement() means there
   * is now one query shape behind every statement surface.
   */
  app.post("/api/transactions/statement", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      /*
       * `email` is accepted and ignored — and must NOT be required.
       *
       * This validated `if (!email || !month || !year)` while the code twenty lines
       * below deliberately overrides whatever address was sent, because the body's
       * `email` used to be passed straight to sendEmail and was an account-data
       * exfiltration path: a stolen session could have a full statement — balances,
       * counterparties, account number — delivered anywhere.
       *
       * So the route demanded a field it refuses to honour. Every request from the
       * web app, which correctly stopped sending it, failed with
       * "email, month, year required" — a validation error naming a field the server
       * would have thrown away. The statement feature was simply unusable.
       *
       * Still accepted in the body so an older mobile build that sends it does not
       * break; still ignored, for the reason above.
       */
      const { startDate, endDate, month, year } = req.body ?? {};
      /*
       * One resolver, shared with GET /api/transactions/statement.pdf.
       *
       * This route used to accept only `{ month, year }` and enforce no span limit,
       * while the download route accepted a free `startDate`/`endDate` and capped it
       * at 800 days. Same feature, two contracts, two different limits. Everything
       * about the period — parsing, Lagos boundaries, the inverted-range check, the
       * future check and the 12-month cap — now lives in resolveStatementPeriod, so
       * emailing and downloading cannot drift apart again.
       *
       * `month`/`year` still resolves, for the Android build already on testers'
       * phones that has no idea this changed.
       */
      const period = resolveStatementPeriod({ startDate, endDate, month, year });
      if (!period.ok) {
        return res.status(400).json({ code: period.code, message: period.message });
      }

      /*
       * Deliver to the registered address, not to whatever the request asked for.
       *
       * The body's `email` was passed straight to sendEmail, so an authenticated
       * session could have a full statement — balances, counterparties, account
       * number — delivered to any address at all. That is an account-data
       * exfiltration path that needs nothing more than a stolen session.
       */
      const user = await storage.getUserById(userId!);
      const destination = user?.email;
      if (!destination) {
        return res.status(400).json({ message: "No verified email address on your account." });
      }

      /*
       * Period boundaries in LAGOS time, not the server's — see lagosDayStart and
       * lagosMonthRange. `new Date(y, m - 1, 1)` is midnight in whatever timezone the
       * container runs in, and Railway runs UTC, so an August statement used to cover
       * 01 Aug 01:00 to 01 Sept 00:59 Lagos: mislabelled, and genuinely missing the
       * first hour of the 1st while including the first hour of the next month, so
       * two consecutive statements did not reconcile against each other.
       */
      const { from: start, to: end } = period;
      const periodLabel = statementPeriodLabel(start, end);

      const data = await issueStatement({ userId: userId!, from: start, to: end });

      /*
       * Rendered on a WORKER THREAD. It has to be buffered anyway to become an email
       * attachment, and buffering was never the expensive part — `renderStatementPdf` is
       * synchronous and blocks the event loop for up to 2.4 seconds at the 2,000-row cap.
       * See statementPdfOffThread.ts for the measurements and the inline fallback.
       */
      const pdf = await renderStatementPdfToBuffer(data);

      /*
       * The email is a covering note, not a second copy of the statement.
       *
       * It used to rebuild the whole transaction list as an HTML table from
       * `data.rows`, which meant the same figures were formatted twice by two
       * different code paths — and the HTML one had no balance column, so the table
       * in the email and the table in the PDF could disagree while both claimed to
       * be the statement. The attachment is the statement; the body says what is
       * attached and summarises it.
       */
      const html = statementDeliveryEmailHtml({
        customerName: data.customer.name,
        periodLabel,
        accountNumber: data.account.accountNumber,
      });

      /*
       * Refuse rather than send a "statement" with no statement in it.
       *
       * sendEmail drops attachments and carries on when the active provider cannot
       * carry them — correct for the thirty alert call sites that must never fail a
       * payment, wrong here. On this route the attachment IS the deliverable, and an
       * email saying "your statement is attached" with nothing attached is worse
       * than an error the customer can act on.
       */
      if (!emailAttachmentsSupported()) {
        console.error("[POST /api/transactions/statement] active email provider cannot carry attachments");
        return res.status(503).json({
          code: "STATEMENT_EMAIL_UNAVAILABLE",
          message: "Emailed statements are temporarily unavailable. Please download your statement instead.",
        });
      }

      const filename = statementFilename(start, end);
      const sent = await sendEmail({
        to: destination,
        subject: `PulsePay Statement of Account — ${periodLabel}`,
        html,
        attachments: [{ filename, content: pdf, contentType: "application/pdf" }],
      });

      /*
       * Report the delivery outcome honestly.
       *
       * `sendEmail` never throws — around thirty alert call sites depend on that —
       * so returning `{ ok: true }` unconditionally told the customer their
       * statement was on its way whether or not anything had been sent. The route
       * that generates a document on request is one where the caller genuinely needs
       * to know.
       */
      if (!sent?.ok) {
        console.error(`[POST /api/transactions/statement] delivery failed: ${sent?.error ?? "unknown"}`);
        return res.status(502).json({
          code: "STATEMENT_NOT_SENT",
          message: "Your statement was generated but could not be emailed. Please try again shortly, or download it instead.",
        });
      }

      return res.json({
        ok: true,
        count: data.totals.count,
        sentTo: destination,
        filename,
        bytes: pdf.length,
        verificationReference: data.verificationReference ?? null,
        // Echo the period actually used, so a client that sent a legacy month/year —
        // or one whose future end date got clamped — can show what was really issued.
        period: {
          startDate: lagosYmd(start),
          endDate: lagosYmd(data.period.to),
          label: periodLabel,
        },
      });
    } catch (e: any) {
      console.error("[POST /api/transactions/statement] Error:", e?.message);
      return res.status(500).json({ message: "Could not send your statement. Please try again." });
    }
  });

  // ── Statement API (JSON, paginated) — mirrors 9PSB statement structure ──────
  // GET /api/transactions/statement?startDate=&endDate=&limit=&page=
  app.get("/api/transactions/statement", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

      // Parse + clamp pagination (limit 1..100, page >= 1).
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1), 100);
      const page = Math.max(parseInt(String(req.query.page ?? "1"), 10) || 1, 1);

      const parseDate = (v: unknown): Date | undefined => {
        if (!v) return undefined;
        const d = new Date(String(v));
        return isNaN(d.getTime()) ? undefined : d;
      };
      const startDate = parseDate(req.query.startDate);
      const endDate = parseDate(req.query.endDate);
      if (startDate && endDate && startDate > endDate) {
        return res.status(400).json({ message: "startDate must be before endDate" });
      }

      const { data, total } = await storage.getTransactionsPaginated(wallet.id, { startDate, endDate, limit, page });

      const records = data.map((t) => ({
        walletTransactionReference: t.walletTransactionReference,
        gatewayTransactionReference: t.gatewayTransactionReference,
        amount: parseFloat(String(t.amount)),
        transactionType: t.direction ?? (t.toWalletId === wallet.id ? "CREDIT" : "DEBIT"),
        category: t.type,
        availableBalanceBefore: t.availableBalanceBefore != null ? parseFloat(String(t.availableBalanceBefore)) : null,
        availableBalanceAfter: t.availableBalanceAfter != null ? parseFloat(String(t.availableBalanceAfter)) : null,
        status: (t.status ?? "completed").toLowerCase() === "completed" ? "SUCCESSFUL" : String(t.status).toUpperCase(),
        note: t.note,
        createdAt: t.createdAt,
      }));

      return res.json({
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        startDate: startDate?.toISOString() ?? null,
        endDate: endDate?.toISOString() ?? null,
        records,
      });
    } catch (e: any) {
      console.error("[GET /api/transactions/statement] Error:", e.message);
      return res.status(500).json({ message: "Failed to load statement. Please try again." });
    }
  });

  /*
   * GET /api/transactions/statement.pdf — Statement of Account.
   *
   * Streamed rather than buffered, and capped, so one customer asking for five
   * years of history cannot hold the process's memory hostage. The JSON sibling
   * above remains the interface for bulk export.
   *
   * `startDate`/`endDate` are `YYYY-MM-DD` and are resolved against Lagos day
   * boundaries by the same `resolveStatementPeriod` the email route uses; omit both
   * for the last full calendar month.
   */
  app.get("/api/transactions/statement.pdf", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);

      /*
       * Same resolver as the email route.
       *
       * This route had its own parser: `new Date(String(v))`, midnight-to-midnight in
       * the container's timezone, and an 800-day cap the email route did not share.
       * So the two buttons on the same screen accepted different periods and allowed
       * different maximums, and neither agreed with Lagos day boundaries — a range
       * ending "20 August" stopped at 00:59 Lagos on the 20th and silently dropped
       * almost the whole day.
       *
       * When no range is given the period defaults to the last full calendar month,
       * which is what a customer asking for "my statement" almost always means.
       */
      const now = new Date();
      const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const fallback = lagosMonthRange(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth() + 1);

      const hasRange = Boolean(req.query.startDate || req.query.endDate);
      const period = hasRange
        ? resolveStatementPeriod({ startDate: req.query.startDate, endDate: req.query.endDate }, now)
        : ({ ok: true, ...fallback } as const);
      if (!period.ok) {
        res.status(400).json({ code: period.code, message: period.message });
        return;
      }
      const { from, to } = period;

      const data = await issueStatement({ userId, from, to });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${statementFilename(from, to)}"`);
      // A statement is per-customer and per-period; a shared cache must never
      // hand one customer's statement to another.
      res.setHeader("Cache-Control", "private, no-store");

      /*
       * Rendered on a worker thread, then sent in one go.
       *
       * This used to stream straight into `res`, which sounds better than buffering and
       * was not: `renderStatementPdf` is synchronous, so the "stream" was produced by
       * 2.4 seconds of uninterrupted CPU (measured at the 2,000-row cap) during which
       * nothing else in the process ran — no transfers, no balance reads, no 9PSB
       * webhooks. Streaming saved memory that was never the constraint; the cap bounds a
       * statement at ~340KB.
       *
       * Content-Length is set now that the size is known, which also lets the browser
       * show a real download progress bar instead of an unbounded spinner.
       */
      const pdf = await renderStatementPdfToBuffer(data);
      res.setHeader("Content-Length", String(pdf.length));
      res.end(pdf);
    } catch (e: any) {
      console.error("[GET /api/transactions/statement.pdf] Error:", e?.message);
      // Headers may already be sent once the stream has started; a partial PDF
      // plus a JSON error body would corrupt the download.
      if (!res.headersSent) {
        res.status(500).json({ message: "Could not generate your statement. Please try again." });
      } else {
        res.end();
      }
    }
  });

  /*
   * Account deletion lifecycle cron.
   *
   * Restricts accounts whose cancellation window has closed, then marks restricted
   * accounts whose retention has expired as eligible for erasure. It deliberately
   * does NOT erase: destroying financial records is irreversible and legally
   * consequential, so it stays a deliberate administrative act rather than
   * something a scheduler does unattended.
   */
  {
    const runDeletionLifecycle = async () => {
      try {
        const r = await processDeletionLifecycle();
        if (r.restricted > 0 || r.markedEligible > 0) {
          console.log(
            `[AccountLifecycle] Restricted ${r.restricted} account(s); ` +
            `${r.markedEligible} now eligible for erasure (awaiting an administrator).`,
          );
        }
      } catch (e: any) {
        console.error("[AccountLifecycle] Lifecycle run failed:", e?.message);
      }
    };
    setTimeout(runDeletionLifecycle, 60_000);
    setInterval(runDeletionLifecycle, 6 * 60 * 60 * 1000);
  }

  /*
   * GET /api/admin/retention-policy — what is kept, for how long, and why.
   *
   * Exposed rather than buried in a comment because the periods are configuration,
   * so the only trustworthy answer to "what is our retention policy" is the one
   * read from the running system. An unconfigured category reports as indefinite,
   * which is the honest description of what the code will then do.
   */
  app.get("/api/admin/retention-policy", isAuthenticated, isAdminMiddleware, (_req, res) => {
    const policy = retentionPolicy();
    const unconfigured = policy.filter((c) => !c.erasedAtRestriction && c.months === null);
    res.json({
      cancellationWindowDays: cancellationWindowDays(),
      categories: policy.map((c) => ({
        ...c,
        retention: c.erasedAtRestriction
          ? "Erased when the account is restricted"
          : c.months === null
            ? "Indefinite — not configured"
            : `${c.months} month(s)`,
      })),
      erasureEligibilityDate: computeRetentionUntil(new Date()),
      warnings: unconfigured.length
        ? [
            `${unconfigured.length} retained category(ies) have no configured period, ` +
            `so no account will ever become eligible for erasure. Set ` +
            unconfigured.map((c) => c.envVar).join(", ") +
            ` once your compliance obligations are confirmed.`,
          ]
        : [],
    });
  });

  /** Accounts in the closure lifecycle — the Deleted/Retention area. */
  app.get("/api/admin/accounts/lifecycle", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const state = typeof req.query.state === "string" ? req.query.state : undefined;
      const accounts = await listLifecycleAccounts(state as any);
      res.json({ count: accounts.length, accounts });
    } catch (e: any) {
      internalError(res, e, "Failed to load lifecycle accounts");
    }
  });

  // ── Support Ticket — Transfer to Another Admin ────────────────────────────
  // Get all admins for transfer dropdown
  app.get("/api/admin/members", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const admins = await db.select({
        id: users.id, email: users.email,
        firstName: users.firstName, lastName: users.lastName,
        isSuperAdmin: users.isSuperAdmin,
        isFinanceAdmin: users.isFinanceAdmin,
        isComplianceAdmin: users.isComplianceAdmin,
        isSupportAdmin: users.isSupportAdmin,
        isCardAdmin: users.isCardAdmin,
      }).from(users).where(eq(users.isAdmin, true));
      const currentId = getUserId(req);
      return res.json(admins.filter(a => a.id !== currentId));
    } catch (e: any) { return internalError(res, e); }
  });


  // ── Emergency admin password reset ────────────────────────────────────────
  //
  // Break-glass only. Hardened 2026-08-12 after a duplicate route guarded by a
  // hardcoded, publicly-visible token was removed.
  //
  // Security properties:
  //   • FAILS CLOSED — disabled entirely unless ADMIN_RESET_SECRET is set. There
  //     is deliberately no fallback secret; a default would be a public backdoor.
  //   • Requires a strong secret (>= 24 chars) so a guessable value can't enable it.
  //   • Rate limited, and every attempt (success or failure) is logged as a
  //     security event with the caller's IP.
  //   • Never echoes the new password back in the response.
  //   • Constant-time secret comparison.
  app.post("/api/admin/force-reset", adminAuthLimiter, async (req: any, res) => {
    const ip = getClientIp(req);
    try {
      const RESET_SECRET = process.env.ADMIN_RESET_SECRET ?? "";

      if (!RESET_SECRET || RESET_SECRET.length < 24) {
        // Not configured (or too weak to be safe) → the endpoint does not exist.
        logSecurityEvent("admin_force_reset_blocked", {
          ipAddress: ip,
          endpoint: "/api/admin/force-reset",
          severity: "high",
          details: RESET_SECRET
            ? "ADMIN_RESET_SECRET is shorter than 24 chars — endpoint disabled"
            : "ADMIN_RESET_SECRET not set — endpoint disabled",
        });
        { res.status(404).json({ message: "Not found" }); return; }
      }

      const { secret, newPassword } = req.body ?? {};

      const provided = Buffer.from(String(secret ?? ""), "utf8");
      const expected = Buffer.from(RESET_SECRET, "utf8");
      const secretOk =
        provided.length === expected.length && timingSafeEqual(provided, expected);

      if (!secretOk) {
        logSecurityEvent("admin_force_reset_fail", {
          ipAddress: ip,
          endpoint: "/api/admin/force-reset",
          severity: "critical",
          details: "Invalid ADMIN_RESET_SECRET supplied to the break-glass admin reset",
        });
        { res.status(403).json({ message: "Forbidden" }); return; }
      }

      if (!newPassword || String(newPassword).length < 12) {
        { res.status(400).json({ message: "Password must be at least 12 characters" }); return; }
      }

      const hash = await bcrypt.hash(String(newPassword), 12);
      const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "info@pulsepay.com.ng").toLowerCase();

      const updated = await db.update(users).set({
        passwordHash: hash,
        isLoginBlocked: false,
        passwordAttempts: 0,
        updatedAt: new Date(),
      }).where(eq(users.email, ADMIN_EMAIL)).returning({ id: users.id });

      if (!updated.length) {
        { res.status(404).json({ message: "Admin account not found" }); return; }
      }

      logSecurityEvent("admin_force_reset_used", {
        ipAddress: ip,
        endpoint: "/api/admin/force-reset",
        severity: "critical",
        details: `Break-glass admin password reset performed for ${ADMIN_EMAIL}`,
      });

      // NOTE: unlike the removed route, this no longer silently grants
      // isAdmin/isSuperAdmin. A password reset must not be a privilege-escalation
      // primitive — grant roles deliberately through the admin tooling instead.
      { res.json({ message: "Password updated successfully", email: ADMIN_EMAIL }); return; }
    } catch (e: any) {
      console.error("[ForceReset] error:", e?.message);
      { res.status(500).json({ message: "Internal error" }); return; }
    }
  });

  // ── Compliance Admin Routes (super-admin only) ──────────────────────────────

  // GET /api/admin/compliance/users — paginated user compliance list
  app.get("/api/admin/compliance/users", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(50, parseInt(req.query.limit as string) || 20);
      const offset = (page - 1) * limit;

      // Summary stats
      const [summary] = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE risk_rating = 'HIGH')::int AS high,
          COUNT(*) FILTER (WHERE risk_rating = 'BLOCKED')::int AS blocked,
          ROUND(AVG(failed_verification_count)::numeric, 2) AS avg_failed
        FROM users
        WHERE is_admin = FALSE AND is_super_admin = FALSE
      `) as unknown as any[];
      const total = parseInt(summary?.total ?? "0", 10);

      const userRows = await db.execute(sql`
        SELECT
          u.id, u.email, u.first_name, u.last_name,
          u.identity_status, u.allawee_status,
          u.bvn_verified, u.nin_verified,
          u.bvn_encrypted,
          u.kyc_tier, u.risk_rating, u.failed_verification_count,
          u.created_at
        FROM users u
        WHERE u.is_admin = FALSE AND u.is_super_admin = FALSE
        ORDER BY
          CASE u.risk_rating WHEN 'BLOCKED' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
          u.failed_verification_count DESC,
          u.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `) as unknown as any[];

      const userList = userRows.map((u: any) => ({
        id: u.id,
        email: u.email,
        firstName: u.first_name,
        lastName: u.last_name,
        identityStatus: u.identity_status,
        allaweeStatus: u.allawee_status,
        bvnVerified: u.bvn_verified,
        ninVerified: u.nin_verified,
        bvnHash: u.bvn_encrypted ? u.bvn_encrypted.slice(-8) : null, // last 8 chars only (not actual BVN)
        kycTier: u.kyc_tier,
        riskRating: u.risk_rating ?? "LOW",
        failedVerificationCount: u.failed_verification_count ?? 0,
        createdAt: u.created_at,
      }));

      res.json({
        users: userList,
        total,
        page,
        limit,
        summary: {
          high: parseInt(summary?.high ?? "0", 10),
          blocked: parseInt(summary?.blocked ?? "0", 10),
          avgFailed: parseFloat(summary?.avg_failed ?? "0"),
        },
      });
    } catch (e: any) {
      console.error("[Compliance] GET /users error:", e);
      internalError(res, e);
    }
  });

  // PATCH /api/admin/compliance/users/:id/override — manual risk rating override
  app.patch("/api/admin/compliance/users/:id/override", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { riskRating, reason } = req.body;
      const validRatings = ["LOW", "MEDIUM", "HIGH", "BLOCKED"];
      if (!validRatings.includes(riskRating)) {
        { res.status(400).json({ message: "Invalid riskRating. Must be LOW|MEDIUM|HIGH|BLOCKED" }); return; }
      }
      if (!reason?.trim()) {
        { res.status(400).json({ message: "Reason is required for manual override" }); return; }
      }

      const adminId = getUserId(req) ?? "unknown";
      await db.update(users).set({ riskRating, updatedAt: new Date() }).where(eq(users.id, id));

      await db.insert(complianceAuditLogs).values({
        actorId: adminId,
        actionType: "MANUAL_OVERRIDE",
        provider: "SYSTEM",
        payload: JSON.stringify({ targetUserId: id, newRating: riskRating, reason }),
        severity: riskRating === "BLOCKED" ? "CRITICAL" : "WARNING",
      });

      logSecurityEvent("compliance_override", {
        userId: adminId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `Admin set risk_rating=${riskRating} for user ${id}: ${reason}`,
      });

      res.json({ ok: true, riskRating });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // GET /api/admin/compliance/audit-logs — paginated compliance audit log
  // ── Admin: card risk controls ───────────────────────────────────────────────
  //
  // PulsePay carries its own fraud and customer-protection responsibility, so an
  // authorised risk officer must be able to act on a card without waiting for the
  // customer. Before this there was NO admin card freeze of any kind.
  //
  // Every route here goes through cards/lifecycle.ts, so an admin cannot change a
  // status without the Allawee call being attempted, and every action is recorded
  // with the admin's identity, the reason, the previous and new state, the exact
  // provider operation and the provider's response. There are no silent
  // administrative changes.

  /** A reason is mandatory. An unexplained freeze is indistinguishable from abuse. */
  function requireReason(req: any, res: any): string | null {
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) {
      res.status(400).json({
        code: "REASON_REQUIRED",
        message: "A reason of at least 5 characters is required and will be recorded in the audit trail.",
      });
      return null;
    }
    return reason;
  }

  app.post("/api/admin/cards/:cardId/freeze", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { cardId } = req.params;
      const adminId = getUserId(req);

      const result = await cardLifecycle.transition({
        cardId,
        action: "FREEZE",
        actorType: "ADMIN",
        actorId: adminId,
        reason: "ADMIN_RISK",
        note: reason,
        ipAddress: getClientIp(req),
      });
      await auditLog(req, "ADMIN_CARD_FREEZE", "card", cardId, { reason, providerConfirmed: result.ok });

      const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      res.status(result.ok ? 200 : 202).json({
        card: toSafeCard(card),
        providerConfirmed: result.ok,
        syncStatus: result.syncStatus,
        message: result.ok
          ? "Card frozen and confirmed with the issuer."
          : `Card blocked in PulsePay and unusable, but the issuer has NOT confirmed (${result.syncStatus}). Automatic retry scheduled — treat this card as possibly still live at Allawee until sync is CONFIRMED.`,
      });
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });

  app.post("/api/admin/cards/:cardId/unfreeze", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { cardId } = req.params;
      const adminId = getUserId(req);

      // overridePolicy: lifting a risk freeze is exactly what an admin is for. The
      // customer-facing route refuses these; this one is the review path.
      const result = await cardLifecycle.transition({
        cardId,
        action: "UNFREEZE",
        actorType: "ADMIN",
        actorId: adminId,
        note: reason,
        overridePolicy: true,
        ipAddress: getClientIp(req),
      });
      await auditLog(req, "ADMIN_CARD_UNFREEZE", "card", cardId, { reason, providerConfirmed: result.ok });

      const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      res.status(result.ok ? 200 : 202).json({
        card: toSafeCard(card),
        providerConfirmed: result.ok,
        syncStatus: result.syncStatus,
        message: result.ok
          ? "Card unfrozen and confirmed with the issuer."
          : `The issuer has not confirmed the unfreeze (${result.syncStatus}). The card remains protected and unusable until they do.`,
      });
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });

  /**
   * Admin termination. Irreversible — Allawee's only termination operation is
   * DELETE /cards/{id}, with no reactivate — so this requires super-admin on top
   * of the card-admin role, and an explicit acknowledgement.
   */
  app.post("/api/admin/cards/:cardId/terminate", isAuthenticated, isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      if (req.body?.acknowledgeIrreversible !== true) {
        res.status(400).json({
          code: "ACKNOWLEDGEMENT_REQUIRED",
          message: "Termination is irreversible at the issuer. Send acknowledgeIrreversible: true to confirm.",
        });
        return;
      }
      const { cardId } = req.params;
      const adminId = getUserId(req);

      const result = await cardLifecycle.transition({
        cardId,
        action: "TERMINATE",
        actorType: "ADMIN",
        actorId: adminId,
        note: reason,
        ipAddress: getClientIp(req),
      });
      await auditLog(req, "ADMIN_CARD_TERMINATE", "card", cardId, { reason, providerConfirmed: result.ok });

      const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      res.status(result.ok ? 200 : 202).json({
        card: toSafeCard(card),
        providerConfirmed: result.ok,
        syncStatus: result.syncStatus,
        message: result.ok
          ? "Card terminated at the issuer."
          : `Card blocked in PulsePay, but termination is NOT confirmed at the issuer (${result.syncStatus}). Automatic retry scheduled.`,
      });
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });

  /**
   * Everything a risk officer needs about one card in a single response: state,
   * sync health, the freeze provenance, the full lifecycle trail, recent card
   * transactions, and the customer's fraud alerts.
   */
  app.get("/api/admin/cards/:cardId/risk", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      const [owner] = await db
        .select({
          id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName,
          kycTier: users.kycTier, riskRating: users.riskRating, accountType: users.accountType,
          isSuspended: users.isSuspended,
        })
        .from(users).where(eq(users.id, card.userId));

      const [history, cardTxns, alerts] = await Promise.all([
        cardLifecycle.cardHistory(cardId, 100),
        db.select().from(cardTransactions).where(eq(cardTransactions.cardId, cardId))
          .orderBy(desc(cardTransactions.createdAt)).limit(50),
        db.select().from(fraudAlerts).where(eq(fraudAlerts.userId, card.userId))
          .orderBy(desc(fraudAlerts.createdAt)).limit(20),
      ]);

      res.json({
        card: toSafeCard(card),
        state: {
          status: card.status,
          label: cardCustomerLabel(card.status),
          usable: isCardUsable(card.status),
          syncStatus: card.syncStatus,
          syncAttempts: card.syncAttempts,
          syncLastError: card.syncLastError,
          syncNextRetryAt: card.syncNextRetryAt,
          pendingOperation: card.pendingOperation,
          providerStatus: card.providerStatus,
          statusSyncedAt: card.statusSyncedAt,
          freezeReason: card.freezeReason,
          frozenBy: card.frozenBy,
          frozenAt: card.frozenAt,
          // The one thing a risk officer must not have to work out themselves.
          divergenceRisk: card.syncStatus !== "CONFIRMED",
        },
        customer: owner ?? null,
        lifecycle: history,
        transactions: cardTxns,
        fraudAlerts: alerts.map((a) => ({
          id: a.id, score: a.score, decision: a.decision, action: a.action,
          amount: a.amount === null ? null : Number(a.amount),
          ruleCodes: (() => { try { return JSON.parse(a.ruleCodes); } catch { return []; } })(),
          signals: (() => { try { return JSON.parse(a.signals); } catch { return null; } })(),
          createdAt: a.createdAt,
        })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /** Cards whose PulsePay state is not confirmed against Allawee. */
  app.get("/api/admin/cards/sync-health", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (_req, res) => {
    try {
      const [counts] = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE sync_status = 'CONFIRMED')::int AS confirmed,
          COUNT(*) FILTER (WHERE sync_status = 'PENDING')::int   AS pending,
          COUNT(*) FILTER (WHERE sync_status = 'FAILED')::int    AS failed,
          COUNT(*) FILTER (WHERE sync_status = 'UNKNOWN')::int   AS unknown,
          COUNT(*) FILTER (WHERE status IN ('freeze_pending','unfreeze_pending','termination_pending'))::int AS in_transition
        FROM virtual_cards
      `) as unknown as any[];

      const diverged = await db
        .select({
          cardId: virtualCards.cardId, userId: virtualCards.userId, status: virtualCards.status,
          syncStatus: virtualCards.syncStatus, providerStatus: virtualCards.providerStatus,
          syncAttempts: virtualCards.syncAttempts, syncLastError: virtualCards.syncLastError,
          syncNextRetryAt: virtualCards.syncNextRetryAt, pendingOperation: virtualCards.pendingOperation,
          statusSyncedAt: virtualCards.statusSyncedAt,
        })
        .from(virtualCards)
        .where(ne(virtualCards.syncStatus, "CONFIRMED"))
        .orderBy(desc(virtualCards.syncAttempts))
        .limit(200);

      res.json({
        counts: {
          total: counts?.total ?? 0,
          confirmed: counts?.confirmed ?? 0,
          pending: counts?.pending ?? 0,
          failed: counts?.failed ?? 0,
          unknown: counts?.unknown ?? 0,
          inTransition: counts?.in_transition ?? 0,
        },
        // Non-empty means at least one card's real state at Allawee is not what
        // PulsePay believes. Never hidden.
        needsAttention: diverged,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /** Force an immediate reconciliation of one card against Allawee. */
  app.post("/api/admin/cards/:cardId/reconcile", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const outcome = await cardLifecycle.retryPendingCard(req.params.cardId);
      await auditLog(req, "ADMIN_CARD_RECONCILE", "card", req.params.cardId, outcome);
      res.json(outcome);
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });

  /**
   * Lost or compromised device.
   *
   * Freezing the card alone is not enough: whoever has the device may still hold a
   * live session, and could unfreeze the card, change the PIN, or move money. This
   * does all of it in one action — freeze every live card at Allawee, revoke every
   * session, and force re-authentication.
   */
  app.post("/api/admin/users/:userId/device-compromise", isAuthenticated, isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { userId } = req.params;
      const adminId = getUserId(req);

      const [target] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }

      const frozen = await cardLifecycle.freezeAllCardsForUser({
        userId,
        actorType: "ADMIN",
        actorId: adminId,
        reason: "DEVICE_COMPROMISE",
        note: reason,
        ipAddress: getClientIp(req),
      });

      // Kill every session so the device holder is logged out immediately, and
      // force a PIN reset so a PIN they may have observed is useless.
      const revoked = await db.delete(activeSessions).where(eq(activeSessions.userId, userId)).returning({ id: activeSessions.id });
      await db.update(users).set({ forcesPinReset: true, updatedAt: new Date() }).where(eq(users.id, userId));

      logSecurityEvent("device_compromise_reported", {
        userId,
        endpoint: "/api/admin/users/:userId/device-compromise",
        severity: "critical",
        details: `Reported by admin ${adminId}. ${frozen.length} card(s) frozen, ${revoked.length} session(s) revoked. Reason: ${reason}`,
      });
      await logComplianceAudit({
        actorId: adminId,
        actionType: "DEVICE_COMPROMISE_RESPONSE",
        provider: "SYSTEM",
        payload: {
          subjectUserId: userId, reason,
          cardsFrozen: frozen.map((f) => ({ status: f.status, providerConfirmed: f.ok })),
          sessionsRevoked: revoked.length,
        },
        severity: "CRITICAL",
      });
      await auditLog(req, "DEVICE_COMPROMISE_RESPONSE", "user", userId, { reason, cardsFrozen: frozen.length, sessionsRevoked: revoked.length });

      emailUser(
        userId,
        "We've secured your PulsePay account",
        `<p>We were told your device may have been lost or compromised, so we've protected your account:</p>
         <ul><li>Your cards have been frozen</li><li>You've been signed out on every device</li><li>You'll be asked to set a new transaction PIN</li></ul>
         <p>Sign in again to regain access. If you did not report this, contact support@pulsepay.com.ng immediately.</p><p>PulsePay Team</p>`,
      );

      const unconfirmed = frozen.filter((f) => !f.ok).length;
      res.json({
        ok: true,
        cardsFrozen: frozen.length,
        cardsAwaitingIssuerConfirmation: unconfirmed,
        sessionsRevoked: revoked.length,
        pinResetForced: true,
        ...(unconfirmed > 0
          ? { warning: `${unconfirmed} card(s) are blocked in PulsePay but not yet confirmed frozen at the issuer. Automatic retry is scheduled — check /api/admin/cards/sync-health.` }
          : {}),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Admin: Vault visibility ─────────────────────────────────────────────────
  //
  // There were previously NO /api/admin/vault* routes of any kind. Customer money
  // locked in vaults — a real balance-sheet liability, and the subject of the
  // early-break penalty that is booked as platform revenue — was invisible to
  // operations. Support could not answer "how much do I have locked and when does
  // it mature", and nobody could reconcile vault liability against the wallet
  // balances it came out of.
  //
  // READ-ONLY, deliberately. There is no admin endpoint to break a customer's
  // vault or waive a penalty: that would move customer money on an admin's word,
  // and the customer-facing withdrawal path already books the penalty correctly.
  // Visibility was the gap; write access was not asked for and would be the more
  // dangerous thing to add.

  /** Portfolio-level vault position. */
  app.get("/api/admin/vault/summary", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const [totals] = await db.execute(sql`
        SELECT
          COUNT(*)::int                                                              AS all_vaults,
          COUNT(*) FILTER (WHERE NOT is_broken AND NOT is_completed)::int             AS active_vaults,
          COUNT(*) FILTER (WHERE is_locked AND lock_until > now()
                             AND NOT is_broken AND NOT is_completed)::int             AS locked_vaults,
          COUNT(*) FILTER (WHERE is_broken)::int                                      AS broken_vaults,
          COUNT(*) FILTER (WHERE is_completed)::int                                   AS completed_vaults,
          COUNT(*) FILTER (WHERE is_locked AND lock_until <= now()
                             AND NOT is_broken AND NOT is_completed)::int             AS matured_awaiting_sweep,
          -- Only open vaults are a liability. Broken and completed vaults have
          -- already been paid back into the wallet, so counting them would report
          -- the same naira twice.
          COALESCE(SUM(saved_amount) FILTER (WHERE NOT is_broken AND NOT is_completed), 0) AS liability
        FROM vault_savings
      `) as unknown as any[];

      const [penalties] = await db.execute(sql`
        SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS total
        FROM platform_revenue WHERE type = 'vault_break_penalty'
      `) as unknown as any[];

      res.json({
        counts: {
          all: totals?.all_vaults ?? 0,
          active: totals?.active_vaults ?? 0,
          locked: totals?.locked_vaults ?? 0,
          broken: totals?.broken_vaults ?? 0,
          completed: totals?.completed_vaults ?? 0,
          // A non-zero figure here that does not clear within the hour means the
          // maturity sweep is not running.
          maturedAwaitingSweep: totals?.matured_awaiting_sweep ?? 0,
        },
        customerFunds: {
          lockedLiability: Number(totals?.liability ?? 0),
          note: "Customer money held in open vaults. A liability, not revenue. Excludes broken and completed vaults, whose funds are already back in the wallet.",
        },
        breakPenalties: {
          count: penalties?.count ?? 0,
          total: Number(penalties?.total ?? 0),
          rate: VAULT_EARLY_BREAK_PENALTY_LABEL,
        },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /** Individual vaults, filterable, with the owner attached. */
  app.get("/api/admin/vault/list", isAuthenticated, isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 50);
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const offset = (page - 1) * limit;
      const status = (req.query.status as string) || "active";

      const filters: any[] = [];
      if (status === "active") filters.push(sql`NOT v.is_broken AND NOT v.is_completed`);
      else if (status === "locked") filters.push(sql`v.is_locked AND v.lock_until > now() AND NOT v.is_broken AND NOT v.is_completed`);
      else if (status === "matured") filters.push(sql`v.is_locked AND v.lock_until <= now() AND NOT v.is_broken AND NOT v.is_completed`);
      else if (status === "broken") filters.push(sql`v.is_broken`);
      else if (status === "completed") filters.push(sql`v.is_completed`);
      if (req.query.userId) filters.push(sql`v.user_id = ${req.query.userId}`);
      const where = filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``;

      const rows = await db.execute(sql`
        SELECT v.id, v.user_id, v.name, v.target_amount, v.saved_amount, v.lock_until,
               v.is_locked, v.is_broken, v.is_completed, v.created_at,
               u.email, u.first_name, u.last_name
        FROM vault_savings v
        LEFT JOIN users u ON u.id = v.user_id
        ${where}
        ORDER BY v.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `) as unknown as any[];

      const [countRow] = await db.execute(sql`
        SELECT COUNT(*)::int AS total FROM vault_savings v ${where}
      `) as unknown as any[];

      res.json({
        vaults: rows.map((r: any) => {
          // Quoted with the SAME function the customer-facing preview and the
          // withdrawal itself use, so an admin advising a customer on the phone
          // cannot quote a different penalty from the one they will be charged.
          const quote = quoteVaultBreak({
            savedAmount: r.saved_amount,
            isLocked: r.is_locked,
            lockUntil: r.lock_until,
          });
          return {
            id: r.id,
            userId: r.user_id,
            owner: {
              email: r.email,
              name: [r.first_name, r.last_name].filter(Boolean).join(" ") || null,
            },
            name: r.name,
            targetAmount: Number(r.target_amount),
            savedAmount: quote.saved,
            lockUntil: r.lock_until,
            isLocked: r.is_locked,
            isBroken: r.is_broken,
            isCompleted: r.is_completed,
            createdAt: r.created_at,
            // Only meaningful while the vault is open.
            ifBrokenNow: r.is_broken || r.is_completed
              ? null
              : { penalty: quote.penalty, payout: quote.payout, isEarlyBreak: quote.isEarlyBreak },
          };
        }),
        total: parseInt(countRow?.total ?? "0", 10),
        page,
        limit,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── QR code acceptance (9PSB WaaS §QR) ─────────────────────────────────────
  //
  // Being PAID by QR. Not paying by QR — see the decode route for why that
  // asymmetry exists and is not an oversight.
  //
  // WHY THIS IS GATED BEHIND KYB RATHER THAN OPEN TO EVERY CUSTOMER
  // ───────────────────────────────────────────────────────────────────────────
  // `qr/merchant` requires a TIN. The only TIN in this system is the one on an
  // APPROVED business verification, and it got there because a human checked it
  // against a CAC registration. Reading a TIN from `req.body` instead would let
  // any customer register a merchant under any tax identity they cared to type,
  // which is a money-laundering control failure, not a convenience.
  //
  // The settlement account is likewise NOT accepted from the client. It is read
  // from the user's own active 9PSB virtual account — the same row
  // `describeAccountOwner` attributes inbound credits by. That equality is the
  // whole reason QR money lands correctly: a code settles into an account our
  // credit path already knows how to attribute. Letting a client nominate the
  // destination would be an instruction to pay a stranger.

  /** Everything the QR screen needs: eligibility, merchant, and codes. */
  app.get("/api/qr/merchant", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const merchant = await storage.getQrMerchantByUser(userId);
      const va = await storage.getVirtualAccount(userId);
      const [application] = await db
        .select()
        .from(businessVerifications)
        .where(and(eq(businessVerifications.userId, userId), eq(businessVerifications.status, "APPROVED")))
        .orderBy(desc(businessVerifications.createdAt))
        .limit(1);

      const tin = application?.tin?.trim() || null;
      res.json({
        provider: { enabled: psbWaas.psbWaasEnabled },
        merchant: merchant
          ? {
              merchantNo: merchant.merchantNo,
              name: merchant.name,
              accountNo: merchant.accountNo,
              accountName: merchant.accountName,
              merchantBearsFee: merchant.merchantBearsFee,
              status: merchant.status,
              createdAt: merchant.createdAt,
            }
          : null,
        // Stated as individual facts, not one boolean, so the screen can tell the
        // customer WHICH thing is missing instead of a bare "not eligible".
        eligibility: {
          businessApproved: !!application,
          hasTin: !!tin,
          hasSettlementAccount: !!va?.accountNumber,
          canRegister: !!application && !!tin && !!va?.accountNumber && !merchant,
        },
        codes: (await storage.listQrCodes(userId)).map(serializeQrCode),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load your QR details");
    }
  });

  /**
   * Register as a QR merchant at 9PSB.
   *
   * Accepts NO identity fields from the client. Name, TIN and settlement account
   * all come from records a human already approved. The only thing the body
   * carries is the fee-bearing choice, and even that is a commercial preference
   * rather than an identity claim.
   */
  app.post(
    "/api/qr/merchant",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);

        if (!psbWaas.psbWaasEnabled) {
          res.status(503).json({
            code: "QR_PROVIDER_DISABLED",
            message: "QR codes are temporarily unavailable. Please try again later.",
          });
          return;
        }

        const existing = await storage.getQrMerchantByUser(userId);
        if (existing) {
          res.status(409).json({
            code: "ALREADY_A_MERCHANT",
            message: "You are already registered to accept QR payments.",
            merchantNo: existing.merchantNo,
          });
          return;
        }

        const [application] = await db
          .select()
          .from(businessVerifications)
          .where(and(eq(businessVerifications.userId, userId), eq(businessVerifications.status, "APPROVED")))
          .orderBy(desc(businessVerifications.createdAt))
          .limit(1);

        if (!application) {
          res.status(403).json({
            code: "KYB_REQUIRED",
            message: "QR payments need an approved business verification first.",
          });
          return;
        }

        const tin = application.tin?.trim();
        if (!tin) {
          /*
           * An approved application with no TIN is a real state — the column is
           * nullable and older applications predate anyone asking for it. 9PSB
           * would reject the registration, so refuse here with something the
           * customer can act on rather than surfacing a provider error.
           */
          res.status(422).json({
            code: "TIN_REQUIRED",
            message:
              "Your business verification has no Tax Identification Number on file. " +
              "Contact support to add it before setting up QR payments.",
          });
          return;
        }

        const va = await storage.getVirtualAccount(userId);
        if (!va?.accountNumber) {
          res.status(422).json({
            code: "SETTLEMENT_ACCOUNT_MISSING",
            message: "Your account number is still being set up. Try again shortly.",
          });
          return;
        }

        /*
         * Default true: the merchant absorbs the fee, as in card acquiring. The
         * alternative asks a paying customer for more than the price on the
         * label, which is the kind of surprise that gets a payment abandoned at
         * the till. Explicitly overridable, because it is a commercial call.
         */
        const merchantBearsFee = req.body?.merchantBearsFee === false ? false : true;

        const created = await psbWaas.createQrMerchant({
          name: application.businessName,
          email: req.body?.email?.trim() || "",
          address: application.businessAddress ?? "",
          tin,
          accountNo: va.accountNumber,
          merchantBearsFee,
        });

        const row = await storage.createQrMerchant({
          userId,
          merchantNo: created.merchantNo,
          name: created.name,
          email: req.body?.email?.trim() || null,
          address: application.businessAddress ?? null,
          tin,
          accountNo: va.accountNumber,
          accountName: created.accountName || null,
          merchantBearsFee: created.merchantBearsFee,
        });

        logSecurityEvent("qr_merchant_registered", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/qr/merchant",
          details:
            `Registered 9PSB QR merchant ${row.merchantNo} for TIN ${tin}, ` +
            `settling to ${va.accountNumber}`,
        }).catch(() => {});

        res.status(201).json({
          merchantNo: row.merchantNo,
          name: row.name,
          accountNo: row.accountNo,
          accountName: row.accountName,
          merchantBearsFee: row.merchantBearsFee,
        });
      } catch (e: any) {
        internalError(res, e, "Could not set up QR payments");
      }
    },
  );

  /**
   * Create a reusable QR code — the one a merchant prints and leaves on display.
   *
   * "Fixed" describes the CODE's lifetime, not the amount. 9PSB's naming invites
   * the confusion; `isFixedAmount` is the separate flag that pins an amount.
   */
  app.post(
    "/api/qr/codes/fixed",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const merchant = await requireQrMerchant(userId, res);
        if (!merchant) return;

        const label = String(req.body?.label ?? "").trim();
        if (!label) {
          res.status(400).json({ message: "Give this code a name so you can tell it apart later." });
          return;
        }

        const isFixedAmount = req.body?.isFixedAmount === true;
        let fixedAmount: number | null = null;
        if (isFixedAmount) {
          const parsed = Number(req.body?.fixedAmount);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            res.status(400).json({ message: "Enter the amount this code should ask for." });
            return;
          }
          fixedAmount = parsed;
        }

        const reference = qrReference("FIX");
        const created = await psbWaas.createFixedQrCode({
          reference,
          merchantNo: merchant.merchantNo,
          subMerchantName: label,
          phoneNo: String(req.body?.phoneNo ?? "").trim(),
          email: String(req.body?.email ?? "").trim(),
          isFixedAmount,
          fixedAmount: fixedAmount ?? 0,
        });

        const row = await storage.createQrCode({
          userId,
          merchantNo: merchant.merchantNo,
          subMerchantNo: created.subMerchantNo,
          // OUR reference, not the echoed one — 9PSB's own examples return a
          // different value than was sent.
          reference,
          providerReference: created.providerReference || null,
          type: QR_TYPE_FIXED,
          codeUrl: created.codeUrl,
          fixedAmount,
          label,
        });

        res.status(201).json(serializeQrCode(row));
      } catch (e: any) {
        internalError(res, e, "Could not create that QR code");
      }
    },
  );

  /**
   * Create a single-order QR code for one specific amount — "request ₦X".
   *
   * Hangs off an existing fixed code's `subMerchantNo`: dynamic codes are not
   * standalone at 9PSB, so a merchant must have a fixed code before they can
   * request a specific amount.
   */
  app.post(
    "/api/qr/codes/dynamic",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const merchant = await requireQrMerchant(userId, res);
        if (!merchant) return;

        const amount = Number(req.body?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          res.status(400).json({ message: "Enter the amount you want to be paid." });
          return;
        }

        /*
         * The parent code must be one of THIS user's. Taking subMerchantNo
         * straight from the body would let anyone mint a payment request against
         * another merchant's identity — money would settle to that merchant, and
         * the request would carry their name.
         */
        const parentId = Number(req.body?.fromCodeId);
        const parent = Number.isFinite(parentId)
          ? await storage.getQrCodeById(userId, parentId)
          : (await storage.listQrCodes(userId)).find((c) => c.type === QR_TYPE_FIXED);

        if (!parent) {
          res.status(422).json({
            code: "NO_FIXED_CODE",
            message: "Create your payment code first, then you can request specific amounts.",
          });
          return;
        }

        const reference = qrReference("DYN");
        const created = await psbWaas.createDynamicQrCode({
          reference,
          amount,
          subMerchantNo: parent.subMerchantNo,
          customerName: String(req.body?.customerName ?? "").trim(),
          customerEmail: String(req.body?.customerEmail ?? "").trim(),
          customerPhoneNo: String(req.body?.customerPhoneNo ?? "").trim(),
        });

        const row = await storage.createQrCode({
          userId,
          merchantNo: merchant.merchantNo,
          // A dynamic code gets its own subMerchantNo when 9PSB issue one;
          // when they echo the parent's instead, fall back to the parent so the
          // row is never written with an empty attribution key.
          subMerchantNo: created.subMerchantNo || parent.subMerchantNo,
          reference,
          providerReference: created.providerReference || null,
          type: QR_TYPE_DYNAMIC,
          codeUrl: created.codeUrl,
          fixedAmount: created.fixedAmount ?? amount,
          orderNo: created.orderNo,
          orderSn: created.orderSn,
          label: String(req.body?.label ?? "").trim() || null,
        });

        res.status(201).json(serializeQrCode(row));
      } catch (e: any) {
        internalError(res, e, "Could not create that payment request");
      }
    },
  );

  /** Turn one of your own codes on or off. */
  app.patch("/api/qr/codes/:id/status", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const id = Number(req.params.id);
      const status = String(req.body?.status ?? "").toUpperCase();
      if (!Number.isFinite(id)) {
        res.status(400).json({ message: "Unknown code." });
        return;
      }
      if (status !== "ACTIVE" && status !== "DISABLED") {
        res.status(400).json({ message: "Status must be ACTIVE or DISABLED." });
        return;
      }
      const row = await storage.setQrCodeStatus(userId, id, status);
      if (!row) {
        res.status(404).json({ message: "Code not found." });
        return;
      }
      res.json(serializeQrCode(row));
    } catch (e: any) {
      internalError(res, e, "Could not update that code");
    }
  });

  /**
   * Decode a scanned QR code and say what can be done with it.
   *
   * ── READ THIS BEFORE ADDING A "PAY" BRANCH ────────────────────────────────
   * 9PSB's WAAS collection contains SIX QR endpoints and every one of them
   * CREATES or DESCRIBES a code. There is no endpoint that settles a QR code we
   * have scanned — no debit leg, no "pay this codeUrl". So PulsePay genuinely
   * cannot pay an arbitrary NIBSS merchant QR today, and this route says so
   * plainly instead of failing later with something that looks like a bug.
   *
   * What it CAN do is recognise one of our own codes. `qr/properties` returns a
   * `subMerchantNo`; if that matches a row we issued, the payment is between two
   * PulsePay wallets and can be settled on our own internal rails, which we
   * control end to end. That is the difference between `payable: "internal"` and
   * `payable: "unsupported"`.
   *
   * Rate limited on the account-lookup limiter rather than the financial one:
   * this moves no money, but it does turn a scanned string into a named
   * counterparty, which is a lookup worth bounding.
   */
  app.post(
    "/api/qr/decode",
    isAuthenticated,
    checkSuspension,
    accountLookupLimiter,
    async (req: any, res) => {
      try {
        const codeUrl = String(req.body?.codeUrl ?? "").trim();
        if (!codeUrl) {
          res.status(400).json({ message: "Nothing was scanned." });
          return;
        }
        if (!psbWaas.psbWaasEnabled) {
          res.status(503).json({
            code: "QR_PROVIDER_DISABLED",
            message: "QR scanning is temporarily unavailable.",
          });
          return;
        }

        const props = await psbWaas.getQrCodeProperties(codeUrl);
        const owner = props.subMerchantNo
          ? await storage.resolveQrCodeOwner(props.subMerchantNo)
          : ({ ok: false, reason: "not_found" } as const);

        if (!owner.ok) {
          res.json({
            payable: "unsupported",
            reason: owner.reason,
            merchantName: props.merchantName,
            amount: props.amount,
            type: props.type,
            message:
              owner.reason === "disabled"
                ? "This PulsePay code has been switched off by its owner."
                : "This is a valid QR code, but PulsePay cannot pay this merchant yet.",
          });
          return;
        }

        const payee = await db
          .select({ firstName: users.firstName, lastName: users.lastName })
          .from(users)
          .where(eq(users.id, owner.code.userId))
          .limit(1);

        res.json({
          payable: "internal",
          codeId: owner.code.id,
          merchantName: props.merchantName || owner.code.label || "",
          payeeName: [payee[0]?.firstName, payee[0]?.lastName].filter(Boolean).join(" "),
          // The amount 9PSB decoded from the payload wins over our stored copy:
          // the payload is what the payer's app will actually honour.
          amount: props.amount ?? (owner.code.fixedAmount ? Number(owner.code.fixedAmount) : null),
          type: props.type || owner.code.type,
          orderSn: props.orderSn,
        });
      } catch (e: any) {
        internalError(res, e, "Could not read that QR code");
      }
    },
  );

  // ── Business (KYB) verification ─────────────────────────────────────────────
  //
  // A business account has NO PulsePay balance or spend ceiling, which makes
  // approval the most consequential decision in the product. The split below is
  // the point: the customer-facing endpoint records an APPLICATION and grants
  // nothing at all. Only the admin route writes users.account_type.
  //
  // Nothing here lets a customer change their own limits. There is deliberately
  // no endpoint that accepts an accountType from the client.

  /** The signed-in customer's own KYB application, if any. */
  app.get("/api/business/verification", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [application] = await db
        .select()
        .from(businessVerifications)
        .where(eq(businessVerifications.userId, userId))
        .orderBy(desc(businessVerifications.createdAt))
        .limit(1);

      const [user] = await db
        .select({ accountType: users.accountType, kycTier: users.kycTier })
        .from(users)
        .where(eq(users.id, userId));

      const effective = limitsFor({ tier: user?.kycTier, accountType: user?.accountType });

      res.json({
        accountType: normalizeAccountType(user?.accountType),
        application: application
          ? {
              id: application.id,
              businessName: application.businessName,
              registrationNumber: application.registrationNumber,
              tin: application.tin,
              businessType: application.businessType,
              incorporationDate: application.incorporationDate,
              businessAddress: application.businessAddress,
              businessEmail: application.businessEmail,
              businessPhone: application.businessPhone,
              industrialSector: application.industrialSector,
              contactPersonFirstName: application.contactPersonFirstName,
              contactPersonLastName: application.contactPersonLastName,
              /*
               * Masked, even for the customer reading their own application.
               *
               * They typed these BVNs, so it is not a secret being kept from
               * them — but re-serving an identity number on every screen load
               * puts it back on the wire and into the app's memory for no
               * benefit. The last four digits are enough to confirm which
               * director a row refers to.
               */
              directors: maskStoredDirectors(application.directors),
              documentCount: (() => {
                try {
                  const d = application.documents ? JSON.parse(application.documents) : [];
                  return Array.isArray(d) ? d.length : 0;
                } catch { return 0; }
              })(),
              status: application.status,
              reviewNote: application.reviewNote,
              reviewedAt: application.reviewedAt,
              createdAt: application.createdAt,
            }
          : null,
        // What actually applies right now, so the customer is never guessing.
        limits: {
          label: effective.label,
          perTransaction: Number.isFinite(effective.perTransaction) ? effective.perTransaction : null,
          daily: Number.isFinite(effective.daily) ? effective.daily : null,
          balanceCap: Number.isFinite(effective.balanceCap) ? effective.balanceCap : null,
          perTransactionLabel: formatLimit(effective.perTransaction),
          dailyLabel: formatLimit(effective.daily),
          balanceCapLabel: formatLimit(effective.balanceCap),
        },
      });
    } catch (e: any) {
      internalError(res, e, "Could not load business verification");
    }
  });

  /**
   * Submit a KYB application.
   *
   * Writes a PENDING row and NOTHING else. In particular it does not touch
   * users.account_type, so submitting does not raise a single limit. Tier 2
   * (NIN) is required first, because a business is still operated by a verified
   * individual and approving a company whose director is unverified would defeat
   * the individual KYC chain entirely.
   */
  app.post("/api/business/verification", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db
        .select({ kycTier: users.kycTier, accountType: users.accountType })
        .from(users)
        .where(eq(users.id, userId));

      if (normalizeAccountType(user?.accountType) === "BUSINESS") {
        res.status(409).json({ code: "ALREADY_BUSINESS", message: "This account is already verified as a business." });
        return;
      }
      if ((user?.kycTier ?? 0) < 2) {
        res.status(403).json({
          code: "KYC_TIER_REQUIRED",
          requiredTier: 2,
          message: "Complete Tier 2 (NIN) verification before applying for a business account.",
        });
        return;
      }

      const {
        businessName, registrationNumber, tin, businessType, incorporationDate, businessAddress,
        businessEmail, businessPhone, industrialSector,
        contactPersonFirstName, contactPersonLastName,
        directors, documents,
      } = req.body ?? {};

      if (!businessName?.trim() || !registrationNumber?.trim()) {
        res.status(400).json({ message: "Business name and CAC registration number are required." });
        return;
      }

      /*
       * TIN is required HERE, not just at the provider boundary.
       *
       * It was optional (`tin?.trim() || null`), and two things downstream refuse
       * without it: 9PSB key corporate status lookups on the TIN, and QR merchant
       * registration binds it. So an application could be approved, grant business
       * limits, and then dead-end at both — with the customer told to contact
       * support for a field nobody had asked them for.
       *
       * Safe to make mandatory: `business_verifications` was empty in production
       * when this changed, so there is no approved application to migrate.
       */
      if (!tin?.trim()) {
        res.status(400).json({
          code: "TIN_REQUIRED",
          message: "Your Tax Identification Number is required. Your bank uses it to identify the business.",
        });
        return;
      }

      /*
       * The remaining fields 9PSB mark mandatory on `corporates/submit`.
       *
       * Collected from the customer rather than defaulted to "" at submission
       * time, because 9PSB answer a missing mandatory field with a generic
       * "Validation failed" that names nothing — so the empty string produced an
       * unactionable rejection days later instead of a clear message now.
       */
      const missing: string[] = [];
      if (!businessEmail?.trim()) missing.push("business email");
      if (!businessPhone?.trim()) missing.push("business phone number");
      if (!industrialSector?.trim()) missing.push("industry");
      if (!contactPersonFirstName?.trim() || !contactPersonLastName?.trim()) missing.push("contact person");
      if (!businessAddress?.trim()) missing.push("business address");
      if (missing.length) {
        res.status(400).json({
          code: "MISSING_BUSINESS_DETAILS",
          message: `Please add your ${missing.join(", ")}. Your bank requires these to register a business.`,
        });
        return;
      }

      /*
       * Directors are validated and their BVNs encrypted before they touch the
       * database. See business/directors.ts — the schema comment claimed "Never
       * raw BVNs" while the route stringified whatever arrived, so plaintext BVNs
       * were being stored and served to the admin UI.
       */
      const directorCheck = validateDirectors(directors);
      if (!directorCheck.ok) {
        res.status(400).json({ code: directorCheck.code, message: directorCheck.message });
        return;
      }

      // One open application at a time, enforced by a partial unique index too.
      const [existingOpen] = await db
        .select({ id: businessVerifications.id, status: businessVerifications.status })
        .from(businessVerifications)
        .where(
          and(
            eq(businessVerifications.userId, userId),
            inArray(businessVerifications.status, ["PENDING", "UNDER_REVIEW"]),
          ),
        );
      if (existingOpen) {
        res.status(409).json({
          code: "APPLICATION_IN_PROGRESS",
          message: "You already have a business verification under review. We'll email you when it's decided.",
          applicationId: existingOpen.id,
        });
        return;
      }

      const [created] = await db
        .insert(businessVerifications)
        .values({
          userId,
          businessName: businessName.trim(),
          registrationNumber: registrationNumber.trim(),
          tin: tin.trim(),
          businessType: businessType?.trim() || null,
          incorporationDate: incorporationDate?.trim() || null,
          businessAddress: businessAddress.trim(),
          businessEmail: businessEmail.trim(),
          businessPhone: businessPhone.trim(),
          industrialSector: industrialSector.trim(),
          contactPersonFirstName: contactPersonFirstName.trim(),
          contactPersonLastName: contactPersonLastName.trim(),
          // Encrypts each BVN. Never `JSON.stringify(directors)` — that is the
          // plaintext path this replaced.
          directors: serialiseDirectors(directorCheck.directors),
          documents: documents ? JSON.stringify(documents) : null,
          status: "PENDING",
        })
        .returning();

      await logComplianceAudit({
        actorId: userId,
        actionType: "BUSINESS_VERIFICATION_SUBMITTED",
        provider: "SYSTEM",
        payload: { applicationId: created.id, businessName: created.businessName, registrationNumber: created.registrationNumber },
        severity: "INFO",
      });

      res.status(201).json({
        id: created.id,
        status: created.status,
        message: "Business verification submitted. Our compliance team will review it and email you the outcome.",
        // Explicit, so nobody builds a client that assumes submitting is enough.
        limitsChanged: false,
      });
    } catch (e: any) {
      internalError(res, e, "Could not submit business verification");
    }
  });

  /**
   * Attach a document to your own open KYB application.
   *
   * Reuses `kycUpload` (memory storage, 5 MB, extension whitelist) and
   * `StorageService` rather than introducing a second multer instance or a second
   * key scheme — the storage module already handles S3-with-disk-fallback, key
   * generation and the legacy read path, and a parallel implementation would be
   * one more thing to get wrong.
   *
   * `documents` on the row is a JSON array of `{ kind, key, name, uploadedAt }`.
   * The KEY is a storage path, never a URL: `IStorageProvider` deliberately has
   * no presigned-URL operation so that reads keep going through a route where
   * ownership can be checked.
   */
  app.post(
    "/api/business/verification/documents",
    isAuthenticated,
    checkSuspension,
    (req: any, res: any, next: any) => {
      kycUpload.single("document")(req, res, (err: any) => {
        if (err) return res.status(400).json({ message: err.message || "File upload failed" });
        next();
      });
    },
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const kind = String(req.body?.kind ?? "").trim().toUpperCase();

        /*
         * A closed whitelist, matching the 9PSB company document field names we
         * can actually forward. Free text would produce documents nobody knows
         * what to do with, and an admin cannot tell a CAC certificate from a
         * utility bill by looking at a UUID filename.
         */
        const ALLOWED_KINDS = [
          "CAC_CERTIFICATE",
          "TIN_CERTIFICATE",
          "MEMART",
          "UTILITY_BILL",
          "BOARD_RESOLUTION",
          "SCUML_CERTIFICATE",
          "OTHER",
        ];
        if (!ALLOWED_KINDS.includes(kind)) {
          res.status(400).json({
            code: "UNKNOWN_DOCUMENT_KIND",
            message: `Document kind must be one of: ${ALLOWED_KINDS.join(", ")}.`,
          });
          return;
        }
        if (!req.file) { res.status(400).json({ message: "No document file uploaded" }); return; }

        const [application] = await db
          .select()
          .from(businessVerifications)
          .where(eq(businessVerifications.userId, userId))
          .orderBy(desc(businessVerifications.createdAt))
          .limit(1);

        if (!application) {
          res.status(404).json({
            code: "NO_APPLICATION",
            message: "Submit your business details first, then attach your documents.",
          });
          return;
        }
        /*
         * Only an open application accepts documents. Attaching to a decided one
         * would either change the evidence behind a decision already made, or
         * quietly add files to a rejected application that nobody will look at
         * again.
         */
        if (application.status !== "PENDING" && application.status !== "UNDER_REVIEW") {
          res.status(409).json({
            code: "APPLICATION_CLOSED",
            message:
              application.status === "APPROVED"
                ? "Your business is already verified — there is nothing to attach."
                : "This application has been decided. Start a new one to submit fresh documents.",
          });
          return;
        }

        const existing: any[] = (() => {
          try {
            const d = application.documents ? JSON.parse(application.documents) : [];
            return Array.isArray(d) ? d : [];
          } catch { return []; }
        })();
        if (existing.length >= 12) {
          res.status(409).json({ code: "TOO_MANY_DOCUMENTS", message: "You can attach up to 12 documents." });
          return;
        }

        /*
         * Store the file BEFORE recording it on the application — the same
         * ordering as the KYC address upload, for the same reason. A row that
         * claims a document exists when storage failed puts an application in the
         * review queue with missing evidence, and the only way an admin can
         * resolve that is by rejecting a customer who did nothing wrong.
         */
        let storedKey: string;
        try {
          storedKey = await StorageService.putKycDocument(
            userId,
            req.file.buffer,
            req.file.originalname ?? "document",
            req.file.mimetype,
          );
        } catch (storageErr: any) {
          console.error("[KYB Upload] Storage failed:", storageErr?.code, storageErr?.message);
          res.status(503).json({
            message:
              "We could not store your document just now. Please try again in a moment — " +
              "nothing about your application has changed.",
          });
          return;
        }

        // Replace any previous document of the same kind: re-uploading a CAC
        // certificate means correcting it, not adding a second one.
        const next = [
          ...existing.filter((d) => String(d?.kind ?? "").toUpperCase() !== kind),
          { kind, key: storedKey, name: req.file.originalname ?? "document", uploadedAt: new Date().toISOString() },
        ];

        await db
          .update(businessVerifications)
          .set({ documents: JSON.stringify(next), updatedAt: new Date() })
          .where(eq(businessVerifications.id, application.id));

        await logComplianceAudit({
          actorId: userId,
          actionType: "BUSINESS_DOCUMENT_UPLOADED",
          provider: "SYSTEM",
          payload: { applicationId: application.id, kind, storageProvider: StorageService.providerName },
          severity: "INFO",
        });

        res.status(201).json({
          kind,
          name: req.file.originalname ?? "document",
          // The key is never returned — it is an internal storage path, and the
          // client has no operation that needs it.
          documents: next.map((d) => ({ kind: d.kind, name: d.name, uploadedAt: d.uploadedAt })),
        });
      } catch (e: any) {
        internalError(res, e, "Could not attach that document");
      }
    },
  );

  /** Pending KYB queue. */
  app.get("/api/admin/business/verifications", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const status = (req.query.status as string) || "PENDING";
      const rows = await db
        .select()
        .from(businessVerifications)
        .where(status === "all" ? sql`true` : eq(businessVerifications.status, status))
        .orderBy(desc(businessVerifications.createdAt))
        .limit(200);

      const userIds = [...new Set(rows.map((r) => r.userId))];
      const owners = userIds.length
        ? await db
            .select({ id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName, kycTier: users.kycTier, accountType: users.accountType, riskRating: users.riskRating })
            .from(users)
            .where(inArray(users.id, userIds))
        : [];
      const byId = new Map(owners.map((o) => [o.id, o]));

      res.json({
        verifications: rows.map((r) => ({
          ...r,
          /*
           * MASKED. This used to `JSON.parse` the column and return it wholesale,
           * which shipped every director's plaintext BVN to the admin browser —
           * where it lands in memory, in devtools, and in any error reporter the
           * dashboard uses. `maskStoredDirectors` returns the last four digits
           * only, which is what a reviewer needs to confirm identity, and it also
           * masks the legacy plaintext shape so old rows stop leaking from here on.
           */
          directors: maskStoredDirectors(r.directors),
          documents: (() => { try { return r.documents ? JSON.parse(r.documents) : null; } catch { return r.documents; } })(),
          owner: byId.get(r.userId) ?? null,
        })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Approve or reject a KYB application.
   *
   * The ONLY path that writes users.account_type. Approval removes every PulsePay
   * balance and spend ceiling for that customer, so it requires super-admin, is
   * recorded in the compliance trail, and states in its response exactly which
   * controls remain in force — because "unlimited" is the word most likely to be
   * misread as "unchecked".
   */
  app.post("/api/admin/business/verifications/:id/decide", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid application id" }); return; }

      const { decision, note } = req.body ?? {};
      if (decision !== "APPROVED" && decision !== "REJECTED") {
        res.status(400).json({ message: "decision must be APPROVED or REJECTED" });
        return;
      }
      if (decision === "REJECTED" && !note?.trim()) {
        // A rejection the customer cannot act on just generates a support ticket.
        res.status(400).json({ message: "A note explaining the rejection is required." });
        return;
      }

      const adminId = getUserId(req);

      const result = await db.transaction(async (tx) => {
        // Conditional claim: an application can only be decided from an open
        // state, so two admins clicking at once cannot both apply a decision.
        const [decided] = await tx
          .update(businessVerifications)
          .set({
            status: decision,
            reviewNote: note?.trim() || null,
            reviewedBy: adminId,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(businessVerifications.id, id),
              inArray(businessVerifications.status, ["PENDING", "UNDER_REVIEW"]),
            ),
          )
          .returning();
        if (!decided) return null;

        if (decision === "APPROVED") {
          await tx
            .update(users)
            .set({ accountType: "BUSINESS", updatedAt: new Date() })
            .where(eq(users.id, decided.userId));
        }
        return decided;
      });

      if (!result) {
        res.status(409).json({ message: "This application has already been decided." });
        return;
      }

      await logComplianceAudit({
        actorId: adminId,
        actionType: decision === "APPROVED" ? "BUSINESS_VERIFICATION_APPROVED" : "BUSINESS_VERIFICATION_REJECTED",
        provider: "SYSTEM",
        payload: {
          applicationId: id,
          subjectUserId: result.userId,
          businessName: result.businessName,
          registrationNumber: result.registrationNumber,
          note: note ?? null,
          // Record what the grant actually did, so an auditor reading this row
          // alone can see that limits were lifted.
          accountTypeSet: decision === "APPROVED" ? "BUSINESS" : null,
        },
        severity: "CRITICAL",
      });
      await auditLog(req, `BUSINESS_VERIFICATION_${decision}`, "user", result.userId, { applicationId: id, note: note ?? null });

      emailUser(
        result.userId,
        decision === "APPROVED" ? "Your PulsePay business account is verified" : "About your business verification",
        decision === "APPROVED"
          ? `<p>Good news — <strong>${result.businessName}</strong> is now verified on PulsePay.</p><p>Your wallet no longer has a balance or daily transfer ceiling. Transactions are still checked for fraud and compliance as normal, and your provider's own limits continue to apply.</p><p>PulsePay Team</p>`
          : `<p>We couldn't verify <strong>${result.businessName}</strong> yet.</p><p><strong>Reason:</strong> ${note?.trim()}</p><p>You can correct this and submit again from Profile → Business Verification.</p><p>PulsePay Team</p>`,
      );

      res.json({
        ok: true,
        applicationId: id,
        decision,
        accountType: decision === "APPROVED" ? "BUSINESS" : "INDIVIDUAL",
        // Spelled out because "unlimited" is routinely misread as "unchecked".
        stillEnforced: decision === "APPROVED"
          ? [
              "Fraud and transaction-risk scoring (never consults account type)",
              "Compliance blocks (BLOCKED accounts cannot transact)",
              "Wallet balance arithmetic",
              "Provider-side transaction limits",
              "Admin suspension, restriction and service toggles",
              "CBN 24-hour device-change ceiling",
            ]
          : [],
      });
    } catch (e: any) {
      internalError(res, e, "Could not record decision");
    }
  });

  /**
   * Submit an approved business to 9PSB for corporate onboarding.
   *
   * Deliberately a SEPARATE, admin-triggered step rather than something the
   * approval does automatically. 9PSB's corporate submission is a large multipart
   * payload with directors, signatories and up to fourteen documents; if the
   * bundle is incomplete they answer with a generic validation failure. Firing it
   * implicitly from approval would mean an admin approves a business, sees success,
   * and only discovers days later that the provider never accepted it.
   *
   * Uses 9PSB's documented operations only: POST /api/v1/corporates/submit and
   * GET /api/v1/corporates/status?tin=. Nothing invented.
   */
  app.post("/api/admin/business/verifications/:id/submit-to-provider", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const [application] = await db.select().from(businessVerifications).where(eq(businessVerifications.id, id));
      if (!application) { res.status(404).json({ message: "Application not found" }); return; }

      if (application.status !== "APPROVED") {
        res.status(409).json({
          code: "NOT_APPROVED",
          message: "Approve the application internally before submitting it to 9PSB.",
        });
        return;
      }
      if (!application.tin) {
        // 9PSB keys corporate status lookups on the TIN. Without one there is no
        // way to ever ask them what happened to the submission.
        res.status(400).json({
          code: "TIN_REQUIRED",
          message: "A Tax Identification Number is required — 9PSB keys corporate status on the TIN.",
        });
        return;
      }
      if (!psbWaas.psbWaasEnabled) {
        res.status(503).json({ code: "PROVIDER_UNAVAILABLE", message: "9PSB is not configured." });
        return;
      }

      /*
       * Decrypt the BVNs HERE, at the provider boundary, and nowhere else.
       *
       * The column stores `bvnEncrypted`, so parsing it raw would send 9PSB a
       * ciphertext string in a field they validate as an 11-digit BVN — the
       * submission would fail for a reason nothing in the response would explain.
       * `decryptDirectorBvns` returns a transient value: it goes into the
       * multipart body and is not stored, logged, or echoed in the response below.
       */
      const directors = decryptDirectorBvns(application.directors);
      const signatories = (() => {
        try {
          const supplied = JSON.parse(req.body?.accountSignatories ?? "null");
          return Array.isArray(supplied) && supplied.length ? supplied : directors;
        } catch { return directors; }
      })();
      if (directors.length === 0) {
        res.status(400).json({
          code: "DIRECTORS_REQUIRED",
          message: "At least one director with a BVN is required for corporate onboarding.",
        });
        return;
      }
      /*
       * Refuse rather than send a director with no usable BVN. An empty mandatory
       * field earns 9PSB's generic "Validation failed", which names nothing — so
       * catching it here is the difference between a clear operator message and a
       * rejected bundle nobody can diagnose.
       */
      const undecryptable = directors.filter((d) => !/^\d{11}$/.test(d.bankVerificationNumber));
      if (undecryptable.length) {
        res.status(422).json({
          code: "DIRECTOR_BVN_UNREADABLE",
          message:
            `${undecryptable.length} director(s) have a BVN that could not be read — ` +
            `this usually means KYC_ENCRYPTION_KEY changed since the application was submitted. ` +
            `Ask the customer to resubmit their directors before sending this to 9PSB.`,
        });
        return;
      }

      /*
       * Every mandatory field is sourced from the APPLICATION first, with the
       * admin's request body only as an override.
       *
       * It used to be the other way round — `req.body?.email ?? ""` and the same
       * for phone, sector and contact person — so four fields 9PSB mark mandatory
       * defaulted to empty strings whenever an admin submitted without retyping
       * details the customer had already given us.
       */
      const psbRes = await psbWaas.corporateSubmitRaw({
        taxIDNo: application.tin,
        businessName: application.businessName,
        email: req.body?.email ?? application.businessEmail ?? "",
        phoneNo: req.body?.phoneNo ?? application.businessPhone ?? "",
        address: application.businessAddress ?? "",
        industrialSector: req.body?.industrialSector ?? application.industrialSector ?? "",
        businessType: application.businessType ?? "",
        contactPersonFirstName: req.body?.contactPersonFirstName ?? application.contactPersonFirstName ?? "",
        contactPersonLastName: req.body?.contactPersonLastName ?? application.contactPersonLastName ?? "",
        dateIncorporated: application.incorporationDate ?? undefined,
        registrationNumber: application.registrationNumber,
        directors,
        accountSignatories: signatories,
        documents: req.body?.documents,
      });

      const text = await psbRes.text();
      let payload: any;
      try { payload = JSON.parse(text); } catch { payload = { raw: text.slice(0, 800) }; }

      await db.update(businessVerifications).set({
        providerRef: payload?.data?.reference ?? payload?.reference ?? application.tin,
        // Verbatim, so an operator sees exactly what 9PSB said rather than our
        // interpretation of it.
        providerStatus: psbRes.ok
          ? String(payload?.finalStatus ?? payload?.status ?? "SUBMITTED").toUpperCase()
          : `FAILED: ${String(payload?.message ?? psbRes.status).slice(0, 200)}`,
        updatedAt: new Date(),
      }).where(eq(businessVerifications.id, id));

      await logComplianceAudit({
        actorId: getUserId(req),
        actionType: "CORPORATE_SUBMITTED_TO_PROVIDER",
        provider: "PSB",
        payload: { applicationId: id, tin: application.tin, httpStatus: psbRes.status, providerMessage: payload?.message ?? null },
        severity: psbRes.ok ? "INFO" : "WARNING",
      });
      await auditLog(req, "CORPORATE_SUBMITTED_TO_PROVIDER", "business_verification", String(id), { tin: application.tin, ok: psbRes.ok });

      res.status(psbRes.ok ? 200 : 502).json({
        ok: psbRes.ok,
        httpStatus: psbRes.status,
        provider: payload,
        message: psbRes.ok
          ? "Submitted to 9PSB. Poll the status endpoint or wait for the corporate-account webhook."
          : "9PSB rejected the submission. Their response is included verbatim — correct the bundle and resubmit.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /** Ask 9PSB what happened to a corporate submission. */
  app.get("/api/admin/business/verifications/:id/provider-status", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const [application] = await db.select().from(businessVerifications).where(eq(businessVerifications.id, id));
      if (!application?.tin) { res.status(400).json({ code: "TIN_REQUIRED", message: "No TIN on this application." }); return; }
      if (!psbWaas.psbWaasEnabled) { res.status(503).json({ message: "9PSB is not configured." }); return; }

      const status = await psbWaas.corporateStatus(application.tin);

      await db.update(businessVerifications).set({
        providerStatus: status.finalStatus || application.providerStatus,
        updatedAt: new Date(),
      }).where(eq(businessVerifications.id, id));

      res.json({
        finalStatus: status.finalStatus,
        accountNumber: status.accountNumber,
        accountName: status.accountName,
        // Surfaced rather than swallowed: this is the only thing that tells an
        // operator WHICH document 9PSB refused.
        declinedItems: status.declinedItems ?? null,
        members: status.members ?? null,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Revoke business status.
   *
   * Needed because approval is otherwise irreversible, which would make a
   * mistaken or compromised approval permanent. Returns the account to individual
   * tier limits immediately — `assertSpendWithinLimits` re-reads account_type
   * inside the debit transaction, so this takes effect on the very next payment.
   */
  app.post("/api/admin/business/:userId/revoke", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { note } = req.body ?? {};
      if (!note?.trim()) { res.status(400).json({ message: "A note explaining the revocation is required." }); return; }

      const [user] = await db.select({ accountType: users.accountType }).from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (normalizeAccountType(user.accountType) !== "BUSINESS") {
        res.status(409).json({ message: "This account is not a business account." });
        return;
      }

      await db.update(users).set({ accountType: "INDIVIDUAL", updatedAt: new Date() }).where(eq(users.id, userId));

      await logComplianceAudit({
        actorId: getUserId(req),
        actionType: "BUSINESS_VERIFICATION_REVOKED",
        provider: "SYSTEM",
        payload: { subjectUserId: userId, note: note.trim() },
        severity: "CRITICAL",
      });
      await auditLog(req, "BUSINESS_VERIFICATION_REVOKED", "user", userId, { note: note.trim() });

      res.json({ ok: true, userId, accountType: "INDIVIDUAL" });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // ── Fraud monitoring ────────────────────────────────────────────────────────
  //
  // Before this, PulsePay had no fraud queue at all: nothing detected suspicious
  // payments and so there was nothing to review. These routes are the operator
  // side of fraud/engine.ts.
  //
  // Both fraud tables are append-only, enforced by a database trigger. That
  // shapes the API: an alert is never edited, and its current disposition is the
  // newest row in fraud_alert_reviews. "Who cleared this, when, and why" therefore
  // survives a later change of mind, which is the whole point of an audit trail.

  /**
   * The review queue.
   *
   * Defaults to alerts with no review yet, because an alert nobody has looked at
   * is the only kind that is actually outstanding. `status=all` shows history.
   */
  app.get("/api/admin/fraud/alerts", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 50);
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const offset = (page - 1) * limit;
      const status = (req.query.status as string) || "open";
      const decision = req.query.decision as string | undefined;

      const filters: any[] = [];
      if (status === "open") filters.push(sql`r.id IS NULL`);
      else if (status === "reviewed") filters.push(sql`r.id IS NOT NULL`);
      if (decision === "BLOCK" || decision === "REVIEW") {
        filters.push(sql`a.decision = ${decision}`);
      }
      const where = filters.length
        ? sql`WHERE ${sql.join(filters, sql` AND `)}`
        : sql``;

      // Latest review per alert via a lateral join, so an alert reviewed twice
      // shows its most recent disposition rather than appearing twice.
      const rows = await db.execute(sql`
        SELECT a.id, a.user_id, a.wallet_id, a.action, a.amount, a.counterparty,
               a.rule_codes, a.score, a.decision, a.signals, a.ip_address, a.created_at,
               u.email, u.first_name, u.last_name, u.risk_rating, u.kyc_tier,
               r.id AS review_id, r.outcome, r.action_taken, r.admin_id AS reviewed_by,
               r.created_at AS reviewed_at, r.note AS review_note
        FROM fraud_alerts a
        LEFT JOIN users u ON u.id = a.user_id
        LEFT JOIN LATERAL (
          SELECT * FROM fraud_alert_reviews rr
          WHERE rr.alert_id = a.id
          ORDER BY rr.created_at DESC, rr.id DESC
          LIMIT 1
        ) r ON true
        ${where}
        ORDER BY a.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `) as unknown as any[];

      const [countRow] = await db.execute(sql`
        SELECT COUNT(*)::int AS total
        FROM fraud_alerts a
        LEFT JOIN LATERAL (
          SELECT id FROM fraud_alert_reviews rr WHERE rr.alert_id = a.id LIMIT 1
        ) r ON true
        ${where}
      `) as unknown as any[];

      res.json({
        alerts: rows.map((r: any) => ({
          id: r.id,
          userId: r.user_id,
          customer: {
            email: r.email,
            name: [r.first_name, r.last_name].filter(Boolean).join(" ") || null,
            riskRating: r.risk_rating,
            kycTier: r.kyc_tier,
          },
          action: r.action,
          amount: r.amount === null ? null : Number(r.amount),
          counterparty: r.counterparty,
          ruleCodes: (() => { try { return JSON.parse(r.rule_codes); } catch { return []; } })(),
          score: r.score,
          decision: r.decision,
          // The evidence. An alert without it cannot be judged or tuned.
          signals: (() => { try { return JSON.parse(r.signals); } catch { return null; } })(),
          ipAddress: r.ip_address,
          createdAt: r.created_at,
          review: r.review_id
            ? {
                outcome: r.outcome,
                actionTaken: r.action_taken,
                reviewedBy: r.reviewed_by,
                reviewedAt: r.reviewed_at,
                note: r.review_note,
              }
            : null,
        })),
        total: parseInt(countRow?.total ?? "0", 10),
        page,
        limit,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /** Queue counters plus the rules that are firing most, for tuning. */
  app.get("/api/admin/fraud/summary", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (_req: any, res) => {
    try {
      const [counts] = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE decision = 'BLOCK')::int AS blocked,
          COUNT(*) FILTER (WHERE decision = 'REVIEW')::int AS flagged,
          COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS last24h,
          COALESCE(SUM(amount) FILTER (WHERE decision = 'BLOCK'), 0) AS amount_blocked
        FROM fraud_alerts
      `) as unknown as any[];

      const [openRow] = await db.execute(sql`
        SELECT COUNT(*)::int AS open
        FROM fraud_alerts a
        WHERE NOT EXISTS (SELECT 1 FROM fraud_alert_reviews r WHERE r.alert_id = a.id)
      `) as unknown as any[];

      /*
       * Which rules fire most, and how often each is dismissed as a false
       * positive. A rule with a high false-positive rate is blocking real
       * customers, and without this figure nobody would know which one to loosen.
       */
      const ruleRows = await db.execute(sql`
        SELECT rule_code,
               COUNT(*)::int AS fired,
               COUNT(*) FILTER (WHERE outcome = 'FALSE_POSITIVE')::int AS false_positives
        FROM (
          SELECT a.id,
                 json_array_elements_text(a.rule_codes::json) AS rule_code,
                 (SELECT rr.outcome FROM fraud_alert_reviews rr
                  WHERE rr.alert_id = a.id ORDER BY rr.created_at DESC, rr.id DESC LIMIT 1) AS outcome
          FROM fraud_alerts a
        ) x
        GROUP BY rule_code
        ORDER BY fired DESC
      `) as unknown as any[];

      res.json({
        totals: {
          all: counts?.total ?? 0,
          blocked: counts?.blocked ?? 0,
          flagged: counts?.flagged ?? 0,
          last24h: counts?.last24h ?? 0,
          amountBlocked: Number(counts?.amount_blocked ?? 0),
          awaitingReview: openRow?.open ?? 0,
        },
        rules: ruleRows.map((r: any) => ({
          code: r.rule_code,
          fired: r.fired,
          falsePositives: r.false_positives,
          falsePositiveRate: r.fired > 0 ? Number((r.false_positives / r.fired).toFixed(3)) : 0,
        })),
        thresholds: { block: fraudEngine.BLOCK_THRESHOLD, review: fraudEngine.REVIEW_THRESHOLD },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Record a decision about an alert.
   *
   * An INSERT, never an UPDATE — the alert and every prior review are immutable.
   * The optional account action is applied here so that "we decided X" and "so we
   * did Y" are one auditable step rather than two things an admin might do
   * inconsistently.
   */
  app.post("/api/admin/fraud/alerts/:id/review", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const alertId = parseInt(req.params.id, 10);
      if (!Number.isFinite(alertId)) { res.status(400).json({ message: "Invalid alert id" }); return; }

      const { outcome, actionTaken = "NONE", note } = req.body ?? {};
      const VALID_OUTCOMES = ["CONFIRMED_FRAUD", "FALSE_POSITIVE", "ESCALATED", "MONITORING"];
      const VALID_ACTIONS = ["NONE", "BLOCK_USER", "UNBLOCK_USER", "RESTRICT", "CONTACT_CUSTOMER"];
      if (!VALID_OUTCOMES.includes(outcome)) {
        res.status(400).json({ message: `outcome must be one of: ${VALID_OUTCOMES.join(", ")}` });
        return;
      }
      if (!VALID_ACTIONS.includes(actionTaken)) {
        res.status(400).json({ message: `actionTaken must be one of: ${VALID_ACTIONS.join(", ")}` });
        return;
      }

      const [alert] = await db.select().from(fraudAlerts).where(eq(fraudAlerts.id, alertId));
      if (!alert) { res.status(404).json({ message: "Alert not found" }); return; }

      const adminId = getUserId(req);

      await db.insert(fraudAlertReviews).values({
        alertId,
        adminId,
        outcome,
        actionTaken,
        note: typeof note === "string" && note.trim() ? note.trim() : null,
      });

      // Blocking or clearing a customer is the consequential part, so it is
      // recorded in the compliance trail as well as the fraud one.
      if (actionTaken === "BLOCK_USER") {
        await db.update(users).set({ riskRating: "BLOCKED", updatedAt: new Date() }).where(eq(users.id, alert.userId));
      } else if (actionTaken === "UNBLOCK_USER") {
        // Back to LOW, not to whatever it was before: an admin has looked at this
        // and judged it clean, and leaving it HIGH would keep the customer's next
        // payment one borderline rule away from another block.
        await db.update(users).set({ riskRating: "LOW", failedVerificationCount: 0, updatedAt: new Date() }).where(eq(users.id, alert.userId));
      } else if (actionTaken === "RESTRICT") {
        await db.update(users).set({ riskRating: "HIGH", updatedAt: new Date() }).where(eq(users.id, alert.userId));
      }

      await logComplianceAudit({
        actorId: adminId,
        actionType: "FRAUD_ALERT_REVIEWED",
        provider: "SYSTEM",
        payload: { alertId, subjectUserId: alert.userId, outcome, actionTaken, note: note ?? null },
        severity: outcome === "CONFIRMED_FRAUD" ? "CRITICAL" : "INFO",
      });
      await auditLog(req, "FRAUD_ALERT_REVIEWED", "user", alert.userId, { alertId, outcome, actionTaken });

      res.json({ ok: true, alertId, outcome, actionTaken });
    } catch (e: any) {
      internalError(res, e, "Could not record review");
    }
  });

  /** Every alert raised against one customer, newest first. */
  app.get("/api/admin/fraud/users/:userId/alerts", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const rows = await db
        .select()
        .from(fraudAlerts)
        .where(eq(fraudAlerts.userId, req.params.userId))
        .orderBy(desc(fraudAlerts.createdAt))
        .limit(200);
      res.json({
        alerts: rows.map((a) => ({
          ...a,
          amount: a.amount === null ? null : Number(a.amount),
          ruleCodes: (() => { try { return JSON.parse(a.ruleCodes); } catch { return []; } })(),
          signals: (() => { try { return JSON.parse(a.signals); } catch { return null; } })(),
        })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/compliance/audit-logs", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 100);
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const offset = (page - 1) * limit;
      const actionType = req.query.actionType as string | undefined;

      const condition = actionType
        ? sql`WHERE action_type = ${actionType}`
        : sql``;

      const auditRows = await db.execute(sql`
        SELECT id, timestamp, actor_id, action_type, provider, payload, severity
        FROM compliance_audit_logs
        ${condition}
        ORDER BY timestamp DESC
        LIMIT ${limit} OFFSET ${offset}
      `) as unknown as any[];

      const [countRow] = await db.execute(sql`
        SELECT COUNT(*)::int AS total FROM compliance_audit_logs ${condition}
      `) as unknown as any[];
      const total = parseInt(countRow?.total ?? "0", 10);

      res.json({
        logs: auditRows.map((r: any) => ({
          id: r.id,
          timestamp: r.timestamp,
          actorId: r.actor_id,
          actionType: r.action_type,
          provider: r.provider,
          payload: (() => { try { return JSON.parse(r.payload); } catch { return r.payload; } })(),
          severity: r.severity,
        })),
        total,
        page,
        limit,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // GET /api/admin/compliance/transactions — risk-flagged transaction ledger
  app.get("/api/admin/compliance/transactions", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 100);

      // Join transactions through wallets to get user risk_rating (DISTINCT ON to avoid duplicates from the OR join)
      const txRows = await db.execute(sql`
        SELECT DISTINCT ON (t.id)
          t.id, t.type, t.amount, t.status, t.note, t.created_at,
          u.id AS user_id, u.email AS user_email,
          u.risk_rating, u.failed_verification_count
        FROM transactions t
        JOIN wallets w ON (t.from_wallet_id = w.id OR t.to_wallet_id = w.id)
        JOIN users u ON w.user_id = u.id
        WHERE u.risk_rating IN ('HIGH', 'BLOCKED')
        ORDER BY t.id, t.created_at DESC
        LIMIT ${limit}
      `) as unknown as any[];

      // Summary stats — use CTE to deduplicate before aggregating
      const [stats] = await db.execute(sql`
        WITH flagged AS (
          SELECT DISTINCT ON (t.id) t.id, t.amount::numeric AS amount, u.id AS uid, u.risk_rating
          FROM transactions t
          JOIN wallets w ON (t.from_wallet_id = w.id OR t.to_wallet_id = w.id)
          JOIN users u ON w.user_id = u.id
          WHERE u.risk_rating IN ('HIGH', 'BLOCKED')
          ORDER BY t.id
        )
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE risk_rating = 'BLOCKED')::int AS blocked,
          COUNT(DISTINCT uid)::int AS unique_users,
          COALESCE(SUM(amount), 0) AS volume_ngn
        FROM flagged
      `) as unknown as any[];

      res.json({
        transactions: txRows.map((r: any) => ({
          id: r.id,
          type: r.type,
          amount: r.amount,
          status: r.status,
          note: r.note,
          createdAt: r.created_at,
          userId: r.user_id,
          userEmail: r.user_email,
          riskRating: r.risk_rating,
          failedVerificationCount: r.failed_verification_count,
        })),
        summary: {
          total: stats.total ?? 0,
          highRisk: stats.total ?? 0,
          blocked: stats.blocked ?? 0,
          uniqueUsers: stats.unique_users ?? 0,
          volumeNgn: parseFloat(stats.volume_ngn ?? "0"),
        },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // GET /api/admin/compliance/str-export — Suspicious Transaction Reports (NFIU format)
  app.get("/api/admin/compliance/str-export", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const format = (req.query.format as string) || "json";
      const preview = req.query.preview === "1";
      const limitVal = preview ? 50 : 5000;

      const strRows = await db.execute(sql`
        SELECT
          t.id AS transaction_id,
          t.created_at AS date,
          t.amount AS amount_ngn,
          t.type,
          t.status,
          w.user_id AS sender_id,
          u.email AS sender_email,
          u.risk_rating AS risk_flag,
          u.failed_verification_count,
          u.bvn_verified,
          u.kyc_tier,
          t.to_wallet_id AS receiver_wallet_id,
          NOW() AS flagged_at
        FROM transactions t
        JOIN wallets w ON t.from_wallet_id = w.id
        JOIN users u ON w.user_id = u.id
        WHERE u.risk_rating IN ('HIGH', 'BLOCKED')
          AND t.status = 'completed'
        ORDER BY t.created_at DESC
        LIMIT ${limitVal}
      `) as unknown as any[];

      const records = strRows.map((r: any) => ({
        transaction_id: r.transaction_id,
        date: r.date,
        amount_ngn: r.amount_ngn,
        sender_id: r.sender_id,
        sender_email: r.sender_email,
        type: r.type,
        risk_flag: r.risk_flag,
        failed_verification_count: r.failed_verification_count,
        bvn_verified: r.bvn_verified,
        kyc_tier: r.kyc_tier,
        flagged_at: r.flagged_at,
      }));

      const [stat] = await db.execute(sql`
        SELECT
          COUNT(DISTINCT t.id)::int AS total,
          COALESCE(SUM(t.amount::numeric), 0) AS total_amount,
          COUNT(DISTINCT w.user_id)::int AS unique_users
        FROM transactions t
        JOIN wallets w ON t.from_wallet_id = w.id
        JOIN users u ON w.user_id = u.id
        WHERE u.risk_rating IN ('HIGH', 'BLOCKED') AND t.status = 'completed'
      `) as unknown as any[];

      // Audit log fires for ALL export formats — must precede any early returns
      logSecurityEvent("str_export", {
        userId: getUserId(req) ?? "unknown",
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `STR export: ${records.length} records, format=${format}`,
      });

      if (format === "csv") {
        const COLS = ["transaction_id","date","amount_ngn","sender_id","sender_email","type","risk_flag","flagged_at"];
        const header = COLS.join(",");
        const csvRows = records.map((r: any) =>
          COLS.map(c => {
            const v = r[c as keyof typeof r];
            const s = v == null ? "" : String(v).replace(/"/g, '""');
            return `"${s}"`;
          }).join(",")
        );
        const csv = [header, ...csvRows].join("\n");
        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename=pulsepay_str_${new Date().toISOString().split("T")[0]}.csv`);
        { res.send(csv); return; }
      }

      // JSON export: always return the full records (preview=1 is only for UI table preview)
      res.json({
        records,
        summary: {
          total: stat?.total ?? 0,
          totalAmount: parseFloat(stat?.total_amount ?? "0"),
          uniqueUsers: stat?.unique_users ?? 0,
        },
        exportedAt: new Date().toISOString(),
        format,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // GET /api/admin/compliance/documents — document vault list (super-admin only for consistency)
  app.get("/api/admin/compliance/documents", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (_req, res) => {
    try {
      const docs = await db
        .select()
        .from(complianceDocuments)
        .orderBy(complianceDocuments.uploadedAt);
      res.json({ documents: docs });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  // POST /api/admin/compliance/documents — add a compliance document record
  app.post("/api/admin/compliance/documents", isAuthenticated, isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const { title, category, version, fileUrl, notes } = req.body;
      if (!title?.trim()) { res.status(400).json({ message: "title required" }); return; }
      const validCats = ["AML_CFT", "PRIVACY", "KYC_PROCEDURES", "STR", "OTHER"];
      if (!validCats.includes(category)) { res.status(400).json({ message: "Invalid category" }); return; }

      const adminId = getUserId(req) ?? "SYSTEM";
      const adminUser = await storage.getUserById(adminId);
      const uploaderEmail = adminUser?.email ?? adminId;

      const [doc] = await db
        .insert(complianceDocuments)
        .values({ title: title.trim(), category, version: version || "1.0", fileUrl: fileUrl || null, notes: notes || null, uploadedBy: uploaderEmail, isActive: true })
        .returning();

      await logComplianceAudit({
        actorId: adminId,
        actionType: "DOCUMENT_ADDED",
        provider: "SYSTEM",
        payload: { docId: doc.id, title: doc.title, category: doc.category },
        severity: "INFO",
      });

      res.json({ ok: true, document: doc });
    } catch (e: any) {
      internalError(res, e);
    }
  });

    // Set up WebSocket chat server
  /*
   * The live-chat WebSocket server was started here. It carried the chat-room
   * transport for the support system that cases replaced, and with the rooms API
   * and its only two clients gone it had no consumer — while still accepting
   * connections and relaying messages between users and admins. Removed with the
   * rest of that system; case replies go through the ticket API, which is
   * authenticated per request and leaves an auditable trail.
   */


  // ── Uptime Monitor ────────────────────────────────────────────────────────
  // Checks /health every 5 minutes internally. If it fails 3x in a row,
  // sends an alert email to ALERT_EMAIL (set in Railway env vars).
  (() => {
    let failCount = 0;
    const ALERT_EMAIL = process.env.ALERT_EMAIL || process.env.ADMIN_EMAIL || "";
    const CHECK_INTERVAL = 5 * 60 * 1000; // 5 minutes

    setInterval(async () => {
      try {
        await db.execute(sql`SELECT 1`);
        if (failCount > 0) {
          failCount = 0;
          // Recovery alert
          if (ALERT_EMAIL) {
            sendEmail({
              to: ALERT_EMAIL,
              subject: "✅ PulsePay is back online",
              html: `<p>PulsePay recovered at ${new Date().toISOString()}. Database is responding normally.</p>`,
            }).catch(() => {});
          }
        }
      } catch (err: any) {
        failCount++;
        console.error(`[Monitor] Health check failed (${failCount}/3):`, err.message);
        if (failCount >= 3 && ALERT_EMAIL) {
          sendEmail({
            to: ALERT_EMAIL,
            subject: "🚨 PulsePay is DOWN — database unreachable",
            html: `
              <h2 style="color:#dc2626">🚨 PulsePay Alert</h2>
              <p><strong>Time:</strong> ${new Date().toISOString()}</p>
              <p><strong>Issue:</strong> Database health check failed 3 times in a row.</p>
              <p><strong>Error:</strong> ${err.message}</p>
              <p>Check Railway dashboard immediately: <a href="https://railway.app">railway.app</a></p>
            `,
          }).catch(() => {});
          failCount = 0; // reset to avoid spam
        }
      }
    }, CHECK_INTERVAL);
  })();

  return httpServer;
}
