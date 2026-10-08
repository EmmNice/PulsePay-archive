import type { Express } from "express";
import { createServer, type Server } from "http";
import { createHash, randomBytes, timingSafeEqual, randomInt } from "crypto";
import path from "path";
import fs from "fs";
import { storage, transferLedgerReference, TRANSACTION_PAGE_DEFAULT, TRANSACTION_PAGE_MAX } from "../storage";
import { generatePublicReference, transferProviderReference } from "../transfers/publicReference";
import { resolveRecipientBankName } from "../transfers/bankName";
import { withCounterparties } from "../transactions/counterparty.js";
import { photosForSavedRecipients } from "../transfers/recipientPhotos.js";
import { db, executeRows, pool } from "../db";
import { subscriptions, supportMessages, chatRooms, chatMessages, transactions, virtualAccounts, identityVerificationSessions, bankTransfers, virtualCards, vaultSavings, vaultPayouts, vaultAutoFundSchedules, vaultAutoFundOccurrences, wallets, platformRevenue, webhookLogs, securityEvents, activeSessions, webhookQueue, reconciliationReports, notifications, disputes, type Dispute, type InsertDispute, adminPricingTiers, referrals } from "@workspace/db";
import { eq, desc, asc, and, or, sql, gte, lte, lt, isNull, isNotNull, gt, ne, inArray, notInArray } from "drizzle-orm";
import {
  clampMonth,
  currentLagosMonth,
  formatMonthKey,
  isFutureMonth,
  lagosMonthWindow,
  lagosParts,
  parseMonthKey,
  shiftMonth,
} from "@workspace/statement-period";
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
import { emailCardCreated, emailCardCreationFailed, emailCardFunded, emailCardUnfrozen } from "../cards/emails";
import { enqueueEmail } from "../email/outbox";
import { emailConfig } from "../email/config";
import { validateKycId, listKycIdTypes, DEFAULT_KYC_ID_TYPE, NIN_ALWAYS_REQUIRED_MESSAGE } from "../kyc-id-types";
import { adminNameChangeRequests, supportTickets } from "@workspace/db";
import { ledgerVerificationIncident } from "@workspace/db";
import { evaluateSla as evaluateSupportSla } from "../support/sla";
import { alertCaseOverdue as alertSupportCaseOverdue } from "../support/notify";
import { toSafeUser } from "../safeUser.js";
import { api } from "../shared-routes";
import { z } from "zod/v4";
import { setupAuth } from "../integrations/auth";
import { insertSupportMessageSchema } from "@workspace/db";
import { registerLocalAuthRoutes, normalizeNgPhone } from "../localAuth";
import { registerBearerAuthRoutes } from "../bearerAuthRoutes";
import { isFamilyLive, revokeFamiliesForSession } from "../refreshTokenStore.js";
import { respondUnauthorized } from "../bearerSession";
import { setTransferPin, verifyTransferPin, verifyPinForRead, checkLockout, pinSetRequirement } from "../pin";
import { checkPinForDebit, requirePinForDebit, consumeBiometricAuthorization, consumeWebauthnAuthorization } from "../pinGate";
import { describePinWeakness, CARD_PIN_MUST_DIFFER_MESSAGE } from "@workspace/pin-policy";
import { requireSignedRequestIfEnrolled } from "../requestSigning";
import { bootstrapSuperAdminId, isBootstrapSuperAdmin } from "../superAdmin";
import {
  hasPermission,
  assertRoleChangeAllowed,
  assertNotLastSuperAdmin,
  PrivilegeEscalationError,
  describeAdminAuthority,
  type AdminPermission,
} from "../adminPermissions";
import { authenticateStaffAdmin } from "../staff/staffAdminBridge";
import { resolveStaffSession } from "../staff/staffGate";
import { getStaffAccountById, staffConsoleAccess } from "../staff/staffAccounts";
import { describeStaffAuthority, normaliseRoles as normaliseStaffRoles } from "../staff/staffPermissions";
import { AIService } from "../ai";
import { aiConfig } from "../ai/config/AIConfig";
import { buildFinancialContext, dailyClosingBalances, type TransactionLike } from "../ai/finContext";

const BALANCE_HISTORY_DAYS = 14;

const MAX_INLINE_CARD_RECONCILES = 3;
import { upcomingCommitments, type Commitment } from "../fin/recurring";
import { listBudgets, budgetProgress, setBudget, deleteBudget, BudgetInputError, suggestBudgets, type BudgetProgress, type BudgetSuggestion } from "../fin/budgets";
import { proposeActions, buildActionInstruction, looksLikeMoneyMovement, spendAmountInQuestion, MONEY_MOVEMENT_REFUSAL } from "../fin/actions";
// Screens Fin can offer to open, for the half of a savings plan it cannot arrange. Not actions:
// nothing here executes, and nothing here is persisted — see fin/destinations.ts.
import {
  proposeDestinations,
  buildDestinationInstruction,
  autoFundDestination,
} from "../fin/destinations";
import {
  searchTermCandidates,
  transfersMissingFromLedger,
  escapeLikeTerm,
  MAX_NOTE_SEARCH_RESULTS,
} from "../fin/transactionSearch";
// The counterparty join, in one place. It used to be inline here and was applied to the recent-ledger
// list only, which is why the narration search could never name a bank — see fin/counterparties.ts.
import { enrichCounterparties } from "../fin/counterparties";
import { listGoals, createGoal, updateGoal, deleteGoal, goalProgress, vaultBalancesFor, GoalInputError, type GoalProgress } from "../fin/goals";
import { getMemory, setMemory, forgetMemory, statedMonthlyIncome, MemoryInputError, MEMORY_KINDS, type MemoryEntry } from "../fin/memory";
import {
  categorise,
  spendByCategory,
  netMoneyFlow,
  categoryLabel,
  isSettled,
  BUDGETABLE_CATEGORIES,
  SETTLED_TRANSACTION_STATUS_LIST,
} from "../fin/categorise";
import { categorySpikes } from "../fin/alertRules";
// Fin's financial data is read exclusively through these accessors. Each one resolves its
// ownership predicate from a FinScope, and a FinScope can only be built from a session user id —
// see fin/dataAccess.ts for why the capability is shaped that way rather than left to convention.
import {
  resolveFinScope,
  getCurrentBalance,
  getTransactionHistory,
  getBalanceSnapshots,
  getMonthlyAggregateRows,
  searchTransactionNarration,
  searchTransferNarration,
  getTransferFees,
  getVaults,
  getAutoFundSchedules,
  getAutoFundOccurrences,
  getRecurringPayments,
  getVaultClosures,
} from "../fin/dataAccess";
// Fin's action system. The executor is the ONLY thing that turns a confirmed action into a change,
// and `actionSafety` is the allowlist it checks first — see fin/actionSafety.ts for why the
// money-movement prohibition lives there rather than in the prompt.
import { executeFinAction, requiresPin } from "../fin/actionExecutor";
import { isSafeFinAction, ForbiddenFinActionError } from "../fin/actionSafety";
import {
  loadAction,
  claimForExecution,
  markExecuted,
  markFailed,
  releaseClaim,
  recordProposedActions,
  recentlyExecuted,
  newActionId,
} from "../fin/pendingActions";
import {
  auditFinActionExecuted,
  auditFinActionFailed,
  auditFinActionForbidden,
  auditFinDataAccess,
} from "../fin/audit";
import { buildFeeWindow, buildTransferFeeWindow, type FeeContext } from "../fin/fees";
import {
  buildMonthlyHistory,
  MONTHLY_HISTORY_MONTHS,
  type MonthlyHistory,
} from "../fin/monthlyHistory";
import {
  buildVaultsContext,
  resolveVaultClosures,
  closedVaultQuestion,
  staleClosedVaultNames,
  type VaultsContext,
} from "../fin/vaultContext";
// The history-preserving Auto Fund service. Both the Vault screen's routes and Fin's action
// executor go through it, so an edit records what it replaced no matter where it came from.
import {
  createAutoFundSchedule,
  updateAutoFundSchedule,
  setAutoFundStatus,
  listConfigHistory,
  AutoFundConfigError,
} from "../vault/autoFundConfig";
import { buildSubscriptionsContext, type SubscriptionsContext } from "../fin/subscriptionContext";
import {
  buildBalanceReconciliation,
  buildDailyBalanceChanges,
  type BalanceReconciliation,
  type DailyBalanceChange,
} from "../fin/balanceChange";
import {
  fundingDefinitelyFailed,
  SwervFundNotSettledError,
} from "../payment/adapters/swerv/fundSettlement";
import { formatBillingAddress } from "../payment/adapters/swerv/billingAddress";
import type { CardBillingAddress } from "../payment/types/dtos";
import {
  validateChangeRequest,
  validateName,
  approvedPatch,
  affectsProviderIdentity,
  summariseChanges,
  waitingDays,
  verifyNameCorrection,
  isDocumentType,
  REQUESTABLE_FIELDS,
  FIELD_LABELS,
  DOCUMENT_TYPES,
  DOCUMENT_TYPE_LABELS,
  IN_FLIGHT_STATUSES,
  SUPPORTING_DOCUMENT_REQUIRED_CODE,
  AUTHORISATION_LETTER_REQUIRED_CODE,
  AUTHORISATION_LETTER_POINTS,
  AUTHORISATION_LETTER_SUMMARY,
  VERIFICATION_FAILED_CUSTOMER_MESSAGE,
  VERIFICATION_SUCCEEDED_CUSTOMER_MESSAGE,
  type FieldChange,
} from "../profileChangeRequests";
import { validateDocumentBytes } from "../documentBytes";
import { scheduleNamePatch } from "../nameChangeSchedule";
import {
  applyNameChangeNow,
  intendedNameFrom,
  mirrorBeneficiaryName,
  mirrorQrSettlementName,
  mirrorWalletName,
} from "../nameChangeApply";
import { walletAccountName } from "../walletAccountName";
import { scheduleJob, type JobContext } from "../cron-utils";
import { dailyReportingPeriod } from "../reconciliation/period";
import {
  adjustmentRefusalMessage,
  canRequestAdjustment,
  decideApproval,
  decideRejection,
  isSimulatedExecution,
} from "../admin/balanceAdjustment";
import {
  createAdjustmentRequest,
  expireStaleRequests,
  getAdjustmentRequest,
  isTestAccount,
  listAdjustmentRequests,
  recordExecution,
  recordRejection,
} from "../admin/balanceAdjustmentStore";
import { assessBalanceAdjustmentAfterCommit } from "../admin/balanceAdjustmentMonitoring";
import { BUSINESS_TIMEZONE } from "../time/businessDay";
import {
  approvalReadiness,
  requiredStepsFor,
  viewOfStep,
  type ApprovalReadiness,
  type ProviderStep,
  type ProviderStepKind,
} from "../nameChangeProviderSteps";
import {
  confirmBankStepFromLiveEnquiry,
  ensureSteps,
  markStepSent,
  recordStepOutcome,
  stepsForRequest,
} from "../nameChangeProviderStepStore";
// Every place a customer's name appears, so an approval can report what landed and what did not
// rather than returning a bare success for a half-applied rename.
import { summariseNameSurfaces, type NameSurfaceOutcome } from "../nameSurfaces";
import {
  compareTiers,
  describeTierComparison,
  describeTierOrder,
  mayGrantTier3,
  MIN_PROVIDER_TIER_FOR_TIER3,
  recordUpgradeRequest,
  refreshProviderTier,
} from "../kyc/providerTier";
import { derivedKycTier } from "../kyc/derivedTier";
import { meterTokenToStore, parseMeterToken } from "../electricityToken";
import {
  checkProviderHoldsName,
  describeProviderNameCheck,
  expectedProviderName,
  type ProviderNameCheck,
} from "../nameChangeProviderCheck";
import { namedPeriods } from "../ai/finPeriods";
import {
  lagosDateString,
  lagosHumanTimestamp,
  lagosMonthName,
  startOfLagosDay,
  startOfLagosMonth,
  startOfNextLagosMonth,
  startOfPreviousLagosMonth,
} from "../ai/finPeriods.js";
import { getDataPlanCatalogue, resolveDataPlan } from "../dataPlans.js";
import {
  appendTurn,
  getOrCreateActiveConversation,
  historyForModel,
  listConversations,
  loadActiveConversation,
  loadConversationById,
  noteActionOutcome,
  priorConversations,
  reopenConversation,
  startNewConversation,
  titleIfUnset,
} from "../ai/finConversation.js";
import { registerSupportRoutes } from "../support/routes";
import { attachLiveChatSockets } from "../support/liveChat/wsServer";
import { users } from "@workspace/db";
import bcrypt from "bcryptjs";
import * as transfers from "../transfers";
import * as bills from "../bills";
import * as psbWaas from "../psb-waas";
import { buildPsbDiagnostic } from "../psb-diagnostic.js";
import * as billerBrandService from "../billers/brandService";
import {
  customerFacingDiscountRules,
  getDiscountRules,
  quoteDiscount,
  quoteDataPurchase,
  setDiscountRules,
} from "../billerDiscounts.js";
import { getBillerCatalogue, resolveCataloguePrice } from "../billerCatalogue.js";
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
import * as vtpassApi from "../vtpass";
import { handleVtpassCallback } from "../webhooks/vtpassCallback";
import { vtpassCatalogueStatus } from "../billers/vtpassCatalogue";
import { broadbandCatalogue, broadbandProviders, resolveBroadbandPlan } from "../broadband";
import { paymentConfig } from "../payment/config/PaymentConfig.js";
import { PaymentError } from "../payment/types/errors";
import {
  classifyPsbDiagnosticMessage,
  livePsbDiagnosticAuthorized,
  safePsbDiagnosticResponseCode,
  safePsbDiagnosticStatus,
  safeVtpassDiagnosticStatus,
} from "../psb-live-diagnostic.js";
import { recordProviderFailure, recentProviderFailures, scrubProviderMessage } from "../providerDiag";
import { VirtualAccountConflictError } from "../virtualAccountIntegrity";
import { timingReport, timingTotals } from "../requestTiming";

const PROCESS_STARTED_AT = new Date().toISOString();
import * as flutterwave from "../flutterwave";
import { handleInboundWebhook } from "../webhooks/handleInboundWebhook";
import {
  replayInboundWebhookQueue,
  countUnrecoveredWebhooks,
  countStalledWebhooks,
  REPLAY_ATTEMPT_BUDGET,
} from "../webhooks/webhookQueueReplayer";
import { handleSwervWebhook } from "../webhooks/swervWebhook";
import {
  getInboundWebhookProvider,
  listInboundWebhookProviders,
  activeBankCreditProvider,
  logInboundWebhookStatus,
} from "../webhooks/registry";
import { getControlBool, getControlNumber, seedDefaultControls, isControlKey, validateControlValue, CONTROL_KEYS } from "../controls";
import {
  NGN_CARD_MOVEMENT_CONTROL,
  NGN_CARD_MOVEMENT_HTTP_STATUS,
  ngnCardMovementRefusal,
} from "../cards/ngnContainment";
import * as cardFundingReconciler from "../cards/fundingReconciler";
import {
  observeFundingTransaction,
  fundingProviderIdentity,
} from "../cards/fundingTransactionIdentity";
import {
  collapseExactFundingDuplicates,
  customerCardOperationLabel,
} from "../cards/transactionActivity";
import { sweepCardBalanceDrift } from "../cards/driftSweep";
import { sweepWalletBalanceDrift } from "../wallet/driftSweep";
import { sweepLedgerVerification, findingsFrom } from "../ledgerVerifySweep";
import { sweepVasPrepaid } from "../vas/vtpassSweep";
import { reconcileVtpassPrepaid } from "../vas/vtpassReconciliation";
import { recordVasTopup } from "../migrate_vas_prepaid";
import { findPinnedOpeningPosition } from "../vas/openingPosition";
import { cutoverPosture, openingCaptureEligibility } from "../vas/providerCutover";
import { floatEvidenceReport } from "../vas/providerFloatEvidence";
import { verifyLiveLedger, describeVerification } from "../ledgerVerify";
import { replayDeferredCardEvents } from "../cards/deferredCardEvents";
import * as cardLedgerReversal from "../cards/ledgerReversal";
import { applyTransferFee, previewTransferFee, getPricingTiers, seedDefaultPricingTiers, auditPricingTiers, logPricingTierAudit, MINIMUM_TRANSFER_NGN, PRICING_BRACKETS, minimumFeeForAmountRange, applyP2PTransferFee, previewP2PTransferFee, loadP2PPricing, P2P_FEE_TRANSACTION_TYPE } from "../pricing";
import { computeInboundFee, computeUtilityConvenienceFee, computeKycLookupFee } from "../fees";
import { postPlatformPair } from "../ledgerPost";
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
import { computeReadiness, computeSecurityConfig, setBillsRoutingProvider } from "../readiness";
import { toKobo, tryToKobo, koboToNumber, addKobo, subKobo, sumKobo, percentOfKobo, runningBalance, decimalPlacesOf, parseCustomerAmount } from "../money";
import { formatMoney, currencySymbolFor } from "../moneyFormat";
import { issueAdminToken, verifyAdminToken, verifyAdminChallengeToken } from "../admin-token";
import { rateLimitCounterSnapshot } from "../rateLimitStore.js";
import { adminWebauthnCredentials, adminWebauthnChallenges, adminPendingActions, bankControls, appBanners, adminAuditTrails, cardSettings, cardTransactions, cardChargebacks, adminInvites, savedBeneficiaries, temporaryInvites, adminAuditLogs, guestSupportMessages, complianceAuditLogs, complianceDocuments, pushDevices, pushOutbox, passwordResetTokens, fraudAlerts, fraudAlertReviews, businessVerifications, subscriptionBillingAttempts, profileChangeRequests, limitUpgradeRequests, QR_TYPE_FIXED, QR_TYPE_DYNAMIC, billerBrands } from "@workspace/db";
import * as cardAdapter from "../card_provider_adapter";
import * as cardIssuer from "../cards/issuer";
import * as cardKycSync from "../cards/kycSync";
import { logCapabilityRouting, primaryProviderFor, providerConfigured } from "../payment/config/ProviderCapabilities";
import { adminClearDeviceBinding } from "../device-auth";
import { PaymentService } from "../payment";
import { logComplianceAudit, handleVerificationFailure, enforceComplianceLimits } from "../compliance";
import { sendEmail, brandedNoticeEmailHtml, EMAIL_BRAND, otpEmailHtml, billPaidEmailHtml, transferSentEmailHtml, transferReceivedEmailHtml, bankTransferEmailHtml, adminInviteEmailHtml, bvnVerifiedEmailHtml, bvnFailedEmailHtml, ninVerifiedEmailHtml, ninFailedEmailHtml, kycDocReceivedEmailHtml, kycApprovedEmailHtml, kycRejectedEmailHtml, profileChangeApprovedEmailHtml, profileChangeRejectedEmailHtml, depositReceivedEmailHtml, cardFundedEmailHtml, cardSpendEmailHtml, guestTicketAlertEmailHtml,
  loginAlertEmailHtml, debitAlertEmailHtml, creditAlertEmailHtml,
  accountLockedEmailHtml, passwordChangedEmailHtml, largeTxAlertEmailHtml,
  statementDeliveryEmailHtml,
  vaultWithdrawalScheduledEmailHtml,
  vaultWithdrawalSettledEmailHtml,
  vaultWithdrawalCancelledEmailHtml,
  limitUpgradeApprovedEmailHtml,
  limitUpgradeRejectedEmailHtml,
  emailDeliverable,
  emailAttachmentsSupported,
  inboundEmailEnabled,
  activeEmailProviderName
} from "../email";
import { activeEmailProviderProblem, logEmailProviderStatus } from "../email/registry";
import { registerInboundEmailRoutes } from "../email/inboundRoute";
import { registerEmailAdminRoutes } from "../email/adminRoutes";
import { registerBillCatalogueAdminRoutes } from "../billCatalogue/adminRoutes";
import { registerVoucherRoutes } from "../vouchers/routes";
import { registerVoucherWebhookRoute } from "../vouchers/webhookRoute";
import { startVoucherReconciliation } from "../vouchers/reconcile";
import { startVoucherFloatMonitor } from "../vouchers/float";
import { customerCatalogue } from "../billCatalogue/wire";
import { resolveVend } from "../billCatalogue/resolve";
import {
  sendSms,
  smsCreditAlert,
  smsKycApproved,
  smsDeliverable,
  activeSmsProviderName,
  activeSmsProviderProblem,
} from "../sms";
import {
  financialLimiter,
  pinVerifyLimiter,
  otpLimiter,
  inactivityCheck,
  requireRecentActivity,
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
  reconcileBoundIdempotencyKeys,
  describeParkedIdempotencyKeys,
  releaseParkedIdempotencyKey,
} from "../idempotencyReconciler";
import {
  withIdempotency,
  idempotent,
  bindMoneyInFlight,
  readIdempotencyKey,
  fingerprintOf,
  creditNoteTag,
  isDuplicateCreditMarker,
  countIndeterminateKeys,
  isUniqueViolation,
} from "../idempotency";
import rateLimit from "express-rate-limit";
import { sharedRateLimitStore } from "../rateLimitStore";
import { logSecurityEvent, getClientIp } from "../securityTelemetry";
import { adminAuditTrail } from "../adminAudit";
import { adminIpAllowlist } from "../adminIpAllowlist";
import { createAdminWebauthnService, adminSecondFactorPolicy, ADMIN_CHALLENGE_TTL_MS } from "../adminWebauthn";
import { requireDualControl, canApprove, nextState, approverRoleFor, DUAL_CONTROL_ACTIONS } from "../fourEyes";
import { countOtherActiveAdmins } from "../adminApprovers";
import { upgradeApprovalStatusConfigured } from "../psb-upgrade-approval";
import { simulatePsbUpgradeWebhook, SimulationRefused } from "../psbWebhookSimulator";
import { extractUpgradeStatus } from "../kycUpgradeReconciler";
import { buildTier2AddressPatch } from "../kyc/tier2Address";
import { isValidNigerianPostcode } from "@workspace/kyc-tier2";
import { classifyUpgradeStatus } from "../webhooks/handleInboundWebhook";
import type { DualControlAction } from "../fourEyes";
import { maskAdminTransfer, maskAdminUser } from "../piiMask";
import { traceTransaction, traceToCsv } from "../admin/transactionTrace";
import { searchCustomers, buildCustomerProfile } from "../admin/customerLookup";
import { reconciliationExceptions } from "../bills/reconciliationExceptions";
import { RECONCILIATION_REQUIRED } from "../migrate_reconciliation";
import {
  lockStaffNameOnFirstSignIn,
  ensureAdminProfile,
  issueAdminProfile,
  listAdminProfiles,
  profileForUser,
  refreshProfileRole,
  roleIdForFlags,
  setAdminStatus,
  staffIdsForUsers,
  updateAdminProfile,
} from "../admin/adminProfile";
import {
  ASSIGNABLE_DEPARTMENTS,
  isAdminStatus,
  normaliseStaffId,
  readDepartment,
  readFullName,
} from "../admin/staffId";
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
import { notifyAllUsers, notifyUser } from "../notifications/notifyUser";
import { isExpoPushToken, pushConfig } from "../notifications/config";
import { deepLinkConfig } from "../deepLinks/config";
import { isProduction as isProductionEnv, testModeAllowed, testModeRequestedButRefused } from "../env";
import { dateOfBirthWritePatch, readDateOfBirth } from "../userDateOfBirth.js";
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
import { StorageService, storageConfig } from "../documentStorage";
import {
  INCOME_SOURCES,
  LIMIT_UPGRADE_STATUS,
  MIN_TIER_FOR_UPGRADE,
  PREMIUM_VIP_GRANT,
  VOLUME_BANDS,
  documentBelongsToRequest,
  isIncomeSource,
  isVolumeBand,
  latestRequestFor,
  pendingUpgradeRequests,
  reviewLimitUpgradeRequest,
  submitLimitUpgradeRequest,
} from "../limitUpgrade";
import {
  getTierLimits,
  balanceCapForWallet,
  premiumVipGrantFrom,
  effectiveLimitsPayload,
  ACCOUNT_UPGRADE_LABEL,
  formatLimit,
  limitsFor,
  normalizeAccountType,
  assertSpendWithinLimits,
  LimitExceededError,
  isTierLimitSettingKey,
  validateTierLimitSetting,
} from "../limits";
import { isRiskThresholdKey, validateRiskThreshold, RISK_THRESHOLD_KEYS } from "../risk/thresholds";
import { quoteVaultBreak, readLockDays, VAULT_EARLY_BREAK_PENALTY_LABEL } from "../vault/policy";
import {
  AUTOFUND_ACTIVE,
  AUTOFUND_CANCELLED,
  AUTOFUND_PAUSED,
  firstOccurrenceAtOrAfter,
  FLEXIBLE_VAULT_AUTOFUND_MESSAGE,
  MAX_MONTHLY_DAY,
  validateCadence,
  vaultAcceptsNewAutoFund,
} from "../vault/autoFundPolicy";
import { sweepMaturedVaults } from "../vault/sweep";
import { settleDuePayouts } from "../vault/settle";
import {
  VAULT_PAYOUT_HOLD_MINUTES,
  isCancellable,
  minutesRemaining,
} from "../vault/payoutPolicy";
import { billSubscription, processSubscriptionQueue, billingHistory, pauseSubscription, resumeSubscription } from "../subscriptions/engine";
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
import { isCreatableSubscriptionKind, resolveBillerTarget } from "../subscriptions/billerTarget";
import { withSubscriptionDisplayAndCharge } from "../subscriptions/displaySerialiser";
import { requireFundingAccount } from "../requireFundingAccount";
import {
  applyTransferHold,
  evaluateTransferHold,
  revokeSessionsForSecurityAction,
  TRANSFER_HOLD_REASON,
} from "../transferHold";
import { issueCode, verifyCode } from "../contactVerification";
import { FacialVerificationService } from "../biometrics";
import {
  advanceDueDate,
  cycleKeyFor,
  isPausable,
  isResumable,
  isSupportedFrequency,
  SUBSCRIPTION_STATUS,
  SUPPORTED_FREQUENCIES,
} from "../subscriptions/policy";
import { authorisationMethodOf, authorisedCeilingFor } from "../subscriptions/mandate";
import * as cardFees from "../cards/fees";
import * as feeWaterfall from "../cards/feeWaterfall";
import * as cardFx from "../cards/fx";
import { CARD_WITHDRAWAL_MINIMUM_USD } from "../cards/providerConstants.js";
import { reverseCardTransaction } from "../cards/reversal";
import { BANNER_CTA_TYPES, BANNER_DESTINATIONS, validateBannerCta } from "../bannerDestinations";
import { findExistingRefund } from "../admin/refundOnce";
import { refundCardTransactionToCard } from "../cards/cardRefund";
import * as cardWithdrawal from "../cards/withdrawal";
import * as cardWithdrawalReconciler from "../cards/withdrawalReconciler";
import * as issuerLedgerMatch from "../cards/issuerLedgerMatch";
import * as inboundFundingReconciler from "../inbound/fundingReconciler";
import * as cardObligations from "../cards/obligations";
import { enforceRecoveryRestriction } from "../cards/obligations";
import { registerOnboardingRoutes, onboardingComplete, buildOnboardingStatus, isCurrentProviderAccount, onboardingGateBlocks, onboardingIncompleteBody } from "../onboarding";
import { VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";
import { enforceFraudControls } from "../fraud/middleware";
import * as fraudEngine from "../fraud/engine";

async function emailUser(userId: string, subject: string, html: string) {
  try {
    const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
    if (!u?.email) return;

    const body = /^\s*<!DOCTYPE|^\s*<html/i.test(html)
      ? html
      : brandedNoticeEmailHtml({ heading: subject, bodyHtml: html });

    sendEmail({ to: u.email, subject, html: body }).catch(() => {});
  } catch (_) {}
}

async function notifyAdminsTransferNeedsRefund(t: {
  id: number;
  userId?: string | null;
  amount: string | number;
  recipientAccountName: string | null;
  recipientAccountNumber: string | null;
}): Promise<void> {
  await logSecurityEvent("transfer_refund_awaiting_approval", {
    severity: "critical",
    userId: t.userId ?? null,
    details:
      `Transfer #${t.id} to ${t.recipientAccountName ?? "an unnamed beneficiary"} ` +
      `(${t.recipientAccountNumber ?? "unknown account"}) for ₦${t.amount} was refused by the provider ` +
      `and is awaiting a refund decision. Transactions → Refund approvals: approve to credit the ` +
      `customer, or reject. No money moves until an admin approves.`,
  });
}

function formatAmount(amount: number): string {
  return `₦${amount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const isAuthenticated = async (req: any, res: any, next: any) => {
  if (req.session?.pendingRetirementSessionId) {
    return res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
  }
  if (req.session?.userId) {
    const bearer = req.bearerAuth as
      | { userId?: string; sessionId?: string; familyId?: string }
      | undefined;
    if (
      bearer &&
      (bearer.userId !== req.session.userId ||
        bearer.sessionId !== req.session.id ||
        !bearer.familyId ||
        !(await isFamilyLive(bearer.familyId)))
    ) {
      return respondUnauthorized(req, res);
    }
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      // Signed in is not the same as registered. See onboardingGateBlocks (onboarding.ts).
      if (onboardingGateBlocks(user, req.originalUrl ?? req.url ?? "")) {
        return res.status(403).json(onboardingIncompleteBody(user.onboardingStep));
      }
      return next();
    }
  }
  /*
   * No second door. A passport/OIDC identity used to be accepted here with `localUser = null`, which
   * skipped the registration gate above and every check that reads the user row. PulsePay has no
   * SSO, so only a PulsePay session counts.
   */
  return respondUnauthorized(req, res);
};

const getUserId = (req: any): string => {
  if (req.localUser) return req.localUser.id;
  return req.user?.claims?.sub;
};

/** Exported for the end-to-end registration flow test, which drives the real gate over HTTP. */
export { isAuthenticated, getUserId };

const loadRequestUser = async (req: any) => {
  if (req.localUser) return req.localUser;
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

const requireNoPnd = async (req: any, res: any, next: any) => {
  try {
    const user = await loadRequestUser(req);
    if (user?.pndRestrictedAt) {
      const { PND_CUSTOMER_MESSAGE } = await import("../pnd.js");
      await logSecurityEvent("pnd_enforced", {
        userId: user.id,
        details: "ACCOUNT_PND refused a money-out request",
        endpoint: req.originalUrl,
      }).catch(() => {});
      res.status(403).json({ code: "ACCOUNT_PND", message: PND_CUSTOMER_MESSAGE });
      return;
    }
    next();
  } catch (error) {
    res.status(503).json({
      code: "PND_CHECK_UNAVAILABLE",
      message: "We couldn't verify your account status right now. Please try again in a moment.",
    });
  }
};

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

const checkPermission = (permissionField: keyof typeof users.$inferSelect) => {
  return async (req: any, res: any, next: any) => {
    try {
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


const KYC_MAY_BE_SIMULATED = testModeAllowed;

const REFUNDED_BILL_STATUS = 409;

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

function qrReference(prefix: string): string {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return `PP-QR-${prefix}-${stamp}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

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
  try {
    await db.execute(sql`
      ALTER TABLE virtual_cards
        ADD COLUMN IF NOT EXISTS card_pin_hash TEXT,
        ADD COLUMN IF NOT EXISTS online_payments_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS contactless_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS spending_limit_usd NUMERIC(10,2),
        ADD COLUMN IF NOT EXISTS card_pin_attempts INTEGER NOT NULL DEFAULT 0
    `);
  } catch (_) { }


  app.get("/health", async (_req, res) => {
    try {
      await db.execute(sql`SELECT 1`);
      res.status(200).json({
        status: "ok",
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        version: process.env.npm_package_version || "1.0.0",
      });
    } catch (e: any) {
      console.error("[health] database ping failed:", e?.message);
      res.status(503).json({ status: "degraded" });
    }
  });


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
    const recentVends = await bills.recentBillVends(10).catch(() => []);
    res.json(computeReadiness(process.env, {
      psbWaasEnabled: psbWaas.psbWaasEnabled,
      psbVasEnabled: psbVas.psbVasEnabled,
      psbVasRecoveryEnabled: psbVas.psbVasRecoveryEnabled,
      psbVasDebitAccountConfigured: psbVas.psbVasDebitAccountConfigured,
      vtpassEnabled: paymentConfig.vtpass.enabled,
      swervEnabled: paymentConfig.swerv.enabled,
      flutterwaveEnabled: flutterwave.flutterwaveEnabled,
      emailConfigured: emailDeliverable(),
      inboundEmailConfigured: inboundEmailEnabled(),
      emailProvider: activeEmailProviderName(),
      emailProviderProblem: activeEmailProviderProblem(),
      smsConfigured: smsDeliverable(),
      smsProvider: activeSmsProviderName(),
      smsProviderProblem: activeSmsProviderProblem(),
      expoPushConfigured: pushConfig.configured,
      androidAppLinksConfigured: deepLinkConfig.androidConfigured,
      appleUniversalLinksConfigured: deepLinkConfig.appleConfigured,
      aiConfigured: (await AIService.health()).configured,
      aiProvider: aiConfig.provider,
      aiCredentialSource:
        aiConfig.provider === "bedrock"
          ? aiConfig.bedrock.credentialSource
          : aiConfig.gemini.configured
            ? "explicit-keys"
            : "none",
      documentStorageDurable: StorageService.isDurable,
      documentStorageProvider: StorageService.providerName,
      recentBillVends: recentVends,
    }));
  });




  await setupAuth(app);

  app.use(inactivityCheck);

  app.use(
    "/api/admin",
    adminAuditTrail(async (req: any) => {
      const userId = getUserId(req);
      if (!userId) return null;
      const user = await storage.getUserById(userId).catch(() => null);
      const profile = await profileForUser(userId).catch(() => null);
      return {
        id: userId,
        email: user?.email ?? "unknown",
        role: adminRoleOf(user),
        staffId: profile?.staffId ?? null,
      };
    }),
  );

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

  registerLocalAuthRoutes(app);
  registerBearerAuthRoutes(app);


  seedDefaultControls().catch(e => console.error("[Controls] Seed error:", e));
  seedDefaultPricingTiers()
    .then(() => logPricingTierAudit())
    .catch(e => console.error("[Pricing] Tier seed error:", e));

  const adminRoleOf = (user: { isSuperAdmin?: boolean | null; isFinanceAdmin?: boolean | null; isComplianceAdmin?: boolean | null; isSupportAdmin?: boolean | null; isCardAdmin?: boolean | null; isAdmin?: boolean | null } | null | undefined): string =>
    user?.isSuperAdmin ? "SUPER_ADMIN"
      : user?.isFinanceAdmin ? "FINANCE"
      : user?.isComplianceAdmin ? "COMPLIANCE"
      : user?.isSupportAdmin ? "SUPPORT"
      : user?.isCardAdmin ? "CARD"
      : user?.isAdmin ? "ADMIN"
      : "UNKNOWN";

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
      const claimed = await db.update(adminPendingActions)
        .set({ state: "EXECUTED", executedAt: now })
        .where(and(eq(adminPendingActions.id, id), eq(adminPendingActions.state, "APPROVED")))
        .returning({ id: adminPendingActions.id });
      return claimed.length > 0;
    },
  };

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
      countEligibleApprovers: (actorId, approverRole) =>
        countOtherActiveAdmins(actorId, approverRole),
      onSoleAdministrator: ({ actionKey, actorId, approverRole, ip, overridden, reason }) => {
        const remedy = approverRole
          ? `Grant the ${approverRole} admin role to a second administrator to restore ` +
            `dual control on this action.`
          : `Invite a second administrator to restore dual control.`;

        if (!overridden) {
          logSecurityEvent("admin_dual_control_sole_administrator", {
            severity: "medium",
            userId: actorId,
            ipAddress: ip ?? null,
            details:
              `${actionKey} was REFUSED: it requires a second approver and no other active ` +
              `administrator account could approve it` +
              (approverRole ? ` (it requires an approver with the ${approverRole} role)` : "") +
              `. The administrator was told to resend with emergencyOverride. ${remedy}`,
          }).catch(() => {});
          return;
        }

        logSecurityEvent("admin_emergency_override", {
          severity: "critical",
          userId: actorId,
          ipAddress: ip ?? null,
          details:
            `EMERGENCY OVERRIDE: ${actionKey} was executed on a single administrator's authority ` +
            `because no other active account could approve it` +
            (approverRole ? ` (it requires an approver with the ${approverRole} role)` : "") +
            `. This action has NO second witness.` +
            (reason ? ` Stated reason: ${reason}` : ` No reason was supplied.`) +
            ` ${remedy} Dual control re-applies automatically, including to super-admins, as ` +
            `soon as a second eligible approver exists.`,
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

  const auditLog = async (req: any, action: string, targetType?: string, targetId?: string, details?: any) => {
    try {
      const adminId = req.staff?.id ?? getUserId(req);
      const adminEmail =
        req.staff?.email ??
        (await db.select({ email: users.email }).from(users).where(eq(users.id, adminId)))[0]?.email ??
        undefined;
      await storage.createAuditTrail({
        adminId,
        adminEmail,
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

  app.get("/api/auth/user", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);

      if (isBootstrapSuperAdmin(userId)) {
        await db
          .update(users)
          .set({ isAdmin: true, isSuperAdmin: true })
          .where(eq(users.id, userId));
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      {
        const correctedTier = derivedKycTier(user as any);
        if (correctedTier !== user.kycTier) {
          await db.update(users).set({ kycTier: correctedTier, updatedAt: new Date() }).where(eq(users.id, userId));
          user.kycTier = correctedTier;
        }
      }

      if (user.isSuspended) {
        if (req.session?.userId) {
          req.session.destroy((err: any) => {
            if (err) console.error("Session destroy error:", err);
          });
        }
        { res.status(401).json({ message: "Your account has been suspended. Please contact support." }); return; }
      }
      
      const safeUser = toSafeUser(user as any);
      const isLocked = user.isManuallyLocked || (!!user.accountLockedUntil && user.accountLockedUntil > new Date());

      const hold = evaluateTransferHold(
        { transferHoldUntil: user.transferHoldUntil, transferHoldReason: user.transferHoldReason },
      );

      res.json({
        ...safeUser,
        effectiveLimits: effectiveLimitsPayload(user),
        isAccountLocked: isLocked,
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


  const getOrCreateWallet = async (userId: string) => {
    let wallet = await storage.getWallet(userId);
    if (!wallet) {
      wallet = await storage.createWallet(userId);
    }
    return wallet;
  };

  const recordCardFundingFee = async (opts: {
    reference: string;
    grossNgn: number;
    inboundFee: number;
    netCredit: number;
  }): Promise<void> => {
    const { reference, grossNgn, inboundFee, netCredit } = opts;
    if (!(inboundFee > 0)) return;
    try {
      await postPlatformPair({
        ref: `inbound:fee:${reference}`,
        kind: "inbound_fee",
        debitCode: "cash:psb:float",
        creditCode: "income:fees",
        amountMinor: toKobo(inboundFee),
        sourceTable: "platform_revenue",
        sourceId: String(reference),
        metadata: { provider_ref: reference, gross: grossNgn, net: netCredit },
      });
    } catch (feeErr: any) {
      console.error(`[card-funding fee] journal pair FAILED for ref=${reference}: ${feeErr?.message ?? feeErr}`);
    }
    try {
      await storage.recordRevenue(
        "inbound_fee",
        inboundFee,
        reference,
        `Inbound funding fee on ₦${grossNgn} (net credited ₦${netCredit})`,
      );
    } catch (feeErr: any) {
      console.error(
        `[card-funding fee] ⛔ Wallet credited but platform_revenue row FAILED for ref=${reference}: ` +
          `${feeErr?.message ?? feeErr}. gross=₦${grossNgn} fee=₦${inboundFee} net=₦${netCredit}. ` +
          "The customer is correct; revenue is understated until this is posted.",
      );
      await logSecurityEvent("inbound_fee_unrecorded", {
        severity: "critical",
        endpoint: "/api/wallet/fund-card",
        details:
          `Card funding ref ${reference} credited net ₦${netCredit} (gross ₦${grossNgn}, fee ₦${inboundFee}) ` +
          `but the platform_revenue row could not be written: ${feeErr?.message ?? feeErr}. ` +
          "The customer is NOT affected and must not be re-credited. Post the missing inbound_fee " +
          `revenue row of ₦${inboundFee} against reference ${reference} to bring revenue back in line.`,
      }).catch(() => {});
    }
  };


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


  app.get(api.transactions.list.path, isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

      const requestedLimit = Number(req.query?.limit);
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

      const appliedLimit = Math.min(
        Math.max(Number.isFinite(requestedLimit) ? requestedLimit : TRANSACTION_PAGE_DEFAULT, 1),
        TRANSACTION_PAGE_MAX,
      );
      const last = txs.length === appliedLimit ? txs[txs.length - 1] : undefined;
      res.setHeader("X-Page-Limit", String(appliedLimit));
      if (last?.createdAt) {
        res.setHeader("X-Next-Cursor-Id", String(last.id));
        res.setHeader("X-Next-Cursor-At", new Date(last.createdAt).toISOString());
        res.setHeader(
          "Access-Control-Expose-Headers",
          "X-Next-Cursor-Id, X-Next-Cursor-At, X-Page-Limit",
        );
      }

      res.json(await withCounterparties(txs, wallet.id));
    } catch (err: any) {
      console.error("[GET /api/transactions] Error:", err.message);
      res.status(500).json({ message: "Failed to load transactions. Please try again." });
    }
  });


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
    internalError(res, err, fallbackMessage);
  };

  app.post(api.transactions.airtime.path, isAuthenticated, idempotent("bill.airtime", fingerprintOf({ body: ["network", "phoneNumber", "amount"] })), checkSuspension, requireFundingAccount(getUserId), requireService("airtime_enabled"), checkPermission("canBuyAirtime"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.airtime"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.airtime.input.parse(req.body);
      const amount = parseFloat(input.amount);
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
      await bindMoneyInFlight(req, `bill.airtime:tx=${transaction.id}`);
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "airtime",
        transactionId: transaction.id,
        productKey: input.network,
        customerId: input.phoneNumber,
        amount,
        walletId: wallet.id,
        refundAmount: discountedAmount,
        refundNote: `Refund: airtime (${input.network}) for ${input.phoneNumber} failed`,
        needsValidation: false,
        emailAddress: u?.email || undefined,
        phoneNumber: input.phoneNumber,
        userId,
      });
      if (delivery.status === "refunded") {
        { res.status(REFUNDED_BILL_STATUS).json({ message: delivery.message || "We could not complete this airtime purchase. Your wallet has been refunded.", refunded: true }); return; }
      }
      const airtimeCommission = koboToNumber(airtimeCommissionKobo);
      if (airtimeCommission > 0) {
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
          subject: `Airtime Top-up of ${formatAmount(discountedAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Airtime", amount: discountedAmount, description: `${input.network} airtime for ${input.phoneNumber}`, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process airtime");
    }
  });

  app.get("/api/data/plans", isAuthenticated, checkSuspension, async (req: any, res) => {
    const phone = String(req.query.phone ?? "").replace(/\D/g, "");
    if (phone.length < 10) {
      res.status(400).json({ available: false, reason: "Enter a valid phone number to see data plans.", plans: [] });
      return;
    }
    const catalogue = await getDataPlanCatalogue(phone);
    let payload: unknown = catalogue;
    if (catalogue.available && catalogue.plans.length && catalogue.network) {
      const pct = await getControlNumber("data_commission_percent");
      const rules = await getDiscountRules();
      const network = catalogue.network;
      const plans = catalogue.plans.map((p) => {
        const q = quoteDataPurchase({
          faceValue: p.price,
          network,
          planId: p.planId,
          dataCommissionPercent: pct,
          rules,
        });
        return { ...p, payable: q.payable, discount: q.discount, discountPercent: q.percent };
      });
      payload = { ...catalogue, plans };
    }
    res.json(payload);
  });

  app.get("/api/broadband/providers", isAuthenticated, checkSuspension, async (_req: any, res) => {
    res.json({ providers: broadbandProviders() });
  });

  app.get("/api/broadband/plans", isAuthenticated, checkSuspension, async (req: any, res) => {
    const provider = String(req.query?.provider ?? "").trim();
    if (!provider) {
      res.status(400).json({ message: "Choose a broadband provider." });
      return;
    }
    const catalogue = await broadbandCatalogue(provider);
    let payload: unknown = catalogue;
    if (catalogue.available && catalogue.plans.length && catalogue.provider) {
      const pct = await getControlNumber("data_commission_percent");
      const rules = await getDiscountRules();
      const keyedOn = catalogue.provider;
      const plans = catalogue.plans.map((p) => {
        const q = quoteDataPurchase({
          faceValue: p.price,
          network: keyedOn,
          planId: p.planId,
          dataCommissionPercent: pct,
          rules,
        });
        return { ...p, payable: q.payable, discount: q.discount, discountPercent: q.percent };
      });
      payload = { ...catalogue, plans };
    }
    res.json(payload);
  });

  app.post(api.transactions.data.path, isAuthenticated, idempotent("bill.data", fingerprintOf({ body: ["network", "phoneNumber", "provider", "customerId", "planId"] })), checkSuspension, requireFundingAccount(getUserId), requireService("data_enabled"), checkPermission("canBuyData"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.data", async (req: any) => {
    const body = req.body ?? {};
    if (typeof body.planId !== "string") return NaN;
    if (typeof body.provider === "string") {
      const b = await resolveBroadbandPlan(body.provider, body.planId);
      return "error" in b ? NaN : b.plan.price;
    }
    if (typeof body.phoneNumber !== "string") return NaN;
    const resolved = await resolveDataPlan(body.phoneNumber, body.planId);
    return "error" in resolved ? NaN : resolved.plan.price;
  }), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.data.input.parse(req.body);

      const isBroadband = !!input.provider;
      const destination = isBroadband ? input.customerId! : input.phoneNumber!;
      const productLabel = isBroadband ? input.provider! : input.network!;

      const resolved = isBroadband
        ? await resolveBroadbandPlan(input.provider!, input.planId)
        : await resolveDataPlan(input.phoneNumber!, input.planId);
      if ("error" in resolved) {
        res.status(422).json({ code: "DATA_PLAN_UNAVAILABLE", message: resolved.error });
        return;
      }
      const amount = resolved.plan.price;
      const dataCommissionPct = await getControlNumber("data_commission_percent");
      const dataRules = await getDiscountRules();
      const dataQuote = quoteDataPurchase({
        faceValue: amount,
        network: productLabel,
        planId: input.planId,
        dataCommissionPercent: dataCommissionPct,
        rules: dataRules,
      });
      const dataCommissionKobo = toKobo(dataQuote.discount);
      const dataChargeAmount = dataQuote.payable;

      if (isBroadband) {
        const check = await bills
          .verifyBillerCustomer({
            kind: "broadband",
            productKey: `${productLabel.toLowerCase()}:${input.planId}`,
            customerId: destination,
          })
          .catch(
            (): { status: "unavailable"; reason: string } => ({
              status: "unavailable",
              reason: "lookup failed",
            }),
          );
        if (check.status === "not_found") {
          console.log(
            `[Broadband] refusing to debit user ${userId}: ${productLabel} has no account ` +
              `"${destination}" — rejected before any money moved`,
          );
          res.status(422).json({
            code: "BROADBAND_ACCOUNT_NOT_FOUND",
            message:
              `${productLabel} has no account "${destination}". Check the number on your ` +
              `${productLabel} bill and try again — you have not been charged.`,
          });
          return;
        }
      }

      const wallet = await getOrCreateWallet(userId);
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(
        wallet.id,
        dataChargeAmount,
        `${isBroadband ? "Broadband" : "Data bundle"} (${productLabel} ${resolved.plan.size} · ${resolved.plan.validity}) for ${destination}`,
        "data",
        { enforceLimitsForUserId: userId },
      );
      await bindMoneyInFlight(req, `bill.data:tx=${transaction.id}`);
      const [u] = await db.select({ email: users.email, firstName: users.firstName, phone: users.phone }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "data",
        transactionId: transaction.id,
        productKey: `${isBroadband ? productLabel.toLowerCase() : productLabel}:${input.planId}`,
        customerId: destination,
        amount,
        walletId: wallet.id,
        refundAmount: dataChargeAmount,
        refundNote: `Refund: ${isBroadband ? "broadband" : "data"} (${productLabel} - ${input.planId}) for ${destination} failed`,
        needsValidation: false,
        emailAddress: u?.email || undefined,
        phoneNumber: isBroadband ? (u?.phone || undefined) : destination,
        userId,
      });
      if (delivery.status === "refunded") {
        { res.status(REFUNDED_BILL_STATUS).json({ message: delivery.message || "We could not complete this data purchase. Your wallet has been refunded.", refunded: true }); return; }
      }
      const dataCommission = koboToNumber(dataCommissionKobo);
      if (dataCommission > 0) {
        storage.recordRevenue(
          "data_commission",
          dataCommission,
          String(transaction.id),
          `${isBroadband ? "Broadband" : "Data"} commission ${dataCommissionPct}% (${productLabel} - ${input.planId}) for user ${userId}`,
          { wholesaleCost: dataChargeAmount, netMargin: dataCommission },
        ).catch(() => {});
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `${isBroadband ? "Broadband" : "Data"} Purchase of ${formatAmount(dataChargeAmount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", type: isBroadband ? "Broadband" : "Data", amount: dataChargeAmount, description: `${productLabel} ${isBroadband ? "broadband" : "data"} for ${destination}`, newBalance: parseFloat(updatedWallet.balance) }),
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

      const wallet = await getOrCreateWallet(userId);
      const desc = `Electricity Bill (${input.disco}) for Meter: ${input.meterNumber}`;
      const elecConvFee = await computeUtilityConvenienceFee("electricity", input.disco);
      const elecTotal = koboToNumber(addKobo(toKobo(amount), toKobo(elecConvFee)));
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, elecTotal, desc, "electricity", { enforceLimitsForUserId: userId });
      await bindMoneyInFlight(req, `bill.electricity:tx=${transaction.id}`);
      const [u] = await db.select({ email: users.email, firstName: users.firstName, phone: users.phone }).from(users).where(eq(users.id, userId));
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
        phoneNumber: u?.phone || undefined,
        userId,
      });
      if (delivery.status === "refunded") {
        { res.status(REFUNDED_BILL_STATUS).json({ message: delivery.message || "Electricity payment could not be completed. You have been refunded.", refunded: true }); return; }
      }
      if (elecConvFee > 0) {
        await storage.recordRevenue("vas_convenience_fee", elecConvFee, String(transaction.id), `Electricity convenience fee (₦${elecConvFee}) included; base ₦${amount} for user ${userId}`);
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      const tokenParts = parseMeterToken(delivery.token);
      const tokenToStore = meterTokenToStore(delivery.token);
      if (tokenToStore) {
        await db.update(transactions)
          .set({ meterToken: tokenToStore, meterTokenAt: new Date() })
          .where(and(eq(transactions.id, transaction.id), isNull(transactions.meterToken)));
      }
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `Electricity Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Electricity", amount, description: desc, token: delivery.token ?? null, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus, { token: tokenToStore, tokenPending: tokenParts.placeholder }));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process electricity payment");
    }
  });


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
      res.json(await withSubscriptionDisplayAndCharge(subs, computeUtilityConvenienceFee));
    } catch (err: any) {
      console.error("[GET /api/subscriptions] Error:", err.message);
      res.status(500).json({ message: "Failed to load subscriptions. Please try again." });
    }
  });

  app.post(api.subscriptions.create.path, isAuthenticated, idempotent("wallet.subscription", fingerprintOf({ body: ["name", "amount", "frequency", "nextPaymentDate"] })), checkSuspension, requireKycVerified, checkPermission("canUseWallet"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceFraudControls("wallet.subscription"), async (req: any, res) => {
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

      const amountNum = parseFloat(input.amount);
      if (!Number.isFinite(amountNum) || amountNum <= 0) {
        { res.status(400).json({ message: "Invalid amount" }); return; }
      }
      if (amountNum > 1_000_000) {
        { res.status(400).json({ message: "Maximum subscription amount is ₦1,000,000" }); return; }
      }

      if (!isSupportedFrequency(input.frequency)) {
        {
          res.status(400).json({
            code: "FREQUENCY_UNSUPPORTED",
            message: `Choose one of: ${SUPPORTED_FREQUENCIES.join(", ")}`,
          });
          return;
        }
      }

      if (!isCreatableSubscriptionKind(input.billerKind)) {
        res.status(400).json({
          code: "KIND_NOT_SCHEDULABLE",
          message:
            `${input.billerKind} cannot be set up as a recurring payment. Airtime and data are ` +
            `pay-as-you-go — buy them from their own screens whenever you need them. ` +
            `Recurring payments are for electricity and TV subscriptions.`,
        });
        return;
      }

      const target = resolveBillerTarget(input.billerKind, input.billerParams);
      if (!target.ok) {
        { res.status(400).json({ code: "INVALID_BILLER_TARGET", message: target.reason }); return; }
      }

      const startsNow = nextPaymentDate.getTime() <= Date.now();

      let sub: any;
      await db.transaction(async (tx) => {
        if (startsNow) {
          await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);
          const [currentWallet] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, wallet.id));
          const currentBalance = parseFloat(currentWallet?.balance ?? "0");
          if (currentBalance < amountNum) {
            throw new Error(`Insufficient balance. Available: ₦${currentBalance.toLocaleString("en-NG")}`);
          }
        }
        const [newSub] = await tx.insert(subscriptions).values([{
          ...input,
          nextPaymentDate,
          walletId: wallet.id,
          isActive: true,
          authorisedAt: new Date(),
          authorisationMethod: authorisationMethodOf(req),
          authorisedMaxAmount: authorisedCeilingFor(amountNum).toFixed(2),
        }]).returning();
        sub = newSub;
        await tx.update(subscriptions).set({
          currentCycleKey: cycleKeyFor(nextPaymentDate),
          updatedAt: new Date(),
        }).where(eq(subscriptions.id, newSub.id));
      });

      if (startsNow) {
        try {
          await billSubscription(sub.id);
        } catch (billErr: any) {
          console.warn(
            `[Subscriptions] created #${sub.id} but the first cycle did not bill: ${billErr?.message}`,
          );
        }
      }

      const [fresh] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
      res.status(201).json(fresh ?? sub);
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to create subscription");
    }
  });

  app.delete(api.subscriptions.cancel.path, isAuthenticated, checkSuspension, async (req, res) => {
    const id = parseInt(String(req.params.id), 10);
    const userId = getUserId(req);
    const wallet = await storage.getWallet(userId);
    if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
    const ok = await storage.cancelSubscription(id, wallet.id);
    if (!ok) { res.status(404).json({ message: "Subscription not found" }); return; }
    res.status(200).send();
  });

  app.get("/api/subscriptions/:id/attempts", isAuthenticated, checkSuspension, async (req: any, res) => {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) { res.status(400).json({ message: "Invalid subscription id" }); return; }
    try {
      const userId = getUserId(req);
      const wallet = await storage.getWallet(userId);
      if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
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

  app.post("/api/subscriptions/:id/pause", isAuthenticated, checkSuspension, async (req: any, res) => {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) { res.status(400).json({ message: "Invalid subscription id" }); return; }
    try {
      const userId = getUserId(req);
      const wallet = await storage.getWallet(userId);
      if (!wallet) { res.status(404).json({ message: "Subscription not found" }); return; }
      const paused = await pauseSubscription(id, wallet.id);
      if (!paused) {
        res.status(409).json({
          code: "NOT_PAUSABLE",
          message: "This subscription is not currently billing, so there is nothing to pause.",
        });
        return;
      }
      res.json(paused);
    } catch (err: any) {
      internalError(res, err, "Failed to pause subscription");
    }
  });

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
          message: "This subscription is not paused, so there is nothing to resume.",
        });
        return;
      }
      res.json(resumed);
    } catch (err: any) {
      internalError(res, err, "Failed to resume subscription");
    }
  });

  const SUPER_ADMIN_ID = bootstrapSuperAdminId();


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

  const isAdminMiddleware = async (req: any, res: any, next: any) => {
    const identity = await authenticateStaffAdmin(req, res);
    if (!identity) return;
    next();
  };

  const requireAdminRole = (
    roleLabel: string,
    hasRole: (user: any) => boolean,
    _options: { allowBootstrap?: boolean } = {},
  ) => async (req: any, res: any, next: any) => {
    const identity = await authenticateStaffAdmin(req, res);
    if (!identity) return;
    if (hasRole(req.staffFlags)) return next();
    console.warn(`[StaffConsole] ${identity.staffId} lacks role "${roleLabel}" for ${req.path}`);
    return res.status(403).json({ code: "STAFF_FORBIDDEN", message: "You do not have permission for this action." });
  };

  const requirePermission = (permission: AdminPermission) =>
    requireAdminRole(`permission ${permission}`, (u) => hasPermission(u, permission));

  const isSuperAdminMiddleware = requireAdminRole("Super Admin", (u) => !!u?.isSuperAdmin);
  const isFinanceAdminMiddleware = requireAdminRole("Finance Admin", (u) => !!(u?.isSuperAdmin || u?.isFinanceAdmin));
  const isComplianceAdminMiddleware = requireAdminRole("Compliance Admin", (u) => !!(u?.isSuperAdmin || u?.isComplianceAdmin));
  const isSupportAdminMiddleware = requireAdminRole("Support Admin", (u) => !!(u?.isSuperAdmin || u?.isSupportAdmin));
  const isCardAdminMiddleware = requireAdminRole("Card Admin", (u) => !!(u?.isSuperAdmin || u?.isCardAdmin));

  const REMOVED_ADMIN_ROUTES: Array<{ path: string; use: string }> = [
    { path: "/api/admin/otp/send", use: "/api/staff/auth/otp/send" },
    { path: "/api/admin/otp/verify", use: "/api/staff/auth/otp/verify" },
    { path: "/api/admin/second-factor", use: "/api/staff/auth/second-factor" },
    { path: "/api/admin/webauthn/login/options", use: "/api/staff/auth/webauthn/login/options" },
    { path: "/api/admin/webauthn/login/verify", use: "/api/staff/auth/webauthn/login/verify" },
    { path: "/api/admin/webauthn/register/options", use: "/api/staff/webauthn/register/options" },
    { path: "/api/admin/webauthn/register/verify", use: "/api/staff/webauthn/register/verify" },
    { path: "/api/admin/webauthn/credentials", use: "/api/staff/webauthn/credentials" },
    { path: "/api/admin/webauthn/credentials/:id", use: "/api/staff/webauthn/credentials/:id" },
    { path: "/api/admin/invites", use: "/api/staff/invites" },
    { path: "/api/admin/invites/:id", use: "/api/staff/invites/:id" },
    { path: "/api/admin/invites/verify/:token", use: "/api/staff/invites/verify/:token" },
    { path: "/api/admin/invites/accept", use: "/api/staff/invites/accept" },
    { path: "/api/admin/staff", use: "/api/staff/accounts" },
    { path: "/api/admin/staff/:userId", use: "/api/staff/accounts/:id" },
    { path: "/api/admin/staff/:userId/status", use: "/api/staff/accounts/:id/status" },
    { path: "/api/admin/users/:id/role", use: "/api/staff/accounts/:id/roles" },
    { path: "/api/admin/users/:userId/rbac", use: "/api/staff/accounts/:id/roles" },
  ];
  for (const { path: removedPath, use } of REMOVED_ADMIN_ROUTES) {
    app.all(removedPath, (_req: any, res: any) =>
      res.status(410).json({
        code: "ADMIN_ENDPOINT_MOVED",
        message: `This endpoint has moved to the staff console. Use ${use}.`,
      }),
    );
  }

  app.get(["/api/diag/swerv", "/api/admin/diag/swerv"], isAdminMiddleware, async (_req, res) => {
    const { paymentConfig: cfg } = await import("../payment/config/PaymentConfig.js");
    const { PaymentProviderFactory } = await import("../payment/PaymentProviderFactory.js");
    const { cardProviderNameFor } = await import("../cards/provider-routing.js");
    const { providerConfigured } = await import("../payment/config/ProviderCapabilities.js");
    const { describeAmountUnit } = await import("../payment/adapters/swerv/amounts.js");

    const configured = cfg.swerv.enabled;
    const usdIssuer = cardProviderNameFor("USD");

    const health = configured
      ? await PaymentProviderFactory.getProvider("swerv").checkProviderHealth()
      : { provider: "swerv", healthy: false, latencyMs: 0, message: "not configured" };

    res.json({
      configured,
      environment: cfg.swerv.isLive ? "LIVE" : "sandbox",
      baseUrlHost: (() => {
        try {
          return new URL(cfg.swerv.baseUrl).host;
        } catch {
          return "unparseable";
        }
      })(),
      businessIdLength: (process.env.SWERV_BUSINESS_ID ?? "").trim().length,
      businessIdLongEnoughForAesDerivation:
        (process.env.SWERV_BUSINESS_ID ?? "").trim().length >= 16,

      routedForUsd: {
        resolvesTo: usdIssuer,
        isSwerv: usdIssuer === "swerv",
        usable: providerConfigured(usdIssuer),
      },

      health: {
        healthy: health.healthy,
        latencyMs: health.latencyMs,
        message: health.message,
      },

      cardProduct: {
        usdIssuer: cfg.swerv.usdCardIssuer,
        usdType: cfg.swerv.usdCardType,
        amountUnit: describeAmountUnit(),
      },

      webhooks: {
        secretConfigured: !!process.env.SWERV_WEBHOOK_SECRET,
        contactlessSigningKeyConfigured: !!process.env.SWERV_WEBHOOK_SIGNING_KEY,
        ipAllowlistEnforced: process.env.WEBHOOK_IP_ALLOWLIST_ENABLED === "true",
      },

      note:
        "healthy:true means Basic auth minted a token and a Bearer call to /business " +
        "succeeded — the same chain POST /cards uses. If routedForUsd.isSwerv is false, card " +
        "issuance will not reach Swerv however healthy this says it is.",
    });
  });

  /*
   * When each background job last actually ran.
   *
   * "Has the compliance sweep run this week?" previously had no answer: the only evidence was a log
   * line, and a log line proves a process said something once — not that the schedule is being kept. A
   * reconciler that silently stops is invisible by nature, which is how a customer's Tier 2 approval sat
   * unapplied for a fortnight.
   *
   * `overdueMs` is the number worth reading: zero means on schedule, and a large value means the job is
   * not running whatever the logs suggest.
   */
  app.get(["/api/diag/jobs", "/api/admin/diag/jobs"], isAdminMiddleware, async (_req, res) => {
    try {
      const { jobHealth } = await import("../cron-utils");
      const jobs = await jobHealth();
      res.json({
        jobs,
        /* Surfaced separately so the answer to "is anything broken" does not require reading the list. */
        overdue: jobs.filter((j) => j.overdueMs > j.intervalMs).map((j) => j.jobName),
        failing: jobs.filter((j) => j.consecutiveFailures > 0).map((j) => j.jobName),
      });
    } catch (e: any) {
      internalError(res, e, "Could not read the job schedule");
    }
  });

  app.get(["/api/diag/egress-ip", "/api/admin/diag/egress-ip"], isAdminMiddleware, async (_req, res) => {
    const fetchIp = async (
      name: string,
      url: string,
      pick: (text: string) => string,
    ): Promise<{ source: string; ip: string } | { source: string; error: string }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const r = await fetch(url, { signal: controller.signal });
        const text = (await r.text()).trim();
        if (!r.ok) return { source: name, error: `HTTP ${r.status}` };
        const ip = pick(text);
        return ip ? { source: name, ip } : { source: name, error: "no ip in response" };
      } catch (err) {
        return { source: name, error: err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
      }
    };

    const results = await Promise.all([
      fetchIp("ipify", "https://api.ipify.org?format=json", (t) => {
        try {
          return String(JSON.parse(t).ip ?? "").trim();
        } catch {
          return "";
        }
      }),
      fetchIp("ifconfig.me", "https://ifconfig.me/ip", (t) => t.trim()),
    ]);

    const ips = Array.from(
      new Set(results.flatMap((r) => ("ip" in r ? [r.ip] : []))),
    );

    res.json({
      egressIp: ips[0] ?? null,
      allObservedIps: ips,
      sources: results,
      stable: ips.length === 1,
      note:
        "egressIp is the OUTBOUND address this server calls providers from — this is what " +
        "Flutterwave IP Whitelisting (Settings → API → IP Whitelisting) needs, NOT the app URL. " +
        "If allObservedIps has more than one entry, or if this value changes between calls, the " +
        "host is handing out DYNAMIC egress addresses (Railway does this): whitelisting a single " +
        "IP will break on the next redeploy. For reliable whitelisting the platform must be " +
        "given a STATIC/dedicated egress IP and that one address whitelisted.",
    });
  });

  app.post("/api/internal/diag/bill-e2e-account", async (req: any, res) => {
    const expectedToken = String(process.env.BILL_E2E_CERT_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-certification-token") ?? "");
    const expiresAt = String(process.env.BILL_E2E_CERT_EXPIRES_AT ?? "");
    if (
      process.env.BILL_E2E_CERT_ENABLED !== "true" ||
      !livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)
    ) {
      return res.status(404).json({ message: "Not found" });
    }
    if (!psbVas.vasSandboxMode() || flutterwave.flutterwaveIsLive) {
      return res.status(409).json({ code: "CERTIFICATION_PROVIDERS_MUST_BE_TEST" });
    }
    const certificationChain = bills.activeBillProviders();
    if (
      !psbVas.psbVasEnabled ||
      !flutterwave.flutterwaveEnabled ||
      certificationChain.join(",") !== "psb,flutterwave"
    ) {
      return res.status(409).json({ code: "CERTIFICATION_PROVIDER_CHAIN_NOT_READY" });
    }

    const runId = String(process.env.BILL_E2E_CERT_RUN_ID ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(runId)) {
      return res.status(503).json({ code: "CERTIFICATION_CONFIGURATION_INVALID" });
    }

    const userId = `e2e-bills-${runId.toLowerCase()}`;
    const now = new Date();
    const pinHash = await bcrypt.hash("4321", 12);
    const accountDigits = String(
      (Number.parseInt(createHash("sha256").update(runId).digest("hex").slice(0, 10), 16) %
        100_000_000) +
        99_000_000_00,
    ).slice(-10);
    const fundingReference = `E2E-FUND-${runId}`;

    const { walletId } = await db.transaction(async (tx) => {
      const [account] = await tx
        .insert(users)
        .values({
          id: userId,
          email: `bill-cert-${runId.toLowerCase()}@example.invalid`,
          firstName: "Bill",
          lastName: "Certification",
          phone: "08012345678",
          transferPinHash: pinHash,
          authProvider: "local",
          isTestActor: true,
          canFundWallet: false,
          canUseWallet: false,
          canBuyAirtime: true,
          canBuyData: true,
          canPayElectricity: true,
          canPayCableTV: true,
          isVerified: true,
          emailVerifiedAt: now,
          phoneVerified: true,
          phoneVerifiedAt: now,
          onboardingStep: "COMPLETE",
          termsAcceptedAt: now,
          termsVersion: "e2e-certification",
          termsAcceptedIp: "127.0.0.1",
          kycTier: 1,
          bvnVerified: true,
          identityStatus: "VERIFIED",
          gender: "male",
          streetAddress: "1 Certification Street",
          city: "Ikeja",
          state: "Lagos",
          lga: "Ikeja",
          address: "1 Certification Street, Ikeja, Lagos",
        })
        .onConflictDoNothing({ target: users.id })
        .returning({ id: users.id });
      if (!account) throw new Error("CERTIFICATION_RUN_ID_ALREADY_USED");

      const [wallet] = await tx
        .insert(wallets)
        .values({ userId, balance: "0.00", currency: "NGN" })
        .returning({ id: wallets.id });
      if (!wallet) throw new Error("CERTIFICATION_WALLET_MISSING");

      await tx.insert(virtualAccounts).values({
        userId,
        accountReference: `E2E-${runId}`,
        accountName: "PulsePay Bill Certification",
        accountNumber: accountDigits,
        bankName: "PulsePay Certification",
        bankCode: null,
        provider: "synthetic",
        currencyCode: "NGN",
        isActive: true,
        allAccounts: "[]",
      });

      const [fundingClaim] = await tx
        .insert(webhookLogs)
        .values({
          provider: "bill-e2e-certification",
          eventRef: fundingReference,
          eventType: userId,
          status: "claimed",
        })
        .onConflictDoNothing({ target: [webhookLogs.provider, webhookLogs.eventRef] })
        .returning({ id: webhookLogs.id });
      if (!fundingClaim) throw new Error("CERTIFICATION_FUNDING_ALREADY_CLAIMED");
      await storage.creditWallet(
        wallet.id,
        50_000,
        `Synthetic bill certification funding (${runId})`,
        "test_certification_funding",
        { gatewayReference: fundingReference, tx },
      );
      await tx
        .update(webhookLogs)
        .set({ status: "processed", processedAt: new Date() })
        .where(eq(webhookLogs.id, fundingClaim.id));
      return { walletId: wallet.id };
    });

    await new Promise<void>((resolve, reject) => {
      req.session.regenerate((error: unknown) => {
        if (error) return reject(error);
        req.session.userId = userId;
        req.session.authProvider = "local";
        req.session.save((saveError: unknown) => (saveError ? reject(saveError) : resolve()));
      });
    });

    const [funded] = await db
      .select({ balance: wallets.balance })
      .from(wallets)
      .where(eq(wallets.id, walletId))
      .limit(1);
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      runId,
      userId,
      walletId,
      balance: funded?.balance ?? null,
      transactionPin: "4321",
      sessionReady: true,
    });
  });

  app.post("/api/internal/diag/bill-e2e-account/session", async (req: any, res) => {
    const expectedToken = String(process.env.BILL_E2E_CERT_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-certification-token") ?? "");
    const expiresAt = String(process.env.BILL_E2E_CERT_EXPIRES_AT ?? "");
    if (!livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)) {
      return res.status(404).json({ message: "Not found" });
    }
    const runId = String(process.env.BILL_E2E_CERT_RUN_ID ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(runId)) {
      return res.status(503).json({ code: "CERTIFICATION_CONFIGURATION_INVALID" });
    }
    const userId = `e2e-bills-${runId.toLowerCase()}`;
    const [account] = await db
      .select({
        email: users.email,
        isTestActor: users.isTestActor,
        isSuspended: users.isSuspended,
        canFundWallet: users.canFundWallet,
        canUseWallet: users.canUseWallet,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (
      !account?.isTestActor ||
      account.isSuspended ||
      account.canFundWallet ||
      account.canUseWallet ||
      account.email !== `bill-cert-${runId.toLowerCase()}@example.invalid`
    ) {
      return res.status(409).json({ code: "CERTIFICATION_ACCOUNT_NOT_RESUMABLE" });
    }
    await new Promise<void>((resolve, reject) => {
      req.session.regenerate((error: unknown) => {
        if (error) return reject(error);
        req.session.userId = userId;
        req.session.authProvider = "local";
        req.session.save((saveError: unknown) => (saveError ? reject(saveError) : resolve()));
      });
    });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ sessionReady: true, runId, userId });
  });

  app.post("/api/internal/diag/bill-e2e-account/cleanup", async (req: any, res) => {
    const expectedToken = String(process.env.BILL_E2E_CERT_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-certification-token") ?? "");
    const expiresAt = String(process.env.BILL_E2E_CERT_EXPIRES_AT ?? "");
    if (!livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)) {
      return res.status(404).json({ message: "Not found" });
    }
    const runId = String(process.env.BILL_E2E_CERT_RUN_ID ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(runId)) {
      return res.status(503).json({ code: "CERTIFICATION_CONFIGURATION_INVALID" });
    }
    const userId = `e2e-bills-${runId.toLowerCase()}`;
    const [account] = await db
      .select({
        email: users.email,
        authProvider: users.authProvider,
        isTestActor: users.isTestActor,
        isAdmin: users.isAdmin,
        isSuperAdmin: users.isSuperAdmin,
        isFinanceAdmin: users.isFinanceAdmin,
        isSupportAdmin: users.isSupportAdmin,
        isCardAdmin: users.isCardAdmin,
        isComplianceAdmin: users.isComplianceAdmin,
        canFundWallet: users.canFundWallet,
        canUseWallet: users.canUseWallet,
        canBuyAirtime: users.canBuyAirtime,
        canBuyData: users.canBuyData,
        canPayElectricity: users.canPayElectricity,
        canPayCableTV: users.canPayCableTV,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const [syntheticAccount] = await db
      .select({
        accountReference: virtualAccounts.accountReference,
        provider: virtualAccounts.provider,
      })
      .from(virtualAccounts)
      .where(eq(virtualAccounts.userId, userId))
      .limit(1);
    const [fundingMarker] = await db
      .select({ id: webhookLogs.id })
      .from(webhookLogs)
      .where(
        and(
          eq(webhookLogs.provider, "bill-e2e-certification"),
          eq(webhookLogs.eventRef, `E2E-FUND-${runId}`),
        ),
      )
      .limit(1);
    if (
      !account?.isTestActor ||
      account.email !== `bill-cert-${runId.toLowerCase()}@example.invalid` ||
      account.authProvider !== "local" ||
      account.isAdmin ||
      account.isSuperAdmin ||
      account.isFinanceAdmin ||
      account.isSupportAdmin ||
      account.isCardAdmin ||
      account.isComplianceAdmin ||
      account.canFundWallet ||
      account.canUseWallet ||
      !account.canBuyAirtime ||
      !account.canBuyData ||
      !account.canPayElectricity ||
      !account.canPayCableTV ||
      syntheticAccount?.accountReference !== `E2E-${runId}` ||
      syntheticAccount?.provider !== "synthetic" ||
      !fundingMarker
    ) {
      return res.status(409).json({ code: "CERTIFICATION_ACCOUNT_NOT_ISOLATED" });
    }

    await db
      .update(users)
      .set({ isSuspended: true, suspendedReason: "E2E certification cleanup started" })
      .where(and(eq(users.id, userId), eq(users.isTestActor, true)));
    await revokeSessionsForSecurityAction(userId, {
      ip: getClientIp(req),
      details: `All sessions revoked for completed bill certification run ${runId}`,
    });

    const activeKeys = await pool.query(
      `SELECT id FROM idempotency_keys
        WHERE user_id = $1 AND state IN ('in_progress', 'indeterminate')
        LIMIT 1`,
      [userId],
    );
    if (activeKeys.rows.length) {
      return res.status(409).json({ code: "CERTIFICATION_REQUEST_IN_FLIGHT" });
    }

    const [wallet] = await db
      .select({ id: wallets.id, balance: wallets.balance })
      .from(wallets)
      .where(eq(wallets.userId, userId))
      .limit(1);
    if (!wallet) return res.status(404).json({ code: "CERTIFICATION_ACCOUNT_NOT_FOUND" });

    const [pending] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.fromWalletId, wallet.id),
          inArray(transactions.status, ["processing", "pending"]),
        ),
      )
      .limit(1);
    if (pending) return res.status(409).json({ code: "CERTIFICATION_TRANSACTION_PENDING" });

    const residual = Number.parseFloat(String(wallet.balance));
    await db.update(users).set({ isSuspended: true, suspendedReason: "E2E certification complete" }).where(eq(users.id, userId));
    await db.update(virtualAccounts).set({ isActive: false }).where(eq(virtualAccounts.userId, userId));
    await new Promise<void>((resolve) => req.session.destroy(() => resolve()));
    return res.json({
      cleaned: true,
      userId,
      quarantinedBalance: Number.isFinite(residual) ? residual : null,
      note: "Synthetic balance remains locked on the suspended test actor for ledger evidence.",
    });
  });

  app.get("/api/internal/diag/psb-live-contract", async (req, res) => {
    const expectedToken = String(process.env.PSB_LIVE_DIAGNOSTIC_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-diagnostic-token") ?? "");
    const expiresAt = String(process.env.PSB_LIVE_DIAGNOSTIC_EXPIRES_AT ?? "");
    if (!livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)) {
      return res.status(404).json({ message: "Not found" });
    }

    res.setHeader("Cache-Control", "no-store");

    const endpoint = psbVas.psbVasEndpointReport();

    const debitAccount = String(
      process.env.PSB_VAS_DEBIT_ACCOUNT ?? process.env.PSB_WAAS_DEBIT_ACCOUNT ?? "",
    ).trim();

    const recent = await db
      .select({
        id: transactions.id,
        type: transactions.type,
        status: transactions.status,
        providerReference: transactions.gatewayTransactionReference,
        providerStatus: transactions.providerStatus,
        reconciliationStatus: transactions.reconciliationStatus,
        reconciliationNote: transactions.reconciliationNote,
        note: transactions.note,
        amount: transactions.amount,
        createdAt: transactions.createdAt,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.billProvider, "psb"),
          inArray(transactions.type, ["airtime", "data", "electricity", "cable"]),
        ),
      )
      .orderBy(desc(transactions.createdAt))
      .limit(5);

    const refundRefs = recent.map((row) => `REFUND-${row.id}`);
    const refundRows = refundRefs.length
      ? await db
          .select({ reference: transactions.gatewayTransactionReference })
          .from(transactions)
          .where(inArray(transactions.gatewayTransactionReference, refundRefs))
      : [];
    const recordedRefunds = new Set(refundRows.map((row) => row.reference));

    const providerStatuses = await Promise.all(
      recent.map(async (row) => {
        if (!row.providerReference) return { transactionId: row.id, status: "not queried: no reference" };
        try {
          const result = row.type === "airtime" || row.type === "data"
            ? await psbVas.getTopupStatus(row.providerReference)
            : await psbVas.getBillsPaymentStatus(row.providerReference);
          return {
            transactionId: row.id,
            status: safePsbDiagnosticStatus(result.status),
            descriptionCategory: classifyPsbDiagnosticMessage(result.description),
          };
        } catch (error: any) {
          return {
            transactionId: row.id,
            errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
            responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
          };
        }
      }),
    );

    const configuredProbeSourceId = Number.parseInt(
      String(process.env.PSB_LIVE_PROBE_SOURCE_TX ?? ""),
      10,
    );
    const latestAirtime = recent.find(
      (row) => row.type === "airtime" && row.id === configuredProbeSourceId,
    );
    const airtimeNote = String(latestAirtime?.note ?? "");
    const airtimeParts = /^Airtime top-up \(([^)]+)\) for (.+)$/.exec(airtimeNote);
    const probePhone = airtimeParts ? normalizeNgPhone(airtimeParts[2] ?? "") : null;
    const selectedNetwork = airtimeParts
      ? psbVas.toPsbNetworkName(airtimeParts[1] ?? "")
      : null;
    const safeNetwork = (value: string | null): string | null =>
      value && ["MTN", "AIRTEL", "GLO", "9MOBILE"].includes(value) ? value : value ? "OTHER" : null;

    const destinationChecks = probePhone && latestAirtime
      ? await Promise.all([
          psbVas.getPhoneNetwork(probePhone)
            .then((network) => ({
              ok: true as const,
              network: safeNetwork(psbVas.toPsbNetworkName(network)),
            }))
            .catch((error: any) => ({
              ok: false as const,
              category: classifyPsbDiagnosticMessage(error?.message ?? error),
              responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
            })),
          psbVas.getDataPlans(probePhone)
            .then((plans) => ({ ok: true as const, planCount: plans.length }))
            .catch((error: any) => ({
              ok: false as const,
              category: classifyPsbDiagnosticMessage(error?.message ?? error),
              responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
            })),
        ]).then(([network, dataPlans]) => ({
          sourceTransactionId: latestAirtime.id,
          destinationNormalizes: true,
          selectedNetwork: safeNetwork(selectedNetwork),
          network,
          dataPlans,
        }))
      : {
          sourceTransactionId: latestAirtime?.id ?? null,
          destinationNormalizes: false,
          selectedNetwork: safeNetwork(selectedNetwork),
          network: null,
          dataPlans: null,
        };

    const [authResult, categories] = await Promise.all([
      psbVas.testConnection().catch((error: any) => ({
        ok: false,
        message: error?.message ?? String(error),
      })),
      psbVas.getCategories()
        .then((items) => ({ ok: true as const, count: items.length }))
        .catch((error: any) => ({
          ok: false as const,
          category: classifyPsbDiagnosticMessage(error?.message ?? error),
          responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
        })),
    ]);
    const auth = authResult.ok
      ? { ok: true as const }
      : {
          ok: false as const,
          category: classifyPsbDiagnosticMessage(authResult.message),
        };

    const vtpassBase = vtpassApi.vtpassBaseUrl();
    let vtpassEndpoint: { protocol: string | null; host: string | null } = {
      protocol: null,
      host: null,
    };
    try {
      const parsed = new URL(vtpassBase);
      vtpassEndpoint = { protocol: parsed.protocol, host: parsed.host };
    } catch {
      // Report invalid endpoint shape without reflecting its raw value.
    }
    const safeVtpassReply = (reply: Awaited<ReturnType<typeof vtpassApi.merchantVerify>>) => {
      const content = (reply.envelope as { content?: { error?: unknown; errors?: unknown } })?.content;
      return {
        httpOk: reply.httpStatus >= 200 && reply.httpStatus < 300,
        code: reply.code && /^\d{3}$/.test(reply.code) ? reply.code : reply.code ? "OTHER" : null,
        accepted: reply.code === "000" && !content?.error && !content?.errors,
      };
    };
    const [vtpassBalance, vtpassDataPlans, vtpassCablePlans, vtpassElectricity, vtpassCable] =
      await Promise.all([
        vtpassApi.walletBalance()
          .then((balance) => ({ ok: balance !== null, funded: balance !== null && balance > 0 }))
          .catch(() => ({ ok: false, funded: false })),
        vtpassApi.serviceVariations("mtn-data")
          .then((plans) => ({ ok: true, count: plans.length }))
          .catch(() => ({ ok: false, count: 0 })),
        vtpassApi.serviceVariations("dstv")
          .then((plans) => ({ ok: true, count: plans.length }))
          .catch(() => ({ ok: false, count: 0 })),
        vtpassApi.merchantVerify({
          serviceID: "ikeja-electric",
          billersCode: "1111111111111",
          type: "prepaid",
        }).then(safeVtpassReply).catch(() => ({ httpOk: false, code: null, accepted: false })),
        vtpassApi.merchantVerify({
          serviceID: "dstv",
          billersCode: "1212121212",
        }).then(safeVtpassReply).catch(() => ({ httpOk: false, code: null, accepted: false })),
      ]);

    const vtpassProductMap: Awaited<ReturnType<typeof bills.getVtpassProductMap>> =
      await bills.getVtpassProductMap().catch(() => ({}));
    const vtpassMappingCounts = Object.fromEntries(
      (["airtime", "data", "electricity", "cable"] as const).map((kind) => [
        kind,
        Object.keys(vtpassProductMap[kind] ?? {}).length,
      ]),
    );

    return res.json({
      endpoint: {
        ...endpoint,
        explicitVasBaseConfigured: !!process.env.PSB_VAS_BASE_URL,
        fallbackBaseConfigured: !!process.env.PSB_BASE_URL,
        sandboxLike: psbVas.vasSandboxMode(),
        providerEnvironment: String(process.env.PROVIDER_ENV ?? "").trim() || null,
      },
      credentialsConfigured: psbVas.psbVasRecoveryEnabled,
      debitAccount: {
        configured: psbVas.psbVasDebitAccountConfigured,
        issue: psbVas.psbVasDebitAccountIssue,
        digitLength: /^\d+$/.test(debitAccount) ? debitAccount.length : null,
        matchesLastKnownSandboxAccount: debitAccount === "1100011303",
      },
      auth,
      categories,
      vtpass: {
        endpoint: { ...vtpassEndpoint, sandboxLike: vtpassApi.vtpassSandboxMode() },
        configured: vtpassApi.vtpassConfigured(),
        balance: vtpassBalance,
        dataPlans: vtpassDataPlans,
        cablePlans: vtpassCablePlans,
        mappingCounts: vtpassMappingCounts,
        electricityFixture: vtpassElectricity,
        cableFixture: vtpassCable,
      },
      destinationChecks,
      recent: recent.map((row) => ({
        transactionId: row.id,
        type: row.type,
        pulsepayStatus: row.status,
        providerReference: row.providerReference,
        providerStatusCategory: classifyPsbDiagnosticMessage(row.providerStatus),
        reconciliationStatus: row.reconciliationStatus,
        reconciliationNoteCategory: classifyPsbDiagnosticMessage(row.reconciliationNote),
        refundRecorded: recordedRefunds.has(`REFUND-${row.id}`),
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
      providerStatuses,
    });
  });

  app.post("/api/internal/diag/psb-live-probe", async (req, res) => {
    const expectedToken = String(process.env.PSB_LIVE_DIAGNOSTIC_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-diagnostic-token") ?? "");
    const expiresAt = String(process.env.PSB_LIVE_DIAGNOSTIC_EXPIRES_AT ?? "");
    if (
      process.env.PSB_LIVE_PROBE_ENABLED !== "true" ||
      !livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)
    ) {
      return res.status(404).json({ message: "Not found" });
    }

    if (!psbVas.vasSandboxMode()) {
      return res.status(409).json({ code: "PROBE_SANDBOX_ONLY" });
    }

    const sourceTransactionId = Number.parseInt(
      String(process.env.PSB_LIVE_PROBE_SOURCE_TX ?? ""),
      10,
    );
    const referenceIndex = Number.parseInt(String(req.query.referenceIndex ?? ""), 10);
    const configuredReferences = String(process.env.PSB_LIVE_PROBE_REFERENCES ?? "")
      .split(",")
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    const reference = configuredReferences[referenceIndex] ?? "";
    const amount = Number.parseInt(String(process.env.PSB_LIVE_PROBE_AMOUNT ?? ""), 10);
    const documentedReferenceShape =
      /^9PA\d{15}$/.test(reference) ||
      /^VAS29PSBA\d{9,16}$/.test(reference) ||
      /^\d{18,25}$/.test(reference);
    if (
      !Number.isSafeInteger(sourceTransactionId) ||
      sourceTransactionId <= 0 ||
      !Number.isSafeInteger(referenceIndex) ||
      referenceIndex < 0 ||
      referenceIndex >= configuredReferences.length ||
      !documentedReferenceShape ||
      reference.length < 18 ||
      reference.length > 25 ||
      !Number.isSafeInteger(amount) ||
      amount !== 100
    ) {
      return res.status(503).json({ code: "PROBE_CONFIGURATION_INVALID" });
    }

    const [source] = await db
      .select({
        id: transactions.id,
        type: transactions.type,
        status: transactions.status,
        note: transactions.note,
        billProvider: transactions.billProvider,
      })
      .from(transactions)
      .where(eq(transactions.id, sourceTransactionId))
      .limit(1);
    const [refund] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.gatewayTransactionReference, `REFUND-${sourceTransactionId}`))
      .limit(1);

    const noteParts = /^Airtime top-up \(([^)]+)\) for (.+)$/.exec(String(source?.note ?? ""));
    const useDocumentedFixture = process.env.PSB_LIVE_PROBE_USE_DOCUMENTED_FIXTURE === "true";
    const useHistoricalFixture = process.env.PSB_LIVE_PROBE_USE_HISTORICAL_FIXTURE === "true";
    const phone = useDocumentedFixture
      ? "08012345678"
      : useHistoricalFixture
        ? "09124455555"
        : noteParts
          ? normalizeNgPhone(noteParts[2] ?? "")
          : null;
    const network = useDocumentedFixture
      ? "MTN"
      : useHistoricalFixture
        ? "AIRTEL"
        : noteParts
          ? psbVas.toPsbNetworkName(noteParts[1] ?? "")
          : "";
    if (
      !source ||
      source.type !== "airtime" ||
      source.status !== "refunded" ||
      source.billProvider !== "psb" ||
      !refund ||
      !phone ||
      !["MTN", "AIRTEL", "GLO", "9MOBILE"].includes(network)
    ) {
      return res.status(409).json({ code: "SOURCE_TRANSACTION_NOT_SAFE" });
    }

    res.setHeader("Cache-Control", "no-store");

    // The unique (provider,eventRef) index is the cross-process/restart one-time gate.
    // A prior claim always becomes status-only recovery; it can never vend again.
    const [claim] = await db
      .insert(webhookLogs)
      .values({
        provider: "psb-live-probe",
        eventRef: reference,
        eventType: "airtime_probe",
        status: "claimed",
      })
      .onConflictDoNothing({
        target: [webhookLogs.provider, webhookLogs.eventRef],
      })
      .returning({ id: webhookLogs.id });
    const mode = claim ? "vend-once" as const : "status-only" as const;

    let vend:
      | { ok: true; status: string; messageCategory: string }
      | { ok: false; errorCategory: string; responseCode: string | null }
      | { ok: null; status: "NOT_REPEATED" };
    if (claim) {
      try {
        const result = await psbVas.purchaseAirtime({
          phoneNumber: phone,
          network,
          amount,
          transactionReference: reference,
        });
        vend = {
          ok: true,
          status: safePsbDiagnosticStatus(result.status),
          messageCategory: classifyPsbDiagnosticMessage(result.message),
        };
      } catch (error: any) {
        vend = {
          ok: false,
          errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
          responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
        };
      }
    } else {
      vend = { ok: null, status: "NOT_REPEATED" };
    }

    const status = await psbVas.getTopupStatus(reference)
      .then((result) => ({
        ok: true as const,
        status: safePsbDiagnosticStatus(result.status),
        descriptionCategory: classifyPsbDiagnosticMessage(result.description),
      }))
      .catch((error: any) => ({
        ok: false as const,
        errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
        responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
      }));

    if (claim) {
      const vendSucceeded = vend.ok === true && vend.status === "SUCCESS";
      const vendDefinitivelyFailed =
        vend.ok === false &&
        ["300", "400", "401", "403", "404"].includes(vend.responseCode ?? "");
      const statusSucceeded = status.ok && status.status === "SUCCESS";
      const statusFailed = status.ok && status.status === "FAILED";
      const auditStatus =
        vendSucceeded || statusSucceeded
          ? "processed"
          : vendDefinitivelyFailed || statusFailed
            ? "failed"
            : "pending";
      await db
        .update(webhookLogs)
        .set({ status: auditStatus, processedAt: new Date() })
        .where(eq(webhookLogs.id, claim.id));
    }

    const vendSummary = vend.ok === true
      ? vend.status
      : vend.ok === false
        ? vend.errorCategory
        : vend.status;
    console.info(
      `[9PSB Live Probe] ${reference} mode=${mode} vend=${vendSummary} ` +
        `status=${status.ok ? status.status : status.errorCategory}`,
    );
    return res.json({
      sourceTransactionId,
      referenceIndex,
      reference,
      referenceFormat: /^\d+$/.test(reference)
        ? "provider-documented-numeric"
        : reference.startsWith("VAS29PSBA")
          ? "provider-documented-vas29psba"
          : "pulsepay-historical-9pa",
      destinationMode: useDocumentedFixture
        ? "provider-documented-sandbox-fixture"
        : useHistoricalFixture
          ? "historical-sandbox-fixture"
          : "refunded-source",
      network,
      amount,
      mode,
      vend,
      status,
    });
  });

  app.post("/api/internal/diag/psb-live-data-probe", async (req, res) => {
    const expectedToken = String(process.env.PSB_LIVE_DIAGNOSTIC_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-diagnostic-token") ?? "");
    const expiresAt = String(process.env.PSB_LIVE_DIAGNOSTIC_EXPIRES_AT ?? "");
    if (
      process.env.PSB_LIVE_DATA_PROBE_ENABLED !== "true" ||
      !livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)
    ) {
      return res.status(404).json({ message: "Not found" });
    }
    if (!psbVas.vasSandboxMode()) {
      return res.status(409).json({ code: "PROBE_SANDBOX_ONLY" });
    }

    const reference = String(process.env.PSB_LIVE_DATA_PROBE_REFERENCE ?? "").trim().toUpperCase();
    if (!/^9PD\d{15}$/.test(reference)) {
      return res.status(503).json({ code: "PROBE_CONFIGURATION_INVALID" });
    }

    const phone = "08012345678";
    const amount = 500;
    const plans = await psbVas.getDataPlans(phone);
    const plan = plans.find(
      (item) =>
        /^[-A-Za-z0-9_.]+$/.test(String(item.productId ?? "")) &&
        Number.parseFloat(String(item.amount ?? "")) === amount,
    );
    if (!plan) {
      return res.status(409).json({ code: "DOCUMENTED_PLAN_AMOUNT_NOT_AVAILABLE" });
    }

    const [claim] = await db
      .insert(webhookLogs)
      .values({
        provider: "psb-live-data-probe",
        eventRef: reference,
        eventType: plan.productId,
        status: "claimed",
      })
      .onConflictDoNothing({ target: [webhookLogs.provider, webhookLogs.eventRef] })
      .returning({ id: webhookLogs.id });
    const [existing] = claim
      ? [{ id: claim.id, productId: plan.productId }]
      : await db
          .select({ id: webhookLogs.id, productId: webhookLogs.eventType })
          .from(webhookLogs)
          .where(
            and(
              eq(webhookLogs.provider, "psb-live-data-probe"),
              eq(webhookLogs.eventRef, reference),
            ),
          )
          .limit(1);
    if (!existing?.productId || !/^[-A-Za-z0-9_.]+$/.test(existing.productId)) {
      return res.status(409).json({ code: "PROBE_CLAIM_UNRECOVERABLE" });
    }

    const mode = claim ? "vend-once" as const : "status-only" as const;
    let vend:
      | { ok: true; status: string; messageCategory: string }
      | { ok: false; errorCategory: string; responseCode: string | null }
      | { ok: null; status: "NOT_REPEATED" };
    if (claim) {
      try {
        const result = await psbVas.purchaseData({
          phoneNumber: phone,
          network: "MTN",
          productId: existing.productId,
          amount,
          transactionReference: reference,
        });
        vend = {
          ok: true,
          status: safePsbDiagnosticStatus(result.status),
          messageCategory: classifyPsbDiagnosticMessage(result.message),
        };
      } catch (error: any) {
        vend = {
          ok: false,
          errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
          responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
        };
      }
    } else {
      vend = { ok: null, status: "NOT_REPEATED" };
    }

    const status = await psbVas.getTopupStatus(reference)
      .then((result) => ({
        ok: true as const,
        status: safePsbDiagnosticStatus(result.status),
        descriptionCategory: classifyPsbDiagnosticMessage(result.description),
      }))
      .catch((error: any) => ({
        ok: false as const,
        errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
        responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
      }));

    if (claim) {
      const vendSucceeded = vend.ok === true && vend.status === "SUCCESS";
      const vendDefinitivelyFailed =
        vend.ok === false && ["300", "400", "401", "403", "404"].includes(vend.responseCode ?? "");
      const statusSucceeded = status.ok && status.status === "SUCCESS";
      const statusFailed = status.ok && status.status === "FAILED";
      await db
        .update(webhookLogs)
        .set({
          status:
            vendSucceeded || statusSucceeded
              ? "processed"
              : vendDefinitivelyFailed || statusFailed
                ? "failed"
                : "pending",
          processedAt: new Date(),
        })
        .where(eq(webhookLogs.id, claim.id));
    }

    console.info(
      `[9PSB Live Data Probe] ${reference} mode=${mode} ` +
        `vend=${vend.ok === true ? vend.status : vend.ok === false ? vend.errorCategory : vend.status} ` +
        `status=${status.ok ? status.status : status.errorCategory}`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      reference,
      mode,
      network: "MTN",
      productId: existing.productId,
      amount,
      vend,
      status,
    });
  });

  app.post("/api/internal/diag/psb-live-electricity-probe", async (req, res) => {
    const expectedToken = String(process.env.PSB_LIVE_DIAGNOSTIC_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-diagnostic-token") ?? "");
    const expiresAt = String(process.env.PSB_LIVE_DIAGNOSTIC_EXPIRES_AT ?? "");
    if (
      process.env.PSB_LIVE_BILL_PROBE_ENABLED !== "true" ||
      !livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)
    ) {
      return res.status(404).json({ message: "Not found" });
    }
    if (!psbVas.vasSandboxMode()) {
      return res.status(409).json({ code: "PROBE_SANDBOX_ONLY" });
    }

    const reference = String(process.env.PSB_LIVE_BILL_PROBE_REFERENCE ?? "").trim().toUpperCase();
    if (!/^9PE\d{15}$/.test(reference)) {
      return res.status(503).json({ code: "PROBE_CONFIGURATION_INVALID" });
    }

    const billerId = "CW-01";
    const customerId = "12345678910";
    const itemId = "E01E";
    const amount = 1_000;
    const customerPhone = "08012345678";
    const validation = await psbVas.validateBillerInputs({
      billerId,
      customerId,
      itemId,
      amount,
    }).catch(() => null);
    if (!validation?.customerName || !validation.otherField) {
      return res.status(409).json({ code: "DOCUMENTED_ELECTRICITY_FIXTURE_NOT_VERIFIED" });
    }

    const [claim] = await db
      .insert(webhookLogs)
      .values({
        provider: "psb-live-electricity-probe",
        eventRef: reference,
        eventType: `${billerId}:${itemId}`,
        status: "claimed",
      })
      .onConflictDoNothing({ target: [webhookLogs.provider, webhookLogs.eventRef] })
      .returning({ id: webhookLogs.id });
    const mode = claim ? "vend-once" as const : "status-only" as const;

    let vend:
      | { ok: true; status: string; messageCategory: string; tokenPresent: boolean }
      | { ok: false; errorCategory: string; responseCode: string | null }
      | { ok: null; status: "NOT_REPEATED" };
    if (claim) {
      try {
        const result = await psbVas.initiateBillsPayment({
          customerId,
          billerId,
          itemId,
          customerPhone,
          customerName: validation.customerName,
          otherField: validation.otherField,
          amount,
          transactionReference: reference,
        });
        vend = {
          ok: true,
          status: safePsbDiagnosticStatus(result.status),
          messageCategory: classifyPsbDiagnosticMessage(result.message),
          tokenPresent: !!result.token,
        };
      } catch (error: any) {
        vend = {
          ok: false,
          errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
          responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
        };
      }
    } else {
      vend = { ok: null, status: "NOT_REPEATED" };
    }

    const status = await psbVas.getBillsPaymentStatus(reference)
      .then((result) => ({
        ok: true as const,
        status: safePsbDiagnosticStatus(result.status),
        descriptionCategory: classifyPsbDiagnosticMessage(result.description),
      }))
      .catch((error: any) => ({
        ok: false as const,
        errorCategory: classifyPsbDiagnosticMessage(error?.message ?? error),
        responseCode: safePsbDiagnosticResponseCode(psbVas.vasResponseCode(error)),
      }));

    if (claim) {
      const vendSucceeded = vend.ok === true && vend.status === "SUCCESS";
      const vendDefinitivelyFailed =
        vend.ok === false && ["300", "400", "401", "403", "404"].includes(vend.responseCode ?? "");
      const statusSucceeded = status.ok && status.status === "SUCCESS";
      const statusFailed = status.ok && status.status === "FAILED";
      await db
        .update(webhookLogs)
        .set({
          status:
            vendSucceeded || statusSucceeded
              ? "processed"
              : vendDefinitivelyFailed || statusFailed
                ? "failed"
                : "pending",
          processedAt: new Date(),
        })
        .where(eq(webhookLogs.id, claim.id));
    }

    console.info(
      `[9PSB Live Electricity Probe] ${reference} mode=${mode} ` +
        `vend=${vend.ok === true ? vend.status : vend.ok === false ? vend.errorCategory : vend.status} ` +
        `status=${status.ok ? status.status : status.errorCategory}`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      reference,
      mode,
      billerId,
      itemId,
      amount,
      validation: { ok: true },
      vend,
      status,
    });
  });

  app.post("/api/internal/diag/vtpass-live-probe/:kind", async (req, res) => {
    const expectedToken = String(process.env.PSB_LIVE_DIAGNOSTIC_TOKEN ?? "");
    const suppliedToken = String(req.get("x-pulsepay-diagnostic-token") ?? "");
    const expiresAt = String(process.env.PSB_LIVE_DIAGNOSTIC_EXPIRES_AT ?? "");
    const kind = String(req.params.kind ?? "").trim().toLowerCase() as
      | "airtime"
      | "data"
      | "electricity"
      | "cable";
    if (
      process.env.VTPASS_LIVE_PROBE_ENABLED !== "true" ||
      !livePsbDiagnosticAuthorized(expectedToken, suppliedToken, expiresAt)
    ) {
      return res.status(404).json({ message: "Not found" });
    }
    let vtpassProbeHost = "";
    let vtpassProbeProtocol = "";
    try {
      const parsedVtpassProbeUrl = new URL(vtpassApi.vtpassBaseUrl());
      vtpassProbeHost = parsedVtpassProbeUrl.hostname.toLowerCase();
      vtpassProbeProtocol = parsedVtpassProbeUrl.protocol.toLowerCase();
    } catch {
      // Invalid endpoints are refused below.
    }
    if (vtpassProbeHost !== "sandbox.vtpass.com" || vtpassProbeProtocol !== "https:") {
      return res.status(409).json({ code: "PROBE_SANDBOX_ONLY" });
    }
    if (!["airtime", "data", "electricity", "cable"].includes(kind)) {
      return res.status(400).json({ code: "UNSUPPORTED_PROBE_KIND" });
    }

    const runId = String(process.env.VTPASS_LIVE_PROBE_RUN_ID ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(runId)) {
      return res.status(503).json({ code: "PROBE_CONFIGURATION_INVALID" });
    }

    const phone = "08011111111";
    let expectedCost: number | null = null;
    let input: Parameters<typeof vtpassApi.pay>[0];
    if (kind === "airtime") {
      expectedCost = 100;
      input = { requestId: "", serviceID: "mtn", phone, amount: expectedCost };
    } else if (kind === "data") {
      const plans = await vtpassApi.serviceVariations("mtn-data");
      const plan = plans
        .filter((item) => /^[-A-Za-z0-9_.]+$/.test(String(item.variation_code ?? "")))
        .filter((item) => ["yes", "true", "1"].includes(String(item.fixedPrice ?? "").trim().toLowerCase()))
        .map((item) => ({ item, amount: Number.parseFloat(String(item.variation_amount ?? "")) }))
        .filter(({ amount }) => Number.isFinite(amount) && amount > 0 && amount <= 1_000)
        .sort((a, b) => a.amount - b.amount)[0];
      if (!plan) return res.status(409).json({ code: "NO_SAFE_DATA_PLAN" });
      expectedCost = plan.amount;
      input = {
        requestId: "",
        serviceID: "mtn-data",
        phone,
        billersCode: phone,
        variationCode: plan.item.variation_code,
      };
    } else if (kind === "electricity") {
      const verified = await vtpassApi.merchantVerify({
        serviceID: "ikeja-electric",
        billersCode: "1111111111111",
        type: "prepaid",
      });
      const content = (verified.envelope as { content?: { error?: unknown; errors?: unknown } })?.content;
      if (verified.code !== "000" || content?.error || content?.errors) {
        return res.status(409).json({ code: "ELECTRICITY_FIXTURE_NOT_VERIFIED" });
      }
      expectedCost = 1_000;
      input = {
        requestId: "",
        serviceID: "ikeja-electric",
        phone,
        billersCode: "1111111111111",
        variationCode: "prepaid",
        amount: expectedCost,
      };
    } else {
      const verified = await vtpassApi.merchantVerify({
        serviceID: "dstv",
        billersCode: "1212121212",
      });
      const content = (verified.envelope as { content?: { error?: unknown; errors?: unknown } })?.content;
      if (verified.code !== "000" || content?.error || content?.errors) {
        return res.status(409).json({ code: "CABLE_FIXTURE_NOT_VERIFIED" });
      }
      const plans = await vtpassApi.serviceVariations("dstv");
      const plan = plans
        .filter((item) => /^[-A-Za-z0-9_.]+$/.test(String(item.variation_code ?? "")))
        .filter((item) => ["yes", "true", "1"].includes(String(item.fixedPrice ?? "").trim().toLowerCase()))
        .map((item) => ({ item, amount: Number.parseFloat(String(item.variation_amount ?? "")) }))
        .filter(({ amount }) => Number.isFinite(amount) && amount > 0 && amount <= 20_000)
        .sort((a, b) => a.amount - b.amount)[0];
      if (!plan) return res.status(409).json({ code: "NO_SAFE_CABLE_PLAN" });
      expectedCost = plan.amount;
      input = {
        requestId: "",
        serviceID: "dstv",
        phone,
        billersCode: "1212121212",
        variationCode: plan.item.variation_code,
        subscriptionType: "change",
      };
    }

    const claimKey = `${runId}:${kind}`;
    const probeNumericId =
      (Number.parseInt(createHash("sha256").update(claimKey).digest("hex").slice(0, 12), 16) %
        9_000_000_000) +
      1_000_000_000;
    const candidateRequestId = vtpassApi.vtpassRequestId(kind, probeNumericId);
    const [claim] = await db
      .insert(webhookLogs)
      .values({
        provider: "vtpass-live-probe",
        eventRef: claimKey,
        eventType: candidateRequestId,
        status: "claimed",
      })
      .onConflictDoNothing({ target: [webhookLogs.provider, webhookLogs.eventRef] })
      .returning({ id: webhookLogs.id });
    const [existing] = claim
      ? [{ id: claim.id, requestId: candidateRequestId, auditStatus: "claimed" }]
      : await db
          .select({
            id: webhookLogs.id,
            requestId: webhookLogs.eventType,
            auditStatus: webhookLogs.status,
          })
          .from(webhookLogs)
          .where(
            and(
              eq(webhookLogs.provider, "vtpass-live-probe"),
              eq(webhookLogs.eventRef, claimKey),
            ),
          )
          .limit(1);
    if (!existing?.requestId || !vtpassApi.isVtpassRequestId(existing.requestId)) {
      return res.status(409).json({ code: "PROBE_CLAIM_UNRECOVERABLE" });
    }

    input.requestId = existing.requestId;
    const mode = claim ? "vend-once" as const : "status-only" as const;
    const vend = claim
      ? await vtpassApi.pay(input)
          .then((reply) => ({
            attempted: true as const,
            verdict: reply.verdict,
            code: reply.code && /^\d{3}$/.test(reply.code) ? reply.code : reply.code ? "OTHER" : null,
            status: safeVtpassDiagnosticStatus(reply.status),
            providerCost: reply.cost
              ? {
                  faceValue: reply.cost.faceValue,
                  totalCharged: reply.cost.totalCharged,
                }
              : null,
          }))
          .catch((error: any) => ({
            attempted: true as const,
            verdict: "INDETERMINATE" as const,
            code: null,
            status: safeVtpassDiagnosticStatus(error?.code),
          }))
      : { attempted: false as const, verdict: "NOT_REPEATED" as const, code: null, status: "UNKNOWN" };
    const requery = await vtpassApi.requery(existing.requestId)
      .then((reply) => ({
        verdict: reply.verdict,
        code: reply.code && /^\d{3}$/.test(reply.code) ? reply.code : reply.code ? "OTHER" : null,
        status: safeVtpassDiagnosticStatus(reply.status),
      }))
      .catch((error: any) => ({
        verdict: "INDETERMINATE" as const,
        code: null,
        status: safeVtpassDiagnosticStatus(error?.code),
      }));

    const initialDefinitive = ["DELIVERED", "FAILED", "NO_ATTEMPT"].includes(vend.verdict)
      ? vend.verdict
      : null;
    const requeryDefinitive = ["DELIVERED", "FAILED", "NO_ATTEMPT"].includes(requery.verdict)
      ? requery.verdict
      : null;
    const definitive = initialDefinitive ?? requeryDefinitive;
    const evidenceCode = initialDefinitive ? vend.code : requery.code;
    const targetAuditStatus =
      definitive === "DELIVERED"
        ? "processed"
        : definitive === "FAILED"
          ? `failed:${evidenceCode ?? "none"}`
          : definitive === "NO_ATTEMPT"
            ? `rejected:${evidenceCode ?? "none"}`
            : "pending";
    if (claim || definitive) {
      await db
        .update(webhookLogs)
        .set({ status: targetAuditStatus, processedAt: new Date() })
        .where(eq(webhookLogs.id, existing.id));
    }

    const priorAuditStatus = /^(?:claimed|pending|processed|failed(?::(?:\d{3}|none))?|rejected(?::(?:\d{3}|none))?)$/.test(
      String(existing.auditStatus ?? ""),
    )
      ? existing.auditStatus
      : "OTHER";

    console.info(
      `[VTpass Live Probe] run=${runId} kind=${kind} mode=${mode} ` +
        `vend=${vend.verdict} requery=${requery.verdict}`,
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      runId,
      kind,
      mode,
      requestId: existing.requestId,
      product: {
        serviceID: input.serviceID,
        variationCode: input.variationCode ?? null,
        expectedCost,
      },
      priorAuditStatus,
      auditStatus: targetAuditStatus,
      vend,
      requery,
    });
  });

  app.get(["/api/diag/psb", "/api/admin/diag/psb"], isAdminMiddleware, async (_req, res) => {
    res.json(await buildPsbDiagnostic({
      waasConfigured: psbWaas.psbWaasEnabled,
      waasTestConnection: psbWaas.testConnection,
      vasRecoveryConfigured: psbVas.psbVasRecoveryEnabled,
      vasNewVendsEnabled: psbVas.psbVasEnabled,
      vasTestConnection: psbVas.testConnection,
      vasDebitAccountConfigured: psbVas.psbVasDebitAccountConfigured,
      vasDebitAccountIssue: psbVas.psbVasDebitAccountIssue,
      vasReferenceEraConfigured: !!psbVas.psbVasReferenceEra,
      vasReferenceEraIssue: psbVas.psbVasReferenceEraIssue,
    }));
  });

  app.get(["/api/diag/kyc-provider", "/api/admin/diag/kyc-provider"], isAdminMiddleware, async (_req, res) => {
    const envVars = {
      PSB_WAAS_USERNAME:      !!process.env.PSB_WAAS_USERNAME,
      PSB_WAAS_PASSWORD:      !!process.env.PSB_WAAS_PASSWORD,
      PSB_WAAS_CLIENT_ID:     !!process.env.PSB_WAAS_CLIENT_ID,
      PSB_WAAS_CLIENT_SECRET: !!process.env.PSB_WAAS_CLIENT_SECRET,
      PSB_BASE_URL:           !!process.env.PSB_BASE_URL,
    };
    const configured = psbWaas.psbWaasEnabled;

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


  app.post("/api/admin/verify-lock", isAdminMiddleware, async (req: any, res) => {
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

  registerSupportRoutes(app, {
    isAuthenticated,
    isAdminMiddleware,
    isSupportAdmin: isSupportAdminMiddleware,
    checkSuspension,
    getUserId,
    auditLog,
  });

  registerVoucherRoutes(app, {
    isAuthenticated,
    checkSuspension,
    requireNoLockout,
    requireService,
    getUserId,
    getOrCreateWallet,
    respondToDebitFailure,
  });

  registerVoucherWebhookRoute(app);

  attachLiveChatSockets(httpServer);

  registerInboundEmailRoutes(app);

  registerEmailAdminRoutes(app, {
    isAdmin: [isAdminMiddleware],
    requirePermission: (permission: string) => requirePermission(permission as AdminPermission),
    actor: async (req: any) => {
      const actorId = getUserId(req);
      const record = await storage.getUserById(actorId);
      return { id: actorId, email: record?.email ?? null };
    },
  });

  registerBillCatalogueAdminRoutes(app, {
    isAdmin: [isAdminMiddleware],
    requirePermission: (permission: string) => requirePermission(permission as AdminPermission),
    auditLog,
    actor: async (req: any) => {
      const actorId = getUserId(req);
      const record = await storage.getUserById(actorId);
      return { id: actorId, email: record?.email ?? null };
    },
  });

  logEmailProviderStatus();
  logInboundWebhookStatus();
  logCapabilityRouting();
  bills.logBillChain();
  setBillsRoutingProvider(bills.billsRoutingSnapshot);


  app.post("/api/admin/invites", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { email, role } = req.body;
      if (!email || !role) { res.status(400).json({ message: "Email and role are required" }); return; }
      if (!["admin", "super_admin", "finance_admin", "support_admin", "card_admin"].includes(role)) { res.status(400).json({ message: "Invalid role" }); return; }
      const nameRead = readFullName(req.body?.fullName);
      if ("error" in nameRead) { res.status(400).json({ message: nameRead.error }); return; }
      const deptRead = readDepartment(req.body?.department);
      if ("error" in deptRead) { res.status(400).json({ message: deptRead.error }); return; }
      const inviteName = nameRead.fullName;
      const inviteDepartment = deptRead.department;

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
      await db.insert(adminInvites).values({
        email: normalizedEmail,
        role,
        token,
        invitedBy,
        expiresAt,
        fullName: inviteName,
        department: inviteDepartment,
      });
      const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol;
      const host = (req.headers["x-forwarded-host"] as string) || req.get("host");
      const inviteLink = `${proto}://${host}/admin/accept-invite?token=${token}`;
      sendEmail({ to: normalizedEmail, subject: "You've been invited to PulsePay Admin Console", html: adminInviteEmailHtml({ inviterName, email: normalizedEmail, role, inviteLink, expiresIn: "48 hours" }) }).catch(() => {});
      res.json({ message: "Invitation sent", inviteLink });
    } catch (e: any) { internalError(res, e, "Failed to send invitation"); }
  });

  app.get("/api/admin/invites", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const invites = await db.select().from(adminInvites).orderBy(desc(adminInvites.createdAt)).limit(100);
      res.json(invites);
    } catch (e: any) { internalError(res, e, "Failed to load invitations"); }
  });

  app.delete("/api/admin/invites/:id", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      await db.update(adminInvites).set({ usedAt: new Date() }).where(eq(adminInvites.id, parseInt(req.params.id)));
      res.json({ message: "Invitation revoked" });
    } catch (e: any) { internalError(res, e, "Failed to revoke invitation"); }
  });

  app.get("/api/admin/invites/verify/:token", adminAuthLimiter, async (req: any, res) => {
    try {
      const [invite] = await db.select().from(adminInvites).where(and(eq(adminInvites.token, req.params.token), gt(adminInvites.expiresAt, new Date())));
      if (!invite) { res.status(404).json({ message: "This invitation link is invalid or has expired." }); return; }
      if (invite.usedAt) { res.status(410).json({ message: "This invitation has already been used." }); return; }
      res.json({ valid: true, email: invite.email, role: invite.role });
    } catch (e: any) { internalError(res, e, "Failed to verify invitation"); }
  });

  app.post("/api/admin/invites/accept", adminAuthLimiter, async (req: any, res) => {
    try {
      const { token, password, firstName, lastName } = req.body;
      if (!token || !password) { res.status(400).json({ message: "Token and password are required" }); return; }
      if (!firstName || !String(firstName).trim()) { res.status(400).json({ message: "First name is required to complete profile setup." }); return; }
      if (!lastName || !String(lastName).trim()) { res.status(400).json({ message: "Last name is required to complete profile setup." }); return; }
      if (password.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      const cleanFirst = String(firstName).trim();
      const cleanLast = String(lastName).trim();
      const claimed = await db.execute(sql`
        UPDATE admin_invites
           SET used_at = now()
         WHERE token = ${token}
           AND used_at IS NULL
           AND expires_at > now()
        RETURNING id, email, role, full_name, department, invited_by
      `);
      const invite = claimed.rows[0] as
        | {
            id: number;
            email: string;
            role: string;
            full_name: string | null;
            department: string | null;
            invited_by: string | null;
          }
        | undefined;
      if (!invite) {
        res.status(410).json({ message: "This invitation link is invalid, expired or has already been used." });
        return;
      }
      const inviteFullName = readFullName(invite.full_name);
      const inviteDept = readDepartment(invite.department);
      if ("error" in inviteFullName || "error" in inviteDept) {
        res.status(409).json({
          code: "INVITE_MISSING_STAFF_DETAILS",
          message:
            "This invitation predates staff records and cannot be completed. Ask a super " +
            "administrator to send a new invitation.",
        });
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
        const needsPassword = !existingUser.passwordHash;
        await db
          .update(users)
          .set({
            ...roleFlags,
            ...(needsPassword ? { passwordHash, firstName: cleanFirst, lastName: cleanLast } : {}),
          })
          .where(eq(users.id, existingUser.id));

        const grantedProfile = await issueAdminProfile({
          userId: existingUser.id,
          fullName: inviteFullName.fullName,
          corporateEmail: invite.email,
          department: inviteDept.department,
          roleId: roleIdForFlags(roleFlags),
          createdByStaffId:
            (await profileForUser(String(invite.invited_by ?? "")).catch(() => null))?.staffId ?? null,
        });

        logSecurityEvent("admin_privilege_bootstrapped", {
          userId: existingUser.id,
          ipAddress: getClientIp(req),
          severity: "high",
          endpoint: "/api/admin/invites/accept",
          details: `Existing account granted role ${invite.role} by invitation as ${grantedProfile.staffId}${needsPassword ? " (password set — account had none)" : " (existing password kept)"}`,
        }).catch(() => {});

        res.json({
          staffId: grantedProfile.staffId,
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
      const newProfile = await issueAdminProfile({
        userId: newUserId,
        fullName: inviteFullName.fullName,
        corporateEmail: invite.email,
        department: inviteDept.department,
        roleId: roleIdForFlags(roleFlags),
      });
      res.json({
        staffId: newProfile.staffId,
        message: `Account activated as ${newProfile.staffId}. You can now log in to the admin console.`,
      });
    } catch (e: any) { internalError(res, e, "Failed to accept invitation"); }
  });

  app.get("/api/admin/staff", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const profiles = await listAdminProfiles();
      res.json({
        staff: profiles.map((p) => ({
          staff_id: p.staffId,
          user_id: p.userId,
          full_name: p.fullName,
          corporate_email: p.corporateEmail,
          login_email: p.loginEmail,
          department: p.department,
          status: p.status,
          role_id: p.roleId,
          has_admin_access: p.isAdminNow,
          created_by_staff_id: p.createdByStaffId,
          created_at: p.createdAt,
        })),
        departments: ASSIGNABLE_DEPARTMENTS,
        incomplete: profiles.filter((p) => p.department === "UNASSIGNED" && p.isAdminNow).length,
      });
    } catch (e: any) {
      console.error("[AdminStaff] failed to load the staff roll:", e?.stack ?? e?.message ?? e);
      res.status(500).json({
        message: "Failed to load admin staff",
        reason: String(e?.message ?? e).slice(0, 300),
        pgCode: e?.code ?? null,
        pgDetail: e?.detail ?? null,
        hint:
          e?.code === "42P01"
            ? "admin_profiles does not exist — the migration did not run. Check the boot log for [AdminProfiles]."
            : e?.code === "42703"
              ? "a column is missing from admin_profiles — the migration ran against an older shape."
              : null,
      });
    }
  });

  app.patch("/api/admin/staff/:userId", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const existing = await profileForUser(userId);
      if (!existing) { res.status(404).json({ message: "No staff record for that admin." }); return; }

      const patch: { fullName?: string; department?: any; corporateEmail?: string } = {};
      if (req.body?.fullName !== undefined) {
        const read = readFullName(req.body.fullName);
        if ("error" in read) { res.status(400).json({ message: read.error }); return; }
        patch.fullName = read.fullName;
      }
      if (req.body?.department !== undefined) {
        const read = readDepartment(req.body.department);
        if ("error" in read) { res.status(400).json({ message: read.error }); return; }
        patch.department = read.department;
      }
      if (req.body?.corporateEmail !== undefined) {
        const email = String(req.body.corporateEmail).trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          res.status(400).json({ message: "Enter a valid corporate email address." }); return;
        }
        patch.corporateEmail = email;
      }
      if (Object.keys(patch).length === 0) {
        res.status(400).json({ message: "Nothing to update." }); return;
      }

      await updateAdminProfile(userId, patch);
      const updated = await profileForUser(userId);
      res.json({ staff_id: updated?.staffId, department: updated?.department, full_name: updated?.fullName });
    } catch (e: any) { internalError(res, e, "Failed to update the staff record"); }
  });

  app.post("/api/admin/me/name-change-request", isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const profile = await profileForUser(userId);
      if (!profile) {
        res.status(404).json({ message: "No staff record for your account." });
        return;
      }

      const read = readFullName(req.body?.fullName);
      if ("error" in read) { res.status(400).json({ message: read.error }); return; }
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 10) {
        res.status(400).json({
          code: "REASON_REQUIRED",
          message: "Tell us why in a sentence or two — a reviewer needs to know whether this is a typo or a legal change.",
        });
        return;
      }
      if (read.fullName === profile.fullName) {
        res.status(400).json({ code: "NO_CHANGE", message: "That is already your recorded name." });
        return;
      }

      if (!profile.nameLockedAt) {
        await updateAdminProfile(userId, { fullName: read.fullName });
        await auditLog(req, "STAFF_NAME_SELF_CORRECTED", "admin_profile", profile.staffId, {
          from: profile.fullName,
          to: read.fullName,
        });
        res.json({ applied: true, fullName: read.fullName });
        return;
      }

      try {
        const [created] = await db
          .insert(adminNameChangeRequests)
          .values({
            userId,
            staffId: profile.staffId,
            requestedFullName: read.fullName,
            previousFullName: profile.fullName,
            reason: reason.slice(0, 500),
          })
          .returning();
        await auditLog(req, "STAFF_NAME_CHANGE_REQUESTED", "admin_profile", profile.staffId, {
          to: read.fullName,
        });
        res.status(201).json({ applied: false, id: created!.id, status: created!.status });
      } catch (err) {
        if (isUniqueViolation(err)) {
          res.status(409).json({
            code: "REQUEST_PENDING",
            message: "You already have a name change waiting for review.",
          });
          return;
        }
        throw err;
      }
    } catch (e: any) { internalError(res, e, "Failed to submit the request"); }
  });

  app.get("/api/admin/me/name-change-request", isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rows = await db
        .select()
        .from(adminNameChangeRequests)
        .where(eq(adminNameChangeRequests.userId, userId))
        .orderBy(desc(adminNameChangeRequests.createdAt))
        .limit(5);
      const profile = await profileForUser(userId);
      res.json({
        nameLocked: !!profile?.nameLockedAt,
        currentFullName: profile?.fullName ?? null,
        requests: rows.map((r) => ({
          id: r.id,
          requestedFullName: r.requestedFullName,
          status: r.status,
          reviewNote: r.reviewNote,
          createdAt: r.createdAt,
          reviewedAt: r.reviewedAt,
        })),
      });
    } catch (e: any) { internalError(res, e, "Failed to load your requests"); }
  });

  app.get("/api/admin/name-change-requests", isSuperAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db
        .select()
        .from(adminNameChangeRequests)
        .where(eq(adminNameChangeRequests.status, "PENDING"))
        .orderBy(asc(adminNameChangeRequests.createdAt))
        .limit(100);
      res.json(rows);
    } catch (e: any) { internalError(res, e, "Failed to load the queue"); }
  });

  app.post("/api/admin/name-change-requests/:id/review", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid request id" }); return; }
      const action = String(req.body?.action ?? "").toUpperCase();
      if (action !== "APPROVE" && action !== "REJECT") {
        res.status(400).json({ message: "action must be APPROVE or REJECT" });
        return;
      }
      const note = String(req.body?.note ?? "").trim();
      if (action === "REJECT" && note.length < 3) {
        res.status(400).json({
          code: "NOTE_REQUIRED",
          message: "Say why it was rejected — the staff member is told, and 'no' with no reason is not an answer.",
        });
        return;
      }

      const [request] = await db
        .select()
        .from(adminNameChangeRequests)
        .where(eq(adminNameChangeRequests.id, id));
      if (!request) { res.status(404).json({ message: "Request not found" }); return; }
      if (request.status !== "PENDING") {
        res.status(409).json({ code: "ALREADY_REVIEWED", message: `This request is already ${request.status}.` });
        return;
      }

      if (request.userId === getUserId(req)) {
        res.status(403).json({
          code: "NO_SELF_REVIEW",
          message:
            "You cannot approve your own name change. Ask another super admin — the point of the " +
            "queue is that somebody else agrees.",
        });
        return;
      }

      const [claimed] = await db
        .update(adminNameChangeRequests)
        .set({
          status: action === "APPROVE" ? "APPROVED" : "REJECTED",
          reviewNote: note || null,
          reviewedBy: getUserId(req),
          reviewedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(adminNameChangeRequests.id, id), eq(adminNameChangeRequests.status, "PENDING")))
        .returning();
      if (!claimed) {
        res.status(409).json({ code: "ALREADY_REVIEWED", message: "Another reviewer just decided this." });
        return;
      }

      if (action === "APPROVE") {
        await updateAdminProfile(request.userId, { fullName: request.requestedFullName });
        const parts = request.requestedFullName.trim().split(/\s+/);
        const firstName = parts[0]!;
        const lastName = parts.length > 1 ? parts.slice(1).join(" ") : null;
        await db
          .update(users)
          .set({ firstName, ...(lastName ? { lastName } : {}), updatedAt: new Date() })
          .where(eq(users.id, request.userId));
      }

      await auditLog(req, action === "APPROVE" ? "STAFF_NAME_APPROVE" : "STAFF_NAME_REJECT", "admin_profile", request.staffId ?? String(request.userId), {
        from: request.previousFullName,
        to: request.requestedFullName,
        note: note || null,
      });
      logSecurityEvent("admin_staff_name_reviewed", {
        userId: getUserId(req),
        severity: action === "APPROVE" ? "high" : "low",
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details:
          `Staff name change for ${request.staffId ?? request.userId} ${action === "APPROVE" ? "APPROVED" : "REJECTED"}: ` +
          `"${request.previousFullName}" -> "${request.requestedFullName}"${note ? ` (${note})` : ""}`,
      }).catch(() => {});

      res.json({ id: claimed.id, status: claimed.status });
    } catch (e: any) { internalError(res, e, "Failed to review the request"); }
  });

  app.patch("/api/admin/staff/:userId/status", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const status = String(req.body?.status ?? "").trim().toUpperCase();
      if (!isAdminStatus(status)) {
        res.status(400).json({ message: "Status must be ACTIVE or SUSPENDED." }); return;
      }
      const existing = await profileForUser(userId);
      if (!existing) { res.status(404).json({ message: "No staff record for that admin." }); return; }

      const requesterId = String(getUserId(req) ?? "");
      if (userId === requesterId && status === "SUSPENDED") {
        res.status(400).json({ message: "You cannot suspend your own admin access." }); return;
      }

      if (status === "SUSPENDED") {
        const [target] = await db.select().from(users).where(eq(users.id, userId));
        if (target?.isSuperAdmin) {
          const others = await countOtherActiveAdmins(userId, "super");
          if (others < 1) {
            res.status(400).json({
              code: "LAST_SUPER_ADMIN",
              message: "This is the last active super administrator — suspending them would lock everyone out.",
            });
            return;
          }
        }
      }

      await setAdminStatus(userId, status);
      res.json({ staff_id: existing.staffId, status });
    } catch (e: any) { internalError(res, e, "Failed to update admin status"); }
  });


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

  app.get("/api/admin/stats", resolveAdminCrossOriginAuth, isAdminMiddleware, async (_req, res) => {
    const stats = await storage.getAdminStats();
    res.json(stats);
  });

  app.get("/api/admin/users", resolveAdminCrossOriginAuth, isAdminMiddleware, async (_req, res) => {
    const allUsers = await storage.getAllUsers();
    res.json(allUsers.map(maskAdminUser));
  });

  app.get("/api/admin/transactions", resolveAdminCrossOriginAuth, isAdminMiddleware, async (_req, res) => {
    const allTxs = await storage.getAllTransactions();
    res.json(allTxs);
  });

  app.patch("/api/admin/users/:id/role", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const requesterId = getUserId(req);
      const { id } = req.params;
      const { isAdmin: makeAdmin } = req.body;

      const targetUser = await storage.getUserById(id);
      if (!targetUser) { res.status(404).json({ message: "User not found" }); return; }

      const actorRecord = await storage.getUserById(requesterId);
      assertRoleChangeAllowed({
        actor: actorRecord ? { ...actorRecord, id: requesterId } : null,
        targetUserId: id,
        target: targetUser,
        changes: { isAdmin: !!makeAdmin },
      });

      const allUsers = await storage.getAllUsers();
      assertNotLastSuperAdmin({
        target: targetUser,
        changes: { isAdmin: !!makeAdmin },
        remainingSuperAdmins: allUsers.filter((u) => u.isSuperAdmin && u.id !== id).length,
        action: makeAdmin ? "promote" : "demote",
      });

      if (!makeAdmin) {
        const otherAdmins = allUsers.filter(u => u.isSuperAdmin || (u.isAdmin && u.id !== id));
        if (otherAdmins.length === 0) {
          { res.status(400).json({ message: "Cannot remove the last admin" }); return; }
        }
      }
      
      await storage.setAdminRole(id, !!makeAdmin);

      let grantedStaffId: string | null = null;
      try {
        if (makeAdmin) {
          const refreshed = await db.select().from(users).where(eq(users.id, id));
          const profile = await ensureAdminProfile({ ...(refreshed[0] ?? targetUser), id });
          grantedStaffId = profile?.staffId ?? null;
          if (profile) {
            await refreshProfileRole(id, roleIdForFlags(refreshed[0] ?? { isAdmin: true }));
            await setAdminStatus(id, "ACTIVE");
          }
        } else {
          const existing = await profileForUser(id);
          if (existing) {
            grantedStaffId = existing.staffId;
            await setAdminStatus(id, "SUSPENDED");
          }
        }
      } catch (profileErr: any) {
        console.error(
          `[AdminProfiles] role change for ${id} committed but the staffing record did not update: ${profileErr?.message}`,
        );
      }

      const action = makeAdmin ? "GRANT_ADMIN" : "REVOKE_ADMIN";
      await auditLog(req, action, "user", id, { targetEmail: targetUser.email, staffId: grantedStaffId });
      res.json({ success: true, action: makeAdmin ? "granted" : "revoked", staffId: grantedStaffId });
    } catch (err: any) {
      if (err instanceof PrivilegeEscalationError) {
        await logSecurityEvent("admin_forbidden", {
          userId: String(getUserId(req) ?? ""),
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: `Role change refused: ${err.message}`,
        }).catch(() => {});
        res.status(403).json({ code: err.code, message: err.message });
        return;
      }
      console.error("Error updating admin role:", err);
      internalError(res, err, "Failed to update role");
    }
  });

  app.get("/api/admin/me/authority", isAdminMiddleware, async (req: any, res) => {
    try {
      res.json(describeStaffAuthority(normaliseStaffRoles(req.staff?.roles)));
    } catch (e: any) {
      internalError(res, e, "Could not resolve your admin authority");
    }
  });

  app.post(api.transactions.cable.path, isAuthenticated, idempotent("bill.cable", fingerprintOf({ body: ["provider", "smartcardNumber", "planName", "amount"] })), checkSuspension, requireFundingAccount(getUserId), requireService("cable_enabled"), checkPermission("canPayCableTV"), requireNoLockout, financialLimiter, requireRecentActivity, requirePinForDebit(getUserId), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("bill.cable"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const input = api.transactions.cable.input.parse(req.body);

      const clientAmountRaw = Number.parseFloat(String(input.amount ?? ""));
      const vend = await resolveVend({
        kind: "cable",
        billerPublicId: input.provider,
        productPublicId: input.planName,
        quotedAmount: Number.isFinite(clientAmountRaw) ? clientAmountRaw : null,
      });

      if (!vend.ok) {
        const status = vend.reason === "PRICE_UNAVAILABLE" ? 503 : 409;
        if (vend.reason === "PRICE_CHANGED") {
          logSecurityEvent("cable_price_mismatch", {
            userId,
            ipAddress: getClientIp(req),
            endpoint: "/api/cable/pay",
            severity: "medium",
            details:
              `Client quoted ₦${clientAmountRaw} for ${input.provider}/${input.planName}; ` +
              `the provider now says ₦${vend.currentAmount}. Refused and asked the customer to re-confirm.`,
          }).catch(() => {});
        } else {
          console.error(
            `[Cable] refusing ${input.provider}/${input.planName}: ${vend.reason}. Nothing charged.`,
          );
        }
        res.status(status).json({
          code: vend.reason,
          message: vend.message,
          ...(vend.currentAmount !== undefined ? { currentAmount: vend.currentAmount } : {}),
        });
        return;
      }

      const priced = { amount: vend.amount, label: vend.providerLabel ?? input.planName, itemId: vend.providerProductCode ?? "" };
      const amount = priced.amount;

      const wallet = await getOrCreateWallet(userId);
      const desc = `${input.provider} (${input.planName}) for IUC: ${input.smartcardNumber}`;
      const cableConvFee = await computeUtilityConvenienceFee("cable", input.provider);
      const cableTotal = koboToNumber(addKobo(toKobo(amount), toKobo(cableConvFee)));
      const { transaction, wallet: updatedWallet } = await storage.debitWallet(wallet.id, cableTotal, desc, "cable", { enforceLimitsForUserId: userId });
      await bindMoneyInFlight(req, `bill.cable:tx=${transaction.id}`);
      const [u] = await db.select({ email: users.email, firstName: users.firstName, phone: users.phone }).from(users).where(eq(users.id, userId));
      const delivery = await bills.deliverBill({
        kind: "cable",
        transactionId: transaction.id,
        productKey: `${input.provider}:${input.planName}`,
        customerId: input.smartcardNumber,
        amount,
        itemId: vend.providerProductCode ?? undefined,
        providerItemIds: vend.providerProductCodes,
        providerCost: vend.providerCost ?? undefined,
        walletId: wallet.id,
        refundAmount: cableTotal,
        refundNote: `Refund: ${input.provider} for IUC ${input.smartcardNumber} failed`,
        needsValidation: true,
        emailAddress: u?.email || undefined,
        phoneNumber: u?.phone || undefined,
        userId,
      });
      if (delivery.status === "refunded") {
        { res.status(REFUNDED_BILL_STATUS).json({ message: delivery.message || "Cable TV payment could not be completed. You have been refunded.", refunded: true }); return; }
      }
      if (cableConvFee > 0) {
        await storage.recordRevenue("vas_convenience_fee", cableConvFee, String(transaction.id), `Cable convenience fee (₦${cableConvFee}) included; base ₦${amount} for user ${userId}`);
      }
      const providerStatus = delivery.status === "delivered" ? "delivered" : "pending";
      if (u?.email && providerStatus === "delivered") {
        sendEmail({
          to: u.email,
          subject: `Cable TV Payment of ${formatAmount(amount)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Cable TV", amount, description: desc, newBalance: parseFloat(updatedWallet.balance) }),
        }).catch(() => {});
      }
      res.status(201).json(await billPurchaseResponse(transaction.id, providerStatus));
    } catch (err: any) {
      respondToDebitFailure(res, err, "Failed to process cable TV payment");
    }
  });

  app.patch("/api/admin/users/:userId/kyc", isAdminMiddleware, isComplianceAdminMiddleware, requirePermission("kyc.tier.change"), async (req: any, res) => {
    try {
      const { userId } = req.params;
      const { kycTier } = req.body;
      if (typeof kycTier !== "number" || kycTier < 0 || kycTier > 3) {
        { res.status(400).json({ message: "kycTier must be 0–3" }); return; }
      }

      const [existing] = await db
        .select({ identityStatus: users.identityStatus })
        .from(users)
        .where(eq(users.id, userId));
      if (!existing) { res.status(404).json({ message: "User not found" }); return; }

      const wasPending = existing.identityStatus === "PENDING";
      const identityPatch = wasPending
        ? { identityStatus: kycTier >= 2 ? "VERIFIED" : null }
        : {};

      const [updated] = await db
        .update(users)
        .set({ kycTier, ...identityPatch, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({ id: users.id, kycTier: users.kycTier, identityStatus: users.identityStatus });
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      await auditLog(req, "ADMIN_KYC_OVERRIDE", "user", userId, {
        kycTier,
        ...(wasPending
          ? { identityStatusFrom: "PENDING", identityStatusTo: updated.identityStatus ?? null }
          : {}),
      });

      try {
        const { applyComplianceRisk } = await import("../compliance");
        await applyComplianceRisk(userId);
      } catch (e: any) {
        console.error(`[AdminKycOverride] applyComplianceRisk failed for ${userId}:`, e?.message);
      }

      cardKycSync.enqueueAllApprovedTiers(userId, "admin_kyc_override").catch(() => {});

      res.json({ success: true, kycTier: updated.kycTier, identityStatus: updated.identityStatus ?? null });
    } catch (e: any) {
      internalError(res, e);
    }
  });


  app.get("/api/admin/risk/summary", isAdminMiddleware, isComplianceAdminMiddleware, async (_req: any, res) => {
    try {
      const { highValueSummary } = await import("../risk/highValue.js");
      res.json({ ok: true, ...(await highValueSummary()) });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/risk/high-spenders", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const { listHighValueFlags } = await import("../risk/highValue.js");
      const status = ["open", "reviewed", "all"].includes(String(req.query.status))
        ? (String(req.query.status) as "open" | "reviewed" | "all")
        : "open";
      const limit = Number.parseInt(String(req.query.limit ?? "50"), 10);
      const offset = Number.parseInt(String(req.query.offset ?? "0"), 10);

      const result = await listHighValueFlags({
        status,
        unusualOnly: String(req.query.unusualOnly) === "true",
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      });
      res.json({ ok: true, ...result });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/risk/high-spenders/review", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const { markHighValueReviewed } = await import("../risk/highValue.js");
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.map((n: any) => Number.parseInt(String(n), 10)).filter(Number.isFinite)
        : [];
      if (ids.length === 0) { res.status(400).json({ message: "ids[] is required" }); return; }

      const reviewed = await markHighValueReviewed({
        ids,
        adminId: getUserId(req),
        note: typeof req.body?.note === "string" ? req.body.note : undefined,
      });
      await auditLog(req, "HIGH_VALUE_FLAGS_REVIEWED", "user", String(ids[0]), {
        ids,
        reviewed,
        note: req.body?.note ?? null,
      });
      res.json({ ok: true, reviewed, requested: ids.length });
    } catch (e: any) {
      internalError(res, e);
    }
  });


  app.patch("/api/admin/users/:userId/pnd", isAdminMiddleware, isComplianceAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.USER_PND_LIFT), async (req: any, res) => {
    try {
      const { userId } = req.params;
      const restricted = req.body?.restricted === true || req.body?.restricted === "true";
      const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      const adminId = getUserId(req);

      if (reason.length < 8) {
        res.status(400).json({
          message: "A reason of at least 8 characters is required, in both directions.",
        });
        return;
      }

      if (isBootstrapSuperAdmin(userId)) {
        res.status(403).json({ message: "Cannot apply Post No Debit to the bootstrap super admin" });
        return;
      }

      const [target] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }

      const [account] = await db
        .select({ accountNumber: virtualAccounts.accountNumber })
        .from(virtualAccounts)
        .where(and(eq(virtualAccounts.userId, userId), eq(virtualAccounts.isActive, true)))
        .limit(1);

      const { setPnd } = await import("../pnd.js");
      const result = await setPnd({
        userId,
        restricted,
        reason,
        actorId: adminId,
        provider: "psb",
        accountNumber: account?.accountNumber ?? null,
      });

      if (result.alreadyInState) {
        res.status(409).json({
          message: restricted
            ? "This account is already under Post No Debit."
            : "This account is not under Post No Debit.",
          code: "PND_UNCHANGED",
        });
        return;
      }

      await auditLog(req, restricted ? "APPLY_PND" : "LIFT_PND", "user", userId, {
        reason,
        syncLogId: result.syncLogId,
      });
      await logComplianceAudit({
        actorId: adminId,
        actionType: "MANUAL_OVERRIDE",
        provider: "SYSTEM",
        severity: "CRITICAL",
        payload: { action: restricted ? "PND_APPLIED" : "PND_LIFTED", userId, reason },
      }).catch(() => {});
      await logSecurityEvent(restricted ? "pnd_applied" : "pnd_lifted", {
        userId,
        details: `${restricted ? "Applied" : "Lifted"} Post No Debit: ${reason}`,
      }).catch(() => {});

      res.json({
        ok: true,
        userId,
        restricted,
        reason,
        cardsAffected: result.cardsAffected,
        enforcement: {
          walletDebits: "refused",
          inboundCredits: restricted ? "held in escrow" : "credited normally",
          cards: restricted ? `${result.cardsAffected} frozen` : `${result.cardsAffected} unfrozen`,
          provider: "not required — 9PSB confirmed PND is enforced by PulsePay",
          syncLogId: result.syncLogId,
        },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/users/:userId/suspend", isAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.USER_UNSUSPEND), async (req: any, res) => {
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

      if (suspend) {
        await revokeSessionsForSecurityAction(userId, {
          ip: getClientIp(req),
          details: `All sessions revoked because the account was suspended by an administrator${reason ? ` (${reason})` : ""}`,
        });
      }

      await auditLog(req, suspend ? "SUSPEND_USER" : "UNSUSPEND_USER", "user", userId, { reason: reason || null });
      const safeUser = toSafeUser(updated as any);
      res.json(safeUser);
    } catch (e: any) {
      internalError(res, e, "Failed to update suspension");
    }
  });

  app.post("/api/admin/users/:userId/clear-device", isAdminMiddleware, async (req: any, res) => {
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

  app.patch("/api/admin/users/:userId/permissions", isAdminMiddleware, async (req, res) => {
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


  app.post("/api/admin/transactions/:txId/refund", isAdminMiddleware, isFinanceAdminMiddleware, async (req, res) => {
    try {
      const txId = Number(req.params.txId);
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

  app.post("/api/admin/users/:userId/reveal-contact", isAdminMiddleware, adminAuthLimiter, async (req: any, res) => {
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

  app.get("/api/admin/users/:userId/details", isAdminMiddleware, async (req, res) => {
    try {
      const { userId } = req.params;
      const [userRow] = await db.select().from(users).where(eq(users.id, userId));
      if (!userRow) { res.status(404).json({ message: "User not found" }); return; }
      const safeUser = maskAdminUser(toSafeUser(userRow as any));

      const wallet = await storage.getWallet(userId);
      const txs = wallet
        ? await storage.getTransactions(wallet.id, { limit: TRANSACTION_PAGE_MAX })
        : [];
      const [chatRoom] = await db.select().from(chatRooms).where(eq(chatRooms.userId, userId)).limit(1);

      res.json({ user: safeUser, wallet: wallet || null, transactions: txs, chatRoom: chatRoom || null });
    } catch (e: any) {
      internalError(res, e, "Failed to fetch user details");
    }
  });

  app.get(
    "/api/admin/customers/by-account",
    isAdminMiddleware,
    accountLookupLimiter,
    async (req: any, res) => {
      try {
        const raw = typeof req.query?.accountNumber === "string" ? req.query.accountNumber : "";
        const digits = raw.replace(/\D/g, "");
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

  app.get(
    "/api/admin/customers/search",
    isAdminMiddleware,
    accountLookupLimiter,
    async (req: any, res) => {
      try {
        const q = typeof req.query?.q === "string" ? req.query.q : "";
        if (!q.trim()) {
          res.status(400).json({ code: "QUERY_REQUIRED", message: "Enter something to search for." });
          return;
        }
        const matches = await searchCustomers(q);
        logSecurityEvent("admin_customer_lookup", {
          userId: getUserId(req),
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/customers/search",
          details: `Customer search matched ${matches.length} customer(s)`,
        }).catch(() => {});
        res.json({ matches });
      } catch (e: any) {
        internalError(res, e, "Customer search failed");
      }
    },
  );

  app.get(
    "/api/admin/customers/:userId/profile",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const profile = await buildCustomerProfile(req.params.userId);
        if (!profile) {
          res.status(404).json({ message: "Customer not found" });
          return;
        }
        res.json(profile);
      } catch (e: any) {
        internalError(res, e, "Failed to build the customer profile");
      }
    },
  );

  /*
   * ── MANUAL BALANCE ADJUSTMENT ────────────────────────────────────────────────
   *
   * Direct mutation is gone. This endpoint moved money in the same breath as asking for it, which made
   * it the one place a single administrator could create money on their own say-so. It is retired
   * rather than deleted so a client calling it gets told where the workflow went instead of a 404 it
   * might interpret as a routing fault.
   *
   * The replacement is POST /api/admin/balance-adjustments: raise a request, have a different
   * authorised administrator approve it, and only then does the balance move. See
   * `admin/balanceAdjustment.ts` for the authorization rules and why they are ordered as they are.
   */
  app.patch("/api/admin/users/:userId/balance", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    await auditLog(req, "BALANCE_DIRECT_ADJUST_REFUSED", "user", req.params.userId, {
      attemptedAmount: req.body?.amount ?? null,
      note: "Direct balance mutation is retired; the four-eyes workflow must be used.",
    });
    res.status(410).json({
      code: "DIRECT_BALANCE_ADJUSTMENT_RETIRED",
      message:
        "Balance adjustments are no longer applied directly. Raise a request at " +
        "POST /api/admin/balance-adjustments; a second authorised administrator approves it, and the " +
        "balance moves on approval.",
      use: "POST /api/admin/balance-adjustments",
    });
  });

  /** The actor an adjustment decision is made by. One object, so no check can miss part of it. */
  const adjustmentActor = (req: any) => ({
    id: String(req.staff?.id ?? getUserId(req)),
    email: req.staff?.email ?? undefined,
    isAdmin: !!req.staffFlags?.isAdmin,
    isSuperAdmin: !!req.staffFlags?.isSuperAdmin,
    isFinanceAdmin: !!req.staffFlags?.isFinanceAdmin,
    isTestActor: !!req.staffFlags?.isTestActor,
    isSuspended: false, // staffConsoleAccess already refuses a suspended account upstream
  });

  /** Serializes approval execution across staff accounts so two approvals cannot move money twice. */
  const serializeBalanceAdjustmentApproval = async (req: any, res: any, next: any) => {
    const requestId = Number(req.params.id);
    if (!Number.isInteger(requestId) || requestId <= 0) {
      res.status(400).json({ message: "Invalid balance adjustment id." });
      return;
    }

    const lockClient = await pool.connect();
    const lockKey = `balance-adjustment:${requestId}`;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void lockClient
        .query("SELECT pg_advisory_unlock(hashtext($1))", [lockKey])
        .finally(() => lockClient.release());
    };

    try {
      await lockClient.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
      res.once("finish", release);
      res.once("close", release);
      next();
    } catch (error) {
      release();
      console.error("[BalanceAdjustment] could not acquire approval lock:", error);
      res.status(503).json({
        code: "APPROVAL_LOCK_UNAVAILABLE",
        message: "Could not safely apply this adjustment right now. Please try again.",
      });
    }
  };

  // Raise a request. Authorised = Finance Admin or Super Admin; NOT every admin.
  app.post("/api/admin/balance-adjustments", isAdminMiddleware, isFinanceAdminMiddleware, idempotent("admin.balance-adjustment.request", fingerprintOf({ body: ["userId", "amount", "reason", "evidence", "sourceTransactionId"] })), async (req: any, res) => {
    try {
      const actor = adjustmentActor(req);
      const permitted = canRequestAdjustment(actor);
      if (!permitted.ok) {
        res.status(403).json({ code: permitted.reason, message: adjustmentRefusalMessage(permitted.reason) });
        return;
      }

      const { userId, amount, reason, evidence, sourceTransactionId } = req.body ?? {};
      if (typeof userId !== "string" || !userId.trim()) {
        res.status(400).json({ message: "userId is required." });
        return;
      }
      /*
       * Reason AND evidence, both required, both with a floor on length. "adjustment" is not a reason
       * and "see email" is not evidence; a reviewer handed either of those is being asked to
       * rubber-stamp, and the control becomes theatre.
       */
      const statedReason = typeof reason === "string" ? reason.trim() : "";
      const statedEvidence = typeof evidence === "string" ? evidence.trim() : "";
      if (statedReason.length < 10) {
        res.status(400).json({ code: "REASON_REQUIRED", message: "State why this adjustment is owed (at least 10 characters)." });
        return;
      }
      if (statedEvidence.length < 6) {
        res.status(400).json({
          code: "EVIDENCE_REQUIRED",
          message: "Reference the evidence for this adjustment — a ticket, transaction id or statement line.",
        });
        return;
      }

      const adjCheck = parseCustomerAmount(amount, { allowNegative: true });
      if (!adjCheck.ok) {
        res.status(400).json({
          code: adjCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message:
            adjCheck.reason === "NOT_POSITIVE"
              ? "Invalid amount: must be a non-zero number"
              : adjCheck.message,
        });
        return;
      }
      const signed = Number(adjCheck.naira);

      const customer = await storage.getUserById(userId);
      if (!customer) {
        res.status(404).json({ message: "Customer not found" });
        return;
      }

      let wallet = await storage.getWallet(userId);
      if (!wallet) wallet = await storage.createWallet(userId);

      /*
       * A malformed source id is refused, never silently dropped.
       *
       * Coercing it to null would leave the request looking unlinked, and the duplicate-refund check at
       * approval keys off exactly this field — so a typo would quietly disable the control that stops a
       * customer being refunded twice for one failed transaction.
       */
      let sourceId: number | null = null;
      if (sourceTransactionId != null && sourceTransactionId !== "") {
        sourceId = Number(sourceTransactionId);
        if (!Number.isFinite(sourceId) || !Number.isInteger(sourceId) || sourceId <= 0) {
          res.status(400).json({
            code: "INVALID_SOURCE_TRANSACTION",
            message: "sourceTransactionId must be a transaction id.",
          });
          return;
        }
      }

      const request = await createAdjustmentRequest({
        userId,
        walletId: wallet.id,
        direction: signed > 0 ? "CREDIT" : "DEBIT",
        amount: Math.abs(signed),
        reason: statedReason,
        evidence: statedEvidence,
        sourceTransactionId: sourceId,
        requestedBy: actor.id,
        requestedByEmail: actor.email,
        requestIp: req.ip,
      });

      await auditLog(req, "BALANCE_ADJUSTMENT_REQUESTED", "user", userId, {
        requestId: request.id,
        direction: request.direction,
        amount: request.amount,
        reason: statedReason,
        evidence: statedEvidence,
      });

      res.status(202).json({
        code: "ADJUSTMENT_PENDING_APPROVAL",
        request,
        message:
          "Raised for approval. A different authorised administrator must approve it before the " +
          "balance moves.",
      });
    } catch (e: any) {
      internalError(res, e, "Failed to raise the balance adjustment");
    }
  });

  // The review queue.
  app.get("/api/admin/balance-adjustments", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      await expireStaleRequests();
      const rows = await listAdjustmentRequests({
        state: typeof req.query.state === "string" ? req.query.state : undefined,
        userId: typeof req.query.userId === "string" ? req.query.userId : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      res.json({ requests: rows });
    } catch (e: any) {
      internalError(res, e, "Failed to list balance adjustments");
    }
  });

  app.get("/api/admin/balance-adjustments/:id", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const request = await getAdjustmentRequest(Number(req.params.id));
      if (!request) { res.status(404).json({ message: "Not found" }); return; }
      res.json({ request });
    } catch (e: any) {
      internalError(res, e, "Failed to load the balance adjustment");
    }
  });

  /*
   * Approve — and, on approval, apply. There is deliberately no approved-but-unapplied state: a window
   * in which an approval exists and the money has not moved is a window in which nobody can say whether
   * the customer was paid.
   */
  app.post("/api/admin/balance-adjustments/:id/approve", isAdminMiddleware, isFinanceAdminMiddleware, idempotent("admin.balance-adjustment.approve", fingerprintOf({ params: ["id"] })), serializeBalanceAdjustmentApproval, async (req: any, res) => {
    try {
      const actor = adjustmentActor(req);
      const request = await getAdjustmentRequest(Number(req.params.id));
      if (!request) { res.status(404).json({ message: "Not found" }); return; }

      const customerIsTestAccount = await isTestAccount(request.userId);
      const verdict = decideApproval({
        request: {
          id: request.id,
          state: request.state as any,
          requestedBy: request.requestedBy,
          userId: request.userId,
          expiresAt: request.expiresAt,
        },
        actor,
        customerIsTestAccount,
        production: isProductionEnv,
      });

      if (!verdict.ok) {
        await auditLog(req, "BALANCE_ADJUSTMENT_APPROVAL_REFUSED", "user", request.userId, {
          requestId: request.id,
          reason: verdict.reason,
        });
        if (verdict.reason === "TEST_ACTOR_REAL_CUSTOMER" || verdict.reason === "TEST_ACTOR_IN_PRODUCTION") {
          // A test account reaching for real money is a security event, not a validation error.
          await logSecurityEvent("admin_test_actor_blocked", {
            severity: "high",
            endpoint: req.path,
            details:
              `Test staff account ${actor.id} attempted to approve balance adjustment #${request.id} ` +
              `(${verdict.reason}). Refused.`,
          });
        }
        res.status(verdict.reason === "NOT_PENDING" ? 409 : 403).json({
          code: verdict.reason,
          message: adjustmentRefusalMessage(verdict.reason),
        });
        return;
      }

      const simulated = isSimulatedExecution({ actor, customerIsTestAccount });
      const magnitude = Number(request.amount);

      // Re-checked at approval, not trusted from request time: the balance, the cap and the refund
      // history have all had time to change while the request sat in the queue.
      if (!simulated && request.direction === "CREDIT" && request.sourceTransactionId != null) {
        const already = await findExistingRefund(request.sourceTransactionId);
        if (already) {
          // Audited even though nothing moved: a refused refund is a decision someone may need to
          // explain, and the absence of a record looks identical to the check never running.
          await auditLog(req, "BALANCE_CREDIT_REFUSED_DUPLICATE_REFUND", "user", request.userId, {
            requestId: request.id,
            sourceTransactionId: request.sourceTransactionId,
            attemptedAmount: request.amount,
            reason: already.kind,
            detail: already.message,
          });
          res.status(409).json({
            code: "REFUND_ALREADY_ISSUED",
            reason: already.kind,
            message: `${already.message} If this is genuinely a separate matter, raise it against that transaction instead.`,
          });
          return;
        }
      }

      const wallet = simulated ? null : await storage.getWallet(request.userId);
      if (!simulated && !wallet) { res.status(404).json({ message: "Wallet not found" }); return; }
      if (!simulated) await bindMoneyInFlight(req, `balance-adjustment:${request.id}`);

      /*
       * Wallet balance, ledger transaction and request execution are one database transaction.
       * If any one write fails, all three roll back, so no later staff account or idempotency key can
       * see PENDING after money has already moved and apply the same adjustment again.
       */
      const execution = await db.transaction(async (tx) => {
        let executedTransactionId: number | null = null;
        if (!simulated && wallet) {
          if (request.direction === "CREDIT") {
            const balanceCap = await balanceCapForWallet(tx, wallet.id);
            const { transaction } = await storage.creditWallet(
              wallet.id,
              magnitude,
              request.reason,
              "credit",
              { capLimit: balanceCap, tx },
            );
            executedTransactionId = transaction.id;
          } else {
            const { transaction } = await storage.debitWallet(
              wallet.id,
              magnitude,
              request.reason,
              "debit",
              { tx },
            );
            executedTransactionId = transaction.id;
          }
        }

        const recorded = await recordExecution({
          id: request.id,
          decidedBy: actor.id,
          decidedByEmail: actor.email,
          executedTransactionId,
          simulated,
          overrides: verdict.override ? verdict.overrides : [],
          tx,
        });
        if (!recorded) throw new Error("ADJUSTMENT_NOT_PENDING");
        return { recorded, executedTransactionId };
      });
      const { recorded, executedTransactionId } = execution;

      void assessBalanceAdjustmentAfterCommit({
        userId: request.userId,
        direction: request.direction as "CREDIT" | "DEBIT",
        amount: magnitude,
        simulated,
      }).catch((error) => {
        console.error(
          `[BalanceAdjustment] post-commit risk assessment failed for request #${request.id}:`,
          error,
        );
      });

      await auditLog(
        req,
        verdict.override ? "BALANCE_ADJUSTMENT_SUPER_ADMIN_OVERRIDE" : "BALANCE_ADJUSTMENT_APPROVED",
        "user",
        request.userId,
        {
          requestId: request.id,
          direction: request.direction,
          amount: request.amount,
          requestedBy: request.requestedBy,
          approvedBy: actor.id,
          override: verdict.override,
          overrideKinds: verdict.override ? verdict.overrides : [],
          executedTransactionId,
          simulated,
        },
      );

      if (verdict.override) {
        // Final financial authority being exercised. It is legitimate and it is worth a look later.
        await logSecurityEvent("admin_balance_override", {
          severity: "high",
          userId: request.userId,
          endpoint: req.path,
          details:
            `Super Admin ${actor.id} approved balance adjustment #${request.id} ` +
            `(${request.direction} ₦${request.amount}) bypassing ${verdict.overrides.join(", ")}. ` +
            `Requested by ${request.requestedBy}. Reason: ${request.reason}`,
        });
      }

      res.json({ request: recorded, simulated, override: verdict.override, overrides: verdict.overrides });
    } catch (e: any) {
      if (e?.message === "ADJUSTMENT_NOT_PENDING") {
        res.status(409).json({ code: "NOT_PENDING", message: adjustmentRefusalMessage("NOT_PENDING") });
        return;
      }
      if (e?.message === "CAP_EXCEEDED") {
        res.status(400).json({
          code: "KYC_BALANCE_CAP_EXCEEDED",
          message: "Credit would exceed the customer's KYC tier balance limit.",
        });
        return;
      }
      const status = e?.message?.startsWith("Insufficient") ? 400 : 500;
      if (status === 500) { internalError(res, e, "Failed to approve the balance adjustment"); return; }
      res.status(status).json({ message: e.message });
    }
  });

  app.post("/api/admin/balance-adjustments/:id/reject", isAdminMiddleware, isFinanceAdminMiddleware, idempotent("admin.balance-adjustment.reject", fingerprintOf({ params: ["id"], body: ["reason"] })), serializeBalanceAdjustmentApproval, async (req: any, res) => {
    try {
      const actor = adjustmentActor(req);
      const request = await getAdjustmentRequest(Number(req.params.id));
      if (!request) { res.status(404).json({ message: "Not found" }); return; }

      const stated = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
      if (stated.length < 5) {
        res.status(400).json({ code: "REASON_REQUIRED", message: "Say why this is being rejected." });
        return;
      }

      const customerIsTestAccount = await isTestAccount(request.userId);
      const verdict = decideRejection({
        request: {
          id: request.id,
          state: request.state as any,
          requestedBy: request.requestedBy,
          userId: request.userId,
          expiresAt: request.expiresAt,
        },
        actor,
        customerIsTestAccount,
        production: isProductionEnv,
      });

      if (!verdict.ok) {
        res.status(verdict.reason === "NOT_PENDING" ? 409 : 403).json({
          code: verdict.reason,
          message: adjustmentRefusalMessage(verdict.reason),
        });
        return;
      }

      const recorded = await recordRejection({
        id: request.id,
        decidedBy: actor.id,
        decidedByEmail: actor.email,
        rejectionReason: stated,
        overrides: [],
      });
      if (!recorded) {
        res.status(409).json({ code: "NOT_PENDING", message: adjustmentRefusalMessage("NOT_PENDING") });
        return;
      }

      await auditLog(req, "BALANCE_ADJUSTMENT_REJECTED", "user", request.userId, {
        requestId: request.id,
        rejectedBy: actor.id,
        requestedBy: request.requestedBy,
        withdrawnByRequester: actor.id === request.requestedBy,
        reason: stated,
      });

      res.json({ request: recorded });
    } catch (e: any) {
      internalError(res, e, "Failed to reject the balance adjustment");
    }
  });


  app.patch("/api/admin/transactions/:txId/status", isAdminMiddleware, isFinanceAdminMiddleware, requirePermission("transactions.review"), requireMutableTx(), async (req, res) => {
    try {
      const { status } = req.body;
      if (!["pending", "completed", "failed"].includes(status)) {
        { res.status(400).json({ message: "Invalid status" }); return; }
      }
      const txId = Number(req.params.txId);
      const [tx] = await db
        .update(transactions)
        .set({ status })
        .where(and(eq(transactions.id, txId), eq(transactions.status, "pending")))
        .returning();
      if (!tx) {
        const [current] = await db
          .select({ status: transactions.status })
          .from(transactions)
          .where(eq(transactions.id, txId));
        if (!current) { res.status(404).json({ message: "Transaction not found" }); return; }
        await logSecurityEvent("terminal_state_violation", {
          userId: String((req as any).user?.id ?? (req as any).session?.userId ?? ""),
          ipAddress: getClientIp(req),
          endpoint: req.path,
          details: `Refused admin status change on transaction ${txId}: already terminal ('${current.status}')`,
        }).catch(() => {});
        res.status(409).json({
          message: `Transaction ${txId} is in terminal state '${current.status}' and cannot be modified.`,
          code: "TERMINAL_STATE",
          currentStatus: current.status,
        });
        return;
      }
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

  app.get("/api/admin/transactions/:txId/trace", isAdminMiddleware, isFinanceAdminMiddleware, requirePermission("transactions.review"), async (req: any, res) => {
    try {
      const txId = Number(req.params.txId);
      if (!Number.isInteger(txId) || txId <= 0) { res.status(400).json({ message: "Invalid transaction id" }); return; }

      logSecurityEvent("admin_customer_lookup", {
        userId: getUserId(req),
        ipAddress: getClientIp(req),
        endpoint: "/api/admin/transactions/:txId/trace",
        details: `Opened the forensic trace for transaction ${txId}`,
      }).catch(() => {});

      const trace = await traceTransaction(txId);
      if (!trace) { res.status(404).json({ message: "Transaction not found" }); return; }

      res.json({ ...trace, transfer: trace.transfer ? maskAdminTransfer(trace.transfer as any) : null });
    } catch (e: any) {
      internalError(res, e, "Failed to trace transaction");
    }
  });

  app.get("/api/admin/transactions/:txId/trace.csv", isAdminMiddleware, isFinanceAdminMiddleware, requirePermission("transactions.review"), async (req: any, res) => {
    try {
      const txId = Number(req.params.txId);

      logSecurityEvent("admin_customer_lookup", {
        userId: getUserId(req),
        ipAddress: getClientIp(req),
        endpoint: "/api/admin/transactions/:txId/trace.csv",
        details: `Exported the forensic audit log for transaction ${txId}`,
      }).catch(() => {});

      if (!Number.isInteger(txId) || txId <= 0) { res.status(400).json({ message: "Invalid transaction id" }); return; }
      const trace = await traceTransaction(txId);
      if (!trace) { res.status(404).json({ message: "Transaction not found" }); return; }

      const masked = { ...trace, transfer: trace.transfer ? maskAdminTransfer(trace.transfer as any) : null };
      const day = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="pulsepay-trace-${txId}-${day}.csv"`);
      res.send(traceToCsv(masked as any));
    } catch (e: any) {
      internalError(res, e, "Failed to export transaction trace");
    }
  });

  app.get("/api/admin/transfers/pending", isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db.select().from(bankTransfers).where(eq(bankTransfers.status, "pending")).orderBy(bankTransfers.createdAt);
      res.json(rows.map(maskAdminTransfer));
    } catch (e: any) {
      internalError(res, e, "Failed to load pending transfers");
    }
  });

  app.post("/api/admin/transfers/:id/requery", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const requestingAdminId = getUserId(req);
      const [t] = await db.select().from(bankTransfers).where(eq(bankTransfers.id, id));
      if (!t) { res.status(404).json({ message: "Transfer not found" }); return; }
      if (t.status !== "pending") {
        { res.json({ outcome: t.status, message: `Transfer is already ${t.status}.` }); return; }
      }

      if (transfers.transferProviderEnabled) {
        const providerRef = transferProviderReference(t);
        let providerStatus: string | null = "PENDING";
        let providerReachable = true;
        try {
          const srcVa = await storage.getVirtualAccount(t.userId);
          const result = await transfers.getDisbursementStatus(providerRef, {
            amount: Number(t.amount),
            accountNumber: srcVa?.accountNumber,
            transactionDate: t.createdAt ?? undefined,
          });
          providerStatus = (result?.status || "PENDING").toUpperCase();
        } catch (e: any) {
          console.warn(`[Transfer Requery] Could not confirm ${providerRef}: ${e?.message}`);
          providerReachable = false;
        }
        if (providerReachable && providerStatus === "SUCCESS") {
          await storage.updateBankTransferStatus(id, "completed", providerRef);
          await auditLog(req, "TRANSFER_REQUERY_COMPLETE", "transfer", String(id), {});
          { res.json({ outcome: "completed", message: "Provider confirmed success — marked completed." }); return; }
        }
        if (providerReachable && (providerStatus === "FAILED" || providerStatus === "REVERSED")) {
          const r = await storage.flagTransferForRefund(id, "Provider reported failure (confirmed by admin requery).", requestingAdminId);
          await auditLog(req, "TRANSFER_REQUERY_FLAG_REFUND", "transfer", String(id), {});
          { res.json({ outcome: "refund_requested", message: r ? "Provider reported failure — flagged for refund approval." : "Already resolved." }); return; }
        }
        if (providerReachable) {
          { res.json({ outcome: "pending", message: "Provider still reports this transfer as pending. Do not refund yet — funds may be in flight." }); return; }
        }
        if (req.body?.forceReverse === true) {
          const r = await storage.flagTransferForRefund(id, "Flagged by admin — provider had no record of the payout.", requestingAdminId);
          await auditLog(req, "TRANSFER_MANUAL_FLAG_REFUND", "transfer", String(id), {});
          { res.json({ outcome: "refund_requested", message: r ? "Flagged for refund approval." : "Already resolved." }); return; }
        }
        { res.json({ outcome: "pending", message: "Provider could not confirm this transfer's status. Verify the payout did NOT leave, then send { forceReverse: true } to flag it for refund approval." }); return; }
      }

      if (req.body?.forceReverse === true) {
        const r = await storage.flagTransferForRefund(id, "Flagged by admin (provider disabled).", requestingAdminId);
        await auditLog(req, "TRANSFER_MANUAL_FLAG_REFUND", "transfer", String(id), {});
        { res.json({ outcome: "refund_requested", message: r ? "Flagged for refund approval." : "Already resolved." }); return; }
      }
      { res.json({ outcome: "pending", message: "Provider is disabled. Send { forceReverse: true } to flag this transfer for refund approval." }); return; }
    } catch (e: any) {
      internalError(res, e, "Failed to requery transfer");
    }
  });

  app.post(
    "/api/admin/diag/idempotency-keys/:id/release",
    isAdminMiddleware,
    isFinanceAdminMiddleware,
    requirePermission("refunds.approve"),
    async (req: any, res) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ message: "A numeric key id is required" });
          return;
        }
        const released = await releaseParkedIdempotencyKey(id);
        if (!released) {
          res.status(409).json({
            message:
              "That key is not parked. Only a key in the indeterminate state can be released — " +
              "a live or already-settled key must be left alone.",
          });
          return;
        }
        await logSecurityEvent("admin_idempotency_key_released", {
          severity: "high",
          userId: getUserId(req),
          endpoint: "/api/admin/diag/idempotency-keys/:id/release",
          details:
            `Parked idempotency key #${id} was released by an administrator. The customer can now ` +
            "retry a payment whose provider outcome was never established, so a second debit is " +
            "possible — reconcile the original against the provider before assuming it failed.",
        }).catch(() => {});
        res.json({ released: true, id });
      } catch (e: any) {
        internalError(res, e, "Failed to release the idempotency key");
      }
    },
  );

  app.get("/api/admin/refunds/pending", isAdminMiddleware, requirePermission("refunds.read"), async (_req: any, res) => {
    try {
      res.json((await storage.getPendingRefunds()).map(maskAdminTransfer));
    } catch (e: any) {
      internalError(res, e, "Failed to load pending refunds");
    }
  });

  app.post("/api/admin/transfers/:id/approve-refund", isAdminMiddleware, isFinanceAdminMiddleware, requirePermission("refunds.approve"), idempotent("refund.approve", fingerprintOf({ params: ["id"] })), async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const adminId = getUserId(req);
      const r = await storage.approveTransferRefund(id, adminId);
      if (!r) { res.status(409).json({ message: "This refund is not awaiting approval (already actioned or not flagged)." }); return; }
      await auditLog(req, "TRANSFER_REFUND_APPROVED", "transfer", String(id), { refunded: r.refunded });
      res.json({ success: true, refunded: r.refunded, message: `Refund of ₦${r.refunded.toLocaleString("en-NG")} credited to the customer.` });
    } catch (e: any) {
      if (e?.message === "REFUND_SELF_APPROVAL") {
        res.status(403).json({
          code: "REFUND_SELF_APPROVAL",
          message:
            "You requested this refund, so you cannot approve it. A second authorised admin must " +
            "approve it.",
        });
        return;
      }
      internalError(res, e, "Failed to approve refund");
    }
  });

  app.get("/api/admin/cards/reconciliation", isAdminMiddleware, async (_req: any, res) => {
    try {
      const drift = await executeRows(sql`
        SELECT d.*, vc.masked_number
        FROM card_balance_drift d
        LEFT JOIN virtual_cards vc ON vc.card_id = d.card_id
        ORDER BY (d.status = 'OPEN') DESC, d.last_checked_at DESC LIMIT 200`);
      const funding = await executeRows(sql`
        SELECT * FROM card_funding_reconciliation
        ORDER BY (status IN ('PENDING','REFUND_REQUIRED','NEEDS_REVIEW','MANUAL_REVIEW')) DESC,
                 created_at DESC
        LIMIT 200`);
      const unmatched = await executeRows(sql`
        SELECT id, event_key, event_type, card_id, process_status, process_error,
               deferred_attempts, next_attempt_at, received_at,
               raw_payload->'data'->>'transaction_id' AS provider_transaction_id,
               raw_payload->'data'->>'reference'      AS provider_reference,
               raw_payload->'data'->>'amount'         AS amount,
               raw_payload->'data'->>'currency'       AS currency,
               raw_payload->'data'->>'category'       AS category
        FROM card_webhook_events
        WHERE process_status = 'deferred'
           OR process_error ILIKE '%abandoned%'
           OR process_error ILIKE '%not in virtual_cards%'
        ORDER BY received_at DESC LIMIT 200`);
      const reversals = await executeRows(sql`
        SELECT * FROM card_ledger_reversals
        ORDER BY (status IN ('PROPOSED','APPROVED')) DESC, proposed_at DESC LIMIT 200`);
      const alerts = await executeRows(sql`
        SELECT id, type, severity, user_id, endpoint, details, created_at, acknowledged_at
        FROM security_events
        WHERE type IN ('card_funding_refund_required','card_funding_reconciliation_sla_breached',
                       'card_balance_drift_detected','card_ledger_reversal_proposed',
                       'card_ledger_reversal_executed','card_webhook_deferred_expired')
        ORDER BY id DESC LIMIT 100`);

      res.json({ drift, funding, unmatchedProviderEvents: unmatched, reversals, alerts });
    } catch (e: any) {
      internalError(res, e, "Failed to load card reconciliation");
    }
  });

  app.post("/api/admin/cards/:cardId/propose-reversal", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const cardId = String(req.params.cardId);
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 10) {
        res.status(400).json({ message: "Give a reason of at least 10 characters — it is part of the audit trail." });
        return;
      }
      const incidentRef = String(req.body?.incidentRef ?? "").trim() || `manual:${cardId}`;
      const result = await cardLedgerReversal.proposeReversal({
        cardId,
        incidentRef,
        reason,
        proposedBy: getUserId(req),
      });
      if (!result) { res.status(404).json({ message: "No such card." }); return; }
      await auditLog(req, "CARD_REVERSAL_PROPOSED", "card", cardId, {
        reversalId: result.id, refundable: result.refundable, incidentRef,
      });
      res.json({
        success: true,
        reversalId: result.id,
        refundable: result.refundable,
        blocked: result.blocked,
        message: result.blocked
          ? `Proposal recorded but BLOCKED: ${result.blocked}. No money can be moved on it.`
          : `Proposal recorded for ${result.refundable}. It requires approval before any money moves.`,
      });
    } catch (e: any) {
      internalError(res, e, "Failed to propose a reversal");
    }
  });

  app.post("/api/admin/cards/reversals/:id/approve", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const adminId = getUserId(req);
      const approved = await executeRows(sql`
        UPDATE card_ledger_reversals
        SET status = 'APPROVED', approved_by = ${adminId}, approved_at = now(), updated_at = now()
        WHERE id = ${id} AND status = 'PROPOSED'
        RETURNING id`);
      if (approved.length === 0) {
        res.status(409).json({ message: "This reversal is not awaiting approval — it may already have been actioned, rejected or blocked." });
        return;
      }
      const outcome = await cardLedgerReversal.executeApprovedReversal({ reversalId: id, executedBy: adminId });
      await auditLog(req, "CARD_REVERSAL_APPROVED", "card_reversal", String(id), outcome as any);
      if (!outcome.ok) { res.status(409).json({ code: outcome.code, message: outcome.message }); return; }
      res.json({
        success: true,
        credited: outcome.credited,
        walletTransactionId: outcome.walletTransactionId,
        message: `Reversal executed — ${outcome.credited} credited to the customer's wallet.`,
      });
    } catch (e: any) {
      internalError(res, e, "Failed to approve the reversal");
    }
  });

  app.post("/api/admin/cards/reversals/:id/reject", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const rejected = await executeRows(sql`
        UPDATE card_ledger_reversals
        SET status = 'REJECTED', rejected_by = ${getUserId(req)}, rejected_at = now(), updated_at = now()
        WHERE id = ${id} AND status IN ('PROPOSED','BLOCKED')
        RETURNING id`);
      if (rejected.length === 0) {
        res.status(409).json({ message: "This reversal is not awaiting a decision." });
        return;
      }
      await auditLog(req, "CARD_REVERSAL_REJECTED", "card_reversal", String(id), {});
      res.json({ success: true, message: "Reversal rejected. No money was moved." });
    } catch (e: any) {
      internalError(res, e, "Failed to reject the reversal");
    }
  });

  app.post("/api/admin/transfers/:id/reject-refund", isAdminMiddleware, isFinanceAdminMiddleware, requirePermission("refunds.approve"), idempotent("refund.reject", fingerprintOf({ params: ["id"] })), async (req: any, res) => {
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

  app.post(
    "/api/admin/transfers/:id/resolve-refunded-elsewhere",
    isAdminMiddleware,
    isFinanceAdminMiddleware,
    requirePermission("refunds.approve"),
    idempotent("refund.resolve-external", fingerprintOf({ params: ["id"] })),
    async (req: any, res) => {
      try {
        const reason = requireReason(req, res);
        if (!reason) return;
        if (req.body?.acknowledgeAlreadyRefunded !== true) {
          res.status(400).json({
            code: "ACKNOWLEDGEMENT_REQUIRED",
            message:
              "Confirm the transfer FAILED and the customer was ALREADY refunded by another route. " +
              "Send acknowledgeAlreadyRefunded: true. This records a reconciliation only and moves no money.",
          });
          return;
        }
        const id = Number(req.params.id);
        const adminId = getUserId(req);
        const r = await storage.resolveTransferAsRefundedElsewhere(id, adminId, reason);
        if (r === null) { res.status(404).json({ message: "Transfer not found." }); return; }
        if (!r.resolved) {
          res.status(409).json({
            code: "NOT_PENDING",
            message:
              `This transfer is '${r.currentStatus}', not a stuck pending transfer. Only a pending ` +
              `transfer can be reconciled this way — anything else goes through the normal refund flow.`,
          });
          return;
        }
        logSecurityEvent("transfer_resolved_externally", {
          userId: r.userId,
          endpoint: "/api/admin/transfers/:id/resolve-refunded-elsewhere",
          severity: "high",
          details: `Admin ${adminId} marked transfer ${id} failed/refunded-elsewhere (record only, no money moved). Previous status: ${r.previousStatus}. Reason: ${reason}`,
        });
        await logComplianceAudit({
          actorId: adminId,
          actionType: "MANUAL_OVERRIDE",
          provider: "SYSTEM",
          payload: {
            action: "TRANSFER_RESOLVED_REFUNDED_ELSEWHERE",
            transferId: id,
            subjectUserId: r.userId,
            previousStatus: r.previousStatus,
            newStatus: "failed",
            newRefundStatus: "REFUNDED",
            moneyMoved: false,
            reason,
          },
          severity: "WARNING",
        });
        await auditLog(req, "TRANSFER_RESOLVED_REFUNDED_ELSEWHERE", "transfer", String(id), {
          previousStatus: r.previousStatus,
          newStatus: "failed",
          refundStatus: "REFUNDED",
          moneyMoved: false,
          reason,
        });
        res.json({ success: true, moneyMoved: false, message: "Transfer marked failed and refunded elsewhere. No money was moved." });
      } catch (e: any) {
        internalError(res, e, "Failed to resolve transfer");
      }
    },
  );

  app.patch("/api/auth/profile", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { firstName, middleName, lastName, phone } = req.body;

      const [currentUser] = await db.select().from(users).where(eq(users.id, userId));
      if (!currentUser) { res.status(404).json({ message: "User not found" }); return; }

      const callerIsAdmin = !!(currentUser.isAdmin);
      const nameEditAllowed = !!currentUser.allowNameEdit;

      const updateData: Record<string, any> = {};

      const nameFieldsSubmitted =
        typeof firstName === "string" || typeof middleName === "string" || typeof lastName === "string";

      if (nameFieldsSubmitted && !nameEditAllowed) {
        res.status(403).json(
          callerIsAdmin
            ? {
                code: "STAFF_NAME_LOCKED",
                message:
                  "A staff name can't be edited directly — the audit trail resolves to it. Ask a " +
                  "super admin to make the correction on the staff roll.",
              }
            : {
                code: "NAME_EDIT_NOT_ALLOWED",
                message:
                  "Your name can't be edited directly. Submit a correction request from your " +
                  "profile and our team will review it — if support already granted you a " +
                  "one-time edit, it may have been used already.",
              },
        );
        return;
      }

      let nameChangeEffectiveAt: Date | null = null;
      if (nameEditAllowed && nameFieldsSubmitted) {
        const heldName = {
          firstName: currentUser.firstName ?? "",
          middleName: currentUser.middleName ?? null,
          lastName: currentUser.lastName ?? "",
        };
        const desired = { ...heldName };

        for (const [field, raw] of [
          ["firstName", firstName],
          ["middleName", middleName],
          ["lastName", lastName],
        ] as const) {
          if (typeof raw !== "string") continue;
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
          updateData.allowNameEdit = false;
        }
      }

      if (nameFieldsSubmitted && !nameChangeEffectiveAt && Object.keys(updateData).length === 0) {
        res.status(400).json({
          code: "NAME_UNCHANGED",
          message: "That is already the name on your account, so nothing was changed.",
        });
        return;
      }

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

      let phoneHoldUntil: Date | null = null;
      if (updateData.phone) {
        phoneHoldUntil = await applyTransferHold(userId, TRANSFER_HOLD_REASON.PHONE_CHANGED, {
          ip: getClientIp(req),
          currentSid: (req as any).session?.id ?? undefined,
        });
      }

      const safeUser = toSafeUser(updated as any);
      res.json({
        ...safeUser,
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
          documentType: row.documentType
            ? (DOCUMENT_TYPE_LABELS as Record<string, string>)[row.documentType] ?? "Supporting document"
            : null,
        })),
        requestableFields: REQUESTABLE_FIELDS.map((field) => ({ field, label: FIELD_LABELS[field] })),
        supportingDocument: {
          required: true,
          maxBytes: 5 * 1024 * 1024,
          acceptedExtensions: [".png", ".jpg", ".jpeg", ".pdf"],
          types: DOCUMENT_TYPES.map((value) => ({ value, label: DOCUMENT_TYPE_LABELS[value] })),
        },
        authorisationLetter: {
          required: true,
          maxBytes: 5 * 1024 * 1024,
          acceptedExtensions: [".png", ".jpg", ".jpeg", ".pdf"],
          summary: AUTHORISATION_LETTER_SUMMARY,
          mustInclude: AUTHORISATION_LETTER_POINTS,
        },
      });
    } catch (e: any) { internalError(res, e, "Failed to load change requests"); }
  });

  app.post(
    "/api/profile/change-requests",
    isAuthenticated,
    checkSuspension,
    (req: any, res: any, next: any) => {
      const parse = kycUpload.fields([
        { name: "document", maxCount: 1 },
        { name: "authorisationLetter", maxCount: 1 },
      ]);
      parse(req, res, (err: any) => {
        if (err) {
          res.status(400).json({
            code: "DOCUMENT_REJECTED",
            message: err.message || "That file could not be accepted. Use a PNG, JPG or PDF under 5 MB.",
          });
          return;
        }
        next();
      });
    },
    async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      let requestedChanges: unknown = req.body?.changes;
      if (typeof requestedChanges === "string") {
        try {
          requestedChanges = JSON.parse(requestedChanges);
        } catch {
          res.status(400).json({ message: "The requested changes could not be read." });
          return;
        }
      }

      const validated = validateChangeRequest({
        requested: requestedChanges,
        reason: req.body?.reason,
        current: {
          firstName: user.firstName,
          middleName: user.middleName,
          lastName: user.lastName,
          dateOfBirth: readDateOfBirth(user),
          dateOfBirthSource: (user as any).dateOfBirthSource,
        },
      });
      if (!validated.ok) {
        res.status(400).json({ message: validated.message, field: validated.field });
        return;
      }

      const uploaded = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
      const proofFile = uploaded.document?.[0];
      const letterFile = uploaded.authorisationLetter?.[0];

      if (!proofFile) {
        res.status(400).json({
          code: SUPPORTING_DOCUMENT_REQUIRED_CODE,
          message:
            "Please attach proof of the correction — a photo of your NIN slip, voter's card, " +
            "passport or court affidavit. PNG, JPG or PDF, up to 5 MB.",
        });
        return;
      }

      if (!letterFile) {
        res.status(400).json({
          code: AUTHORISATION_LETTER_REQUIRED_CODE,
          message:
            "Please attach a signed letter of authorisation for change of name. " +
            AUTHORISATION_LETTER_SUMMARY,
          letterMustInclude: AUTHORISATION_LETTER_POINTS,
        });
        return;
      }

      const documentType = isDocumentType(req.body?.documentType) ? req.body.documentType : "OTHER";

      for (const [file, fallbackName] of [
        [proofFile, "correction-document"],
        [letterFile, "authorisation-letter"],
      ] as const) {
        const byteProblem = validateDocumentBytes(file.buffer, file.originalname ?? fallbackName);
        if (byteProblem) {
          res.status(400).json({ code: byteProblem.code, message: byteProblem.message });
          return;
        }
      }

      let documentKey: string;
      let authorisationLetterKey: string;
      try {
        documentKey = await StorageService.putKycDocument(
          userId,
          proofFile.buffer,
          proofFile.originalname ?? "correction-document",
          proofFile.mimetype,
        );
        authorisationLetterKey = await StorageService.putKycDocument(
          userId,
          letterFile.buffer,
          letterFile.originalname ?? "authorisation-letter",
          letterFile.mimetype,
        );
      } catch (storageErr: any) {
        console.error(
          "[ProfileChangeRequest] document storage failed:",
          storageErr?.code,
          storageErr?.message,
        );
        res.status(503).json({
          message:
            "We could not store your documents just now. Please try again in a moment — " +
            "nothing has been submitted.",
        });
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
            documentKey,
            documentType,
            authorisationLetterKey,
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

  app.post("/api/auth/profile/avatar", isAuthenticated, checkSuspension, (req: any, res: any, next: any) => {
    kycUpload.single("avatar")(req, res, async (err: any) => {
      if (err) return res.status(400).json({ message: err.message || "Upload error" });
      try {
        const userId = getUserId(req);
        if (!req.file) return res.status(400).json({ message: "No file provided" });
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

  app.patch("/api/auth/profile/avatar-url", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { avatarUrl } = req.body;
      if (!avatarUrl || typeof avatarUrl !== "string") {
        { res.status(400).json({ message: "avatarUrl is required" }); return; }
      }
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

  app.patch("/api/admin/users/:id/unlock-name-edit", isAdminMiddleware, async (req: any, res) => {
    try {
      const targetId = req.params.id;
      const { allow } = req.body;

      if (targetId === getUserId(req)) {
        res.status(403).json({
          code: "NO_SELF_NAME_UNLOCK",
          message:
            "You cannot unlock your own name. Ask a super admin — a staff name is what the audit " +
            "trail resolves to, so it is not yours to change.",
        });
        return;
      }

      const [target] = await db
        .select({ id: users.id, isAdmin: users.isAdmin })
        .from(users)
        .where(eq(users.id, targetId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }

      const actorId = getUserId(req);
      const actor = await storage.getUserById(actorId);
      if (target.isAdmin && !(actor?.isSuperAdmin || isBootstrapSuperAdmin(actorId))) {
        res.status(403).json({
          code: "SUPER_ADMIN_REQUIRED",
          message: "Only a super admin can unlock a staff member's name.",
        });
        return;
      }

      const [updated] = await db.update(users)
        .set({ allowNameEdit: !!allow, updatedAt: new Date() })
        .where(eq(users.id, targetId))
        .returning({ id: users.id, allowNameEdit: users.allowNameEdit });
      if (!updated) { res.status(404).json({ message: "User not found" }); return; }
      await auditLog(req, allow ? "NAME_EDIT_UNLOCK" : "NAME_EDIT_RELOCK", "user", targetId, {
        staffAccount: !!target.isAdmin,
      });
      res.json(updated);
    } catch (err: any) {
      internalError(res, err, "Failed to update permission");
    }
  });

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


  function sandboxOtpHintSuffix(): string {
    return testModeAllowed ? " Sandbox test code: 123456." : "";
  }

  function sandboxOtpForClient(): string | undefined {
    return testModeAllowed ? "123456" : undefined;
  }

  function mapKycErrorToUserMessage(e: any): { status: number; message: string } {
    const msg = String(e?.message ?? "").toLowerCase();
    const code = String(e?.code ?? "").toLowerCase();
    const providerCode = String(e?.raw?.responseCode ?? e?.raw?.data?.responseCode ?? "");

    if (providerCode === "02" || msg.includes("fee debit failed")) {
      return {
        status: 503,
        message: "Verification is briefly unavailable. Please try again in a moment.",
      };
    }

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

    if (msg.includes("duplicate")) {
      return {
        status: 409,
        message:
          "A verification for this BVN is already in progress. Please enter the OTP " +
          "sent to the phone number linked to your BVN, or wait a few minutes and try again.",
      };
    }

    if (msg.includes("invalid bvn") || msg.includes("bvn format") || msg.includes("not successful")) {
      return {
        status: 400,
        message:
          "That BVN could not be validated. Please check you entered your correct " +
          "11-digit Bank Verification Number and try again.",
      };
    }

    return {
      status: 400,
      message: e?.message || "Verification failed. Please try again.",
    };
  }

  const IDENTITY_OTP_TTL_MS = 15 * 60 * 1000;
  const IDENTITY_RECOVERY_RETRY_MS = 15 * 1000;

  function newIdentityRef(): string {
    return `PB${randomBytes(5).toString("hex")}`;
  }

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

  async function recordProvisioningFailure(userId: string, err: any): Promise<void> {
    const customerReadable =
      err?.code === "GENDER_REQUIRED" ||
      err?.code === "PROVISIONING_DATA_INCOMPLETE" ||
      err instanceof VirtualAccountConflictError;
    const detail = customerReadable
      ? String(err.message)
      : "We could not finish opening your account just now. " +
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

  async function provisionPsbWallet(opts: {
    userId: string;
    user: any;
    bvn: string;
    dateOfBirth: string;
    phone: string;
    gender?: string | null;
  }): Promise<{ accountNumber: string; bankName: string; bankCode: string } | null> {
    const lockClient = await pool.connect();
    const lockKey = `psb-wallet:${opts.userId}`;
    let walletLockAcquired = false;
    try {
      await lockClient.query("SELECT pg_advisory_lock(hashtext($1))", [lockKey]);
      walletLockAcquired = true;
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

    const provisionRef = `PP${opts.userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()}`;
    const surname = opts.user?.lastName || "";
    const first = opts.user?.firstName || "";
    const middle = opts.user?.middleName || "";
    /*
     * One definition of the provider's account-name format, shared with the name-change path so an
     * approved rename rebuilds it exactly as opening built it. See walletAccountName.ts.
     */
    const acctName = walletAccountName(
      { firstName: first, middleName: middle, lastName: surname },
      opts.user?.email?.split("@")[0],
    );

    const genderLabel = normalizeGenderLabel(opts.gender)
      ?? normalizeGenderLabel(opts.user?.gender);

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
      const err: any = new Error(describeProvisioningGaps(readiness));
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

    let createdAccount: Awaited<ReturnType<typeof storage.createVirtualAccount>>;
    try {
      createdAccount = await storage.createVirtualAccount({
      userId: opts.userId,
      accountReference: provisionRef,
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
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      });
    } catch (err: any) {
      if (!(err instanceof VirtualAccountConflictError)) throw err;

      if (err.kind === "account_number_taken" || err.kind === "unknown_constraint") {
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
        recordProviderFailure("9psb", "POST /api/v1/open_wallet", {
          message: "provider issued an account number that is already active on another account",
          detail: `user=${opts.userId}`,
        });
        await recordProvisioningFailure(opts.userId, err);
        throw err;
      }

      console.warn(
        `[ProvisionPsbWallet] Concurrent provisioning for ${opts.userId} (${err.kind}), and the ` +
        "winning row is not servable. Reporting as not provisioned.",
      );
      return null;
    }

    await db.update(users)
      .set({
        walletAccountReference: provisionRef,
        walletProvisioningError: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, opts.userId));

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
        if (otpSessionExpired) {
          { res.status(410).json({
            message: "This verification session has expired. Please start BVN verification again."
              + sandboxOtpHintSuffix(),
            code: "OTP_SESSION_EXPIRED",
          }); return; }
        }
        { res.status(400).json({
          message: "That code isn't right. Check the code and try again."
            + sandboxOtpHintSuffix(),
          code: "OTP_INVALID",
          canRetry: true,
        }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      const verifiedGender = normalizeGenderLabel(result.identity?.gender)
        ?? normalizeGenderLabel(pendingIdentity.gender);

      await db.transaction(async (tx) => {
        await tx.update(users).set({
          bvnVerified: true,
          bvnEncrypted: encryptPii(pendingIdentity.bvn),
          kycTier: Math.max(user.kycTier ?? 0, 1),
          identityStatus: "VERIFIED",
          ...dateOfBirthWritePatch(pendingIdentity.dateOfBirth),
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

      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 1,
        reason: "tier1_identity_verified_otp",
      }).catch(() => {});
      cardKycSync.retryCardKycNow(userId, "tier1_identity_verified_otp").catch(() => {});

      if (user.email) {
        enqueueEmail({
          dedupeKey: `bvn-verified:${userId}`,
          to: user.email,
          userId,
          category: "kyc_bvn_verified",
          subject: "BVN Verified — Tier 1 Unlocked",
          html: bvnVerifiedEmailHtml(user.firstName || "there"),
        });
      }

      let account: { accountNumber: string; bankName: string; bankCode: string } | null = null;
      let provisioningError: string | null = null;
      try {
        account = await provisionPsbWallet({
          userId, user, bvn: pendingIdentity.bvn,
          dateOfBirth: pendingIdentity.dateOfBirth, phone: pendingIdentity.phone,
          gender: verifiedGender,
        });
      } catch (provErr: any) {
        await recordProvisioningFailure(userId, provErr);
        provisioningError = provErr?.code === "GENDER_REQUIRED"
          ? String(provErr.message)
          : null;
      }

      checkAndProcessMilestone(userId).catch(() => {});
      recheckReferralsForReferrer(userId).catch(() => {});

      { res.json({
        success: true,
        kycTier: Math.max(user.kycTier ?? 0, 1),
        message: account
          ? "Identity verified and your account number is ready."
          : provisioningError
            ?? "Identity verified, but no account number was created. Open Home and tap the account-number message to try again.",
        account,
        ...(provisioningError ? { accountProvisioningError: provisioningError } : {}),
      }); return; }
    } catch (e: any) {
      console.error("[KYC OTP] error:", e?.message);
      { internalError(res, e, "OTP verification failed"); return; }
    }
  });

  app.get("/api/kyc/status", isAuthenticated, async (req: any, res) => {
    const userId = getUserId(req);
    const [user] = await db.select({
      kycTier: users.kycTier,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      identityStatus: users.identityStatus,
      kycRejectionReason: users.kycRejectionReason,
      kycStatus: users.kycStatus,
      kycDocPath: users.kycDocPath,
    }).from(users).where(eq(users.id, userId));

    if (!user) { res.json({ kycTier: 0, bvnVerified: false, ninVerified: false }); return; }

    const correctedTier = derivedKycTier(user as any);
    if (correctedTier !== user.kycTier) {
      await db.update(users).set({ kycTier: correctedTier, updatedAt: new Date() }).where(eq(users.id, userId));
      console.log(`[KYC] Auto-corrected tier mismatch for user ${userId}: ${user.kycTier} → ${correctedTier}`);
      user.kycTier = correctedTier;
    }

    res.json(user);
  });

  app.post("/api/kyc/tier1", isAuthenticated, checkSuspension, otpLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.bvnVerified && user.bvnEncrypted) {
        res.status(400).json({
          message: "Your BVN is already verified.",
          code: "BVN_ALREADY_VERIFIED",
        });
        return;
      }

      let { bvn, dateOfBirth, phone } = req.body ?? {};
      let requestedGender = req.body?.gender as string | undefined;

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

      /*
       * Entered once, used everywhere. Registration already collected the date of birth and gender
       * ("About you"), so the BVN screen no longer asks again; it sends them only when the customer
       * has none on file. The BVN-linked phone is still asked for: 9PSB sends the code to the
       * number on the BVN record, which is not necessarily the one they signed up with.
       */
      if (!dateOfBirth) dateOfBirth = readDateOfBirth(user) ?? undefined;
      if (!requestedGender && user.gender) requestedGender = user.gender;

      if (!bvn || bvn.length !== 11) { res.status(400).json({ message: "BVN must be 11 digits" }); return; }
      if (!dateOfBirth) { res.status(400).json({ code: "DATE_OF_BIRTH_REQUIRED", message: "Date of birth is required (YYYY-MM-DD)" }); return; }
      if (!phone) { res.status(400).json({ message: "Phone number is required" }); return; }

      let resolvedGender = normalizeGenderLabel(requestedGender);
      let completedIdentityRef: string | null = null;
      let completedAttemptVersion: number | null = null;

      let simulatedGrant = false;
      if (psbWaas.psbWaasEnabled) {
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

          resolvedGender = normalizeGenderLabel((result.meta as any)?.gender) ?? resolvedGender;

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
          const isProviderDuplicate =
            String(e?.code ?? "") === "DUPLICATE_TRANSACTION" ||
            String(e?.message ?? "").toLowerCase().includes("duplicate");
          if (isProviderDuplicate) {
            /*
             * 9PSB has already accepted this reference (and therefore owns the
             * OTP lifecycle). Retrying initiate only receives the same duplicate
             * error forever, leaving the mobile button on a spinner. Continue at
             * the OTP proof step using the reference we sent instead.
             */
            const session = await markIdentityPending(
              userId,
              idRef,
              attemptVersion,
              idRef,
            );
            res.status(202).json({
              ...identitySessionResponse(session),
              message:
                "A verification code is already in progress for this BVN. Enter the code sent to the phone registered on your BVN."
                + sandboxOtpHintSuffix(),
              sandboxOtp: sandboxOtpForClient(),
            });
            return;
          }
          if (mapped.status >= 500) {
            const session = await markIdentityRecovering(
              userId,
              idRef,
              attemptVersion,
              "PROVIDER_UNAVAILABLE",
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

      await db.transaction(async (tx) => {
        await tx.update(users).set({
          bvnVerified: true,
          bvnEncrypted: encryptPii(bvn),
          kycTier: 1,
          identityStatus: simulatedGrant ? "SIMULATED" : "VERIFIED",
          ...dateOfBirthWritePatch(dateOfBirth),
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

      setImmediate(async () => {
        try {
          if (psbWaas.psbWaasEnabled) {
            const provisioned = await provisionPsbWallet({
              userId, user, bvn, dateOfBirth, phone, gender: resolvedGender,
            });
            if (provisioned) {
              console.log(`[KYC Tier1] 9PSB wallet created: ${provisioned.accountNumber} for user ${userId}`);
            }
          }
        } catch (err: any) {
          await recordProvisioningFailure(userId, err);
        }

      });

      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 1,
        reason: "tier1_identity_verified",
      }).catch(() => {});
      cardKycSync.retryCardKycNow(userId, "tier1_identity_verified").catch(() => {});

      res.json({ success: true, message: "Identity verified. Tier 1 unlocked.", kycTier: 1 });
    } catch (e: any) {
      console.error("[KYC Tier1] Error:", e);
      res.status(500).json({ message: "Verification failed. Please try again or contact support." });
    }
  });

  app.post("/api/kyc/address", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }
      if (user.kycTier < 2) { res.status(400).json({ message: "Complete Tier 2 (NIN verification) first" }); return; }
      if (user.kycTier >= 3) { res.status(400).json({ message: "Already at Tier 3 (Premium)" }); return; }

      const tier3Va = await storage.getVirtualAccount(userId);
      if (tier3Va) {
        const order = mayGrantTier3(
          compareTiers({
            ourTier: user.kycTier,
            providerRaw: tier3Va.providerTier,
            checkedAt: tier3Va.providerTierCheckedAt,
          }),
        );
        if (!order.ok && order.code === "PROVIDER_BELOW_TIER_2") {
          res.status(409).json({
            code: "TIER_ORDER_NOT_MET",
            message:
              "Your Tier 2 upgrade is still being completed by our banking partner. " +
              "Tier 3 becomes available once that finishes — we will let you know.",
          });
          return;
        }
      }

      const { address, city, state, documentType, documentUrl } = req.body;
      if (!address || !city || !state) { res.status(400).json({ message: "Address, city and state are required" }); return; }


      await db.update(users).set({
        address: `${address}, ${city}, ${state}`,
        kycStatus: "AWAITING_DOCUMENT",
        updatedAt: new Date(),
      }).where(eq(users.id, userId));

      console.log(`[KYC Address] Address saved for user ${userId} — awaiting document upload + admin review`);
      res.json({ success: true, message: "Address saved. Please upload your proof-of-address document to complete submission.", pendingUpload: true });
    } catch (e: any) {
      console.error("[KYC Address] Error:", e);
      res.status(500).json({ message: "Address verification failed. Please try again or contact support." });
    }
  });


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
      const isNin = idTypeCode === "1";

      const submittedNin = String(req.body?.nin ?? req.body?.documents?.nin ?? "").trim();
      const ninForUpgrade = isNin ? idNumber : submittedNin;
      if (!/^\d{11}$/.test(ninForUpgrade)) {
        res.status(400).json({
          code: "NIN_REQUIRED",
          message: NIN_ALWAYS_REQUIRED_MESSAGE,
          acceptedIdTypes: listKycIdTypes(),
        });
        return;
      }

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
        nin: ninForUpgrade,
        accountName: upgradeVa.accountName ?? `${user.firstName ?? ""} ${(user as any).lastName ?? ""}`.trim(),
        phoneNumber: ninPhone,
        tier: "2",
        email: user.email ?? "",
        documents: { ...(req.body?.documents ?? {}), idType: idTypeCode, idNumber },
      });

      const addressPatch = buildTier2AddressPatch({
        documents: req.body?.documents,
        postalCode: req.body?.postalCode ?? req.body?.postal_code,
        existingAddress: (user as any)?.address,
      });

      await db.update(users).set({
        ...(isNin ? { ninEncrypted: encryptPii(idNumber) } : {}),
        kycIdType: idTypeCode,
        kycIdNumberEncrypted: encryptPii(idNumber),
        ...addressPatch,
        updatedAt: new Date(),
      }).where(eq(users.id, userId));

      if (upgradeResult.status === "FAILED") {
        { res.status(400).json({
          message: upgradeResult.message || "Tier 2 upgrade was declined.",
          missing: (upgradeResult.meta as any)?.missing,
        }); return; }
      }

      await recordUpgradeRequest({ accountNumber: upgradeVa.accountNumber, tier: "2" }).catch(
        (e) => console.error(`[KYC Tier2] could not record the upgrade request:`, e?.message),
      );

      if (upgradeResult.status !== "SUCCESS") {
        await db.update(users).set({
          identityStatus: "PENDING",
          identityPendingSince: new Date(),
          updatedAt: new Date(),
        }).where(eq(users.id, userId));

        { res.status(202).json({
          message:
            upgradeResult.message ||
            "Your Tier 2 upgrade is under review. We'll notify you as soon as it's approved.",
          status: "PENDING_REVIEW",
          kycTier: user.kycTier,
        }); return; }
      }

      const result = { message: upgradeResult.message || "NIN verified" };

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
      if (user.email) {
        sendEmail({ to: user.email, subject: "NIN Verified — Tier 2 Unlocked", html: ninVerifiedEmailHtml(user.firstName || "there") }).catch(() => {});
      }

      cardKycSync.enqueueCardKycSync({ userId, tier: 1, reason: "tier2_backfill" }).catch(() => {});
      cardKycSync.enqueueCardKycSync({
        userId,
        tier: 2,
        reason: "tier2_document_verified",
      }).catch(() => {});

      cardKycSync.retryCardKycNow(userId, "tier2_just_verified").catch(() => {});

      res.json({ success: true, message: result.message, kycTier: 2 });
    } catch (e: any) {
      console.error("[KYC NIN] Error:", e);
      const providerRefused =
        typeof e?.message === "string" && /upgradeWalletTier|9psb|wallet_upgrade/i.test(e.message);
      if (providerRefused) {
        res.status(502).json({
          code: "TIER2_PROVIDER_REJECTED",
          message:
            "We could not complete your Tier 2 upgrade with the details provided. " +
            "Please check your document details and try again, or contact support.",
        });
        return;
      }
      res.status(500).json({ message: "NIN verification failed. Please try again." });
    }
  });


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
      if (user.kycTier >= 3) { res.status(400).json({ message: "Already at Tier 3 (Premium)" }); return; }
      if (user.kycStatus === "PENDING_REVIEW") {
        { res.status(400).json({ message: "Address document already submitted — awaiting admin review" }); return; }
      }
      if (!req.file) { res.status(400).json({ message: "No document file uploaded" }); return; }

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

      const tier3Account = await storage.getVirtualAccount(userId);
      if (tier3Account?.accountNumber) {
        const order = mayGrantTier3(
          compareTiers({
            ourTier: user.kycTier,
            providerRaw: tier3Account.providerTier,
            checkedAt: tier3Account.providerTierCheckedAt,
          }),
        );
        if (!order.ok && order.code === "PROVIDER_BELOW_TIER_2") {
          res.status(409).json({
            code: "TIER_ORDER_NOT_MET",
            message:
              "Your Tier 2 upgrade is still being completed by our banking partner. Tier 3 becomes " +
              "available once that finishes — your document is saved and we'll continue automatically.",
          });
          return;
        }

        const tier3Bvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : "";
        const tier3Nin = (user as any).ninEncrypted ? decryptPii((user as any).ninEncrypted) : "";
        try {
          const t3 = await PaymentService.upgradeWalletToTier3({
            accountNumber: tier3Account.accountNumber,
            bvn: tier3Bvn,
            nin: tier3Nin,
            proofOfAddressVerification: req.file.buffer.toString("base64"),
          });
          await recordUpgradeRequest({ accountNumber: tier3Account.accountNumber, tier: "3" }).catch(
            (e) => console.error(`[KYC Tier3] could not record the upgrade request:`, e?.message),
          );
          if (t3.status === "FAILED") {
            console.warn(`[KYC Tier3] 9PSB refused the tier-3 submission for ${userId}: ${t3.message}`);
          } else {
            console.log(`[KYC Tier3] 9PSB tier-3 request ${t3.status} for ${userId}`);
          }
        } catch (e: any) {
          console.error(`[KYC Tier3] 9PSB tier-3 submission errored for ${userId}: ${e?.message}`);
          await recordUpgradeRequest({ accountNumber: tier3Account.accountNumber, tier: "3" }).catch(
            () => {},
          );
        }
      }

      const [submitter] = await db
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(eq(users.id, userId));
      if (submitter?.email) {
        enqueueEmail({
          dedupeKey: `kyc-doc-received:${storedKey}`,
          to: submitter.email,
          userId,
          category: "kyc_submitted",
          subject: "We're reviewing your verification details",
          html: kycDocReceivedEmailHtml(submitter.firstName || "there"),
        });
      }

      res.json({ success: true, message: "Address document submitted. An admin will review it within 24 hours." });
    } catch (e: any) {
      console.error("[KYC Upload] Error:", e);
      internalError(res, e, "Upload failed");
    }
  });

  app.get("/api/profile-change-requests/docs/:token", async (req: any, res) => {
    try {
      const claim = verifyDocToken(req.params.token);
      if (!claim) { res.status(401).json({ message: "Invalid or expired document token" }); return; }

      const ownedRows = await db
        .select({
          documentKey: profileChangeRequests.documentKey,
          authorisationLetterKey: profileChangeRequests.authorisationLetterKey,
        })
        .from(profileChangeRequests)
        .where(
          and(
            eq(profileChangeRequests.userId, claim.userId),
            or(
              eq(profileChangeRequests.documentKey, claim.docPath),
              eq(profileChangeRequests.authorisationLetterKey, claim.docPath),
            ),
          ),
        )
        .limit(1);
      const matched = ownedRows[0];
      const owned = matched
        ? {
            documentKey:
              matched.documentKey === claim.docPath
                ? matched.documentKey
                : matched.authorisationLetterKey === claim.docPath
                  ? matched.authorisationLetterKey
                  : null,
          }
        : undefined;
      if (!owned?.documentKey) {
        logSecurityEvent("idor_attempt", {
          userId: claim.userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/profile-change-requests/docs/:token",
          details:
            "Change-request document token did not match the proof or the authorisation letter " +
            "stored against this customer's requests",
        }).catch(() => {});
        res.status(403).json({ message: "This document token is not valid for that document" });
        return;
      }

      let doc: Awaited<ReturnType<typeof StorageService.getDocument>>;
      try {
        doc = await StorageService.getDocument(owned.documentKey);
      } catch (storageErr: any) {
        console.error(
          "[ProfileChangeRequest Docs] Storage read failed:",
          storageErr?.code,
          storageErr?.message,
        );
        res.status(503).json({
          message: "Document storage is unavailable — this is not a missing document. Try again shortly.",
        });
        return;
      }
      if (!doc) { res.status(404).json({ message: "Document not found" }); return; }

      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", doc.contentType);
      res.setHeader("Content-Length", String(doc.body.length));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${path.basename(owned.documentKey).replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      );
      res.send(doc.body);
    } catch (e: any) {
      res.status(500).json({ message: "Failed to serve document" });
    }
  });

  app.get("/api/kyc/docs/:token", async (req: any, res) => {
    try {
      const claim = verifyDocToken(req.params.token);
      if (!claim) { res.status(401).json({ message: "Invalid or expired document token" }); return; }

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

      let doc: Awaited<ReturnType<typeof StorageService.getDocument>>;
      try {
        doc = await StorageService.getDocument(owner!.kycDocPath!);
      } catch (storageErr: any) {
        console.error("[KYC Docs] Storage read failed:", storageErr?.code, storageErr?.message);
        res.status(503).json({
          message: "Document storage is unavailable — this is not a missing document. Try again shortly.",
        });
        return;
      }
      if (!doc) { res.status(404).json({ message: "Document not found" }); return; }

      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", doc.contentType);
      res.setHeader("Content-Length", String(doc.body.length));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `inline; filename="${requestedDoc.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
      res.send(doc.body);
    } catch (e: any) {
      res.status(500).json({ message: "Failed to serve document" });
    }
  });


  app.get("/api/admin/kyc/pending", isAdminMiddleware, async (_req, res) => {
    try {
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
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
        accountNumber: virtualAccounts.accountNumber,
        providerTierRaw: virtualAccounts.providerTier,
        providerTierCheckedAt: virtualAccounts.providerTierCheckedAt,
        providerUpgradeRequestedTier: virtualAccounts.providerUpgradeRequestedTier,
        providerUpgradeRequestedAt: virtualAccounts.providerUpgradeRequestedAt,
      }).from(users)
        .leftJoin(
          virtualAccounts,
          and(
            eq(virtualAccounts.userId, users.id),
            eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
          ),
        )
        .where(
          or(
            inArray(users.kycStatus, ["PENDING_REVIEW", "AWAITING_DOCUMENT"]),
            eq(users.identityStatus, "PENDING"),
          ),
        );

      const withWait = rows.map((r) => {
        const tier = compareTiers({
          ourTier: r.kycTier,
          providerRaw: r.providerTierRaw,
          checkedAt: r.providerTierCheckedAt,
        });
        return {
          ...r,
          waitingDays: r.updatedAt
            ? Math.floor((Date.now() - new Date(r.updatedAt).getTime()) / (24 * 60 * 60 * 1000))
            : null,
          providerTier: {
            state: tier.state,
            tier: tier.providerTier,
            raw: tier.providerRaw,
            checkedAt: tier.checkedAt,
            detail: describeTierComparison(tier),
            tier3Allowed: mayGrantTier3(tier).ok,
            tier3Blocker: describeTierOrder(mayGrantTier3(tier)),
            requestedTier: r.providerUpgradeRequestedTier,
            requestedAt: r.providerUpgradeRequestedAt,
          },
        };
      });

      const pendingReview = withWait.filter((r) => r.kycStatus === "PENDING_REVIEW");
      const awaitingDocument = withWait.filter((r) => r.kycStatus === "AWAITING_DOCUMENT");
      const identityPending = withWait.filter(
        (r) =>
          r.identityStatus === "PENDING" &&
          r.kycStatus !== "PENDING_REVIEW" &&
          r.kycStatus !== "AWAITING_DOCUMENT",
      );
      const bySlowest = (a: any, b: any) => (b.waitingDays ?? 0) - (a.waitingDays ?? 0);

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

  app.get("/api/admin/kyc/docs/generate/:userId", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/kyc/review", isAdminMiddleware, isComplianceAdminMiddleware, requirePermission("kyc.review"), async (req: any, res) => {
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
        let providerComparison: Awaited<ReturnType<typeof refreshProviderTier>> | null = null;
        const approvalVa = await storage.getVirtualAccount(userId);
        if (approvalVa?.accountNumber && isCurrentProviderAccount(approvalVa)) {
          providerComparison = await refreshProviderTier(
            { accountNumber: approvalVa.accountNumber, ourTier: 3, db },
            async (accountNumber) => {
              const live = await PaymentService.getVirtualAccount(accountNumber);
              const raw = (live.meta as any)?.tier;
              return raw === undefined || raw === null ? null : String(raw);
            },
          );
        }

        const order = mayGrantTier3(
          providerComparison ??
            compareTiers({ ourTier: user.kycTier, providerRaw: null, checkedAt: null }),
        );
        const orderOverridden = req.body?.overrideTierOrder === true;

        if (!order.ok && !orderOverridden) {
          await auditLog(req, "KYC_TIER3_BLOCKED_BY_ORDER", "user", userId, {
            reviewedBy: adminId,
            providerTier: order.providerTier,
            providerTierState: providerComparison?.state ?? "unchecked",
            code: order.code,
          });
          res.status(409).json({
            code: "TIER_ORDER_NOT_MET",
            providerCode: order.code,
            message: describeTierOrder(order),
            providerTier: order.providerTier,
            requiredProviderTier: MIN_PROVIDER_TIER_FOR_TIER3,
            canOverride: true,
          });
          return;
        }

        if (!order.ok && orderOverridden) {
          if (!reason) {
            res.status(400).json({
              code: "OVERRIDE_NEEDS_REASON",
              message:
                "Overriding the tier order requires a reason explaining why tier 3 is correct while the bank has not confirmed tier 2.",
            });
            return;
          }
          await auditLog(req, "KYC_TIER3_ORDER_OVERRIDE", "user", userId, {
            reviewedBy: adminId,
            providerTier: order.providerTier,
            providerTierState: providerComparison?.state ?? "unchecked",
            code: order.code,
            reason,
          });
        }

        const tier3Requested = (approvalVa as any)?.providerUpgradeRequestedTier === "3";
        if (!tier3Requested && !orderOverridden) {
          await auditLog(req, "KYC_TIER3_BLOCKED_NO_PROVIDER_REQUEST", "user", userId, {
            reviewedBy: adminId,
            providerTierState: providerComparison?.state ?? "unchecked",
          });
          res.status(409).json({
            code: "TIER3_NOT_SUBMITTED_TO_PROVIDER",
            message:
              "No 9PSB tier-3 upgrade request has been submitted for this wallet, so tier 3 cannot " +
              "be granted — admin approval does not replace the provider upgrade. The customer's " +
              "proof-of-address upload submits it; re-check once that has happened, or override with " +
              "a reason.",
            canOverride: true,
          });
          return;
        }
        if (!tier3Requested && orderOverridden && !reason) {
          res.status(400).json({
            code: "OVERRIDE_NEEDS_REASON",
            message:
              "Overriding requires a reason: no 9PSB tier-3 request has been submitted for this wallet.",
          });
          return;
        }

        await db.update(users).set({
          kycTier: 3,
          kycStatus: "APPROVED",
          kycReviewedBy: adminId,
          kycReviewedAt: new Date(),
          kycRejectionReason: null,
          updatedAt: new Date(),
        }).where(eq(users.id, userId));
        await auditLog(req, "KYC_TIER3_APPROVE", "user", userId, {
          providerRequestSubmitted: tier3Requested,
          reviewedBy: adminId,
          providerTier: providerComparison?.providerTier ?? null,
          providerTierState: providerComparison?.state ?? "unchecked",
          providerLimitsUnchanged: true,
          tierOrderRespected: order.ok,
          ...(orderOverridden ? { tierOrderOverridden: true, overrideReason: reason } : {}),
        });
        console.log(`[KYC] Admin ${adminId} approved Tier 3 for user ${userId}`);
        if (user.email) {
          sendEmail({ to: user.email, subject: "Account Upgraded to Premium (Tier 3)", html: kycApprovedEmailHtml(user.firstName || "there") }).catch(() => {});
        }
        if (user.phone) {
          sendSms(user.phone, smsKycApproved(3)).catch(() => {});
        }
        cardKycSync.enqueueCardKycSync({
          userId,
          tier: 3,
          reason: "tier3_address_approved",
        }).catch(() => {});

        res.json({
          success: true,
          message: "KYC approved — user upgraded to Tier 3",
          kycTier: 3,
          providerTier: {
            state: providerComparison?.state ?? "unchecked",
            tier: providerComparison?.providerTier ?? null,
            detail: providerComparison
              ? describeTierComparison(providerComparison)
              : "The bank's tier for this wallet could not be read, so it is not known whether it matches.",
            limitsUnchangedAtBank: true,
            tierOrderRespected: order.ok,
            ...(orderOverridden ? { tierOrderOverridden: true } : {}),
          },
        });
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


  app.get("/api/limit-upgrade/eligibility", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db
        .select({
          kycTier: users.kycTier,
          accountType: users.accountType,
          premiumVipGrantedAt: users.premiumVipGrantedAt,
          premiumVipDailyNgn: users.premiumVipDailyNgn,
          premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
          premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
        })
        .from(users)
        .where(eq(users.id, userId));
      if (!user) { res.status(404).json({ message: "User not found" }); return; }

      const tier = user.kycTier ?? 0;
      const latest = await latestRequestFor(userId);

      const effective = effectiveLimitsPayload(user);
      const grantStamped = !!user.premiumVipGrantedAt;
      const grantInEffect = grantStamped && effective.label === ACCOUNT_UPGRADE_LABEL;
      const grantDormant = grantStamped && !grantInEffect;

      res.json({
        eligible: tier >= MIN_TIER_FOR_UPGRADE && !grantInEffect,
        kycTier: tier,
        minTier: MIN_TIER_FOR_UPGRADE,
        ineligibleReason:
          grantDormant
            ? `Your ${ACCOUNT_UPGRADE_LABEL} limits are paused because this account is currently Tier ${tier}.` +
              ` They resume automatically once Tier 3 verification is complete — you do not need to apply again.`
            : tier >= MIN_TIER_FOR_UPGRADE
              ? null
              : "You must complete Tier 3 verification before requesting a high-volume limit upgrade.",
        granted: grantInEffect,
        grantDormant,
        grantedAt: user.premiumVipGrantedAt,
        grantedDailyNgn: grantInEffect ? effective.daily : null,
        effectiveLimits: effective,
        request: latest
          ? {
              id: latest.id,
              status: latest.status,
              submittedAt: latest.submittedAt,
              reviewedAt: latest.reviewedAt,
              rejectionReason: latest.rejectionReason,
            }
          : null,
        incomeSources: INCOME_SOURCES,
        volumeBands: VOLUME_BANDS,
      });
    } catch (e: any) {
      internalError(res, e, "Could not check your upgrade eligibility");
    }
  });

  app.post(
    "/api/kyc/tier3-vip-request",
    isAuthenticated,
    checkSuspension,
    async (req: any, res: any, next: any) => {
      try {
        const userId = getUserId(req);
        const [u] = await db.select({ kycTier: users.kycTier }).from(users).where(eq(users.id, userId));
        if ((u?.kycTier ?? 0) < MIN_TIER_FOR_UPGRADE) {
          res.status(403).json({
            code: "TIER_TOO_LOW",
            message:
              "You must complete Tier 3 verification before requesting a high-volume limit upgrade.",
          });
          return;
        }
        next();
      } catch (e: any) {
        internalError(res, e, "Could not check your eligibility");
      }
    },
    (req: any, res: any, next: any) => {
      kycUpload.single("document")(req, res, (err: any) => {
        if (err) {
          const tooBig = err?.code === "LIMIT_FILE_SIZE";
          res.status(400).json({
            code: tooBig ? "FILE_TOO_LARGE" : "UPLOAD_REJECTED",
            message: tooBig
              ? "That file is larger than 5MB. Please upload a smaller photo or PDF."
              : err?.message || "That file could not be accepted.",
          });
          return;
        }
        next();
      });
    },
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const incomeSource = String(req.body?.incomeSource ?? "").trim();
        const expectedMonthlyVolume = String(req.body?.expectedMonthlyVolume ?? "").trim();
        const address = String(req.body?.address ?? "").trim();

        if (!isIncomeSource(incomeSource)) {
          res.status(400).json({ code: "INCOME_SOURCE_INVALID", message: "Choose your primary source of income." });
          return;
        }
        if (!isVolumeBand(expectedMonthlyVolume)) {
          res.status(400).json({ code: "VOLUME_INVALID", message: "Choose your expected monthly transaction volume." });
          return;
        }
        if (address.length < 10) {
          res.status(400).json({ code: "ADDRESS_INVALID", message: "Enter your full residential or business address." });
          return;
        }
        if (!req.file?.buffer?.length) {
          res.status(400).json({ code: "DOCUMENT_REQUIRED", message: "Attach a recent utility bill as proof of address." });
          return;
        }

        let documentKey: string;
        try {
          documentKey = await StorageService.putKycDocument(
            userId,
            req.file.buffer,
            req.file.originalname || "proof-of-address",
            req.file.mimetype,
          );
        } catch (err: any) {
          console.error(`[LimitUpgrade] document storage failed for ${userId}: ${err?.message}`);
          res.status(503).json({
            code: "STORAGE_UNAVAILABLE",
            message: "We could not store your document just now. Please try again shortly.",
          });
          return;
        }

        const result = await submitLimitUpgradeRequest({
          userId,
          documentKey,
          incomeSource,
          expectedMonthlyVolume,
          address,
        });

        if (!result.ok) {
          const status = result.code === "TIER_TOO_LOW" ? 403 : 409;
          res.status(status).json({ code: result.code, message: result.message });
          return;
        }

        await auditLog(req, "LIMIT_UPGRADE_REQUEST", "user", userId, {
          requestId: result.requestId,
          incomeSource,
          expectedMonthlyVolume,
        });

        res.status(201).json({
          requestId: result.requestId,
          status: LIMIT_UPGRADE_STATUS.PENDING_VIP_REVIEW,
          message:
            "Your request is with our compliance team. We will email you as soon as it has been reviewed.",
        });
      } catch (e: any) {
        internalError(res, e, "Could not submit your limit upgrade request");
      }
    },
  );

  app.get(
    "/api/admin/limit-upgrade-requests",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (_req: any, res) => {
      try {
        res.json(await pendingUpgradeRequests());
      } catch (e: any) {
        internalError(res, e, "Could not load limit upgrade requests");
      }
    },
  );

  app.get(
    "/api/admin/limit-upgrade-requests/:id/document",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = Number.parseInt(String(req.params.id), 10);
        if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid request id" }); return; }
        const [row] = await db
          .select({ userId: limitUpgradeRequests.userId, documentKey: limitUpgradeRequests.documentKey })
          .from(limitUpgradeRequests)
          .where(eq(limitUpgradeRequests.id, id));
        if (!row) { res.status(404).json({ message: "Request not found" }); return; }
        const token = generateDocToken(row.userId, row.documentKey);
        res.json({ token, url: `/api/limit-upgrade/docs/${token}`, expiresInSeconds: 60 });
      } catch (e: any) {
        internalError(res, e, "Could not prepare the document");
      }
    },
  );

  app.get("/api/limit-upgrade/docs/:token", async (req: any, res) => {
    try {
      const claim = verifyDocToken(String(req.params.token));
      if (!claim) { res.status(403).json({ message: "This link has expired. Please reopen the request." }); return; }
      if (!(await documentBelongsToRequest(claim.userId, claim.docPath))) {
        res.status(403).json({ message: "This link is not valid for a limit upgrade document." });
        return;
      }
      const file = await StorageService.getDocument(claim.docPath);
      if (!file) { res.status(404).json({ message: "Document not found" }); return; }
      res.setHeader("Content-Type", file.contentType || "application/octet-stream");
      res.setHeader("Cache-Control", "no-store, private");
      res.send(file.body);
    } catch (e: any) {
      internalError(res, e, "Could not load the document");
    }
  });

  app.post(
    "/api/admin/limit-upgrade-requests/:id/review",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    requirePermission("kyc.review"),
    async (req: any, res) => {
      try {
        const id = Number.parseInt(String(req.params.id), 10);
        if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid request id" }); return; }

        const action = String(req.body?.action ?? "").toUpperCase();
        if (action !== "APPROVE" && action !== "REJECT") {
          res.status(400).json({ message: "action must be APPROVE or REJECT" });
          return;
        }

        if (action === "APPROVE" && req.body?.confirm !== true) {
          res.status(428).json({
            code: "CONFIRMATION_REQUIRED",
            message:
              `Granting Ultimate raises this customer's daily limit to ` +
              `₦${PREMIUM_VIP_GRANT.dailyNgn.toLocaleString("en-NG")} and removes their maximum ` +
              `balance. Re-send with confirm: true to proceed.`,
            requires: { confirm: true },
          });
          return;
        }

        const result = await reviewLimitUpgradeRequest({
          requestId: id,
          action,
          adminId: getUserId(req),
          reason: req.body?.reason,
        });

        if (!result.ok) {
          const status = result.code === "NOT_FOUND" ? 404 : result.code === "REASON_REQUIRED" ? 400 : 409;
          res.status(status).json({ code: result.code, message: result.message });
          return;
        }

        await auditLog(
          req,
          result.action === "APPROVE" ? "LIMIT_UPGRADE_APPROVE" : "LIMIT_UPGRADE_REJECT",
          "user",
          result.userId,
          {
            requestId: id,
            ...(result.action === "APPROVE"
              ? { dailyNgn: PREMIUM_VIP_GRANT.dailyNgn, balanceUncapped: true }
              : { reason: String(req.body?.reason ?? "").trim() }),
          },
        );

        const [u] = await db
          .select({ email: users.email, firstName: users.firstName })
          .from(users)
          .where(eq(users.id, result.userId));
        if (u?.email) {
          void enqueueEmail({
            dedupeKey: `limit-upgrade-${result.action.toLowerCase()}:${id}`,
            to: u.email,
            userId: result.userId,
            category: `limit_upgrade_${result.action.toLowerCase()}`,
            subject:
              result.action === "APPROVE"
                ? "Your PulsePay account is now Ultimate"
                : "About your limit upgrade request",
            html:
              result.action === "APPROVE"
                ? limitUpgradeApprovedEmailHtml({
                    firstName: u.firstName || "there",
                    dailyNgn: PREMIUM_VIP_GRANT.dailyNgn,
                    perTxnNgn: PREMIUM_VIP_GRANT.perTxnNgn,
                  })
                : limitUpgradeRejectedEmailHtml({
                    firstName: u.firstName || "there",
                    reason: String(req.body?.reason ?? "").trim(),
                  }),
          });
        }

        res.json({ ok: true, action: result.action });
      } catch (e: any) {
        internalError(res, e, "Could not record the review");
      }
    },
  );


  app.get(
    "/api/admin/profile-change-requests",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const status = typeof req.query.status === "string" && req.query.status.trim()
          ? req.query.status.trim().toUpperCase()
          : "PENDING";
        const statusFilter =
          status === "PENDING"
            ? inArray(profileChangeRequests.status, [...IN_FLIGHT_STATUSES])
            : eq(profileChangeRequests.status, status);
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
            documentKey: profileChangeRequests.documentKey,
            documentType: profileChangeRequests.documentType,
            internalFailureReason: profileChangeRequests.internalFailureReason,
            email: users.email,
            phone: users.phone,
            firstName: users.firstName,
            lastName: users.lastName,
            kycTier: users.kycTier,
            bvnVerified: users.bvnVerified,
          })
          .from(profileChangeRequests)
          .leftJoin(users, eq(users.id, profileChangeRequests.userId))
          .where(statusFilter)
          .orderBy(status === "PENDING" ? profileChangeRequests.createdAt : desc(profileChangeRequests.createdAt))
          .limit(200);

        const reviewerStaffIds = await staffIdsForUsers(
          rows.map((r) => r.reviewedBy).filter((id): id is string => !!id),
        ).catch(() => new Map());

        res.json({
          requests: rows.map((row) => {
            const { documentKey, ...rest } = row;
            return {
              ...rest,
              changes: safeParseChanges(row.changes),
              waitingDays: waitingDays(row.createdAt),
              reviewedByStaffId: row.reviewedBy ? reviewerStaffIds.get(row.reviewedBy) ?? null : null,
              identityVerified: !!row.bvnVerified,
              documentUrl: documentKey
                ? `/api/profile-change-requests/docs/${generateDocToken(row.userId, documentKey)}`
                : null,
            };
          }),
          count: rows.length,
        });
      } catch (e: any) { internalError(res, e, "Failed to load change requests"); }
    },
  );

  app.get(
    "/api/admin/profile-change-requests/:id/packet",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = parseInt(String(req.params.id), 10);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ message: "Invalid request id" });
          return;
        }

        const [row] = await db
          .select()
          .from(profileChangeRequests)
          .where(eq(profileChangeRequests.id, id));
        if (!row) { res.status(404).json({ message: "Request not found" }); return; }

        const [customer] = await db
          .select({
            firstName: users.firstName,
            middleName: users.middleName,
            lastName: users.lastName,
            email: users.email,
            phone: users.phone,
          })
          .from(users)
          .where(eq(users.id, row.userId));

        const heldAccounts = await db
          .select({
            accountNumber: virtualAccounts.accountNumber,
            bankName: virtualAccounts.bankName,
            accountName: virtualAccounts.accountName,
            provider: virtualAccounts.provider,
            isActive: virtualAccounts.isActive,
          })
          .from(virtualAccounts)
          .where(eq(virtualAccounts.userId, row.userId));

        const account =
          heldAccounts.find((a) => a.provider === VIRTUAL_ACCOUNT_PROVIDER_PSB && a.isActive) ??
          heldAccounts.find((a) => a.provider === VIRTUAL_ACCOUNT_PROVIDER_PSB) ??
          heldAccounts[0];

        let providerName: {
          heldName: string | null;
          expectedName: string;
          confirmed: boolean;
          code: string | null;
          detail: string;
        } | null = null;

        if (account?.provider === VIRTUAL_ACCOUNT_PROVIDER_PSB && account.accountNumber) {
          const packetChanges = safeParseChanges(row.changes);
          if (packetChanges.length && affectsProviderIdentity(packetChanges)) {
            const p = approvedPatch(packetChanges) as Record<string, any>;
            const wanted = intendedNameFrom(
              { firstName: p.firstName, middleName: p.middleName, lastName: p.lastName },
              customer ?? {},
            );
            try {
              const live = await PaymentService.getVirtualAccount(account.accountNumber);
              const check = checkProviderHoldsName(live.accountName, wanted);
              providerName = {
                heldName: live.accountName || null,
                expectedName: check.expected,
                confirmed: check.ok,
                code: check.ok ? null : check.code,
                detail: describeProviderNameCheck(check),
              };
            } catch (providerErr: any) {
              console.error(
                `[ProfileChangeRequest] wallet_enquiry failed while building the review packet for ${id}:`,
                providerErr?.code,
                providerErr?.message,
              );
              providerName = {
                heldName: null,
                expectedName: expectedProviderName(wanted),
                confirmed: false,
                code: "PROVIDER_UNREACHABLE",
                detail:
                  "9PSB could not be reached, so the name they hold could not be read. Approving is blocked until it can be.",
              };
            }
          }
        }

        /*
         * The partner-side steps, created on first view and never reset by a later one.
         *
         * Built here rather than at submission because whether a card step is needed depends on what
         * the customer holds, which can change between submitting and reviewing. `ensureSteps` is
         * idempotent, so re-opening the packet cannot wipe a confirmation somebody has recorded.
         */
        const packetChangesForSteps = safeParseChanges(row.changes);
        const nameIsChanging = affectsProviderIdentity(packetChangesForSteps);
        let cardCount = 0;
        try {
          const held = await db
            .select({ id: virtualCards.id })
            .from(virtualCards)
            .where(eq(virtualCards.userId, row.userId))
            .limit(1);
          cardCount = held.length;
        } catch {
          cardCount = 0;
        }
        const requiredSteps = requiredStepsFor({
          nameIsChanging,
          hasWallet: !!account?.accountNumber,
          hasCard: cardCount > 0,
        });
        const steps = await ensureSteps(id, requiredSteps).catch(() => [] as never[]);
        const readiness = approvalReadiness({
          required: requiredSteps,
          steps,
          liveBankConfirmation: providerName?.confirmed === true,
        });

        await auditLog(req, "PROFILE_CHANGE_PACKET_VIEW", "user", row.userId, {
          requestId: id,
          status: row.status,
        });

        res.json({
          id: row.id,
          status: row.status,
          submittedAt: row.createdAt,
          changes: safeParseChanges(row.changes),
          reason: row.reason,
          documentType: row.documentType
            ? (DOCUMENT_TYPE_LABELS[row.documentType as keyof typeof DOCUMENT_TYPE_LABELS] ??
               row.documentType)
            : null,
          documentUrl: row.documentKey
            ? `/api/profile-change-requests/docs/${generateDocToken(row.userId, row.documentKey)}`
            : null,
          authorisationLetterUrl: row.authorisationLetterKey
            ? `/api/profile-change-requests/docs/${generateDocToken(row.userId, row.authorisationLetterKey)}`
            : null,
          account: account
            ? {
                accountNumber: account.accountNumber,
                bankName: account.bankName,
                accountName: account.accountName,
              }
            : null,
          providerName,
          /*
           * What each partner still owes us, and whether approving is available yet. `readiness.reason`
           * is written for the member of staff reading the queue — approve is not a button to press
           * hopefully, and the queue should say what it is waiting for.
           */
          providerSteps: steps.map(viewOfStep),
          approval: readiness,
          customer: customer
            ? {
                currentName: [customer.firstName, customer.middleName, customer.lastName]
                  .filter(Boolean)
                  .join(" "),
                email: customer.email,
                phone: customer.phone,
              }
            : null,
        });
      } catch (e: any) {
        internalError(res, e, "Failed to load the review file");
      }
    },
  );

  app.post(
    "/api/admin/profile-change-requests/:id/review",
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

        const [claimed] = await db
          .update(profileChangeRequests)
          .set({ status: "PROCESSING", reviewedBy: adminId, updatedAt: new Date() })
          .where(and(eq(profileChangeRequests.id, id), eq(profileChangeRequests.status, "PENDING")))
          .returning({ id: profileChangeRequests.id });
        if (!claimed) {
          res.status(409).json({
            code: "ALREADY_REVIEWED",
            message: "This request has just been picked up by another reviewer.",
          });
          return;
        }

        let documentPresent = false;
        if (request.documentKey) {
          try {
            documentPresent = (await StorageService.getDocument(request.documentKey)) !== null;
          } catch (storageErr: any) {
            console.error(
              `[ProfileChangeRequest] could not read the supporting document for request ${id}:`,
              storageErr?.code,
              storageErr?.message,
            );
          }
        }

        const verification = verifyNameCorrection(changes, {
          current: {
            firstName: user.firstName,
            middleName: user.middleName,
            lastName: user.lastName,
            dateOfBirth: readDateOfBirth(user),
            dateOfBirthSource: (user as any).dateOfBirthSource,
          },
          documentPresent,
          identityOnFile: !!(user as any).bvnEncrypted || !!(user as any).ninEncrypted,
        });

        if (!verification.ok) {
          await db
            .update(profileChangeRequests)
            .set({
              status: "REJECTED",
              reviewNote: VERIFICATION_FAILED_CUSTOMER_MESSAGE,
              internalFailureReason: verification.internalReason,
              reviewedBy: adminId,
              reviewedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(profileChangeRequests.id, id));

          await auditLog(req, "PROFILE_CHANGE_VERIFICATION_FAILED", "user", request.userId, {
            requestId: id,
            changes: summariseChanges(changes),
            internalReason: verification.internalReason,
          });

          notifyUser({
            userId: request.userId,
            title: "We could not update your name",
            body: VERIFICATION_FAILED_CUSTOMER_MESSAGE,
            type: "warning",
            channelId: "security",
            dedupeKey: `profile-change-${id}-verification-failed`,
          }).catch(() => {});

          if (user.email) {
            sendEmail({
              to: user.email,
              subject: "Your PulsePay details change request",
              html: profileChangeRejectedEmailHtml(
                user.firstName || "there",
                summariseChanges(changes),
                VERIFICATION_FAILED_CUSTOMER_MESSAGE,
              ),
            }).catch(() => {});
          }

          res.json({
            success: true,
            status: "REJECTED",
            verified: false,
            message: "Approved, but verification did not pass. The customer's name is unchanged.",
            internalReason: verification.internalReason,
          });
          return;
        }

        const patch = approvedPatch(changes);
        const { firstName: pFirst, middleName: pMiddle, lastName: pLast, ...immediate } =
          patch as Record<string, any>;

        const nameWasRequested = affectsProviderIdentity(changes);
        const intendedName = intendedNameFrom(
          { firstName: pFirst, middleName: pMiddle, lastName: pLast },
          user,
        );

        /*
         * ## The gate: the partners must have finished before PulsePay changes anything
         *
         * The order this enforces is: the customer asks, we send each partner what they need, each
         * partner confirms they have done their part, and ONLY THEN may staff approve — at which point
         * PulsePay applies the change to everything it owns.
         *
         * The authority is the RECORDED confirmation (`name_change_provider_steps`), not a live API
         * call. That inversion matters. Asking the bank at the instant somebody presses approve made an
         * unrelated outage — or a bank that confirms by email rather than over an API — into a reason a
         * customer's request could not complete, and the only way through was a free-text "override"
         * note. So "the bank has confirmed and our call just failed" and "nobody has confirmed anything"
         * were told apart by how carefully somebody typed.
         *
         * The live enquiry still runs, as CORROBORATION. When it agrees it is recorded automatically and
         * satisfies the bank step on its own. When it cannot be reached it decides nothing.
         */
        let providerCheck: ProviderNameCheck | null = null;
        let confirmedWalletName: string | null = null;
        let walletAccountNumber: string | null = null;
        let providerSteps: ProviderStep[] = [];
        let readiness: ApprovalReadiness = {
          ready: true,
          waitingOn: [],
          bankConfirmed: false,
          cardReplacementRequired: false,
          reason: "No partner confirmation is needed for this change.",
        };
        let confirmationBasis: "LIVE_ENQUIRY" | "RECORDED_CONFIRMATION" | "NONE_REQUIRED" =
          "NONE_REQUIRED";

        if (nameWasRequested) {
          const storedVa = await storage.getVirtualAccount(request.userId);
          const wallet = storedVa && isCurrentProviderAccount(storedVa) ? storedVa : null;
          walletAccountNumber = wallet?.accountNumber ?? null;

          if (wallet?.accountNumber) {
            try {
              const live = await PaymentService.getVirtualAccount(wallet.accountNumber);
              providerCheck = checkProviderHoldsName(live.accountName, intendedName);
            } catch (providerErr: any) {
              /*
               * Unreachable is not "not done". It used to be treated as a refusal; now it is simply an
               * absence of corroboration, and the recorded confirmation carries the decision.
               */
              console.error(
                `[ProfileChangeRequest] wallet_enquiry unavailable for request ${id} ` +
                  `(${wallet.accountNumber}) — falling back to the recorded confirmation:`,
                providerErr?.code,
                providerErr?.message,
              );
              providerCheck = null;
            }

            if (providerCheck?.ok) {
              // The bank's own string, verbatim — the most authoritative form of the new name.
              confirmedWalletName = providerCheck.heldName;
              // Record it, so the trail shows the machine observed it rather than a person asserting it.
              await confirmBankStepFromLiveEnquiry(id, providerCheck.heldName).catch(() => null);
            }
          }

          let hasCard = false;
          try {
            const held = await db
              .select({ id: virtualCards.id })
              .from(virtualCards)
              .where(eq(virtualCards.userId, request.userId))
              .limit(1);
            hasCard = held.length > 0;
          } catch {
            hasCard = false;
          }

          const requiredSteps = requiredStepsFor({
            nameIsChanging: true,
            hasWallet: !!wallet?.accountNumber,
            hasCard,
          });
          providerSteps = await ensureSteps(id, requiredSteps).catch(() => [] as ProviderStep[]);
          readiness = approvalReadiness({
            required: requiredSteps,
            steps: providerSteps,
            liveBankConfirmation: providerCheck?.ok === true,
          });

          if (!readiness.ready) {
            /*
             * Back to PENDING, not rejected. Nothing is wrong with the request — the partners simply
             * have not finished, and the customer's existing name is untouched.
             */
            await db
              .update(profileChangeRequests)
              .set({ status: "PENDING", reviewedBy: null, updatedAt: new Date() })
              .where(eq(profileChangeRequests.id, id));

            await auditLog(req, "PROFILE_CHANGE_PROVIDER_NOT_READY", "user", request.userId, {
              requestId: id,
              changes: summariseChanges(changes),
              waitingOn: readiness.waitingOn,
              steps: providerSteps.map((s) => `${s.provider}:${s.state}`),
            });

            res.status(409).json({
              code: "PROVIDER_STEPS_INCOMPLETE",
              message: readiness.reason,
              waitingOn: readiness.waitingOn,
              providerSteps: providerSteps.map(viewOfStep),
            });
            return;
          }

          confirmationBasis = providerCheck?.ok === true ? "LIVE_ENQUIRY" : "RECORDED_CONFIRMATION";
        }

        const usersPatch = { ...immediate, allowNameEdit: false };

        /*
         * The wallet name to write, derived from the approved name — not typed out anywhere.
         *
         * Approval only happens once 9PSB have confirmed the rename, so the new name is already the
         * name on the NUBAN by the time we get here. Two forms of it:
         *   - when the live name enquiry succeeded, 9PSB's own string, exactly as they returned it;
         *   - otherwise the same format rebuilt from the approved name (`PP / SURNAME FIRST MIDDLE`),
         *     which is what opening a wallet produces and what 9PSB hold.
         *
         * Previously only the first case wrote anything, so an approval made with the enquiry
         * unavailable left the wallet — and Add money, and every saved beneficiary — on the old name
         * indefinitely, with no automatic path to the new one.
         */
        const walletNameToWrite = nameWasRequested
          ? confirmedWalletName ?? walletAccountName(intendedName, user.email?.split("@")[0])
          : null;

        /*
         * Every surface, and whether it now carries the new name.
         *
         * A rename was approved and landed in some places and not others, and the only record of the
         * gap was a `console.error` nobody reads — so the admin saw "success" for a half-applied
         * change. This is returned to them instead. See nameSurfaces.ts.
         */
        let nameSurfaces: NameSurfaceOutcome[] = [];
        let beneficiariesMirrored: number | false | null = null;

        if (nameWasRequested) {
          const applyResult = await applyNameChangeNow(
            {
              userId: request.userId,
              name: intendedName,
              kycTier: user.kycTier,
              providerHeldName: walletNameToWrite,
              accountNumber: walletAccountNumber,
              extraPatch: usersPatch,
            },
            {
              db,
              resync: ({ userId, tier }) =>
                cardKycSync
                  .enqueueCardKycSync({ userId, tier, reason: "profile_name_change_applied" })
                  .catch(() => {}),
              onStaleSurface: ({ surface }) => {
                console.error(
                  `[ProfileChangeRequest] request ${id}: ${surface} still holds the old name ` +
                    `for user ${request.userId}`,
                );
              },
            },
          );
          nameSurfaces = applyResult.surfaces;
          beneficiariesMirrored = applyResult.beneficiariesMirrored;
        } else {
          await db
            .update(users)
            .set({ ...usersPatch, updatedAt: new Date() })
            .where(eq(users.id, request.userId));
        }

        await db
          .update(profileChangeRequests)
          .set({ status: "APPROVED", reviewNote: note || null, reviewedBy: adminId, reviewedAt: new Date(), updatedAt: new Date() })
          .where(eq(profileChangeRequests.id, id));

        await auditLog(req, "PROFILE_CHANGE_APPROVE", "user", request.userId, {
          requestId: id,
          changes: summariseChanges(changes),
          note: note || undefined,
          /*
           * On what authority the partners were taken to have finished. "A live enquiry saw the new
           * name" and "a named member of staff recorded their written confirmation" are different
           * evidence, and an audit trail that cannot tell them apart cannot answer the only question
           * that matters afterwards.
           */
          confirmationBasis,
          providerSteps: providerSteps.map(
            (s) => `${s.provider}:${s.state}${s.confirmedBy ? ` by ${s.confirmedBy}` : ""}`,
          ),
        });


        logSecurityEvent("profile_change_approved", {
          userId: request.userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/admin/profile-change-requests/:id/review",
          details: `Admin ${adminId} approved — ${summariseChanges(changes)}`,
        }).catch(() => {});

        /*
         * What the customer is told about their card — the recorded outcome, not a guess.
         *
         * They never learn which institution issues the plastic or holds the NUBAN; that is PulsePay's
         * business. They learn whether their card carries the new name, or that a replacement is needed
         * to show it. Claiming the printed name changes when the issuer has no way to change it is the
         * one thing this must never do.
         */
        const cardOutcome: "NONE" | "UPDATED" | "REPLACEMENT_REQUIRED" = (() => {
          if (!nameWasRequested) return "NONE";
          const card = providerSteps.find((s) => s.provider === "CARD");
          if (!card || card.state === "NOT_APPLICABLE") return "NONE";
          if (card.state === "REPLACEMENT_REQUIRED") return "REPLACEMENT_REQUIRED";
          return card.state === "CONFIRMED" ? "UPDATED" : "NONE";
        })();

        notifyUser({
          userId: request.userId,
          title: nameWasRequested ? "Your name change is done" : "Your details have been updated",
          body:
            cardOutcome === "REPLACEMENT_REQUIRED"
              ? `${summariseChanges(changes)} — you'll need a replacement card to show your new name.`
              : summariseChanges(changes),
          type: "success",
          channelId: "security",
          dedupeKey: `profile-change-${id}-approved`,
        }).catch(() => {});
        if (user.email) {
          sendEmail({
            to: user.email,
            subject: nameWasRequested
              ? "Your PulsePay name change is done"
              : "Your PulsePay details have been updated",
            html: profileChangeApprovedEmailHtml(
              (nameWasRequested ? intendedName.firstName : user.firstName) || "there",
              summariseChanges(changes),
              { nameChanged: nameWasRequested, card: cardOutcome },
            ),
          }).catch(() => {});
        }

        res.json({
          success: true,
          status: "APPROVED",
          applied: {
            ...immediate,
            ...(nameWasRequested
              ? {
                  firstName: intendedName.firstName,
                  middleName: intendedName.middleName,
                  lastName: intendedName.lastName,
                }
              : {}),
          },
          ...(nameWasRequested
            ? {
                walletName: {
                  accountNumber: walletAccountNumber,
                  confirmedByProvider: !!confirmedWalletName,
                  heldName: confirmedWalletName ?? providerCheck?.heldName ?? null,
                  expectedName: providerCheck?.expected ?? expectedProviderName(intendedName),
                },
                /* On what authority the partner side was taken to be finished. */
                confirmationBasis,
                providerSteps: providerSteps.map(viewOfStep),
                cardReplacementRequired: readiness.cardReplacementRequired,
                /*
                 * Where the new name actually is now. `outstanding` is the list an admin has to act
                 * on — a 9PSB amendment, or a card reissue — and `summary` is the one line to show
                 * beside the approval so a half-applied rename cannot read as finished.
                 */
                nameSurfaces: {
                  summary: summariseNameSurfaces(nameSurfaces),
                  applied: nameSurfaces.filter((s) => s.carriesNewName).map((s) => s.label),
                  outstanding: nameSurfaces.filter((s) => !s.carriesNewName),
                  /*
                   * How many other customers were looking at the old name in their beneficiary list
                   * until this approval. Null when nobody has this customer saved.
                   */
                  beneficiaryRowsRewritten: beneficiariesMirrored,
                },
              }
            : {}),
        });
      } catch (e: any) { internalError(res, e, "Review failed"); }
    },
  );

  /*
   * The partner-side steps a name change waits on.
   *
   * A name change cannot be applied inside PulsePay until the bank has confirmed the account name and
   * the card side has an answer. These two endpoints are how that progress is recorded: one marks that
   * a partner has been sent what they need, the other records the answer they gave.
   *
   * The recorded confirmation is the authority the approval reads. That is the point of storing it —
   * a bank that confirms by email, or an API that is unreachable at the moment somebody presses
   * approve, must not be the difference between a customer's request completing and not.
   */
  const providerStepParam = (req: any, res: any): ProviderStepKind | null => {
    const raw = String(req.params.provider ?? "").toUpperCase();
    if (raw === "BANK" || raw === "CARD") return raw;
    res.status(400).json({ code: "UNKNOWN_STEP", message: "Step must be BANK or CARD." });
    return null;
  };

  app.post(
    "/api/admin/profile-change-requests/:id/provider-steps/:provider/sent",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = Number.parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ message: "Invalid request id" });
          return;
        }
        const provider = providerStepParam(req, res);
        if (!provider) return;

        const [owner] = await db
          .select({ userId: profileChangeRequests.userId })
          .from(profileChangeRequests)
          .where(eq(profileChangeRequests.id, id));
        if (!owner) { res.status(404).json({ message: "Request not found" }); return; }

        const adminId = getUserId(req);
        const updated = await markStepSent(id, provider, {
          by: adminId,
          reference: typeof req.body?.reference === "string" ? req.body.reference.trim() || null : null,
          note: typeof req.body?.note === "string" ? req.body.note.trim() || null : null,
        });

        if (!updated) {
          // Either there is no such step, or it has moved on already. Both are "nothing to do here".
          res.status(409).json({
            code: "STEP_NOT_AWAITING_SEND",
            message: "That step is not waiting to be sent — reload the request to see where it stands.",
          });
          return;
        }

        await auditLog(req, "NAME_CHANGE_PROVIDER_STEP_SENT", "user", owner.userId, {
          requestId: id,
          provider,
          reference: updated.reference ?? undefined,
        });

        res.json({ success: true, step: viewOfStep(updated) });
      } catch (e: any) { internalError(res, e, "Could not record that"); }
    },
  );

  app.post(
    "/api/admin/profile-change-requests/:id/provider-steps/:provider/confirm",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = Number.parseInt(String(req.params.id ?? ""), 10);
        if (!Number.isSafeInteger(id) || id <= 0) {
          res.status(400).json({ message: "Invalid request id" });
          return;
        }
        const provider = providerStepParam(req, res);
        if (!provider) return;

        const [owner] = await db
          .select({ userId: profileChangeRequests.userId })
          .from(profileChangeRequests)
          .where(eq(profileChangeRequests.id, id));
        if (!owner) { res.status(404).json({ message: "Request not found" }); return; }

        const outcomeRaw = String(req.body?.outcome ?? "CONFIRMED").toUpperCase();
        const allowed =
          provider === "CARD"
            ? ["CONFIRMED", "REPLACEMENT_REQUIRED", "NOT_APPLICABLE"]
            : ["CONFIRMED", "NOT_APPLICABLE"];
        if (!allowed.includes(outcomeRaw)) {
          res.status(400).json({
            code: "UNKNOWN_OUTCOME",
            message: `Outcome for this step must be one of: ${allowed.join(", ")}.`,
          });
          return;
        }

        /*
         * A confirmation is an assertion by a member of staff that a partner has done something, and it
         * is what lets the change be applied. It has to say where that assertion came from, or the audit
         * trail records only that somebody clicked.
         */
        const reference = typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
        const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
        if (outcomeRaw !== "NOT_APPLICABLE" && !reference && !note) {
          res.status(400).json({
            code: "CONFIRMATION_NEEDS_EVIDENCE",
            message:
              "Record where the confirmation came from — their reference, or a note saying who confirmed it and when.",
          });
          return;
        }

        const adminId = getUserId(req);
        const updated = await recordStepOutcome(id, provider, {
          state: outcomeRaw as "CONFIRMED" | "REPLACEMENT_REQUIRED" | "NOT_APPLICABLE",
          by: adminId,
          reference: reference || null,
          note: note || null,
        });

        if (!updated) {
          res.status(404).json({ code: "STEP_NOT_FOUND", message: "That step does not exist." });
          return;
        }

        await auditLog(req, "NAME_CHANGE_PROVIDER_STEP_CONFIRMED", "user", owner.userId, {
          requestId: id,
          provider,
          outcome: outcomeRaw,
          reference: reference || undefined,
          note: note || undefined,
        });

        res.json({ success: true, step: viewOfStep(updated) });
      } catch (e: any) { internalError(res, e, "Could not record that"); }
    },
  );

  app.post(
    "/api/admin/users/:userId/wallet-name/refresh",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        if (!userId) { res.status(400).json({ message: "A customer id is required" }); return; }

        const stored = await storage.getVirtualAccount(userId);
        if (!stored?.accountNumber || !isCurrentProviderAccount(stored)) {
          res.status(404).json({
            code: "NO_PSB_WALLET",
            message: "This customer has no 9PSB wallet, so there is no provider name to read.",
          });
          return;
        }

        let live: Awaited<ReturnType<typeof PaymentService.getVirtualAccount>>;
        try {
          live = await PaymentService.getVirtualAccount(stored.accountNumber);
        } catch (providerErr: any) {
          console.error(
            `[WalletName] wallet_enquiry failed for ${stored.accountNumber}:`,
            providerErr?.code,
            providerErr?.message,
          );
          res.status(502).json({
            code: "PROVIDER_UNREACHABLE",
            message: "9PSB could not be reached. Nothing was changed.",
          });
          return;
        }

        const heldName = (live.accountName ?? "").trim();
        if (!heldName) {
          res.status(502).json({
            code: "NO_PROVIDER_NAME",
            message: "9PSB returned no name for this wallet. Nothing was changed.",
          });
          return;
        }

        const before = stored.accountName;
        const result = await mirrorWalletName({
          accountNumber: stored.accountNumber,
          heldName,
          db,
        });

        if (result.columnUpdated || result.blobUpdated) {
          await auditLog(req, "WALLET_NAME_REFRESH", "user", userId, {
            accountNumber: stored.accountNumber,
            before,
            after: heldName,
            columnUpdated: result.columnUpdated,
            blobUpdated: result.blobUpdated,
          });
        }

        res.json({
          success: true,
          accountNumber: stored.accountNumber,
          before,
          after: heldName,
          changed: result.columnUpdated || result.blobUpdated,
          ...result,
        });
      } catch (e: any) { internalError(res, e, "Could not refresh the wallet name"); }
    },
  );

  /*
   * Push the name PulsePay holds ONTO the wallet — the opposite direction to the refresh above.
   *
   * `wallet-name/refresh` PULLS from 9PSB, so it is useless while 9PSB still hold the old name: it
   * would faithfully copy "PP / Base Fan" back over itself. This one rebuilds the provider's format
   * from the name on the customer's profile and writes it to every surface that mirrors it — the
   * wallet column, the allAccounts blob, the QR settlement name and every other customer's saved
   * beneficiary.
   *
   * Two uses:
   *   - REPAIR. A name change approved before the approval path derived the wallet name left the
   *     account on the old name with nothing to bring it forward. This is that missing path, without
   *     making the customer submit a second request.
   *   - TESTING BEFORE LAUNCH, which is what it was added for. In the sandbox 9PSB never actually
   *     rename, so the live check can never pass and the end-to-end result can never be seen. This
   *     applies the same write an approval performs, so the whole chain — Add money, beneficiaries,
   *     QR settlement — can be verified now.
   *
   * It does NOT touch `users`: the profile name is the input here, never the output. So it cannot be
   * used to rename anybody, only to make the wallet agree with a name that was already approved.
   */
  app.post(
    "/api/admin/users/:userId/wallet-name/push",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        if (!userId) { res.status(400).json({ message: "A customer id is required" }); return; }

        const [customer] = await db
          .select({
            firstName: users.firstName,
            middleName: users.middleName,
            lastName: users.lastName,
            email: users.email,
          })
          .from(users)
          .where(eq(users.id, userId));
        if (!customer) { res.status(404).json({ message: "Customer not found" }); return; }

        const stored = await storage.getVirtualAccount(userId);
        if (!stored?.accountNumber || !isCurrentProviderAccount(stored)) {
          res.status(404).json({
            code: "NO_PSB_WALLET",
            message: "This customer has no 9PSB wallet, so there is no wallet name to write.",
          });
          return;
        }

        // Derived, never typed — the same formatter that names a wallet when it is opened.
        const heldName = walletAccountName(customer, customer.email?.split("@")[0]);
        const before = stored.accountName;

        const wallet = await mirrorWalletName({
          accountNumber: stored.accountNumber,
          heldName,
          db,
        });

        const qrSettlementMirrored = await mirrorQrSettlementName({
          userId,
          accountNumber: stored.accountNumber,
          heldName,
          db,
        }).catch(() => false as const);

        const beneficiariesMirrored = await mirrorBeneficiaryName({
          accountNumber: stored.accountNumber,
          heldName,
          bankCode: stored.bankCode ?? null,
          db,
        }).catch(() => false as const);

        await auditLog(req, "WALLET_NAME_PUSH", "user", userId, {
          accountNumber: stored.accountNumber,
          before,
          after: heldName,
          columnUpdated: wallet.columnUpdated,
          blobUpdated: wallet.blobUpdated,
          qrSettlementMirrored,
          beneficiaryRowsRewritten: beneficiariesMirrored,
        });

        res.json({
          success: true,
          accountNumber: stored.accountNumber,
          before,
          after: heldName,
          changed: wallet.columnUpdated || wallet.blobUpdated,
          wallet,
          qrSettlementMirrored,
          beneficiaryRowsRewritten: beneficiariesMirrored,
          note:
            "This wrote the name PulsePay holds. 9PSB still return whatever they hold — other banks " +
            "will show their name on a name enquiry until 9PSB process the change.",
        });
      } catch (e: any) { internalError(res, e, "Could not write the wallet name"); }
    },
  );

  app.post(
    "/api/admin/users/:userId/provider-tier/refresh",
    isAdminMiddleware,
    isComplianceAdminMiddleware,
    async (req: any, res) => {
      try {
        const userId = String(req.params.userId ?? "");
        if (!userId) { res.status(400).json({ message: "A customer id is required" }); return; }

        const [customer] = await db
          .select({ kycTier: users.kycTier })
          .from(users)
          .where(eq(users.id, userId));
        if (!customer) { res.status(404).json({ message: "Customer not found" }); return; }

        const stored = await storage.getVirtualAccount(userId);
        if (!stored?.accountNumber || !isCurrentProviderAccount(stored)) {
          res.status(404).json({
            code: "NO_PSB_WALLET",
            message: "This customer has no wallet with the current provider, so there is no tier to read.",
          });
          return;
        }

        const comparison = await refreshProviderTier(
          { accountNumber: stored.accountNumber, ourTier: customer.kycTier, db },
          async (accountNumber) => {
            const live = await PaymentService.getVirtualAccount(accountNumber);
            const raw = (live.meta as any)?.tier;
            return raw === undefined || raw === null ? null : String(raw);
          },
        );

        await auditLog(req, "PROVIDER_TIER_REFRESH", "user", userId, {
          accountNumber: stored.accountNumber,
          ourTier: comparison.ourTier,
          providerTier: comparison.providerTier,
          providerRaw: comparison.providerRaw,
          state: comparison.state,
        });

        res.json({
          success: true,
          accountNumber: stored.accountNumber,
          ourTier: comparison.ourTier,
          providerTier: comparison.providerTier,
          providerRaw: comparison.providerRaw,
          state: comparison.state,
          checkedAt: comparison.checkedAt,
          detail: describeTierComparison(comparison),
        });
      } catch (e: any) { internalError(res, e, "Could not read the provider's tier"); }
    },
  );

  app.post("/api/webhooks/swerv", webhookIpAllowlist, async (req: any, res) => {
    try {
      await handleSwervWebhook(req, res);
    } catch (e: any) {
      console.error("[Swerv Webhook] handler threw:", e?.message ?? e);
      if (!res.headersSent) res.status(200).json({ ok: true, result: "handler_error" });
    }
  });

  app.get("/api/webhooks/swerv/ping", (_req, res) => {
    res.json({ ok: true, provider: "swerv" });
  });


  app.get("/api/virtual-account", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const stored = await storage.getVirtualAccount(userId);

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

      if (!onboardingComplete((user as any).onboardingStep)) {
        const status = buildOnboardingStatus(user);
        { res.status(409).json({
          code: "ONBOARDING_INCOMPLETE",
          message: "Finish setting up your profile to generate your account.",
          missing: status.missing,
          onboardingStep: status.step,
        }); return; }
      }

      if (psbWaas.psbWaasEnabled) {
        const storedBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : "";
        if (!storedBvn) {
          { res.status(400).json({
            message: "Your BVN is not on file. Please complete Tier 1 verification again.",
            code: "BVN_MISSING",
          }); return; }
        }

        try {
          const provisioned = await provisionPsbWallet({
            userId,
            user,
            bvn: storedBvn,
            dateOfBirth: readDateOfBirth(user as any) ?? "",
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

      console.error(
        "[VirtualAccount] 9PSB is not configured — refusing to provision an account. " +
        "Set the PSB_WAAS_* credentials. No account was created.",
      );
      res.status(503).json({
        message:
          "Account provisioning is temporarily unavailable — please try again shortly. " +
          "No account was created.",
        code: "PROVIDER_UNAVAILABLE",
      });
    } catch (e: any) {
      console.error("[VirtualAccount] Error:", e);
      internalError(res, e, "Failed to create virtual account");
    }
  });

  app.post(
    "/api/admin/users/:userId/virtual-account/repair",
    isSuperAdminMiddleware,
    async (req: any, res) => {
      const { userId } = req.params;
      try {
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
            dateOfBirth: readDateOfBirth(user as any) ?? "",
            phone: (user as any).phone ?? (user as any).phoneNumber ?? "",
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

  app.get(
    "/api/admin/credit-quarantine",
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

  app.post(
    "/api/admin/credit-quarantine/:id/resolve",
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


  for (const wp of listInboundWebhookProviders()) {
    app.get(`/api/webhooks/${wp.name}/ping`, (_req, res) => {
      res.json({ ok: true, provider: wp.name, server: "pulsepay", timestamp: new Date().toISOString() });
    });
  }

  app.post("/api/webhooks/vtpass", webhookIpAllowlist, async (req: any, res) => {
    try {
      await handleVtpassCallback(req, res);
    } catch (e: any) {
      console.error("[VTpass Callback] handler threw:", e?.message ?? e);
      if (!res.headersSent) res.status(200).json({ response: "success" });
    }
  });

  app.get("/api/webhooks/vtpass/ping", (_req, res) => {
    res.json({ ok: true, provider: "vtpass" });
  });

  app.post("/api/webhooks/:provider", webhookIpAllowlist, async (req: any, res) => {
    const slug = String(req.params.provider ?? "").toLowerCase();

    if (slug === "psb" && String(req.query?.event ?? "") === "corporate-account") {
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
          reviewNote: org.declinedItems && Object.keys(org.declinedItems).length
            ? `9PSB declined items: ${JSON.stringify(org.declinedItems).slice(0, 900)}`
            : application.reviewNote,
          updatedAt: new Date(),
        }).where(eq(businessVerifications.id, application.id));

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
              ? `<p><strong>${application.businessName}</strong> is now open${org.accountNumber ? ` (account ${org.accountNumber})` : ""}.</p><p>PulsePay Team</p>`
              : `<p>We need more information for <strong>${application.businessName}</strong>. Our team will contact you with the details.</p><p>PulsePay Team</p>`,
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


  /*
   * Photos of the PulsePay people the caller has already paid, for the send screen. Scoped to the
   * caller's own saved beneficiaries; see transfers/recipientPhotos.ts for what is and is not shown.
   */
  app.get("/api/transfers/beneficiaries/photos", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const photos = await photosForSavedRecipients(getUserId(req));
      res.setHeader("Cache-Control", "private, max-age=300");
      res.json({ photos });
    } catch (e: any) {
      internalError(res, e, "Failed to load recipient photos");
    }
  });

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

  app.post("/api/transfers/internal", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, requireService("transfers_enabled"), financialLimiter, requireRecentActivity, requireNoLockout, enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("transfer.internal"), async (req: any, res) => {
    try {
      const senderId = getUserId(req);
      const { toUserId, amount, note } = req.body;

      if (!toUserId || !amount) { res.status(400).json({ message: "Recipient and amount required" }); return; }
      if (senderId === toUserId) { res.status(400).json({ message: "Cannot transfer to yourself" }); return; }

      const amountCheck = parseCustomerAmount(amount);
      if (!amountCheck.ok) {
        res.status(400).json({
          code: amountCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message: amountCheck.reason === "MISSING" ? "Invalid amount" : amountCheck.message,
        });
        return;
      }
      const parsed = Number(amountCheck.naira);
      if (parsed < 10) { res.status(400).json({ message: "Minimum transfer is ₦10" }); return; }

      const intPinGate = await checkPinForDebit(senderId, req.body?.pin, {
        biometricAuthorized: consumeBiometricAuthorization(req, "transfer"),
        webauthnAuthorized: consumeWebauthnAuthorization(req, "transfer"),
      });
      if (!intPinGate.ok) { res.status(intPinGate.status).json(intPinGate.body); return; }
      if (req.session) req.session.stepUpVerifiedAt = Date.now();

      const senderWallet = await getOrCreateWallet(senderId);
      const recipientWallet = await storage.getWallet(toUserId);
      if (!recipientWallet) { res.status(404).json({ message: "Recipient wallet not found" }); return; }

      const outcome = await withIdempotency({
        userId: senderId,
        scope: "transfer.internal",
        clientKey: readIdempotencyKey(req),
        request: { toUserId, amount: parsed.toFixed(2), note: note ?? null },
        handler: async () => {
      let senderNewBalance = 0;
      let recipientNewBalance = 0;
      let persistedRef = "";
      let p2pQuote: Awaited<ReturnType<typeof applyP2PTransferFee>> | null = null;
      let p2pFee = 0;
      let p2pTotal = parsed;
      await db.transaction(async (tx) => {
        await assertSpendWithinLimits(tx, {
          userId: senderId,
          walletId: senderWallet.id,
          amount: parsed,
        });

        /*
         * PulsePay-to-PulsePay pricing, as configured by admins (pricing.ts, controls.ts p2p_*).
         * Decided here, after the per-customer spend lock and before the debit, so the free-allowance
         * count cannot be raced. The recipient always receives `parsed`; the fee is the sender's.
         */
        p2pQuote = await applyP2PTransferFee(senderWallet.id, tx);
        p2pFee = p2pQuote.fee;
        p2pTotal = koboToNumber(addKobo(toKobo(parsed), toKobo(p2pFee)));

        const [senderUpdated] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${p2pTotal.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${senderWallet.id} AND ${wallets.balance} >= ${p2pTotal.toFixed(2)}::numeric`)
          .returning();
        if (!senderUpdated) {
          const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, senderWallet.id));
          throw new Error(
            p2pFee > 0
              ? `Insufficient balance. This transfer needs ₦${p2pTotal.toLocaleString()} (amount + ₦${p2pFee.toLocaleString()} PulsePay fee). Available: ₦${parseFloat(existing?.balance || "0").toLocaleString()}`
              : `Insufficient balance. Available: ₦${parseFloat(existing?.balance || "0").toLocaleString()}`,
          );
        }
        senderNewBalance = parseFloat(senderUpdated.balance);
        // The sender's balance after the transfer leg and before the fee leg.
        const afterTransferLeg = koboToNumber(addKobo(toKobo(senderUpdated.balance), toKobo(p2pFee))).toFixed(2);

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
        const inserted = await tx.insert(transactions).values([
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_out", status: "completed", note: note || `Transfer to user`,
            ...runningBalance(afterTransferLeg, parsed.toFixed(2), "DEBIT") },
          { fromWalletId: senderWallet.id, toWalletId: recipientWallet.id, amount: parsed.toFixed(2), type: "transfer_in", status: "completed", note: note || `Transfer received`,
            ...runningBalance(recipientUpdated.balance, parsed.toFixed(2), "CREDIT") },
        ]).returning({ id: transactions.id, ref: transactions.walletTransactionReference });
        persistedRef = inserted[0]?.ref ?? "";

        if (p2pFee > 0) {
          // Its own ledger row, so history, statements and the journal (income:fees) show it.
          await tx.insert(transactions).values({
            fromWalletId: senderWallet.id,
            toWalletId: null,
            amount: p2pFee.toFixed(2),
            type: P2P_FEE_TRANSACTION_TYPE,
            status: "completed",
            note: "PulsePay transfer fee",
            ...runningBalance(senderUpdated.balance, p2pFee.toFixed(2), "DEBIT"),
          });
          await tx.insert(platformRevenue).values({
            type: P2P_FEE_TRANSACTION_TYPE,
            amount: p2pFee.toFixed(2),
            referenceId: String(inserted[0]?.id ?? ""),
            description: `PulsePay transfer fee (${p2pQuote!.feeType}, ${p2pQuote!.usedInWindow} sent in window)`,
          });
        }
      });

      const [senderUser, recipientUser] = await Promise.all([
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, senderId)).then(r => r[0]),
        db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, toUserId)).then(r => r[0]),
      ]);
      const senderName = senderUser?.firstName || "PulsePay User";
      const recipientName = recipientUser?.firstName || "PulsePay User";
      if (senderUser?.email) {
        sendEmail({
          to: senderUser.email,
          subject: `Transfer of ${formatAmount(parsed)} Sent to ${recipientName}`,
          html: transferSentEmailHtml({ firstName: senderName, amount: parsed, recipientName, note: note || "", newBalance: senderNewBalance, reference: persistedRef }),
        }).catch(() => {});
      }
      if (recipientUser?.email) {
        sendEmail({
          to: recipientUser.email,
          subject: `You received ${formatAmount(parsed)} from ${senderName}`,
          html: transferReceivedEmailHtml({ firstName: recipientName, amount: parsed, senderName, note: note || "", newBalance: recipientNewBalance, reference: persistedRef }),
        }).catch(() => {});
      }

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
                fee: p2pFee,
                total: p2pTotal,
                recipient: recipientName,
                destination: "PulsePay Wallet",
                timestamp: new Date().toISOString(),
              },
              pricing: p2pQuote,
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
      if (e?.message === "RECIPIENT_CAP_EXCEEDED") {
        res.status(400).json({
          code: "RECIPIENT_BALANCE_CAP_EXCEEDED",
          message: "This transfer would push the recipient's wallet past the balance limit for their verification tier. Ask them to complete the next KYC tier, or send a smaller amount.",
        });
        return;
      }
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      if (status === 500) { internalError(res, e, "Transfer failed"); return; }
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });

  app.get("/api/transfers/banks", isAuthenticated, async (_req, res) => {
    try {
      if (!transfers.transferProviderEnabled) {
        { res.status(503).json({ message: "The bank list is unavailable right now. Please try again shortly." }); return; }
      }
      const banks = await transfers.getBanks();
      if (!banks.length) {
        console.error("[Banks] 9PSB returned no usable banks — reporting unavailable to the client.");
        res.status(502).json({ message: "Could not load the bank list. Please try again." });
        return;
      }
      res.json(banks);
    } catch (e: any) {
      console.error("[Banks] Failed to fetch from 9PSB:", e.message);
      res.status(502).json({ message: "Could not load the bank list. Please try again." });
    }
  });

  app.post("/api/transfers/resolve-account", isAuthenticated, accountLookupLimiter, async (req: any, res) => {
    try {
      const accountNumber = String(req.body?.accountNumber ?? "").trim();
      const bankCode = req.body?.bankCode ? String(req.body.bankCode).trim() : "";

      if (!/^\d{10}$/.test(accountNumber)) {
        res.status(400).json({ code: "INVALID_ACCOUNT_NUMBER", message: "Enter a 10-digit account number." });
        return;
      }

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
          bankCode: "pulsepay",
          bankName: "PulsePay",
          accountNumber,
          accountName:
            [internal.firstName, internal.lastName].filter(Boolean).join(" ") ||
            internal.accountName ||
            "PulsePay user",
          userId: internal.userId,
          isSelf: self,
          transferType: "internal",
        });
        return;
      }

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
        console.error("[ResolveAccount] Transfer provider not configured — refusing to return a placeholder name.");
        res.status(503).json({
          code: "PROVIDER_UNAVAILABLE",
          message:
            "We could not verify this account right now — please try again shortly. " +
            "Do not proceed until the account name is confirmed.",
        });
        return;
      }

      const verified = await transfers.verifyBankAccount(accountNumber, bankCode);
      const resolvedName = String(verified.accountName ?? "").trim();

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

      console.error("[NameEnquiry] Transfer provider not configured — refusing to return a placeholder name.");
      res.status(503).json({
        message:
          "We could not verify this account right now — please try again shortly. " +
          "Do not proceed until the account name is confirmed.",
        code: "PROVIDER_UNAVAILABLE",
      });
    } catch (e: any) {
      if (e?.code === "ETIMEDOUT") {
        console.error(`[NameEnquiry] provider timeout: ${e?.message}`);
        res.status(504).json({
          code: "PROVIDER_TIMEOUT",
          message:
            "That took too long to confirm. Please try again — " +
            "do not proceed until the account name is confirmed.",
        });
        return;
      }
      res.status(400).json({ message: e.message || "Could not verify account" });
    }
  });


  app.post("/api/transfers/external", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, requireService("transfers_enabled"), financialLimiter, requireRecentActivity, requireNoLockout, enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("transfer.external"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));

      const kycTier = user?.kycTier ?? 0;
      if (kycTier < 1 && !user?.bvnVerified) {
        { res.status(403).json({ code: "KYC_REQUIRED", message: "Please complete BVN verification (KYC Tier 1) before making bank transfers." }); return; }
      }

      const { bankCode, accountNumber, amount, narration } = req.body;
      const accountName = String(req.body?.accountName ?? "").trim();
      if (!bankCode || !accountNumber || !accountName || !amount) {
        { res.status(400).json({ message: "Bank code, account number, account name, and amount are required" }); return; }
      }

      const ownAccount = await storage.getVirtualAccountByNumber(String(accountNumber).trim());
      if (ownAccount) {
        res.status(409).json({
          code: "ACCOUNT_IS_INTERNAL",
          message:
            // Not "and free": whether it is free is an admin setting now (p2p_pricing_mode).
            "This account belongs to a PulsePay customer. Use a PulsePay transfer instead — it arrives instantly.",
          toUserId: ownAccount.user.id,
        });
        return;
      }

      const amountCheck = parseCustomerAmount(amount);
      if (!amountCheck.ok) {
        res.status(400).json({
          code: amountCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message: amountCheck.message,
        });
        return;
      }
      const parsed = Number(amountCheck.naira);
      if (parsed < MINIMUM_TRANSFER_NGN) { res.status(400).json({ code: "BELOW_MINIMUM_TRANSFER", minimumTransferNgn: MINIMUM_TRANSFER_NGN, message: `Minimum transfer amount is ₦${MINIMUM_TRANSFER_NGN}` }); return; }

      const extPinGate = await checkPinForDebit(userId, req.body?.pin, {
        biometricAuthorized: consumeBiometricAuthorization(req, "transfer"),
        webauthnAuthorized: consumeWebauthnAuthorization(req, "transfer"),
      });
      if (!extPinGate.ok) { res.status(extPinGate.status).json(extPinGate.body); return; }
      if (req.session) req.session.stepUpVerifiedAt = Date.now();

      const wallet = await getOrCreateWallet(userId);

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


      const bankName = await resolveRecipientBankName({
        bankCode,
        clientSupplied: req.body.bankName,
        loadBanks: transfers.getBanks,
      });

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
        persistStatuses: [502],
        handler: async () => {
      let TRANSFER_FEE = 0;
      let feeType = "standard";
      let total = parsed;
      let ledgerTxId: number | null = null;
      let ledgerRowReference: string | null = null;
      const transferReference = generatePublicReference();
      const transfer = await db.transaction(async (tx) => {
        await assertSpendWithinLimits(tx, {
          userId,
          walletId: wallet.id,
          amount: parsed,
        });

        const feeResult = await applyTransferFee(userId, parsed, tx);
        TRANSFER_FEE = feeResult.fee;
        feeType = feeResult.feeType;
        total = koboToNumber(addKobo(toKobo(parsed), toKobo(TRANSFER_FEE)));

        const [updated] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} - ${total.toFixed(2)}::numeric` })
          .where(sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${total.toFixed(2)}::numeric`)
          .returning();
        if (!updated) throw new Error(`Insufficient balance. You need ₦${total.toLocaleString()} (amount + ₦${TRANSFER_FEE} fee)`);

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
          publicReference: transferReference,
          gatewayReference: transferReference,
        }).returning();

        await tx.insert(platformRevenue).values({
          type: "transfer_margin",
          amount: TRANSFER_FEE.toFixed(2),
          wholesaleCost: feeResult.wholesaleCost.toFixed(2),
          netMargin: feeResult.netMargin.toFixed(2),
          referenceId: String(t.id),
          description: `Transfer fee (${feeType}, tier: ${feeResult.tierLabel}) from user ${userId}`,
        });

        const [ledgerRow] = await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: total.toFixed(2),
          type: "bank_transfer",
          status: "pending",
          gatewayTransactionReference: transferLedgerReference(t.id),
          note: `Bank transfer to ${accountName} (${accountNumber}) — ${narration || ""}`,
          ...runningBalance(updated.balance, total, "DEBIT"),
        }).returning({ id: transactions.id, ref: transactions.walletTransactionReference });
        ledgerTxId = ledgerRow?.id ?? null;
        ledgerRowReference = ledgerRow?.ref ? String(ledgerRow.ref) : null;

        return t;
      });

      let settled: "completed" | "pending" | "failed" = "pending";
      if (transfers.transferProviderEnabled) {
        try {
          const va = await storage.getVirtualAccount(userId);
          const sourceAccount: string | undefined = va?.accountNumber;

          if (sourceAccount) {
            const result = await transfers.sendMoney({
              amount: parsed,
              reference: transferReference,
              narration: narration || "PulsePay Transfer",
              destinationBankCode: bankCode,
              destinationAccountNumber: accountNumber,
              destinationAccountName: accountName,
              sourceAccountNumber: sourceAccount,
            });
            if (result.status === "FAILED") {
              settled = "failed";
              await storage.autoReverseFailedTransfer(
                transfer.id,
                "The provider rejected the payout at dispatch with a confirmed FAILED response, " +
                  "so no money left PulsePay. Returned automatically.",
              );
            } else {
              settled = result.status === "SUCCESS" ? "completed" : "pending";
              await storage.updateBankTransferStatus(transfer.id, settled, transferReference);
            }
          } else {
            settled = "failed";
            recordProviderFailure("transfers", "sendMoney", {
              message:
                "No provisioned payout account at dispatch — the payout was not attempted. " +
                "The pre-flight check passed, so this is a race, not a mis-provisioned user.",
            });
            await storage.autoReverseFailedTransfer(
              transfer.id,
              "PulsePay had no provisioned payout account for this customer at the moment of " +
                "dispatch, so no request was ever sent to the provider and no money left " +
                "PulsePay. Returned automatically.",
            );
            console.error(
              `[Transfer] Transfer ${transfer.id} had no source account at dispatch — no payout ` +
                `was attempted and the debit was returned automatically.`,
            );
          }
        } catch (mErr: any) {
          console.error("[Transfer] Disbursement error:", mErr.message);
          if (transfers.isRefusedBeforeDispatch(mErr)) {
            let verdict: Awaited<ReturnType<typeof transfers.getDisbursementStatus>> | null = null;
            try {
              verdict = await transfers.getDisbursementStatus(transferProviderReference(transfer));
            } catch (qErr: any) {
              console.error(`[Transfer] Post-refusal TSQ failed for transfer ${transfer.id}:`, qErr?.message);
            }
            if (verdict?.status === "FAILED") {
              settled = "failed";
              const evidence = verdict.providerResponseCode
                ? `9PSB responseCode ${verdict.providerResponseCode}: ${verdict.providerMessage || "no message"}`
                : "the provider has no record of it";
              const outcome = await storage.autoReverseFailedTransfer(
                transfer.id,
                `The provider refused the request before it created a transaction (${mErr?.message ?? "no message"}). ` +
                `Confirmed by a status query: ${evidence}. No money left PulsePay. Returned automatically.`,
              );
              if (outcome && "returned" in outcome) {
                console.error(
                  `[Transfer] Transfer ${transfer.id} was refused before dispatch and confirmed absent at the ` +
                  `provider → \u20A6${outcome.returned} returned to the customer automatically`,
                );
              } else if (outcome) {
                console.error(
                  `[Transfer] Transfer ${transfer.id} was confirmed failed but the automatic return ` +
                  `did not apply → left in the admin refund queue`,
                );
                notifyAdminsTransferNeedsRefund({
                  id: transfer.id,
                  amount: transfer.amount,
                  recipientAccountName: accountName,
                  recipientAccountNumber: accountNumber,
                }).catch(() => {});
              }
            }
          }
        }
      } else if (!isProductionEnv) {
        settled = "completed";
        await storage.updateBankTransferStatus(transfer.id, "completed");
      } else {
        settled = "failed";
        recordProviderFailure("transfers", "sendMoney", {
          message: "No transfer provider is configured in production — payout was not attempted.",
        });
        await storage.autoReverseFailedTransfer(
          transfer.id,
          "No transfer provider is configured, so the payout was never attempted and no money " +
            "left PulsePay. Returned automatically.",
        );
      }

      if (ledgerTxId !== null) {
        await db
          .update(transactions)
          .set({ status: settled })
          .where(eq(transactions.id, ledgerTxId))
          .catch((e) => console.error("[Transfer] Ledger status update failed:", e?.message));
      }

      const updatedWallet = await storage.getWallet(userId);
      const newBalance = parseFloat(updatedWallet?.balance || "0");
      if (user?.email && settled !== "failed") {
        sendEmail({
          to: user.email,
          subject: `Bank Transfer of ${formatAmount(parsed)} to ${accountName} Initiated`,
          html: bankTransferEmailHtml({
            firstName: user.firstName || "there",
            amount: parsed,
            fee: TRANSFER_FEE,
            accountName,
            bankName,
            accountNumber,
            narration: narration || "PulsePay Transfer",
            newBalance,
            transactionId: ledgerTxId,
          }),
        }).catch(() => {});
      }

      db.insert(savedBeneficiaries).values({ userId, accountNumber, accountName, bankCode: bankCode || "external", bankName, transferType: "external", lastUsedAt: new Date(), useCount: 1 })
        .onConflictDoUpdate({ target: [savedBeneficiaries.userId, savedBeneficiaries.accountNumber], set: { accountName, bankCode: bankCode || "external", bankName, transferType: "external", lastUsedAt: new Date(), useCount: sql`${savedBeneficiaries.useCount} + 1` } })
        .catch(() => {});

      const customerFacingRef =
        transfer.publicReference ?? ledgerRowReference ?? null;
          return {
            status: settled === "failed" ? 502 : settled === "pending" ? 202 : 200,
            body: {
              success: settled === "completed",
              transferId: transfer.id,
              status: settled,
              outcome:
                settled === "completed"
                  ? "completed"
                  : settled === "pending"
                    ? "pending_confirmation"
                    : "failed",
              ...(settled === "pending" ? { accepted: true } : {}),
              ...(settled === "failed" ? { code: "TRANSFER_NOT_SENT" } : {}),
              message:
                settled === "completed"
                  ? "Transfer completed successfully"
                  : settled === "failed"
                    ? "The receiving bank refused this transfer, so no money has left PulsePay — " +
                      "we are returning the amount to your balance."
                    : "Transfer initiated — we are confirming it with the receiving bank",
              receipt: {
                reference: customerFacingRef,
                type: "Bank Transfer",
                amount: parsed,
                fee: TRANSFER_FEE,
                total: total,
                status: settled,
                recipient: accountName,
                destination: bankName,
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
      if (status === 500) { internalError(res, e, "Transfer failed"); return; }
      res.status(status).json({ message: e.message || "Transfer failed" });
    }
  });

  app.get("/api/transfers/history", isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const transfers = await storage.getBankTransfers(userId);
    res.json(transfers);
  });


  function toSafeCard(card: any) {
    if (!card) return card;
    const {
      fullCardNumber: _pan,
      fullCardNumberEncrypted: _panEnc,
      cardCvv: _cvv,
      cardPinHash: _pin,
      ...safe
    } = card;
    const state = cardStateOf(card);
    return {
      ...safe,
      hasCardPin: !!card.cardPinHash,
      state,
      stateLabel: cardStateLabel(state, card.status),
      canUnfreeze: stateIsCustomerLiftable(card),
      freezeMessage:
        state === "FROZEN_BY_PULSEPAY" ? unfreezeBlockedMessage(card.freezeReason) : null,
      issuerHoldsPin: cardAdapter.cardPinSupported({
        currency: card.currency,
        issuedBy: (card as { provider?: string | null }).provider ?? null,
      }),
      supportsMerchantTokens: cardAdapter.merchantTokensSupported({
        currency: card.currency,
        issuedBy: (card as { provider?: string | null }).provider ?? null,
      }),
      tapToPayEligible: card.currency === "USD",
    };
  }

  app.get("/api/cards", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const includeArchived = String(req.query.include ?? "") === "archived";
      let cards = await storage.getVirtualCards(userId);

      const pending = cards.filter((c: any) =>
        c.status === "freeze_pending" || c.status === "unfreeze_pending",
      );
      if (pending.length > 0 && pending.length <= MAX_INLINE_CARD_RECONCILES) {
        await Promise.all(
          pending.map(async (c: any) => {
            try {
              await cardLifecycle.retryPendingCard(c.cardId);
            } catch (e: any) {
              console.warn(`[Cards] inline reconcile of ${c.cardId} failed: ${e?.message}`);
            }
          }),
        );
        cards = await storage.getVirtualCards(userId);
      }

      const visible = includeArchived ? cards : cards.filter((c: any) => !c.archivedAt);
      res.json(visible.map(toSafeCard));
    } catch (e: any) {
      internalError(res, e, "Failed to load cards");
    }
  });

  app.get("/api/cards/wallet-provisioning", isAuthenticated, async (_req: any, res) => {
    try {
      res.json({ enabled: await getControlBool("wallet_provisioning_enabled") });
    } catch (e: any) {
      res.json({ enabled: false });
    }
  });

  app.post("/api/cards/:cardId/reveal", isAuthenticated, checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_reveal"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards)
        .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      if (card.status === "terminated") { res.status(403).json({ message: "Card is terminated" }); return; }

      logSecurityEvent("card_credentials_revealed", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/cards/:cardId/reveal",
        details: `Full credentials revealed for card ···${card.maskedNumber?.slice(-4) ?? "????"}`,
      }).catch(() => {});

      let fullNum: string | null = null;
      if (card.fullCardNumberEncrypted) {
        try {
          fullNum = decryptPii(card.fullCardNumberEncrypted);
        } catch {
          console.error(`[VirtualCard] Could not decrypt PAN for ${cardId}`);
          res.status(500).json({
            message: "We could not decrypt your card details. Please contact support.",
            code: "CARD_DECRYPT_FAILED",
          });
          return;
        }
      }

      let cvvVal: string | null = null;
      let billingAddress: CardBillingAddress | null = null;
      try {
        const live = await cardAdapter.getCard(
          cardId,
          (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
          (card as any).provider ?? null,
        );
        cvvVal = (live as any)?.cvv ?? null;
        billingAddress = card.currency === "NGN" ? null : (live?.billingAddress ?? null);
      } catch {
        cvvVal = null;
        billingAddress = null;
      }

      if (!fullNum) {
        console.error(
          `[VirtualCard] Card ${cardId} has no stored PAN and none can be invented. ` +
          "It predates credential storage, or was created while the issuer was unavailable.",
        );
        res.status(409).json({
          message:
            "Full details are not available for this card. Please create a new card — " +
            "we cannot display card details we never received.",
          code: "CARD_DETAILS_UNAVAILABLE",
        });
        return;
      }

      const formatted = fullNum.replace(/\D/g, "").match(/.{1,4}/g)?.join(" ") ?? fullNum;

      res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.set("Pragma", "no-cache");
      res.json({
        fullCardNumber: formatted,
        ...(cvvVal ? { cvv: cvvVal } : {}),
        cvvAvailable: !!cvvVal,
        expiryMonth: card.expiryMonth ?? "12",
        expiryYear: card.expiryYear ?? "2028",
        ...(billingAddress
          ? {
              billingAddress,
              billingAddressLine: formatBillingAddress(billingAddress),
            }
          : {}),
      });
    } catch (e: any) {
      internalError(res, e, "Failed to reveal card details");
    }
  });

  app.get("/api/cards/:cardId/reveal", isAuthenticated, (_req: any, res) => {
    res.status(410).json({
      code: "CARD_REVEAL_METHOD_CHANGED",
      updateRequired: true,
      message:
        "This version of the app cannot show full card details. Update PulsePay to view them.",
    });
  });

  app.get("/api/cards/pricing", isAuthenticated, async (_req: any, res) => {
    try {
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
          USD: {
            amountNgn: maintenance,
            priced: cardFees.formatUsdPrice(pricing.maintenanceUsd),
            everyDays: cardFees.MAINTENANCE_CYCLE_DAYS,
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

  registerOnboardingRoutes(app, isAuthenticated, getUserId);

  app.get("/api/cards/issuance-quote", isAuthenticated, async (req: any, res) => {
    try {
      const raw = String(req.query.currency ?? "USD").toUpperCase();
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
        baseRate: config.baseRate,
        effectiveRate: config.effectiveRate,
        markupRate: config.markupRate,
        spreadIncluded: config.markupRate > 0,
        isActive: config.isActive,
        minFundNgn: config.minFundNgn,
        maxFundNgn: config.maxFundNgn,
        display: `₦${config.effectiveRate.toLocaleString("en-NG", { maximumFractionDigits: 2 })} = $1`,
      };

      if (amountNgn !== null && Number.isFinite(amountNgn) && amountNgn > 0) {
        const quote = cardFx.quoteNgnToUsd(config, amountNgn);
        const limits = cardFx.checkFundingLimits(config, amountNgn, quote.amountUsd);
        body.quote = {
          amountNgn: quote.amountNgn,
          amountUsd: quote.amountUsd,
          effectiveRate: quote.effectiveRate,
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

  app.post("/api/cards/postal-code", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const postalCode = String(req.body?.postalCode ?? req.body?.postal_code ?? "").trim();

      if (!isValidNigerianPostcode(postalCode)) {
        res.status(400).json({
          code: "POSTAL_CODE_INVALID",
          message: "A Nigerian postcode is 6 digits, like 100001.",
        });
        return;
      }

      await db
        .update(users)
        .set({ postalCode, postalCodeSource: "USER_ENTERED", updatedAt: new Date() })
        .where(eq(users.id, userId));

      cardKycSync
        .enqueueAllApprovedTiers(userId, "postcode_supplied")
        .catch(() => {});
      cardKycSync.retryCardKycNow(userId, "postcode_supplied").catch(() => {});

      res.json({ success: true, postalCode });
    } catch (e: any) {
      internalError(res, e, "Could not save your postcode");
    }
  });

  app.post("/api/cards/create", isAuthenticated, checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_create"), idempotent("card.create", fingerprintOf({ body: ["currency", "network", "expectedNgn"] })), requireNoPnd, requireFundingAccount(getUserId), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));


      const [cardToggle] = await db.select().from(cardSettings).where(eq(cardSettings.key, "is_card_system_enabled"));
      if (cardToggle && cardToggle.value === "false") {
        { res.status(503).json({ message: "Card system is temporarily unavailable. Please try again later." }); return; }
      }

      const { currency = "USD" } = req.body;
      const normalizedCurrency = (currency === "NGN" ? "NGN" : "USD") as "NGN" | "USD";

      const requestedNetwork = String(req.body?.network ?? "").trim().toUpperCase();
      if (normalizedCurrency === "USD" && requestedNetwork && !["VISA", "MASTERCARD"].includes(requestedNetwork)) {
        res.status(400).json({
          code: "CARD_NETWORK_INVALID",
          message: "Choose either Visa or Mastercard for a USD card.",
        });
        return;
      }
      const chosenNetwork = normalizedCurrency === "USD" && requestedNetwork ? requestedNetwork : undefined;
      const nameOnCard = `${user?.firstName || ""} ${user?.lastName || ""}`.trim().toUpperCase() || "PULSEPAY USER";

      const eligibility = await cardKycSync.cardEligibilityFor(userId, normalizedCurrency);
      if (!eligibility.eligible) {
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

      if (cardIssuer.cardIssuingConfigured(normalizedCurrency) && !cardAdapter.CARDS_ARE_FABRICATED) {
        try {
          const [fu] = await db.select({ bvnEncrypted: users.bvnEncrypted, dateOfBirth: users.dateOfBirth, dateOfBirthEncrypted: users.dateOfBirthEncrypted, phone: users.phone }).from(users).where(eq(users.id, userId));
          const bvnPlain = fu?.bvnEncrypted ? decryptPii(fu.bvnEncrypted) : "";
          const ensured = await cardIssuer.ensureCardCustomer({
            userId,
            currency: normalizedCurrency,
            profile: {
              firstName: user?.firstName || "", lastName: user?.lastName || "", email: user?.email || "",
              bvn: bvnPlain, dateOfBirth: readDateOfBirth(fu) ?? "", phone: fu?.phone ?? "",
            },
          });
          if (ensured.created) {
            console.log(
              `[Cards] Card-issuer customer created on-demand before card at ${ensured.provider}: ${ensured.customerId}`,
            );
          }
        } catch (err: any) {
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

      const feeWallet = await getOrCreateWallet(userId);
      const issuancePricing = await cardFees.cardPricing(db);
      const issuance = await cardFees.issuanceQuote(db, normalizedCurrency);
      const issuanceFee = issuance.amountNgn;
      const feeLabel = issuance.priced;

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
        const debited = await db.transaction(async (tx) => {
          const [row] = await tx
            .update(wallets)
            .set({ balance: sql`${wallets.balance} - ${issuanceFee.toFixed(2)}::numeric` })
            .where(sql`${wallets.id} = ${feeWallet.id} AND ${wallets.balance} >= ${issuanceFee.toFixed(2)}::numeric`)
            .returning();
          if (!row) return null;
          await tx.insert(transactions).values({
            fromWalletId: feeWallet.id,
            toWalletId: null,
            amount: issuanceFee.toFixed(2),
            type: "card_issuance_fee",
            status: "completed",
            note: `${normalizedCurrency} card issuance fee (${feeLabel})`,
            ...runningBalance(row.balance, issuanceFee.toFixed(2), "DEBIT"),
          });
          return row;
        });
        if (!debited) {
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
      }

      const refundIssuanceFee = async (reason: string) => {
        if (!feeCharged) return;
        try {
          const refund = await storage.creditWallet(
            feeWallet.id,
            issuanceFee,
            `Refund — ${normalizedCurrency} card issuance fee (${reason})`,
            "card_issuance_refund",
          );
          console.log(`[Cards] Refunded ₦${issuanceFee.toFixed(2)} issuance fee to ${userId}: ${reason}`);

          await emailCardCreationFailed({
            userId,
            attemptRef: String(refund.transaction.id),
            refundedNgn: issuanceFee,
            newBalanceNgn: parseFloat(refund.wallet.balance),
            reason,
          }).catch(() => {});
        } catch (refundErr: any) {
          console.error(
            `[Cards] CRITICAL: issuance fee refund FAILED for user ${userId}, amount ₦${issuanceFee.toFixed(2)} — requires manual credit:`,
            refundErr?.message,
          );
        }
      };

      let card;
      try {
        card = await cardAdapter.createCard({ userId, currency: normalizedCurrency, nameOnCard, network: chosenNetwork });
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
          fullCardNumberEncrypted: card.fullCardNumber ? encryptPii(card.fullCardNumber) : undefined,
          expiryMonth: card.expiryMonth,
          expiryYear: card.expiryYear,
          cardType: card.cardType,
          currency: card.currency,
          balance: card.balance,
          nameOnCard,
          status: card.status,
          provider: cardAdapter.CARDS_ARE_FABRICATED
            ? undefined
            : cardIssuer.cardIssuerName(normalizedCurrency),
        } as any);
      } catch (persistErr) {
        await refundIssuanceFee("card record could not be saved");
        throw persistErr;
      }

      if (feeCharged) {
        await db.insert(cardTransactions).values({
          cardId: card.cardId,
          userId,
          amount: normalizedCurrency === "USD" ? (-issuancePricing.issuanceUsd).toFixed(2) : (-issuanceFee).toFixed(2),
          currency: normalizedCurrency,
          type: "FEE",
          status: "SUCCESS",
          description: "Card issuance fee",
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

      void emailCardCreated({
        userId,
        cardId: card.cardId,
        maskedNumber: card.maskedNumber ?? null,
        currency: normalizedCurrency,
        initialBalanceUsd: parseFloat(String(card.balance ?? "0")),
        feeNgn: feeCharged ? issuanceFee : 0,
      });

      res.json({ ...toSafeCard(dbCard), issuanceFeeNgn: feeCharged ? issuanceFee : 0 });
    } catch (e: any) {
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
        res.status(202).json({
          ...safe,
          syncStatus: result.syncStatus,
          message:
            "We've blocked this card in PulsePay and it can't be used for payments. " +
            "We're still confirming this and will keep retrying — " +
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

      if (card.status === "terminated") {
        res.status(409).json({
          message: "This card was permanently terminated and cannot be reactivated. Create a new card instead.",
          code: "CARD_TERMINATED",
        });
        return;
      }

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
        res.status(202).json({
          ...safe,
          syncStatus: result.syncStatus,
          message:
            "Your card is being unfrozen — this is not confirmed yet. " +
            "The card stays protected until they do — please check back shortly.",
        });
        return;
      }

      void emailCardUnfrozen({
        userId,
        cardId,
        episodeKey: `frozen-at-${card.frozenAt?.getTime() ?? "unknown"}`,
        automatic: false,
      });

      res.json({ ...safe, message: cardStatusMessage(result.status) });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.delete("/api/cards/:cardId", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }

      if (card.status === "terminated") {
        res.json(toSafeCard(card));
        return;
      }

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
        const [pendingCard] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
        res.status(202).json({
          ...toSafeCard(pendingCard),
          syncStatus: termination.syncStatus,
          message:
            "This card is now blocked and cannot be used. We're still completing termination with " +
            "this and will keep retrying — our team has been alerted.",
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

  app.post("/api/cards/:cardId/fund", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_fund"), idempotent("card.fund", fingerprintOf({ body: ["amountNgn"], params: ["cardId"] })), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("card.fund"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { amountNgn } = req.body;
      const cardFundCheck = parseCustomerAmount(amountNgn);
      if (!cardFundCheck.ok) {
        res.status(400).json({
          code: cardFundCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message:
            cardFundCheck.reason === "MISSING" ? "Valid amount required" : cardFundCheck.message,
        });
        return;
      }
      const requestedFundNgn = Number(cardFundCheck.naira);

      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      if (card.status === "terminated") { res.status(400).json({ message: "Card is terminated" }); return; }
      if (card.status === "frozen") { res.status(400).json({ message: "Card is frozen. Unfreeze it first." }); return; }

      const wallet = await getOrCreateWallet(userId);

      const cardCurrency: "USD" | "NGN" =
        (card.currency ?? "USD").toUpperCase() === "NGN" ? "NGN" : "USD";

      if (cardCurrency === "NGN") {
        const ngnRefusal = ngnCardMovementRefusal({
          currency: card.currency,
          enabled: await getControlBool(NGN_CARD_MOVEMENT_CONTROL),
        });
        if (ngnRefusal) {
          res.status(NGN_CARD_MOVEMENT_HTTP_STATUS).json(ngnRefusal);
          return;
        }
      }

      const requestedNgn = requestedFundNgn;
      const fxConfig = await cardFx.getFxConfig(db);
      const quote =
        cardCurrency === "NGN"
          ? cardFx.passThroughNgnQuote(requestedNgn)
          : cardFx.quoteNgnToUsd(fxConfig, requestedNgn);

      if (cardCurrency === "USD") {
        const limits = cardFx.checkFundingLimits(fxConfig, requestedNgn, quote.amountUsd);
        if (!limits.ok) {
          res.status(400).json({ code: limits.code, message: limits.message });
          return;
        }
      }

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

      const last4Card = card.maskedNumber?.slice(-4) ?? "????";
      const fundingNote =
        cardCurrency === "NGN"
          ? `Fund NGN card ···${last4Card} — ₦${quote.amountUsd.toLocaleString("en-NG")}`
          : `Fund USD card ···${last4Card} — $${quote.amountUsd.toFixed(2)} at ₦${quote.effectiveRate.toFixed(2)}/$`;
      const { transaction: fundingDebit } = await storage.debitWallet(
        wallet.id,
        requestedNgn,
        fundingNote,
        "card_funding",
        { enforceLimitsForUserId: userId },
      );

      let fundingReceipt: Awaited<ReturnType<typeof cardAdapter.fundCardUsdAtIssuer>>;
      try {
        fundingReceipt = await cardAdapter.fundCardAtIssuer({
          cardId,
          amount: quote.amountUsd,
          currency: cardCurrency,
          issuedBy: (card as any).provider ?? null,
        });
      } catch (issuerErr: any) {
        if (!fundingDefinitelyFailed(issuerErr)) {
          const settlement =
            issuerErr instanceof SwervFundNotSettledError ? issuerErr.settlement : null;
          const reconciliationRow = await cardFundingReconciler.recordIndeterminateFunding({
            cardId,
            userId,
            provider: (card as any).provider ?? null,
            amount: quote.amountUsd,
            currency: cardCurrency,
            amountNgn: requestedNgn,
            walletTransactionId: fundingDebit?.id ?? null,
            providerTransactionId: settlement?.providerTransactionId ?? null,
            providerReference: settlement?.providerReference ?? null,
            providerStatusAtCall: settlement?.providerStatus ?? null,
            reasonAtCall: settlement?.reason ?? issuerErr?.message ?? "no reason reported",
          });
          logSecurityEvent("card_funding_indeterminate", {
            userId,
            severity: "critical",
            ipAddress: getClientIp(req),
            endpoint: "/api/cards/:cardId/fund",
            details:
              `Card ${cardId}: wallet debited ${formatMoney(requestedNgn, "NGN")} for ` +
              `${formatMoney(quote.amountUsd, cardCurrency)} but the issuer ` +
              `outcome is UNKNOWN (${settlement?.reason ?? issuerErr?.message ?? "no reason reported"}). ` +
              `The debit has been KEPT and the card was NOT credited locally, because a refund would ` +
              `double-pay if the issuer did apply it. ` +
              (reconciliationRow
                ? `Queued for automatic reconciliation as row ${reconciliationRow.id} — the reconciler ` +
                  `asks the issuer and either settles it or raises a refund decision.`
                : `The reconciliation row could NOT be written, so this one needs reconciling by hand.`),
          }).catch(() => {});
          recordProviderFailure("card-funding", "fundVirtualCardIndeterminate", issuerErr);
          res.status(202).json({
            code: "FUNDING_CONFIRMING",
            message:
              "We are confirming this funding with the card issuer. Your card balance is " +
              "unchanged for now. Please do not try again — contact support for an update.",
          });
          return;
        }

        try {
          await storage.creditWallet(
            wallet.id,
            requestedNgn,
            `Refund — ${cardCurrency} card funding failed at issuer (···${last4Card})`,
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
        recordProviderFailure(cardIssuer.cardIssuerName(cardCurrency), "fundVirtualCard", issuerErr);
        res.status(502).json({
          code: "ISSUER_REFUSED",
          message: "The card issuer could not complete this funding. You have not been charged.",
        });
        return;
      }

      const fundingIdentity = fundingProviderIdentity({
        providerName: (card as any).provider ?? cardIssuer.cardIssuerName(cardCurrency),
        providerTransactionId: fundingReceipt.providerTransactionId,
        providerReference: fundingReceipt.providerReference,
      });

      let fundingObservationId: number | null = null;

      const updated = await db.transaction(async (tx) => {
        const fundingLog = await observeFundingTransaction(tx, fundingIdentity, {
          cardId,
          userId,
          amount: String(quote.amountUsd),
          currency: cardCurrency,
          type: "CREDIT",
          status: fundingIdentity.providerTransactionId ? "SUCCESS" : "PENDING",
          description:
            cardCurrency === "NGN"
              ? `Fund from wallet — ₦${quote.amountNgn.toLocaleString("en-NG")}`
              : `Fund from ₦${quote.amountNgn.toLocaleString("en-NG")} at ₦${quote.effectiveRate.toFixed(2)}/$`,
          providerRef:
            fundingIdentity.providerTransactionId ?? fundingIdentity.providerReference,
          providerCategory: "FUNDING",
          sourceAmountNgn: quote.amountNgn.toFixed(2),
          fxRate: quote.effectiveRate.toFixed(4),
          fxBaseRate: quote.baseRate.toFixed(4),
          fxMarkupRate: quote.markupRate.toFixed(6),
          fxSpreadNgn: quote.fxSpreadNgn.toFixed(2),
        });
        fundingObservationId = fundingLog.id;

        if (!fundingLog.balanceApplicationClaimed) {
          const [existingCard] = await tx
            .select()
            .from(virtualCards)
            .where(eq(virtualCards.cardId, cardId))
            .limit(1);
          if (!existingCard) throw new Error("Funded card disappeared while recording transaction");
          return existingCard;
        }

        const [u] = await tx.update(virtualCards)
          .set({
            balance: sql`${virtualCards.balance} + ${quote.amountUsd.toFixed(2)}::numeric`,
            updatedAt: new Date(),
            consecutiveDeclines: 0,
            declineReviewRequiredAt: null,
          })
          .where(eq(virtualCards.cardId, cardId))
          .returning();
        if (!u) throw new Error("Funded card disappeared while updating balance");
        return u;
      });

      if (!fundingIdentity.providerTransactionId) {
        const reconciliationRow = await cardFundingReconciler.recordIndeterminateFunding({
          cardId,
          userId,
          provider: (card as any).provider ?? null,
          amount: quote.amountUsd,
          currency: cardCurrency,
          amountNgn: requestedNgn,
          walletTransactionId: fundingDebit?.id ?? null,
          observationCardTransactionId: fundingObservationId,
          providerTransactionId: null,
          providerReference: fundingIdentity.providerReference,
          providerStatusAtCall: "SUCCESS_WITHOUT_TRANSACTION_ID",
          reasonAtCall: "Issuer reported success without the correlation transaction id",
          pendingFxSpreadNgn: cardCurrency === "NGN" ? null : quote.fxSpreadNgn,
        });
        logSecurityEvent("card_funding_indeterminate", {
          userId,
          severity: "critical",
          ipAddress: getClientIp(req),
          endpoint: "/api/cards/:cardId/fund",
          details:
            `Card ${cardId}: issuer reported successful ${formatMoney(quote.amountUsd, cardCurrency)} ` +
            `funding without transaction_id. The wallet debit was kept, the provider reference was ` +
            `preserved, and local relative balance application was withheld to prevent a later webhook ` +
            `from double-crediting. ` +
            (reconciliationRow
              ? `Queued for reconciliation as row ${reconciliationRow.id}.`
              : "The reconciliation row could not be written and requires manual review."),
        }).catch(() => {});
        res.status(202).json({
          code: "FUNDING_CONFIRMING",
          message:
            "We are confirming this funding with the card issuer. Your card balance is " +
            "unchanged for now. Please do not try again — contact support for an update.",
        });
        return;
      }

      if (cardCurrency !== "NGN") {
        await storage.recordRevenue(
          "fx_spread",
          quote.fxSpreadNgn,
          cardId,
          `FX spread on ${formatMoney(quote.amountNgn, "NGN")} → ` +
            `${formatMoney(quote.amountUsd, cardCurrency)} at ` +
            `${formatMoney(quote.effectiveRate, "NGN")}/${currencySymbolFor(cardCurrency)}`,
        );
      }

      void emailCardFunded({
        userId,
        cardId,
        amount: quote.amountUsd,
        currency: cardCurrency,
        newCardBalance: parseFloat(String(updated?.balance ?? "0")),
        reference:
          fundingReceipt.providerTransactionId ??
          `${cardId}:${parseFloat(String(updated?.balance ?? "0")).toFixed(2)}`,
      });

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
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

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

  const cardWithdrawalAmountNgn = async (req: any): Promise<number> => {
    const raw = req.body?.amountUsd ?? req.body?.amountNgn ?? req.body?.amount;
    const amount = parseFloat(String(raw));
    if (!Number.isFinite(amount) || amount <= 0) return NaN;
    if (req.body?.amountUsd === undefined) return amount;
    try {
      const fxConfig = await cardFx.getFxConfig(db);
      return cardFx.quoteUsdToNgn(fxConfig, amount).grossNgn;
    } catch {
      return amount;
    }
  };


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
        minimumUsd: currency === "USD" ? CARD_WITHDRAWAL_MINIMUM_USD : null,
        meetsMinimum: currency !== "USD" || amount >= CARD_WITHDRAWAL_MINIMUM_USD,
        withdrawalPending: (await cardWithdrawal.pendingWithdrawalForCard(cardId)) !== null,
        conversion: quote
          ? {
              amountUsd: quote.amountUsd,
              grossNgn: quote.grossNgn,
              feeNgn: quote.feeNgn,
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

  app.post("/api/cards/:cardId/withdraw", isAuthenticated, requireSignedRequestIfEnrolled(getUserId), checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_withdraw"), idempotent("card.withdraw", fingerprintOf({ body: ["amountUsd", "amountNgn", "amount"], params: ["cardId"] })), enforceKycLimits, enforceComplianceLimits, enforceRecoveryRestriction(getUserId), enforceFraudControls("card.withdraw", cardWithdrawalAmountNgn), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const rawAmount = req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount;
      const declaredCurrency =
        req.body.amountUsd !== undefined ? ("USD" as const)
        : req.body.amountNgn !== undefined ? ("NGN" as const)
        : undefined;
      if (!rawAmount || parseFloat(rawAmount) <= 0) { res.status(400).json({ message: "Valid amount required" }); return; }
      const amount = parseFloat(rawAmount);
      if (!Number.isFinite(amount)) { res.status(400).json({ message: "Valid amount required" }); return; }

      if (declaredCurrency !== "NGN" && amount < CARD_WITHDRAWAL_MINIMUM_USD) {
        res.status(400).json({
          code: "CARD_WITHDRAWAL_BELOW_MINIMUM",
          minimumUsd: CARD_WITHDRAWAL_MINIMUM_USD,
          message: `The smallest amount you can move off a card is $${CARD_WITHDRAWAL_MINIMUM_USD.toFixed(2)}.`,
        });
        return;
      }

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
            res.status(409).json({
              code: "WITHDRAWAL_ALREADY_PENDING",
              message: result.failure.message,
            });
            return;
          case "INSUFFICIENT_CARD_BALANCE":
            res.status(400).json({ message: "Insufficient card balance" });
            return;
          case "NGN_CARD_MOVEMENT_DISABLED":
            res.status(NGN_CARD_MOVEMENT_HTTP_STATUS).json({
              code: result.failure.code,
              message: result.failure.message,
            });
            return;
          case "ISSUER_REFUSED":
            res.status(502).json({ code: "ISSUER_REFUSED", message: result.failure.message });
            return;
          case "ISSUER_INDETERMINATE":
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


  app.post("/api/flutterwave/initialize", isAuthenticated, checkSuspension, financialLimiter, enforceKycLimits, enforceComplianceLimits, enforceFraudControls("wallet.fundCard"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { amount } = req.body;
      const fundCheck = parseCustomerAmount(amount);
      if (!fundCheck.ok) {
        res.status(400).json({
          code: fundCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message: fundCheck.message,
        });
        return;
      }
      if (fundCheck.kobo < 10_000) { res.status(400).json({ message: "Minimum amount is ₦100" }); return; }
      if (fundCheck.kobo > 100_000_000) { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.email) { res.status(400).json({ message: "Email required for card payment" }); return; }

      const reference = `ppay_${userId.slice(0, 8)}_${Date.now()}`;
      const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
      const host = (req.headers["x-forwarded-host"] as string) || req.get("host") || "";
      const callbackUrl = `${proto}://${host}/api/flutterwave/callback`;

      const init = await PaymentService.initializeCardPayment({
        email: user.email,
        amountNgn: Number(fundCheck.naira),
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
      const ref = (req.query.tx_ref || req.query.reference || req.query.trxref) as string;
      const flwStatus = String(req.query.status ?? "").trim().toLowerCase();

      const channelHint = String(req.query.channel ?? "");
      let appReturn = channelHint === "mobile";
      const backToApp = (status: string) => res.redirect(`pulsepay://add-money?status=${status}`);

      if (!ref) return appReturn ? backToApp("error") : res.redirect("/add-funds?error=missing_reference");

      if (flwStatus === "cancelled" || flwStatus === "canceled") {
        return appReturn ? backToApp("cancelled") : res.redirect("/add-funds?error=payment_cancelled");
      }

      const verified = await PaymentService.verifyCardPayment(ref);
      appReturn = appReturn || (verified.metadata as any)?.channel === "mobile";
      if (verified.status !== "success") return appReturn ? backToApp("failed") : res.redirect("/add-funds?error=payment_failed");

      const userId = (verified.metadata?.userId ?? (verified.metadata as any)?.userId) as string | undefined;
      if (!userId) return appReturn ? backToApp("error") : res.redirect("/add-funds?error=invalid_reference");

      const amountNgn = verified.amount;
      const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: ref });

      const wallet = await getOrCreateWallet(userId);
      const inboundFee = await computeInboundFee(amountNgn);
      const netCredit = koboToNumber(subKobo(toKobo(amountNgn), toKobo(inboundFee)));

      try {
        const credited = await storage.creditWallet(wallet.id, netCredit, noteTag, "card_funding", {
          gatewayReference: ref,
          capLimit: await balanceCapForWallet(db, wallet.id),
        });
        await recordCardFundingFee({ reference: ref, grossNgn: amountNgn, inboundFee, netCredit });
        void notifyUser({
          userId,
          title: "Wallet funded",
          body: `₦${netCredit.toLocaleString("en-NG")} has been credited to your wallet by card payment.`,
          type: "success",
          category: "MONEY",
          iconType: "wallet",
          channelId: "transactions",
          data: { url: "/" },
          dedupeKey: `wallet-funded:${ref}`,
        });
        const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
        if (u?.email) {
          void sendEmail({
            to: u.email,
            subject: `Card Funding of ₦${formatAmount(netCredit)} Successful`,
            html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Card Funding", amount: netCredit, description: "Funded via ATM/Debit Card", newBalance: parseFloat(credited.wallet.balance) }),
          }).catch(() => {});
        }
      } catch (err: any) {
        if (isDuplicateCreditMarker(err)) {
          console.log(`[Flutterwave callback] ${ref} already credited via another path`);
        } else if (err?.message === "CAP_EXCEEDED") {
          console.error(`[Flutterwave callback] ⛔ CAP BREACH ref=${ref} user=${userId} — NOT credited, manual reconciliation required.`);
          return appReturn ? backToApp("cap") : res.redirect("/add-funds?error=kyc_balance_cap");
        } else {
          throw err;
        }
      }

      if (appReturn) return backToApp("success");
      res.redirect("/add-funds?success=card");
    } catch (e: any) {
      console.error("[Flutterwave callback]", e);
      if (String(req.query.channel ?? "") === "mobile") return res.redirect("pulsepay://add-money?status=error");
      res.redirect("/add-funds?error=server_error");
    }
  });

  app.get("/api/admin/cards/pci-status", isAdminMiddleware, async (_req, res) => {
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

  app.get("/api/admin/card-settings", isAdminMiddleware, async (_req, res) => {
    const settings = await db.select().from(cardSettings);
    res.json(settings);
  });

  app.patch("/api/admin/card-settings/:key", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { key } = req.params;
      const { value } = req.body;
      if (value === undefined || value === null || String(value).trim() === "") {
        res.status(400).json({ message: "Value required" });
        return;
      }

      const [existing] = await db.select().from(cardSettings).where(eq(cardSettings.key, key));
      const isTierLimit = isTierLimitSettingKey(key);
      if (!existing && !cardFx.isFxSettingKey(key) && !isTierLimit && !isRiskThresholdKey(key)) {
        res.status(404).json({
          message: `Unknown card setting "${key}"`,
          hint: "Compare against GET /api/admin/card-settings.",
        });
        return;
      }

      const isRiskThreshold = isRiskThresholdKey(key);
      const validation = isTierLimit
        ? validateTierLimitSetting(key, value)
        : isRiskThreshold
          ? validateRiskThreshold(key, value)
          : cardFx.validateFxSetting(key, value);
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

  app.get("/api/admin/cards/fx-conversions", isAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/card-transactions", isAdminMiddleware, async (_req, res) => {
    const txs = await db.select().from(cardTransactions).orderBy(desc(cardTransactions.createdAt)).limit(200);
    res.json(txs);
  });


  
  app.post("/api/cards/:cardId/pin/set", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId } = req.params;
      const { pin, transferPin } = req.body;

      if (!pin || !/^\d{4}$/.test(pin)) {
        { res.status(400).json({ message: "Card PIN must be exactly 4 digits." }); return; }
      }

      const [card] = await db.select().from(virtualCards).where(
        and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId))
      );
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }

      const cardPinGate = await checkPinForDebit(userId, transferPin);
      if (!cardPinGate.ok) { res.status(cardPinGate.status).json(cardPinGate.body); return; }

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

      let providerPin: "SET" | "NOT_SUPPORTED";
      try {
        providerPin = await cardAdapter.setCardPin({
          cardId,
          currency: card.currency ?? "USD",
          pin,
          issuedBy: (card as { provider?: string | null }).provider ?? null,
        });
      } catch (issuerErr: any) {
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
      res.json({
        success: true,
        message: "Card PIN set successfully.",
        issuerPin: providerPin,
        weakPinWarning: describePinWeakness(pin),
      });
    } catch (e: any) {
      internalError(res, e, "Failed to set card PIN.");
    }
  });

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
      if (!isCardUsable(card.status)) {
        res.status(403).json({ code: "CARD_NOT_USABLE", message: cardStatusMessage(card.status) });
        return;
      }
      if (!card.cardPinHash) { res.status(400).json({ noPinSet: true, message: "No card PIN set. Please set a PIN first." }); return; }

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

      const [bumped] = await db
        .update(virtualCards)
        .set({ cardPinAttempts: sql`${virtualCards.cardPinAttempts} + 1` })
        .where(eq(virtualCards.cardId, cardId))
        .returning({ cardPinAttempts: virtualCards.cardPinAttempts });
      const newAttempts = bumped?.cardPinAttempts ?? CARD_PIN_ATTEMPT_LIMIT;

      if (newAttempts >= CARD_PIN_ATTEMPT_LIMIT) {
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

  app.patch("/api/cards/:cardId/controls", isAuthenticated, checkSuspension, financialLimiter, requirePinForDebit(getUserId, "card_fund"), async (req: any, res) => {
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
      const [card] = await db.select().from(virtualCards).where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
      if (!card) { res.status(404).json({ message: "Card not found." }); return; }
      if (card.status === "terminated") { res.status(400).json({ message: "Card is terminated." }); return; }

      const tokens = await cardAdapter.getMerchantTokens(
        cardId,
        (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
        (card as any).provider ?? null,
      );
      res.json(tokens);
    } catch (e: any) {
      if (e?.code === "UNSUPPORTED_OPERATION") {
        res.status(501).json({
          code: "NOT_AVAILABLE_FOR_THIS_CARD",
          message:
            "Managing merchant billing access isn't available for this card. You can freeze the " +
            "card to stop all charges on it.",
        });
        return;
      }
      internalError(res, e);
    }
  });

  app.delete("/api/cards/:cardId/merchant-tokens/:tokenId", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { cardId, tokenId } = req.params;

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

      logSecurityEvent("card_token_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: req.path,
        details: `User ${userId} revoked merchant token for "${result.merchantName}" on card ${card.maskedNumber?.slice(-4) ?? "••••"}`,
      });

      res.json({ success: true, merchantName: result.merchantName });
    } catch (e: any) {
      const status = e.message?.includes("not found") ? 404 : 500;
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  app.delete("/api/admin/cards/:cardId/merchant-tokens/:tokenId", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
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


  function maskPAN(raw: string | null | undefined): string {
    if (!raw) return "••••••******••••";
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 13) {
      return `${digits.slice(0, 6)}******${digits.slice(-4)}`;
    }
    if (digits.length >= 4) {
      return `••••••******${digits.slice(-4)}`;
    }
    return "••••••******••••";
  }

  function sanitizeCard(card: any): any {
    if (!card) return card;
    const { cvv, pin, fullPan, trackData, track1, track2, ...safe } = card;
    return {
      ...safe,
      maskedNumber: maskPAN(card.maskedNumber || card.cardNumber || card.pan),
    };
  }

  async function logCardAdminView(req: any, targetUserId: string, detail?: string) {
    const adminId = getUserId(req);
    logSecurityEvent("admin_card_view", {
      userId: adminId,
      ipAddress: getClientIp(req),
      endpoint: req.path,
      details: `Admin ${adminId} viewed card data for user ${targetUserId}${detail ? ": " + detail : ""}`,
    });
  }

  app.get("/api/admin/card-support/search", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { q, type } = req.query as { q: string; type: string };
      if (!q || q.trim().length < 3) { res.status(400).json({ message: "Query must be at least 3 characters." }); return; }

      let txs: any[] = [];
      let cards: any[] = [];

      if (type === "userId" || type === "user") {
        txs = await db.select().from(cardTransactions).where(eq(cardTransactions.userId, q.trim())).orderBy(desc(cardTransactions.createdAt)).limit(50);
        cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, q.trim())).orderBy(desc(virtualCards.createdAt));
        await logCardAdminView(req, q.trim(), `card support search by userId`);
      } else if (type === "txId" || type === "id") {
        const txIdNum = parseInt(q.trim());
        if (!isNaN(txIdNum)) {
          txs = await db.select().from(cardTransactions).where(eq(cardTransactions.id, txIdNum));
          if (txs.length > 0) {
            cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, txs[0].userId));
            await logCardAdminView(req, txs[0].userId, `card support search by txId=${txIdNum}`);
          }
        }
      } else if (type === "rrn" || type === "ref") {
        txs = await db.select().from(cardTransactions).where(eq(cardTransactions.providerRef, q.trim())).orderBy(desc(cardTransactions.createdAt)).limit(10);
        if (txs.length > 0) {
          cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, txs[0].userId));
          await logCardAdminView(req, txs[0].userId, `card support search by RRN=${q.trim()}`);
        }
      } else if (type === "contact") {
        const needle = q.trim().toLowerCase();
        const [match] = await db
          .select({ id: users.id })
          .from(users)
          .where(sql`lower(${users.email}) = ${needle} OR ${users.phone} LIKE ${"%" + needle.replace(/^0/, "") }`)
          .limit(1);
        if (match?.id) {
          txs = await db.select().from(cardTransactions).where(eq(cardTransactions.userId, match.id)).orderBy(desc(cardTransactions.createdAt)).limit(50);
          cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, match.id)).orderBy(desc(virtualCards.createdAt));
          await logCardAdminView(req, match.id, `card support search by contact`);
        }
      } else if (type === "cardId") {
        cards = await db.select().from(virtualCards).where(eq(virtualCards.cardId, q.trim()));
        txs = await db.select().from(cardTransactions).where(eq(cardTransactions.cardId, q.trim())).orderBy(desc(cardTransactions.createdAt)).limit(50);
        if (cards.length > 0) await logCardAdminView(req, cards[0].userId, `card support search by cardId`);
      } else if (type === "last4") {
        const last4 = q.trim().replace(/\D/g, "").slice(-4);
        if (last4.length === 4) {
          cards = await db.select().from(virtualCards).where(sql`${virtualCards.maskedNumber} LIKE ${"%" + last4}`).orderBy(desc(virtualCards.createdAt)).limit(20);
          if (cards.length > 0) {
            const ids = cards.map((c) => c.cardId);
            txs = await db.select().from(cardTransactions).where(inArray(cardTransactions.cardId, ids)).orderBy(desc(cardTransactions.createdAt)).limit(50);
            await logCardAdminView(req, cards[0].userId, `card support search by last4`);
          }
        }
      } else {
        { res.status(400).json({ message: "Invalid search type. Use: userId | txId | rrn | contact | cardId | last4" }); return; }
      }

      const safeCards = cards.map(sanitizeCard);

      const txIds = txs.map(t => t.id).filter(Boolean);
      let disputes: any[] = [];
      if (txIds.length > 0) {
        disputes = await db.select().from(cardChargebacks).where(sql`tx_id = ANY(${sql.raw(`ARRAY[${txIds.join(",")}]::integer[]`)}) OR user_id = ${txs[0]?.userId || ""}`).orderBy(desc(cardChargebacks.createdAt)).limit(20);
      }

      res.json({ transactions: txs, cards: safeCards, disputes });
    } catch (e: any) { internalError(res, e); }
  });


  app.get("/api/admin/card-disputes", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { status, userId } = req.query as { status?: string; userId?: string };
      let query = db.select().from(cardChargebacks).$dynamic();
      if (status) query = query.where(eq(cardChargebacks.status, status));
      if (userId) query = query.where(eq(cardChargebacks.userId, userId));
      const disputes = await query.orderBy(desc(cardChargebacks.createdAt)).limit(100);
      res.json(disputes);
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/card-disputes", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { userId, cardId, txId, rrn, providerRef, reason } = req.body;
      if (!userId || !cardId || !reason) { res.status(400).json({ message: "userId, cardId, and reason are required." }); return; }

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

  app.patch("/api/admin/card-disputes/:id", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/card-transactions/:id/reverse", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      if (!reason) { res.status(400).json({ message: "Reversal reason is required." }); return; }
      const adminId = getUserId(req);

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
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

  app.post(
    "/api/admin/card-transactions/:id/refund-to-card",
    isAdminMiddleware,
    isFinanceAdminMiddleware,
    async (req: any, res) => {
      try {
        const { id } = req.params;
        const reason = String(req.body?.reason ?? "").trim();
        if (!reason) { res.status(400).json({ message: "Refund reason is required." }); return; }
        const adminId = getUserId(req);

        const result = await refundCardTransactionToCard({ txId: parseInt(id), adminId, reason });
        if (!result.ok) {
          switch (result.failure.code) {
            case "NOT_FOUND":
              res.status(404).json({ message: "Card transaction not found." });
              return;
            case "NOT_REFUNDABLE":
              res.status(400).json({ message: "Only a card DEBIT or FEE can be refunded to the card." });
              return;
            case "ALREADY_REVERSED":
              res.status(409).json({ message: "This charge has already been refunded or reversed." });
              return;
            case "CARD_NOT_FOUND":
              res.status(404).json({ message: "The card for this transaction was not found." });
              return;
            case "CARD_NOT_ACTIVE":
              res
                .status(409)
                .json({ message: "This card is terminated and cannot receive a refund. Use a wallet reversal instead." });
              return;
            case "PROVIDER_ID_MISSING":
              res.status(502).json({
                code: "REFUND_RECONCILIATION_REQUIRED",
                message: result.failure.message,
              });
              return;
            case "PROVIDER_FAILED":
              res.status(502).json({
                code: "PROVIDER_FAILED",
                message: `The card provider did not confirm the refund, so nothing was credited: ${result.failure.message}`,
              });
              return;
          }
        }

        await auditLog(req, "CARD_REFUND_TO_CARD", "card_transaction", id, {
          amount: result.amount,
          currency: result.currency,
          providerTransactionId: result.providerTransactionId,
          reason,
          adminId,
        });
        await logCardAdminView(req, result.userId, `refund of card tx #${id} to card: ${reason}`);

        res.json({
          success: true,
          amount: result.amount,
          currency: result.currency,
          providerTransactionId: result.providerTransactionId,
          message: `${result.currency === "USD" ? "$" : "₦"}${result.amount.toLocaleString("en-NG")} refunded to the card at the provider.`,
        });
      } catch (e: any) {
        internalError(res, e, "Something went wrong. Please try again.");
      }
    },
  );


  app.get("/api/vault", isAuthenticated, checkSuspension, async (req: any, res) => {
    const userId = getUserId(req);
    const vaults = await storage.getVaultSavings(userId);
    res.json(vaults);
  });

  app.get("/api/vault/payouts", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rows = await storage.getVaultPayouts(userId);
      const now = new Date();
      res.json(
        rows.map((p) => ({
          id: p.id,
          vaultId: p.vaultId,
          vaultName: p.vaultName,
          gross: Number(p.grossAmount),
          penalty: Number(p.penaltyAmount),
          net: Number(p.netAmount),
          status: p.status,
          requestedAt: p.requestedAt,
          availableAt: p.availableAt,
          creditedAt: p.creditedAt,
          cancelledAt: p.cancelledAt,
          holdMinutes: VAULT_PAYOUT_HOLD_MINUTES,
          minutesRemaining: minutesRemaining(p.availableAt, now),
          cancellable: isCancellable(p, now),
        })),
      );
    } catch (e: any) {
      internalError(res, e, "Could not load your vault withdrawals");
    }
  });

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

      const lock = readLockDays(lockDays);
      if ("error" in lock) { res.status(400).json({ message: lock.error }); return; }

      const target = parseFloat(String(targetAmount));
      if (!Number.isFinite(target) || target <= 0) {
        res.status(400).json({ message: "Enter a savings target greater than zero." }); return;
      }

      const vaultName = String(name).trim();
      if (!vaultName || vaultName.length > 60) {
        res.status(400).json({ message: "Give this vault a name of up to 60 characters." }); return;
      }

      const wallet = await getOrCreateWallet(userId);
      const lockUntil = lock.days > 0 ? new Date(Date.now() + lock.days * 86400000) : undefined;

      const vault = await storage.createVaultSaving({
        userId,
        walletId: wallet.id,
        name: vaultName,
        targetAmount: target,
        lockUntil,
        isLocked: lock.days > 0,
      });
      res.status(201).json(vault);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/vault/:id/deposit", isAuthenticated, idempotent("vault.deposit", fingerprintOf({ body: ["amount"], params: ["id"] })), checkSuspension, requireService("vault_enabled"), requireKycVerified, requireNoLockout, financialLimiter, enforceRecoveryRestriction(getUserId), requirePinForDebit(getUserId, "transfer"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      const { amount } = req.body;
      const depositCheck = parseCustomerAmount(amount);
      if (!depositCheck.ok) {
        res.status(400).json({
          code: depositCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message: depositCheck.reason === "MISSING" ? "Valid amount required" : depositCheck.message,
        });
        return;
      }
      const parsed = Number(depositCheck.naira);

      const updated = await db.transaction(async (tx) => {
        const [vault] = await tx.select().from(vaultSavings).where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)));
        if (!vault) throw new Error("Vault not found or already closed");

        let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId));
        if (!wallet) {
          [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
        }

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

        await tx.insert(transactions).values({
          fromWalletId: wallet.id,
          toWalletId: null,
          amount: parsed.toFixed(2),
          type: "vault_deposit",
          status: "completed",
          note: `Deposit to vault: ${vault.name}`,
          ...runningBalance(updatedWallet.balance, parsed.toFixed(2), "DEBIT"),
        });

        const [updatedVault] = await tx
          .update(vaultSavings)
          .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${parsed.toFixed(2)}::numeric` })
          .where(eq(vaultSavings.id, vaultId))
          .returning();

        if (parseFloat(updatedVault.savedAmount) >= parseFloat(updatedVault.targetAmount)) {
          const [completed] = await tx.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vaultId)).returning();
          return completed;
        }
        return updatedVault;
      });

      res.json(updated);
    } catch (e: any) {
      const status = e.message?.startsWith("Insufficient") ? 400 : 500;
      if (status === 500) { internalError(res, e, "Something went wrong. Please try again."); return; }
      res.status(status).json({ message: e.message || "Something went wrong. Please try again." });
    }
  });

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
        holdMinutes: VAULT_PAYOUT_HOLD_MINUTES,
        settlementNote: `For your security, vault withdrawals arrive about ${VAULT_PAYOUT_HOLD_MINUTES} minutes after you confirm. We'll email you straight away, and you can cancel any time before it lands.`,
        message: quote.isEarlyBreak
          ? `Breaking this lock early means a ${VAULT_EARLY_BREAK_PENALTY_LABEL} penalty of ₦${quote.penalty.toLocaleString("en-NG", { minimumFractionDigits: 2 })}. You'll receive ₦${quote.payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`
          : `Your lock has matured, so there's no penalty. You'll receive the full ₦${quote.payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
      });
    } catch (e: any) {
      internalError(res, e, "Could not price this withdrawal");
    }
  });

  app.post("/api/vault/:id/withdraw", isAuthenticated, idempotent("vault.withdraw", fingerprintOf({ params: ["id"] })), checkSuspension, requireNoPnd, financialLimiter, requirePinForDebit(getUserId, "transfer"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(req.params.id);
      const { vault: updated, penalty, payout, payoutRecord } = await storage.withdrawFromVault(vaultId, userId);

      const u = await storage.getUserById(userId).catch(() => null);
      if (u?.email) {
        const arrivesAt = new Date(payoutRecord.availableAt).toLocaleTimeString("en-NG", {
          hour: "2-digit",
          minute: "2-digit",
        });
        sendEmail({
          to: u.email,
          subject: `Vault withdrawal of ${formatAmount(payout)} — cancel within ${VAULT_PAYOUT_HOLD_MINUTES} minutes if this wasn't you`,
          html: vaultWithdrawalScheduledEmailHtml({
            firstName: u.firstName || "there",
            vaultName: updated.name,
            gross: Number(payoutRecord.grossAmount),
            penalty,
            net: payout,
            holdMinutes: VAULT_PAYOUT_HOLD_MINUTES,
            arrivesAt,
          }),
        }).catch(() => {});
      }

      res.json({
        vault: updated,
        penalty,
        payout,
        settlement: {
          payoutId: payoutRecord.id,
          status: payoutRecord.status,
          holdMinutes: VAULT_PAYOUT_HOLD_MINUTES,
          requestedAt: payoutRecord.requestedAt,
          availableAt: payoutRecord.availableAt,
          minutesRemaining: minutesRemaining(payoutRecord.availableAt),
          cancellable: isCancellable(payoutRecord),
          message: `${formatAmount(payout)} will reach your wallet in about ${VAULT_PAYOUT_HOLD_MINUTES} minutes. You can cancel any time before then and the full ${formatAmount(Number(payoutRecord.grossAmount))} goes back into your vault.`,
        },
      });
    } catch (e: any) {
      const msg = e.message || "Failed to withdraw";
      const status = msg.includes("not found") || msg.includes("already withdrawn")
        ? 404
        : /nothing to withdraw/i.test(msg)
          ? 400
          : 500;
      res.status(status).json({ message: msg });
    }
  });

  app.post(
    "/api/vault/:id/close",
    isAuthenticated,
    idempotent("vault.close", fingerprintOf({ params: ["id"] })),
    checkSuspension,
    financialLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const vaultId = parseInt(String(req.params.id), 10);
        if (!Number.isFinite(vaultId)) {
          res.status(400).json({ message: "Invalid vault id" });
          return;
        }

        const closed = await storage.closeEmptyVault(vaultId, userId);
        res.json({
          vault: closed,
          message: `${closed.name} has been closed.`,
        });
      } catch (e: any) {
        const msg = e.message || "Could not close this vault";
        const status = msg.includes("not found")
          ? 404
          : /still holds money|withdrawal in progress/i.test(msg)
            ? 409
            : 500;
        res.status(status).json({ message: msg });
      }
    },
  );

  app.post("/api/vault/payouts/:id/cancel", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const payoutId = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(payoutId)) { res.status(400).json({ message: "Invalid payout id" }); return; }

      const { payout, vault } = await storage.cancelVaultPayout(payoutId, {
        userId,
        cancelledBy: "customer",
      });

      const u = await storage.getUserById(userId).catch(() => null);
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `Vault withdrawal cancelled — ${formatAmount(Number(payout.grossAmount))} is back in your vault`,
          html: vaultWithdrawalCancelledEmailHtml({
            firstName: u.firstName || "there",
            vaultName: payout.vaultName ?? vault.name,
            gross: Number(payout.grossAmount),
          }),
        }).catch(() => {});
      }

      res.json({
        payout: { id: payout.id, status: payout.status, cancelledAt: payout.cancelledAt },
        vault,
        restored: Number(payout.grossAmount),
        message: `${formatAmount(Number(payout.grossAmount))} is back in ${payout.vaultName ?? vault.name}. No penalty was charged.`,
      });
    } catch (e: any) {
      const msg = e.message || "Could not cancel this withdrawal";
      const status = msg.includes("not found")
        ? 404
        : /already been paid|window|no longer pending/i.test(msg)
          ? 409
          : 500;
      res.status(status).json({ message: msg });
    }
  });


  app.get("/api/vault/:id/auto-fund", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const vaultId = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(vaultId)) { res.status(400).json({ message: "Invalid vault id" }); return; }

      const [schedule] = await db
        .select()
        .from(vaultAutoFundSchedules)
        .where(and(
          eq(vaultAutoFundSchedules.vaultId, vaultId),
          eq(vaultAutoFundSchedules.userId, userId),
          sql`${vaultAutoFundSchedules.status} <> ${AUTOFUND_CANCELLED}`,
        ))
        .limit(1);

      const occurrences = await db
        .select()
        .from(vaultAutoFundOccurrences)
        .where(and(
          eq(vaultAutoFundOccurrences.vaultId, vaultId),
          eq(vaultAutoFundOccurrences.userId, userId),
        ))
        .orderBy(desc(vaultAutoFundOccurrences.scheduledFor))
        .limit(30);

      let stoppedSchedule: {
        amountKobo: number;
        frequency: string;
        executionDay: number | null;
        executionHour: number;
        executionMinute: number;
        cancelledReason: string | null;
        stoppedAt: Date | null;
      } | null = null;

      if (!schedule) {
        const [stopped] = await db
          .select()
          .from(vaultAutoFundSchedules)
          .where(and(
            eq(vaultAutoFundSchedules.vaultId, vaultId),
            eq(vaultAutoFundSchedules.userId, userId),
            eq(vaultAutoFundSchedules.status, AUTOFUND_CANCELLED),
          ))
          .orderBy(desc(vaultAutoFundSchedules.updatedAt))
          .limit(1);

        if (stopped) {
          stoppedSchedule = {
            amountKobo: stopped.amountKobo,
            frequency: stopped.frequency,
            executionDay: stopped.executionDay,
            executionHour: stopped.executionHour,
            executionMinute: stopped.executionMinute ?? 0,
            cancelledReason: stopped.cancelledReason,
            stoppedAt: stopped.updatedAt ?? null,
          };
        }
      }

      res.json({ schedule: schedule ?? null, stoppedSchedule, occurrences });
    } catch (e: any) {
      console.error("[VaultAutoFund] schedule read failed:", e?.message || e);
      res.status(500).json({ message: "Could not load the funding schedule" });
    }
  });

  app.post(
    "/api/vault/:id/auto-fund",
    isAuthenticated,
    idempotent("vault.autofund.create", fingerprintOf({ body: ["amount", "frequency", "executionDay", "executionHour", "executionMinute"], params: ["id"] })),
    checkSuspension,
    requireService("vault_enabled"),
    requireKycVerified,
    requireNoLockout,
    financialLimiter,
    enforceRecoveryRestriction(getUserId),
    requirePinForDebit(getUserId, "transfer"),
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const vaultId = parseInt(String(req.params.id), 10);
        if (!Number.isFinite(vaultId)) { res.status(400).json({ message: "Invalid vault id" }); return; }

        const amountKobo = tryToKobo(req.body?.amount);
        if (amountKobo === null || amountKobo <= 0) {
          res.status(400).json({ message: "Enter an amount greater than zero." });
          return;
        }

        const cadence = validateCadence({
          frequency: String(req.body?.frequency ?? ""),
          executionDay: req.body?.executionDay ?? null,
          executionHour: req.body?.executionHour ?? null,
          executionMinute: req.body?.executionMinute ?? 0,
        });
        if (!cadence.ok) { res.status(400).json({ message: cadence.message }); return; }

        const now = new Date();
        const startDate = req.body?.startDate ? new Date(String(req.body.startDate)) : now;
        if (Number.isNaN(startDate.getTime())) {
          res.status(400).json({ message: "Start date is not a valid date." });
          return;
        }
        const endDate = req.body?.endDate ? new Date(String(req.body.endDate)) : null;
        if (endDate && Number.isNaN(endDate.getTime())) {
          res.status(400).json({ message: "End date is not a valid date." });
          return;
        }
        if (endDate && endDate.getTime() <= startDate.getTime()) {
          res.status(400).json({ message: "The end date must be after the start date." });
          return;
        }

        // Delegated to the service so that the Vault screen and Fin take the SAME path: identical
        // validation, identical constraints, and identical configuration history. A second
        // implementation for Fin would drift, and the first thing to drift would be a validation rule.
        const wallet = await getOrCreateWallet(userId);
        const created = await createAutoFundSchedule({
          userId,
          vaultId,
          walletId: wallet.id,
          amountKobo,
          cadence: {
            frequency: String(req.body?.frequency ?? ""),
            executionDay: req.body?.executionDay ?? null,
            executionHour: req.body?.executionHour ?? null,
            executionMinute: req.body?.executionMinute ?? 0,
          },
          startDate,
          endDate,
          changedBy: "customer",
          now,
        });

        res.status(201).json({ schedule: created });
      } catch (e: any) {
        const msg = String(e?.message || "Could not set up automatic funding");
        if (e?.code === "23505") {
          res.status(409).json({
            message: "This vault already has automatic funding set up. Edit or cancel it first.",
          });
          return;
        }
        if (msg === FLEXIBLE_VAULT_AUTOFUND_MESSAGE) {
          res.status(409).json({ code: "AUTOFUND_FLEXIBLE_VAULT", message: msg });
          return;
        }
        const status = /not found|already closed/i.test(msg)
          ? 404
          : /reached its target/i.test(msg)
            ? 409
            : 400;
        res.status(status).json({ message: msg });
      }
    },
  );

  app.patch(
    "/api/vault/auto-fund/:id",
    isAuthenticated,
    checkSuspension,
    requireService("vault_enabled"),
    requireNoLockout,
    financialLimiter,
    requirePinForDebit(getUserId, "transfer"),
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const scheduleId = parseInt(String(req.params.id), 10);
        if (!Number.isFinite(scheduleId)) { res.status(400).json({ message: "Invalid schedule id" }); return; }

        // Same service as the create path, for the same reason — and this is the call that makes an
        // edit preserve what it replaced instead of overwriting it.
        const updated = await updateAutoFundSchedule({
          userId,
          scheduleId,
          amountKobo: req.body?.amount === undefined ? undefined : tryToKobo(req.body.amount),
          frequency: req.body?.frequency === undefined ? undefined : String(req.body.frequency),
          executionDay: req.body?.executionDay,
          executionHour: req.body?.executionHour,
          executionMinute: req.body?.executionMinute,
          endDate:
            req.body?.endDate === undefined
              ? undefined
              : req.body.endDate === null
                ? null
                : new Date(String(req.body.endDate)),
          changedBy: "customer",
        });

        res.json({ schedule: updated });
      } catch (e: any) {
        const msg = String(e?.message || "Could not update the funding schedule");
        res.status(/not found/i.test(msg) ? 404 : 400).json({ message: msg });
      }
    },
  );

  app.post(
    "/api/vault/auto-fund/:id/:action",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    async (req: any, res) => {
      try {
        const userId = getUserId(req);
        const scheduleId = parseInt(String(req.params.id), 10);
        const action = String(req.params.action);
        if (!Number.isFinite(scheduleId)) { res.status(400).json({ message: "Invalid schedule id" }); return; }
        if (action !== "pause" && action !== "resume" && action !== "cancel") {
          res.status(404).json({ message: "Endpoint not found" });
          return;
        }

        // Delegated so a pause, resume or cancel records a configuration version too. A status
        // change alters no field a diff would reveal, so without a version written at the moment it
        // happens, "when did I pause this" is unanswerable.
        const updated = await setAutoFundStatus({
          userId,
          scheduleId,
          action,
          cancelledReason: action === "cancel" ? "customer" : null,
          changedBy: "customer",
        });

        res.json({ schedule: updated });
      } catch (e: any) {
        const msg = String(e?.message || "Could not update the funding schedule");
        const status = /not found/i.test(msg) ? 404 : /already been cancelled|closed/i.test(msg) ? 409 : 400;
        res.status(status).json({ message: msg });
      }
    },
  );

  app.get("/api/vault/auto-fund/limits", isAuthenticated, async (_req, res) => {
    res.json({
      frequencies: ["daily", "weekly", "monthly"],
      maxMonthlyDay: MAX_MONTHLY_DAY,
      weeklyDays: { min: 1, max: 7, mondayIs: 1 },
      timezone: "Africa/Lagos",
    });
  });


  app.get("/api/admin/revenue", isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const rows = await db.select().from(platformRevenue).orderBy(desc(platformRevenue.createdAt)).limit(200);
      const [totals] = await db
        .select({
          gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
          net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
          settlement: sql<string>`coalesce(sum(${platformRevenue.wholesaleCost}), 0)`,
          count: sql<number>`count(*)::int`,
        })
        .from(platformRevenue);

      const gross = Number(totals?.gross ?? 0);
      const net = Number(totals?.net ?? 0);
      const cost = gross - net;
      res.json({
        rows,
        rowsAreRecentSample: true,
        totalRowCount: Number(totals?.count ?? 0),
        total: gross.toFixed(2),
        totalGross: gross.toFixed(2),
        totalWholesaleCost: cost.toFixed(2),
        totalNetMargin: net.toFixed(2),
        totalProviderSettlement: Number(totals?.settlement ?? 0).toFixed(2),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/financial-position", isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      res.json(await financialPosition());
    } catch (e: any) {
      console.error("[GET /api/admin/financial-position] Error:", e?.message);
      res.status(500).json({ message: "Could not compute the financial position." });
    }
  });


  app.get("/api/admin/revenue/analytics", isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const txRows = await db
        .select({ type: transactions.type, amount: transactions.amount, status: transactions.status, createdAt: transactions.createdAt })
        .from(transactions)
        .where(and(
          gte(transactions.createdAt, thirtyDaysAgo),
          eq(transactions.status, "completed"),
          sql`${transactions.type} <> 'transfer_in'`,
        ));

      const dailyMap: Record<string, { date: string; volume: number; count: number }> = {};
      for (let i = 29; i >= 0; i--) {
        const d = new Date(); d.setDate(d.getDate() - i);
        const key = d.toISOString().slice(0, 10);
        dailyMap[key] = { date: key, volume: 0, count: 0 };
      }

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

      const revenueRows = await db
        .select({ amount: platformRevenue.amount, wholesaleCost: platformRevenue.wholesaleCost, netMargin: platformRevenue.netMargin })
        .from(platformRevenue)
        .where(gte(platformRevenue.createdAt, thirtyDaysAgo));
      const totalRevenue = koboToNumber(sumKobo(revenueRows.map((r) => r.amount)));
      const totalProfit = koboToNumber(
        sumKobo(revenueRows.map((r) => (r.netMargin != null ? r.netMargin : r.amount))),
      );
      const providerSettlement = koboToNumber(sumKobo(revenueRows.map((r) => r.wholesaleCost)));
      const totalProviderCost = koboToNumber(subKobo(toKobo(totalRevenue), toKobo(totalProfit)));

      res.json({
        daily: Object.values(dailyMap),
        services: Object.entries(serviceMap).map(([name, volume]) => ({ name, volume: Math.round(volume) })).sort((a, b) => b.volume - a.volume),
        summary: {
          totalVolume: Math.round(totalVolume),
          totalCount,
          totalRevenue: Math.round(totalRevenue),
          totalProviderCost: Math.round(totalProviderCost),
          providerSettlement: Math.round(providerSettlement),
          totalProfit: Math.round(totalProfit),
          avgTransaction: totalCount > 0 ? Math.round(totalVolume / totalCount) : 0,
        },
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });


  app.get("/api/admin/diag/security-config", isAdminMiddleware, async (_req, res) => {
    res.json(computeSecurityConfig(
      process.env,
      {
        enabled: flutterwave.flutterwaveEnabled,
        isLive: flutterwave.flutterwaveIsLive,
      },
      {
        enabled: paymentConfig.swerv.enabled,
        isLive: paymentConfig.swerv.isLive,
      },
      {
        provider: StorageService.providerName,
        durable: StorageService.isDurable,
      },
    ));
  });

  app.get("/api/admin/controls", isAdminMiddleware, async (_req, res) => {
    try {
      const controls = await storage.getAllControls();
      res.json(controls);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/controls/:key", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { key } = req.params;
      const { value, description } = req.body;
      if (value === undefined || value === null) { res.status(400).json({ message: "value is required" }); return; }
      if (!isControlKey(key)) {
        res.status(400).json({ message: `Unknown control key "${key}"`, validKeys: CONTROL_KEYS });
        return;
      }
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
      const requested = String((req.query.placement as string) ?? "").trim().toLowerCase();
      const placement = requested === "support" || requested === "home" ? requested : undefined;

      const banners = await storage.getActiveBanners(placement);
      res.setHeader("Cache-Control", "public, max-age=120, s-maxage=120, stale-while-revalidate=300");
      res.json(banners);
    } catch (e: any) {
      internalError(res, e);
    }
  });


  app.get("/api/admin/banners", isAdminMiddleware, async (_req, res) => {
    try {
      res.json(await storage.getAllBanners());
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/banner-destinations", isAdminMiddleware, async (_req, res) => {
    res.json({ ctaTypes: BANNER_CTA_TYPES, destinations: BANNER_DESTINATIONS });
  });

  app.post("/api/admin/banners", isAdminMiddleware, async (req: any, res) => {
    try {
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, placement, ctaType, ctaDestination } = req.body;
      if (!imageUrl && !title) { res.status(400).json({ message: "Either an image or a title is required." }); return; }
      const ctaProblem = validateBannerCta({ ctaType, ctaDestination, ctaUrl, ctaText });
      if (ctaProblem) { res.status(400).json({ message: ctaProblem }); return; }
      const adminId = getUserId(req);
      const banner = await storage.createBanner({
        title: title || "",
        message: message || "",
        bgColor: bgColor || "#6366f1",
        textColor: textColor || "#ffffff",
        imageUrl, ctaText, ctaUrl, createdBy: adminId,
        ctaType: typeof ctaType === "string" ? ctaType : "url",
        ctaDestination: ctaType === "screen" ? String(ctaDestination) : null,
        placement: placement === "support" ? "support" : "home",
      });
      await auditLog(req, "BANNER_CREATE", "banner", String(banner.id), { title: title || "(image banner)", placement: banner.placement });
      res.status(201).json(banner);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/billers/brands", async (_req, res) => {
    try {
      const brands = await billerBrandService.listBrands();
      res.setHeader("Cache-Control", "public, max-age=600");
      res.json({ brands });
    } catch (e: any) {
      console.error("[BillerBrands] list failed:", e?.message);
      res.setHeader("Cache-Control", "no-store");
      res.json({ brands: [] });
    }
  });

  app.get("/api/billers/discounts", isAuthenticated, async (_req: any, res) => {
    try {
      res.json({ rules: customerFacingDiscountRules(await getDiscountRules()) });
    } catch (e: any) {
      res.json({ rules: {} });
    }
  });

  app.get("/api/bills/catalogue", isAuthenticated, async (req: any, res) => {
    const kind = String(req.query?.kind ?? "").toLowerCase();
    if (kind !== "cable" && kind !== "electricity") {
      res.status(400).json({ message: "kind must be 'cable' or 'electricity'." });
      return;
    }
    try {
      const catalogue = await customerCatalogue(kind);
      if (!catalogue) {
        res.status(503).json({
          code: "CATALOGUE_UNAVAILABLE",
          message: "We couldn't load the package list. Please try again shortly.",
        });
        return;
      }
      res.setHeader("Cache-Control", "private, max-age=300");
      res.json(catalogue);
    } catch (e: any) {
      console.error("[BillerCatalogue] endpoint failed:", e?.message);
      res.status(503).json({
        code: "CATALOGUE_UNAVAILABLE",
        message: "We couldn't load the package list. Please try again shortly.",
      });
    }
  });

  app.get("/api/bills/utility-fee", isAuthenticated, async (req: any, res) => {
    const kind = String(req.query?.kind ?? "").toLowerCase();
    const biller = typeof req.query?.biller === "string" ? req.query.biller.trim() : "";
    if (kind !== "cable" && kind !== "electricity") {
      res.status(400).json({ message: "kind must be 'cable' or 'electricity'." });
      return;
    }
    if (!biller) {
      res.status(400).json({ message: "biller is required." });
      return;
    }
    try {
      const fee = await computeUtilityConvenienceFee(kind, biller);
      res.setHeader("Cache-Control", "private, max-age=60");
      res.json({ fee });
    } catch (e: any) {
      console.error("[UtilityFee] could not read the convenience fee:", e?.message);
      res.status(503).json({ code: "FEE_UNAVAILABLE", message: "Could not load the service fee." });
    }
  });

  app.post("/api/bills/verify-customer", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const schema = z.object({
        kind: z.enum(["electricity", "cable", "broadband"]),
        productKey: z.string().trim().min(1).max(120),
        customerId: z.string().trim().min(4).max(40),
        itemId: z.string().trim().max(120).optional(),
      });
      const input = schema.parse(req.body);
      const outcome = await bills.verifyBillerCustomer(input);
      res.json(outcome);
    } catch (e: any) {
      if (e?.issues) {
        res.status(400).json({ status: "unavailable", reason: "Enter a valid number." });
        return;
      }
      res.json({ status: "unavailable", reason: "Verification is unavailable right now." });
    }
  });

  app.get("/api/admin/billers/data-plans", isAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/billers/discounts", isAdminMiddleware, async (_req: any, res) => {
    try {
      res.json({ rules: await getDiscountRules() });
    } catch (e: any) {
      internalError(res, e, "Could not load discount rules");
    }
  });

  app.put("/api/admin/billers/discounts", isAdminMiddleware, async (req: any, res) => {
    try {
      const requested = req.body?.rules ?? {};
      const saved = await setDiscountRules(requested);
      const rejectedKinds = ["cable", "electricity"].filter((kind) => {
        const table = (requested as Record<string, unknown>)?.[kind];
        return !!table && typeof table === "object" && Object.keys(table as object).length > 0;
      });
      await auditLog(req, "BILLER_DISCOUNTS_UPDATE", "bank_control", "biller_instant_discounts", {
        saved,
        ...(rejectedKinds.length > 0 ? { rejectedKinds } : {}),
      });
      res.json({
        rules: saved,
        ...(rejectedKinds.length > 0
          ? {
              rejectedKinds,
              message:
                "Cable and electricity discounts are not applied at checkout and were not saved. " +
                "To add a charge to a utility bill, use the utility convenience fee on the Kill Switches tab.",
            }
          : {}),
      });
    } catch (e: any) {
      internalError(res, e, "Could not save discount rules");
    }
  });

  app.get("/api/admin/billers/brands", isAdminMiddleware, async (_req: any, res) => {
    try {
      const rows = await db
        .select()
        .from(billerBrands)
        .orderBy(asc(billerBrands.kind), asc(billerBrands.sortOrder));
      res.json({
        brands: rows,
        provider: {
          logoLinkConfigured: brandLogo.brandfetchEnabled,
          brandApiConfigured: brandLogo.brandApiConfigured,
        },
      });
    } catch (e: any) {
      internalError(res, e, "Could not load biller brands");
    }
  });

  app.patch("/api/admin/billers/brands/:billerId", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/billers/brands/refresh", isAdminMiddleware, async (req: any, res) => {
    try {
      const outcome = await billerBrandService.refreshBrandLogos({ force: true });
      await auditLog(req, "BILLER_BRAND_REFRESH", "biller_brand", "all", outcome);
      res.json(outcome);
    } catch (e: any) {
      internalError(res, e, "Could not refresh biller logos");
    }
  });


  app.get("/api/admin/cards/merchants", isAdminMiddleware, async (req: any, res) => {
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

  app.patch("/api/admin/cards/merchants/:merchantKey", isAdminMiddleware, async (req: any, res) => {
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
      if (e?.code === "LOGO_URL_NOT_HTTPS" || e?.code === "MERCHANT_LABEL_REQUIRED") {
        res.status(400).json({ message: e.message, code: e.code });
        return;
      }
      internalError(res, e, "Could not update that merchant");
    }
  });

  app.post("/api/admin/cards/merchants/resolve", isAdminMiddleware, async (req: any, res) => {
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

  app.patch("/api/admin/banners/:id", isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      const { title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive, placement, ctaType, ctaDestination } = req.body;
      if (ctaType !== undefined || ctaDestination !== undefined) {
        const ctaProblem = validateBannerCta({
          ctaType: ctaType ?? "screen",
          ctaDestination,
          ctaUrl,
          ctaText,
        });
        if (ctaProblem) { res.status(400).json({ message: ctaProblem }); return; }
      }
      const updated = await storage.updateBanner(id, {
        title, message, bgColor, textColor, imageUrl, ctaText, ctaUrl, isActive,
        ...(ctaType !== undefined ? { ctaType: String(ctaType) } : {}),
        ...(ctaType !== undefined
          ? { ctaDestination: ctaType === "screen" ? String(ctaDestination) : null }
          : ctaDestination !== undefined
            ? { ctaDestination: String(ctaDestination) }
            : {}),
        ...(placement === "support" || placement === "home" ? { placement } : {}),
      });
      await auditLog(req, "BANNER_UPDATE", "banner", String(id), req.body);
      res.json(updated);
    } catch (e: any) {
      if (e?.message === "Banner not found") { res.status(404).json({ message: "Banner not found" }); return; }
      internalError(res, e, "Failed to update banner");
    }
  });

  app.delete("/api/admin/banners/:id", isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      await storage.deleteBanner(id);
      await auditLog(req, "BANNER_DELETE", "banner", String(id));
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/banners/:id/activate", isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      await storage.setActiveBanner(id);
      await auditLog(req, "BANNER_ACTIVATE", "banner", String(id));
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.patch("/api/admin/banners/deactivate/all", isAdminMiddleware, async (req: any, res) => {
    try {
      await storage.setActiveBanner(0);
      await auditLog(req, "BANNER_DEACTIVATE_ALL", "banner");
      res.json({ success: true });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/integrations/status", isAdminMiddleware, async (_req, res) => {
    const ipWhitelistEnabled = process.env.WEBHOOK_IP_ALLOWLIST_ENABLED === "true";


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
      cardIssuer: {
        enabled: paymentConfig.swerv.enabled,
        role: "virtual cards — USD and NGN issuance, freeze/unfreeze/terminate",
        mode: paymentConfig.swerv.isLive ? "production" : "sandbox",
        fabricatingCards: cardAdapter.CARDS_ARE_FABRICATED,
        webhookPath: "/api/webhooks/swerv",
        liveHealthCheck: "GET /api/admin/diag/swerv",
      },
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


  app.get("/api/admin/audit-trails", isAdminMiddleware, async (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 200, 500);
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

      const trailStaffIds = await staffIdsForUsers(trails.map((t) => t.adminId)).catch(() => new Map());

      const INTERNAL_DETAIL_FIELDS = ["reviewedBy", "adminId", "userId", "targetId", "updatedBy"];
      const shaped = trails.map(t => {
        const fullName = [t.actorFirstName, t.actorLastName].filter(Boolean).join(" ").trim();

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
          actorEmail: fullName ? (t.actorEmail || t.adminEmail || null) : null,
          actorStaffId: trailStaffIds.get(t.adminId) ?? null,
        };
      });

      res.json(shaped);
    } catch (e: any) {
      internalError(res, e);
    }
  });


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

  app.get("/api/users/by-account", isAuthenticated, checkSuspension, accountLookupLimiter, async (req: any, res) => {
    try {
      const { accountNumber } = req.query;
      if (!accountNumber || String(accountNumber).length < 10) {
        { res.status(400).json({ message: "Account number must be at least 10 digits" }); return; }
      }
      const ownerId = await storage.resolveAccountOwner(String(accountNumber));
      const result = ownerId ? await storage.getVirtualAccountByNumber(String(accountNumber)) : undefined;
      if (!result) { res.status(404).json({ message: "No PulsePay user found with that account number" }); return; }
      const callerId = getUserId(req);
      if (result.user.id === callerId) {
        { res.status(400).json({ message: "You cannot transfer to yourself" }); return; }
      }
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

  (function startVaultCron() {
    let running = false;

    async function runSweep(trigger: string) {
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

    void runSweep("boot");
    setInterval(() => void runSweep("hourly"), 60 * 60 * 1000);
    console.log("[VaultSweep] Started — checking every hour");
  })();

  (function startVaultPayoutSettlement() {
    let running = false;

    async function runSettlement(trigger: string): Promise<void> {
      if (running) return;
      running = true;
      try {
        const outcome = await settleDuePayouts();
        if (outcome.scanned > 0) {
          console.log(
            `[VaultSettle] ${trigger}: ${outcome.credited} credited (₦${outcome.creditedAmount.toFixed(2)}), ` +
              `${outcome.skipped} already settled or cancelled, ${outcome.failed} failed of ${outcome.scanned} due`,
          );
        }
        for (const payout of outcome.settled) {
          try {
            const u = await storage.getUserById(payout.userId);
            if (!u?.email) continue;
            const [w] = await db.select().from(wallets).where(eq(wallets.id, payout.walletId)).limit(1);
            await sendEmail({
              to: u.email,
              subject: `${formatAmount(Number(payout.netAmount))} from your vault has landed`,
              html: vaultWithdrawalSettledEmailHtml({
                firstName: u.firstName || "there",
                vaultName: payout.vaultName ?? `#${payout.vaultId}`,
                gross: Number(payout.grossAmount),
                penalty: Number(payout.penaltyAmount),
                net: Number(payout.netAmount),
                newBalance: parseFloat(w?.balance ?? "0"),
              }),
            });
          } catch (err: any) {
            console.error(
              `[VaultSettle] Could not email payout ${payout.id}:`,
              err?.message ?? err,
            );
          }
        }
      } catch (err: any) {
        console.error(`[VaultSettle] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }

    void runSettlement("boot");
    setInterval(() => void runSettlement("minute"), 60 * 1000);
    console.log(`[VaultSettle] Started — ${VAULT_PAYOUT_HOLD_MINUTES}-minute hold, checking every minute`);
  })();

  (function startCardWithdrawalSweeper() {
    let running = false;
    async function sweep(trigger: string): Promise<void> {
      if (running) return;
      running = true;
      try {
        try {
          await cardWithdrawalReconciler.reconcileUnsettledWithdrawals();
        } catch (err: any) {
          console.error(
            `[CardWithdrawRecon] ${trigger} failed, continuing to the sweep:`,
            err?.message ?? err,
          );
        }

        const escalated = await cardWithdrawal.sweepStalePendingWithdrawals();
        if (escalated.length > 0) {
          console.error(
            `[CardWithdrawSweep] ${trigger}: ${escalated.length} withdrawal(s) the issuer has not ` +
              `confirmed and reconciliation could not resolve; they now need review: ` +
              `${escalated.join(", ")}`,
          );
        }
      } catch (err: any) {
        console.error(`[CardWithdrawSweep] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }
    void sweep("boot");
    setInterval(() => void sweep("periodic"), 15 * 60 * 1000);
    console.log("[CardWithdrawSweep] Started — checking every 15 minutes");
  })();

  (function startInboundFundingReconciler() {
    let running = false;
    async function sweep(trigger: string): Promise<void> {
      if (running) return;
      running = true;
      try {
        await inboundFundingReconciler.reconcileInboundFunding();
      } catch (err: any) {
        console.error(`[InboundRecon] ${trigger} failed:`, err?.message ?? err);
      } finally {
        running = false;
      }
    }
    void sweep("boot");
    setInterval(() => void sweep("periodic"), 60 * 60 * 1000);
    console.log("[InboundRecon] Started — comparing 9PSB's ledger against ours every hour");
  })();

  (function startCardMaintenanceCron() {
    type MaintenanceChargeResult = {
      outcome: "charged" | "nsf" | "already";
      plan: feeWaterfall.WaterfallPlan | null;
    };

    async function chargeMaintenance(opts: {
      card: typeof virtualCards.$inferSelect;
      walletId: number;
      feeUsd: number;
      fxBaseRate: number;
      dueAt: Date;
      now: Date;
      restoreFromNsfFreeze: boolean;
    }): Promise<MaintenanceChargeResult> {
      const { card, walletId, feeUsd, fxBaseRate, dueAt, now, restoreFromNsfFreeze } = opts;
      let plan: feeWaterfall.WaterfallPlan | null = null;
      try {
        const outcome = await db.transaction(async (tx) => {
          const [claimed] = await tx
            .update(virtualCards)
            .set({
              lastMaintenanceDate: now,
              nsfDay: 0,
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


          const [otherNgnCard] = await tx
            .select({
              cardId: virtualCards.cardId,
              maskedNumber: virtualCards.maskedNumber,
              balance: virtualCards.balance,
              status: virtualCards.status,
            })
            .from(virtualCards)
            .where(
              and(
                eq(virtualCards.userId, card.userId),
                ne(virtualCards.id, card.id),
                sql`upper(coalesce(${virtualCards.currency}, '')) = 'NGN'`,
                inArray(virtualCards.status, [...cardFees.MAINTENANCE_ELIGIBLE_STATUSES]),
              ),
            )
            .orderBy(desc(sql`${virtualCards.balance}::numeric`))
            .limit(1);

          const [walletRow] = await tx
            .select({ balance: wallets.balance })
            .from(wallets)
            .where(eq(wallets.id, walletId))
            .limit(1);

          const decided = feeWaterfall.planFeeCollection({
            feeUsd,
            fxRate: fxBaseRate,
            targetCard: {
              currency: card.currency,
              balance: claimed.balance,
              status: card.status,
            },
            ngnCard: otherNgnCard
              ? { balance: otherNgnCard.balance, status: otherNgnCard.status }
              : null,
            walletNgn: walletRow?.balance ?? "0",
          });
          plan = decided;

          if (!decided.source) throw new Error("CARD_FEE_NSF");

          const feeNgn = decided.feeNgn;
          const last4 = card.maskedNumber?.slice(-4) ?? card.cardId.slice(-4);
          const feePrice = cardFees.formatUsdPrice(feeUsd);

          const fxSnapshot = {
            fxRate: fxBaseRate.toFixed(4),
            fxBaseRate: fxBaseRate.toFixed(4),
            fxMarkupRate: "0.000000",
            fxSpreadNgn: "0.00",
          } as const;

          if (decided.source === "usd_card") {
            const amountUsd = decided.amount;
            const [debitedCard] = await tx
              .update(virtualCards)
              .set({
                balance: sql`${virtualCards.balance} - ${amountUsd.toFixed(2)}::numeric`,
                updatedAt: now,
              })
              .where(
                sql`${virtualCards.id} = ${card.id} AND ${virtualCards.balance} >= ${amountUsd.toFixed(2)}::numeric`,
              )
              .returning({ id: virtualCards.id });
            if (!debitedCard) throw new Error("CARD_FEE_NSF");

            await tx.insert(cardTransactions).values({
              cardId: card.cardId,
              userId: card.userId,
              amount: (-amountUsd).toFixed(2),
              currency: "USD",
              type: "FEE",
              status: "SUCCESS",
              description: `Monthly card maintenance fee (${feePrice}) — paid from the card's own balance`,
              sourceAmountNgn: null,
              ...fxSnapshot,
            });
            return "charged";
          }

          if (decided.source === "ngn_card") {
            if (String(card.currency ?? "").toUpperCase() !== "USD" || !otherNgnCard) {
              throw new Error("CARD_FEE_AMBIGUOUS_SOURCE");
            }

            const amountNgn = decided.amount;
            const [debitedCard] = await tx
              .update(virtualCards)
              .set({
                balance: sql`${virtualCards.balance} - ${amountNgn.toFixed(2)}::numeric`,
                updatedAt: now,
              })
              .where(
                sql`${virtualCards.cardId} = ${otherNgnCard.cardId} AND ${virtualCards.balance} >= ${amountNgn.toFixed(2)}::numeric`,
              )
              .returning({ id: virtualCards.id });
            if (!debitedCard) throw new Error("CARD_FEE_NSF");

            await tx.insert(cardTransactions).values({
              cardId: otherNgnCard.cardId,
              userId: card.userId,
              amount: (-amountNgn).toFixed(2),
              currency: "NGN",
              type: "FEE",
              status: "SUCCESS",
              description: `Maintenance fee (${feePrice}) for card ···${last4} at ₦${fxBaseRate.toFixed(2)}/$`,
              sourceAmountNgn: null,
              ...fxSnapshot,
            });
            return "charged";
          }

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
            note: `Card maintenance fee (${feePrice}) — ···${last4}`,
            ...runningBalance(debited.balance, feeNgn.toFixed(2), "DEBIT"),
          });

          await tx.insert(cardTransactions).values({
            cardId: card.cardId,
            userId: card.userId,
            amount: (-feeUsd).toFixed(2),
            currency: "USD",
            type: "FEE",
            status: "SUCCESS",
            description: `Monthly card maintenance fee (${feePrice} at ₦${fxBaseRate.toFixed(2)}/$)`,
            sourceAmountNgn: feeNgn.toFixed(2),
            ...fxSnapshot,
          });

          return "charged";
        });
        return { outcome, plan };
      } catch (e: any) {
        if (e?.message === "CARD_FEE_NSF") return { outcome: "nsf" as const, plan };
        throw e;
      }
    }

    async function runCardMaintenance() {
      try {
        const now = new Date();
        const allCards = await db
          .select()
          .from(virtualCards)
          .where(inArray(virtualCards.status, [...cardFees.MAINTENANCE_ELIGIBLE_STATUSES]));

        const maintPricing = await cardFees.cardPricing(db);
        const feeNgn = await cardFees.maintenanceFeeNgn(db);
        const feeUsd = maintPricing.maintenanceUsd;
        const fxBaseRate = await cardFees.ngnPerUsd(db);

        for (const card of allCards) {
          try {
            if (!cardFees.attractsMaintenanceFee(card.currency)) continue;

            const { dueAt, daysOverdue, isBillable } = cardFees.cycleInfo(
              new Date(card.createdAt!),
              now,
            );
            if (!isBillable) continue;
            if (cardFees.isCycleAlreadyCharged(card.lastMaintenanceDate, dueAt)) continue;

            const [owner] = await db
              .select({ kycTier: users.kycTier, bvnVerified: users.bvnVerified })
              .from(users)
              .where(eq(users.id, card.userId));
            const ownerVerified = (owner?.kycTier ?? 0) >= 1 || owner?.bvnVerified === true;
            if (!ownerVerified) continue;

            const wallet = await storage.getWallet(card.userId);
            if (!wallet) continue;

            const { outcome, plan } = await chargeMaintenance({
              card,
              walletId: wallet.id,
              feeUsd,
              fxBaseRate,
              dueAt,
              now,
              restoreFromNsfFreeze: card.status === "frozen" && (card.nsfDay ?? 0) > 0,
            });

            if (outcome === "already") continue;

            if (outcome === "charged") {
              console.log(
                `[CardMaint] Charged ${cardFees.formatUsdPrice(feeUsd)} for card ${card.cardId}` +
                  (plan ? ` — ${feeWaterfall.explainPlan(plan)}` : "") +
                  (card.status === "frozen" ? " — card reinstated after arrears settled" : ""),
              );
              continue;
            }

            console.warn(
              `[CardMaint] Could not collect ${cardFees.formatUsdPrice(feeUsd)} for card ${card.cardId}: ` +
                (plan ? feeWaterfall.explainPlan(plan) : "no plan was produced"),
            );

            const stage = cardFees.nsfStageFor(daysOverdue);
            if (!stage) continue;

            const announcedDay = card.nsfDay ?? 0;
            const stageDay = cardFees.nsfDayForStage(stage);
            if (stageDay <= announcedDay && stage !== "terminate") continue;

            const remaining = cardFees.daysUntilTermination(daysOverdue);
            const feeLabel = `${cardFees.formatUsdPrice(feeUsd)} (₦${feeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })})`;
            const cardLabel = `···${card.maskedNumber?.slice(-4) ?? card.cardId.slice(-4)}`;

            const cycleKey = dueAt.toISOString().slice(0, 10);
            const notifyNsf = (title: string, body: string, type: "warning" | "alert") =>
              void notifyUser({
                userId: card.userId,
                title,
                body,
                type,
                channelId: "transactions",
                data: { url: "/cards" },
                dedupeKey: `card_nsf:${card.cardId}:${cycleKey}:${stage}`,
              });

            if (stage === "notice") {
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              emailUser(card.userId,
                "Action Required: Card Maintenance Fee Due",
                `<p>Hi there,</p><p>Your PulsePay virtual card maintenance fee of <strong>${feeLabel}</strong> is due on card ${cardLabel}, but we could not collect it — neither the card's own balance nor your naira wallet could cover it.</p><p>Add money to the card or top up your wallet. If the fee is still unpaid after ${cardFees.NSF_TERMINATION_DAY} days, the card will be permanently terminated.</p><p>PulsePay Team</p>`,
              );
              notifyNsf(
                "Card maintenance fee due",
                `We could not collect the ${feeLabel} fee for card ${cardLabel}. Add money to the card or your wallet to keep it active.`,
                "warning",
              );
              console.log(`[CardMaint] NSF notice (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "reminder") {
              await db.update(virtualCards).set({ nsfDay: stageDay }).where(eq(virtualCards.id, card.id));
              emailUser(card.userId,
                "Reminder: Card Maintenance Fee Still Unpaid",
                `<p>Hi there,</p><p>The maintenance fee of <strong>${feeLabel}</strong> for card ${cardLabel} is still unpaid.</p><p>Add money to the card or top up your wallet within the next <strong>${remaining} day${remaining === 1 ? "" : "s"}</strong> to keep it. After that the card will be permanently terminated.</p><p>PulsePay Team</p>`,
              );
              notifyNsf(
                "Card fee still unpaid",
                `The ${feeLabel} fee for card ${cardLabel} is still outstanding. ${remaining} day${remaining === 1 ? "" : "s"} left before the card is terminated.`,
                "warning",
              );
              console.log(`[CardMaint] NSF reminder (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "final_warning") {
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
                `<p>Hi there,</p><p><strong>Card ${cardLabel} has been suspended</strong> because the maintenance fee of ${feeLabel} is ${daysOverdue} days overdue.</p><p>It will be <strong>permanently terminated in ${remaining} day${remaining === 1 ? "" : "s"}</strong>. Add money to the card or your wallet before then and it will be reinstated automatically.</p><p>PulsePay Team</p>`,
              );
              notifyNsf(
                `Card ${cardLabel} suspended`,
                `The ${feeLabel} fee is ${daysOverdue} days overdue. The card will be permanently terminated in ${remaining} day${remaining === 1 ? "" : "s"} — add money to reinstate it.`,
                "alert",
              );
              console.log(`[CardMaint] NSF final warning + freeze (day ${daysOverdue}) for card ${card.cardId}`);
            } else if (stage === "terminate") {
              if (card.status === "terminated") continue;
              const heldBalance = Number.parseFloat(String(card.balance ?? "0"));
              if (!Number.isFinite(heldBalance) || heldBalance > 0) {
                console.error(
                  `[CardMaint] REFUSING to terminate card ${card.cardId}: holds ${String(card.balance)} ` +
                    `and the fee is ${daysOverdue} days overdue. Left frozen for an operator — ` +
                    `terminating would destroy the customer's balance to collect a maintenance fee.`,
                );
                await logSecurityEvent("card_termination_blocked_balance", {
                  userId: card.userId,
                  severity: "high",
                  endpoint: `card:${card.cardId}`,
                  details:
                    `Automatic NSF termination refused: card holds ${String(card.balance)} with the ` +
                    `maintenance fee ${daysOverdue} days overdue. Needs a residual refund before it ` +
                    `can be closed, or the arrears collected from the card balance.`,
                }).catch(() => {});
                continue;
              }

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
                `<p>Hi there,</p><p>Your PulsePay virtual card ${cardLabel} has been <strong>permanently terminated</strong> after ${cardFees.NSF_TERMINATION_DAY} days of unpaid maintenance fees.</p><p>You can create a new card once your wallet is funded.</p><p>PulsePay Team</p>`,
              );
              notifyNsf(
                `Card ${cardLabel} terminated`,
                `Card ${cardLabel} has been permanently terminated after ${cardFees.NSF_TERMINATION_DAY} days of unpaid maintenance fees. You can create a new one at any time.`,
                "alert",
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

    /*
     * This charges the card maintenance fee and walks the NSF ladder toward termination, so it is money
     * and it has to be known to have run.
     *
     * It was `setTimeout(untilNext2AM, () => { run(); setInterval(run, 24h) })`. Every restart destroyed
     * that chain and silently re-armed it for the following 2 AM, and nothing recorded whether a run had
     * ever happened — a deploy landing near the anchor could skip a day, or many, invisibly. On the
     * scheduler the anchor is evaluated against the persisted last success instead, so a process that
     * comes up at 04:00 having missed 02:00 runs it then rather than waiting another day.
     *
     * Safe to run late: `isCycleAlreadyCharged()` gates every card on its own billing cycle, so a
     * catch-up pass cannot double-charge. And because a TIMEOUT holds the lease for the rest of the day,
     * the failure mode is a skipped fee rather than a duplicated one.
     */
    scheduleJob(
      {
        name: "card-maintenance",
        // 02:00 WAT, not 02:00 UTC. Off-peak means off-peak where the customers are.
        dailyAt: { hour: 2, timezone: BUSINESS_TIMEZONE },
        intervalMs: 24 * 60 * 60 * 1000,
        bootDelayMs: 120_000,
        jitterMs: 60_000,
        timeoutMs: 15 * 60_000,
        critical: true,
      },
      runCardMaintenance,
    );
  })();

  (function startOverdueCaseWatcher() {
    const INTERVAL_MS = 10 * 60 * 1000;
    const MAX_ALERTS_PER_SWEEP = 10;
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
        let alerted = 0;
        let notAlerted = 0;
        for (const ticket of open) {
          const targets = evaluateSupportSla(ticket as any, now);
          if (!targets.firstResponseBreached && !targets.resolutionBreached) continue;

          await db
            .update(supportTickets)
            .set({ slaBreachedAt: now })
            .where(eq(supportTickets.id, ticket.id));

          if (alerted < MAX_ALERTS_PER_SWEEP) {
            alerted++;
            void alertSupportCaseOverdue(
              ticket as any,
              targets.firstResponseBreached ? "first_response" : "resolution",
            ).catch(() => {});
          } else {
            notAlerted++;
          }

          console.warn(
            `[SupportTargets] ${ticket.reference} passed its ${targets.firstResponseBreached ? "first-reply" : "resolution"} target (priority ${ticket.priority})`,
          );
        }
        if (notAlerted > 0) {
          console.warn(
            `[SupportTargets] ${notAlerted} further overdue case(s) were stamped and are in the queue, ` +
              `but not emailed — capped at ${MAX_ALERTS_PER_SWEEP} per sweep to protect the sending quota.`,
          );
        }
      } catch (e: any) {
        console.error("[SupportTargets] sweep failed:", e?.message);
      } finally {
        running = false;
      }
    }

    setTimeout(() => {
      sweep();
      setInterval(sweep, INTERVAL_MS);
    }, 90_000);
    console.log(`[SupportTargets] Overdue-case watcher scheduled — every ${INTERVAL_MS / 60000} minutes`);
  })();

  (function startCardSyncReconciliationCron() {
    const INTERVAL_MS = 5 * 60 * 1000;
    let running = false;

    async function reconcileOnce() {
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

    setTimeout(() => {
      reconcileOnce();
      setInterval(reconcileOnce, INTERVAL_MS);
    }, 60_000);
    console.log(`[CardSync] Reconciliation cron scheduled — every ${INTERVAL_MS / 60000} minutes`);
  })();

const adminVerifiedMap = new Map<string, number>();

const adminOtpStore = new Map<string, { code: string; expiresAt: Date; attempts: number }>();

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

      const existing = adminOtpStore.get(userId);
      if (existing && existing.expiresAt.getTime() - Date.now() > 4 * 60 * 1000) {
        { res.status(429).json({ message: "An OTP was already sent recently. Please wait before requesting another." }); return; }
      }

      const code = randomInt(100000, 1000000).toString();
      const codeHash = await bcrypt.hash(code, 10);
      const otpExpiresAt = new Date(Date.now() + 5 * 60 * 1000);
      adminOtpStore.set(userId, { code: codeHash, expiresAt: otpExpiresAt, attempts: 0 });
      await db.update(users).set({ adminOtpCode: codeHash, adminOtpExpiresAt: otpExpiresAt } as any).where(eq(users.id, userId));

      const otpHtml = `
        <div style="font-family:sans-serif;max-width:480px;margin:0 auto;background:#0a0a12;border-radius:16px;padding:32px;color:#fff">
          <div style="text-align:center;margin-bottom:24px">
            <div style="width:56px;height:56px;background:${EMAIL_BRAND.coral};border-radius:14px;display:inline-flex;align-items:center;justify-content:center">
              <span style="font-size:28px">🛡️</span>
            </div>
            <h1 style="margin:12px 0 4px;font-size:20px;font-weight:700">Admin Access OTP</h1>
            <p style="color:#ffffff60;font-size:13px;margin:0">PulsePay Admin Console</p>
          </div>
          <p style="color:#ffffff90;font-size:14px;margin-bottom:8px">Your one-time verification code is:</p>
          <div style="background:#ffffff10;border:1px solid #ffffff20;border-radius:12px;padding:20px;text-align:center;margin-bottom:20px">
            <span style="font-size:36px;font-weight:800;letter-spacing:12px;color:${EMAIL_BRAND.coralOnDark}">${code}</span>
          </div>
          <p style="color:#ffffff50;font-size:12px;text-align:center">Expires in 5 minutes. Do not share this code with anyone.</p>
        </div>`;

      if (emailDeliverable()) {
        await sendEmail({ to: user.email, subject: "PulsePay Admin OTP — " + code, html: otpHtml });
        { res.json({ sent: true }); return; }
      }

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

      const codeMatches = await bcrypt.compare(String(code).trim(), stored.code);
      if (!codeMatches) {
        const adminIp = getClientIp(req) || "unknown";
        recordAdminFailedAttempt(adminIp);
        { res.status(400).json({ message: `Invalid code. ${5 - stored.attempts} attempt${5 - stored.attempts === 1 ? "" : "s"} remaining.` }); return; }
      }

      adminOtpStore.delete(userId);
      const otpVerifiedAt = new Date();
      await db.update(users)
        .set({ adminOtpVerifiedAt: otpVerifiedAt } as any)
        .where(eq(users.id, userId));

      void lockStaffNameOnFirstSignIn(userId);
      if (!setAdminSessionCookie(res, req, userId)) {
        console.error("[admin 2fa] SESSION_SECRET is missing or too weak to sign the admin session");
        { res.status(503).json({
          code: "ADMIN_SESSION_UNAVAILABLE",
          message: "The admin console is unavailable. Contact your administrator.",
        }); return; }
      }
      const adminToken = issueAdminToken(userId);
      res.json({ verified: true, userId, adminToken });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/webauthn/register/options", isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      const options = await adminWebauthn.beginRegistration(userId, me?.email ?? userId);
      res.json({ options, expiresInMs: ADMIN_CHALLENGE_TTL_MS });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/webauthn/register/verify", isAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/webauthn/credentials", isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [credentials, factor] = await Promise.all([
        adminWebauthn.listCredentials(userId),
        secondFactorFor(userId),
      ]);
      res.json({ credentials, secondFactor: factor, enforcementOn: await getControlBool("admin_webauthn_required") });
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/webauthn/credentials/:id", isAdminMiddleware, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid credential id" }); return; }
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
          details: `Admin passkey authentication failed: ${result.reason}`,
        }).catch(() => {});
        res.status(401).json({ code: "WEBAUTHN_FAILED", message: "That passkey could not be verified." });
        return;
      }

      const verifiedAt = new Date();
      await db.update(users).set({ adminOtpVerifiedAt: verifiedAt } as any).where(eq(users.id, userId));
      void lockStaffNameOnFirstSignIn(userId);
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

  app.post("/api/admin/second-factor", adminOtpLimiter, adminIpBlockCheck, async (req: any, res) => {
    try {
      const userId = resolveAdminOtpSubject(req);
      if (!userId) { res.status(401).json({ message: "Sign in with your password first." }); return; }
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.isAdmin && !user?.isSuperAdmin) { res.status(403).json({ message: "Admin only" }); return; }
      res.json({ factor: await secondFactorFor(userId) });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/session", adminAuthLimiter, async (req: any, res) => {
    try {
      const session = resolveStaffSession(req);
      if (!session) { res.status(401).json({ ok: false, reason: "not_logged_in" }); return; }
      const account = await getStaffAccountById(session.staffAccountId);
      const access = staffConsoleAccess(account);
      if (!access.ok) { res.status(403).json({ ok: false, reason: access.code }); return; }
      const roles = normaliseStaffRoles(account!.roles);
      res.json({
        ok: true,
        isSuperAdmin: roles.includes("super_admin"),
        userId: account!.id,
        staffId: account!.staffId,
        fullName: account!.fullName,
        email: account!.email,
        department: account!.department,
        roles,
        adminStatus: account!.status,
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, reason: e.message });
    }
  });


  app.get("/api/ai/status", async (_req, res) => {
    const health = await AIService.health();
    res.json({
      available: health.reachable,
      configured: health.configured,
      degraded: health.configured && !health.reachable,
      lastFailureAt: health.lastFailureAt,
    });
  });

  app.get("/api/admin/diag/ai-health", isAdminMiddleware, async (_req, res) => {
    res.json({
      ...(await AIService.health()),
      config: AIService.configSummary(),
      credentials: aiConfig.credentialDiagnostics,
    });
  });

  app.get("/api/admin/diag/storage", isAdminMiddleware, (_req, res) => {
    res.json({
      provider: StorageService.providerName,
      durable: StorageService.isDurable,
      warning: StorageService.isDurable
        ? null
        : "Documents are on the container filesystem and will be destroyed on the next deploy or restart.",
      credentials: storageConfig.credentialDiagnostics,
    });
  });

  app.post("/api/admin/diag/storage/self-test", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const result = await StorageService.selfTest();
      res.status(result.ok ? 200 : 503).json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, message: e?.message ?? "Self-test failed to run" });
    }
  });

  app.get("/api/admin/diag/rate-limits", isAdminMiddleware, async (req: any, res) => {
    const snapshot = await rateLimitCounterSnapshot();
    res.json({
      ...snapshot,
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

  app.post("/api/admin/diag/email/self-test", isSuperAdminMiddleware, async (req: any, res) => {
    const { emailConfig } = await import("../email/config.js");
    const { sendEmail, activeEmailProviderName } = await import("../email/send.js");

    const fromRaw = emailConfig.transactionalFrom;
    const replyTo = emailConfig.transactionalReplyTo;
    const fallback = replyTo.match(/<([^>]+)>/)?.[1] ?? replyTo;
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
      replyTo,
      to,
      deliveryMode: emailConfig.deliveryMode,
      providerMessageId: result.providerMessageId,
      skipped: result.skipped ?? null,
      error: result.error ?? null,
      message: result.ok
        ? "The provider accepted the message. Confirm it arrives in the inbox — acceptance is not delivery."
        : "The provider refused the message. Its exact words are in `error`.",
    });
  });

  app.get("/api/admin/diag/email/outbox", isAdminMiddleware, async (_req: any, res) => {
    const { emailOutboxHealth } = await import("../email/worker.js");
    const { emailConfig } = await import("../email/config.js");
    const { emailOutbox } = await import("@workspace/db");
    const { desc, inArray } = await import("drizzle-orm");

    const health = await emailOutboxHealth();
    const failures = await db
      .select({
        id: emailOutbox.id,
        category: emailOutbox.category,
        subject: emailOutbox.subject,
        status: emailOutbox.status,
        attempts: emailOutbox.attempts,
        lastError: emailOutbox.lastError,
        createdAt: emailOutbox.createdAt,
      })
      .from(emailOutbox)
      .where(inArray(emailOutbox.status, ["abandoned", "blocked"]))
      .orderBy(desc(emailOutbox.id))
      .limit(25);

    res.json({
      ok: true,
      deliveryMode: emailConfig.deliveryMode,
      ...health,
      recentFailures: failures,
    });
  });

  app.post("/api/admin/diag/email/outbox/retry", isSuperAdminMiddleware, async (req: any, res) => {
    const { retryAbandonedEmails } = await import("../email/worker.js");
    const requested = Number(req.body?.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(1, requested), 2000) : 500;

    const requeued = await retryAbandonedEmails(limit);
    res.json({
      ok: true,
      requeued,
      message:
        requeued === 0
          ? "Nothing was waiting. No abandoned or blocked mail in the outbox."
          : `${requeued} message(s) requeued. The worker sends them within a minute — confirm the underlying fault is fixed first, or they will be abandoned again.`,
    });
  });

  app.post("/api/admin/kyc/docs/backfill", isSuperAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/diag/provider-errors", isAdminMiddleware, (_req, res) => {
    const failures = recentProviderFailures();
    res.json({ count: failures.length, failures });
  });

  app.get(
    "/api/admin/diag/bill-reconciliation",
    isAdminMiddleware,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const raw = Number.parseInt(String(req.query?.limit ?? ""), 10);
        const limit = Number.isFinite(raw) && raw > 0 ? raw : 100;
        const exceptions = await reconciliationExceptions(limit);

        const awaiting = await db
          .select({
            transactionId: transactions.id,
            type: transactions.type,
            provider: transactions.billProvider,
            providerReference: transactions.gatewayTransactionReference,
            amount: transactions.amount,
            status: transactions.status,
            providerStatus: transactions.providerStatus,
            reconciliationStatus: transactions.reconciliationStatus,
            reconciliationNote: transactions.reconciliationNote,
            lastRequeryAt: transactions.lastRequeryAt,
            requeryAttempts: transactions.requeryAttempts,
            createdAt: transactions.createdAt,
          })
          .from(transactions)
          .where(eq(transactions.reconciliationStatus, RECONCILIATION_REQUIRED))
          .orderBy(desc(transactions.createdAt))
          .limit(200);

        const counts: Record<string, number> = {};
        for (const e of exceptions) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
        counts.TOTAL = exceptions.length;

        res.json({
          awaitingReconciliation: { count: awaiting.length, rows: awaiting },
          exceptions: { counts, rows: exceptions },
          coverage: {
            note:
              "Float-versus-refund checks rely on the provider reporting what a vend cost. VTpass " +
              "does; 9PSB VAS does not, so no 9PSB vend produces a wholesale figure and those two " +
              "checks cover VTpass only. The other three checks cover both providers.",
          },
        });
      } catch (e: any) {
        internalError(res, e, "Could not read bill reconciliation state");
      }
    },
  );

  app.get(
    "/api/admin/diag/ledger",
    isAdminMiddleware,
    isSuperAdminMiddleware,
    async (_req: any, res) => {
      try {
        const verification = await verifyLiveLedger();
        const findings = findingsFrom(verification);
        const incidents = await db
          .select()
          .from(ledgerVerificationIncident)
          .orderBy(desc(ledgerVerificationIncident.lastCheckedAt))
          .limit(100);

        res.json({
          verdict: describeVerification(verification),
          balanced: verification.balanced,
          verification,
          findings,
          incidents: {
            open: incidents.filter((i) => i.status === "OPEN").length,
            rows: incidents,
          },
          coverage: {
            note:
              "`balanced` means the journal is internally coherent and agrees with wallets.balance. " +
              "It does NOT mean customer balances are backed by cash: cash:psb:float and " +
              "cash:swerv:float have no posting rule and are permanently zero, because nothing " +
              "journals provider settlements yet. Reconciliation to the underlying cash position " +
              "is not achieved until those land.",
          },
        });
      } catch (e: any) {
        internalError(res, e, "Could not read ledger verification state");
      }
    },
  );

  app.get(
    "/api/admin/diag/vas-prepaid",
    isAdminMiddleware,
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        if (String(req.query?.refresh ?? "") === "1") {
          await sweepVasPrepaid();
        }
        const report = await reconcileVtpassPrepaid();
        const pinned = await findPinnedOpeningPosition("vtpass").catch(() => null);
        res.json({
          ...report,
          cutover: {
            posture: cutoverPosture("vtpass"),
            eligibility: openingCaptureEligibility("vtpass"),
            pinnedOpeningPosition: pinned,
          },
          floatEvidence: floatEvidenceReport(),
          coverage: {
            note:
              "Reconciled: every VTpass vend against its provider-reported cost, and the total " +
              "drawdown against asset:vas_prepaid. Once an opening position is pinned and every " +
              "top-up is attested, the float's absolute level reconciles too and the status becomes " +
              "RECONCILED; until then it is DRAWDOWN_RECONCILED and `unexplainedDeltaMinor` states " +
              "the gap. No top-up entry is ever inferred to close it. " +
              "Every figure here is scoped to the `environment` field: sandbox snapshots and sandbox " +
              "top-ups are never used as production evidence, and rows from another environment are " +
              "reported as `foreignEnvironmentTopupMinor` rather than netted off. " +
              "`unattestedIncrease` is money that arrived in the float with no attestation — VTpass " +
              "has no statement endpoint, so the amount is detectable but its provenance is not, and " +
              "it stays a finding until somebody records the transfer with its bank reference. " +
              "9PSB VAS reports neither a pooled balance nor a cost, so its volume is counted as " +
              "UNEVIDENCED_PROVIDER, never folded into the reconciled figure, and its own float's " +
              "opening position stays BLOCKED — see `floatEvidence`.",
          },
        });
      } catch (e: any) {
        internalError(res, e, "Could not read the VAS prepaid reconciliation");
      }
    },
  );

  app.post(
    "/api/admin/vas/topups",
    isAdminMiddleware,
    isFinanceAdminMiddleware,
    async (req: any, res) => {
      try {
        const { amount, providerReference, source, occurredAt, note, observedBalance } = req.body ?? {};

        const amountCheck = parseCustomerAmount(amount);
        if (!amountCheck.ok) {
          res.status(400).json({
            code: amountCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
            message: amountCheck.message,
          });
          return;
        }

        const allowedSources = [
          "MANUAL_BANK_TRANSFER",
          "PROVIDER_CREDIT",
          "OPENING_POSITION",
          "ADJUSTMENT",
        ];
        if (!allowedSources.includes(String(source))) {
          res.status(400).json({
            code: "INVALID_SOURCE",
            message: `source must be one of ${allowedSources.join(", ")}.`,
          });
          return;
        }

        const reference = String(providerReference ?? "").trim();
        if (!reference) {
          res.status(400).json({
            code: "REFERENCE_REQUIRED",
            message:
              "A provider or bank reference is required — it is what makes this row checkable against " +
              "the provider's own record, and what makes recording it twice harmless.",
          });
          return;
        }

        const when = occurredAt ? new Date(String(occurredAt)) : new Date();
        if (Number.isNaN(when.getTime())) {
          res.status(400).json({ code: "INVALID_DATE", message: "occurredAt is not a valid date." });
          return;
        }
        if (when.getTime() > Date.now() + 60_000) {
          res.status(400).json({
            code: "OCCURRED_IN_FUTURE",
            message: "occurredAt cannot be in the future.",
          });
          return;
        }

        const observed = observedBalance === undefined || observedBalance === null
          ? null
          : parseCustomerAmount(observedBalance);
        if (observed && !observed.ok) {
          res.status(400).json({ code: "INVALID_OBSERVED_BALANCE", message: observed.message });
          return;
        }

        const result = await recordVasTopup({
          provider: "vtpass",
          amountMinor: amountCheck.kobo,
          providerReference: reference,
          source: source as any,
          occurredAt: when,
          recordedBy: String(req.staff?.id ?? getUserId(req)),
          note: note ? String(note).slice(0, 500) : null,
          observedBalanceMinor: observed && observed.ok ? observed.kobo : null,
        });

        if (!result.ok) {
          res.status(400).json({ code: "TOPUP_REJECTED", message: result.reason });
          return;
        }

        await auditLog(req, "VAS_TOPUP_RECORDED", "vas_provider_topup", String(result.id), {
          provider: "vtpass",
          amount: amountCheck.naira,
          providerReference: reference,
          source,
          occurredAt: when.toISOString(),
          duplicate: result.duplicate,
        });

        res.status(result.duplicate ? 200 : 201).json({
          id: result.id,
          journalRef: result.journalRef,
          duplicate: result.duplicate,
          amount: amountCheck.naira,
          message: result.duplicate
            ? "This reference was already recorded. Nothing was double-counted."
            : "Top-up recorded and journalled.",
        });
      } catch (e: any) {
        internalError(res, e, "Could not record the VAS top-up");
      }
    },
  );

  app.get(
    "/api/admin/vas/topups",
    isAdminMiddleware,
    isFinanceAdminMiddleware,
    async (req: any, res) => {
      try {
        const raw = Number.parseInt(String(req.query?.limit ?? ""), 10);
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 500) : 100;
        const result: any = await db.execute(sql`
          SELECT id, provider, amount_minor, provider_reference, source, occurred_at,
                 recorded_at, recorded_by, note, observed_balance_minor, journal_ref,
                 environment, declared_environment, provider_host, captured_at, evidence_digest
            FROM vas_provider_topup
           WHERE provider = 'vtpass'
           ORDER BY occurred_at DESC, id DESC
           LIMIT ${limit}
        `);
        const rows = (result?.rows ?? result) as any[];
        res.json({ count: rows.length, rows });
      } catch (e: any) {
        internalError(res, e, "Could not read the VAS top-up trail");
      }
    },
  );

  app.get("/api/admin/diag/webhook-failures", isAdminMiddleware, async (_req, res) => {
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
        .where(
          and(
            eq(webhookQueue.status, "failed"),
            sql`${webhookQueue.attempts} >= ${REPLAY_ATTEMPT_BUDGET}`,
          ),
        )
        .orderBy(desc(webhookQueue.createdAt))
        .limit(100);

      const stalled = await db
        .select({
          id: webhookQueue.id,
          provider: webhookQueue.provider,
          status: webhookQueue.status,
          attempts: webhookQueue.attempts,
          lastError: webhookQueue.lastError,
          createdAt: webhookQueue.createdAt,
        })
        .from(webhookQueue)
        .where(
          and(
            or(eq(webhookQueue.status, "processing"), eq(webhookQueue.status, "replaying")),
            sql`COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt}) < now() - interval '30 minutes'`,
          ),
        )
        .orderBy(desc(webhookQueue.createdAt))
        .limit(100);

      const indeterminatePayments = await countIndeterminateKeys();

      res.json({
        released: {
          count: released.length,
          note: "Mutex freed after a failed credit. A provider retry may still recover these.",
          items: released.map((r) => ({
            ...r,
            eventRef: String(r.eventRef).replace(/^released:\d+:/, ""),
          })),
        },
        exhausted: {
          count: exhausted.length,
          note:
            `Spent the full replay budget (${REPLAY_ATTEMPT_BUDGET} attempts). These will not ` +
            "recover on their own.",
          items: exhausted,
        },
        stalled: {
          count: stalled.length,
          note:
            "Mid-processing for far longer than the replay window without the attempt counter " +
            "advancing. Automatic recovery is NOT progressing for these.",
          items: stalled,
        },
        indeterminatePayments: {
          count: indeterminatePayments,
          note: "Outbound payments with an unconfirmed provider outcome, blocked from retry until reconciled.",
          ...(await describeParkedIdempotencyKeys()),
        },
      });
    } catch (e: any) {
      internalError(res, e, "Failed to read webhook failures");
    }
  });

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

  app.post(
    "/api/admin/diag/psb/open-wallet-gender-probe",
    isSuperAdminMiddleware,
    psbIdentityDiagGuard,
    async (req: any, res) => {
      const { bvn, dateOfBirth, lastName, otherNames, phoneNo, email, placeOfBirth, address } =
        req.body ?? {};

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
          message: "dateOfBirth is required in DD/MM/YYYY form.",
        });
        return;
      }

      const trackingRef = `GENDERPROBE${Date.now().toString(36).toUpperCase()}`;
      const body: Record<string, unknown> = {
        bvn: String(bvn),
        dateOfBirth: String(dateOfBirth),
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

        const envelope: any = raw.body ?? {};
        const status = String(envelope?.status ?? "").toUpperCase();
        const responseCode = envelope?.responseCode ?? envelope?.data?.responseCode ?? "";
        const accepted =
          raw.ok &&
          (status === "SUCCESS" || responseCode === "00" || responseCode === "0");

        res.json({
          trackingRef,
          sentFields: Object.keys(body),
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

  app.get(
    "/api/admin/diag/performance",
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

  app.get(
    "/api/admin/diag/psb/open-wallet-payload/:userId",
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const { userId } = req.params;
        const [user] = await db.select().from(users).where(eq(users.id, userId));
        if (!user) { res.status(404).json({ message: "User not found." }); return; }

        const isSelf = req.user?.id === userId;

        const mask = (v: string | null | undefined, kind: "digits" | "date" | "text"): string => {
          const s = String(v ?? "");
          if (!s) return "";
          if (isSelf) return s;
          if (kind === "digits") return s.slice(0, 2) + "X".repeat(Math.max(0, s.length - 2));
          if (kind === "date") return s.replace(/^\d{2}\/\d{2}\//, "XX/XX/");
          return `<${s.length} chars>`;
        };

        const storedBvn = (user as any).bvnEncrypted ? decryptPii((user as any).bvnEncrypted) : null;

        let dateOfBirth: string | null = null;
        let dateOfBirthError: string | null = null;
        try {
          dateOfBirth = toPsbDateOfBirth(String(readDateOfBirth(user as any) ?? ""));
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

        const provisionRef = `PP${userId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()}`;
        const surname = (user as any).lastName || "";
        const first = (user as any).firstName || "";
        const middle = (user as any).middleName || "";

        const existing = await storage.getVirtualAccount(userId);

        res.json({
          userId,
          masked: !isSelf,
          wouldSendToProvider: Boolean(storedBvn) && gender !== null && dateOfBirth !== null,
          blockedBy: [
            storedBvn ? null : "no stored BVN",
            genderError ? `gender: ${genderError}` : null,
            dateOfBirthError ? `dateOfBirth: ${dateOfBirthError}` : null,
          ].filter(Boolean),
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
          payload: {
            bvn: mask(storedBvn, "digits"),
            dateOfBirth: dateOfBirthError ? `<INVALID: ${dateOfBirthError}>` : mask(dateOfBirth, "date"),
            gender,
            lastName: mask(surname, "text"),
            otherNames: mask([first, middle].filter(Boolean).join(" "), "text"),
            phoneNo: mask((user as any).phone ?? (user as any).phoneNumber ?? "", "digits"),
            transactionTrackingRef: provisionRef,
            placeOfBirth: mask((user as any).placeOfBirth ?? "", "text"),
            address: mask((user as any).address ?? "", "text"),
            email: mask((user as any).email ?? "", "text"),
          },
          currentState: {
            kycTier: (user as any).kycTier ?? 0,
            hasVirtualAccount: Boolean(existing?.accountNumber),
            accountNumber: existing?.accountNumber ?? null,
            lastProvisioningError: (user as any).walletProvisioningError ?? null,
          },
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

  app.post(
    "/api/admin/diag/psb/webhook-credential",
    isSuperAdminMiddleware,
    async (req: any, res) => {
      try {
        const password = randomBytes(24).toString("base64url");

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
            process.env.WEBHOOK_IP_ALLOWLIST_ENABLED === "true"
              ? "The webhook IP allowlist is ENABLED on this deployment, so 9PSB's callback source " +
                "IPs must be in WEBHOOK_ALLOWED_IPS or their callbacks are rejected before the " +
                "credential is checked."
              : "The webhook IP allowlist is OFF on this deployment, so no source IPs are needed " +
                "to test: Basic auth is the control. BEFORE PRODUCTION, get 9PSB's official " +
                "callback IP ranges, set WEBHOOK_ALLOWED_IPS and WEBHOOK_IP_ALLOWLIST_ENABLED=true. " +
                "Note the separate, opposite requirement: 9PSB must whitelist OUR egress IP on " +
                "THEIR side for our outbound API calls.",
            "Until the endpoint is configured it rejects every webhook, which is the safe " +
              "direction — no callback is ever accepted unauthenticated.",
          ],
        });
      } catch (e: any) {
        internalError(res, e, "Failed to generate a webhook credential.");
      }
    },
  );

  app.get("/api/admin/diag/psb/vas/categories", isAdminMiddleware, async (_req, res) => {
    try {
      res.json({ categories: await psbVas.getCategories() });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.get("/api/admin/diag/psb/vas/billers/:categoryId", isAdminMiddleware, async (req, res) => {
    try {
      res.json({ billers: await psbVas.getCategoryBillers(String(req.params.categoryId)) });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.get("/api/admin/diag/psb/vas/fields/:billerId", isAdminMiddleware, async (req, res) => {
    try {
      res.json({ fields: await psbVas.getBillerFields(String(req.params.billerId)) });
    } catch (e: any) {
      res.status(502).json({ error: e?.message ?? String(e) });
    }
  });

  app.post("/api/admin/diag/psb/vas/validate", isAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/diag/psb/config", isSuperAdminMiddleware, (_req, res) => {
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
      allowTestMode: testModeAllowed,
      allowTestModeRequestedButRefused: testModeRequestedButRefused,
      upgradeApprovalStatusActive: upgradeApprovalStatusConfigured(),
    });
  });

  app.post(
    "/api/admin/diag/psb/simulate-upgrade-webhook",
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
          res.status(403).json({ code: "SIMULATION_REFUSED", message: e.message });
          return;
        }
        internalError(res, e, "Failed to simulate the upgrade webhook");
      }
    },
  );

  app.get(
    "/api/admin/diag/psb/upgrade-status/:userId",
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

        const reported = extractUpgradeStatus(raw);
        const outcome = classifyUpgradeStatus(reported);

        res.json({
          ours,
          provider: {
            raw,
            statusFieldRead: reported ?? null,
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
   * ── Fin's rate limits ──────────────────────────────────────────────────────────────────────
   *
   * All three use `sharedRateLimitStore`, the Postgres-backed counter, NOT the default in-process
   * memory store. `aiChatLimiter` used to use the default, which meant the "15 a minute" it
   * advertised was 15 per PROCESS: running two instances silently made it 30, and the way to defeat
   * it was to scale the service up. A limit that loosens as you add capacity is not a limit, and it
   * is worse than none because it reads as protection in code review.
   *
   * Keyed by user id rather than IP. These routes are all behind `isAuthenticated`, the cost being
   * bounded is per-account (model tokens, database reads, configuration writes), and an IP key
   * would punish everyone sharing a mobile carrier NAT.
   *
   * The buckets are separate so one cannot exhaust another: a customer working through several
   * budget edits should not lose the ability to ask Fin a question.
   */
  const finLimitKey = (req: any) =>
    req.session?.userId ?? req.localUser?.id ?? req.user?.claims?.sub ?? "unauthenticated";

  const aiChatLimiter = rateLimit({
    store: sharedRateLimitStore("fin-chat"),
    windowMs: 60 * 1000,
    max: 15,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: finLimitKey,
    message: { reply: "Too many requests. Please wait a moment." },
  });

  /**
   * Fin's planning CRUD — budgets, goals and memory. 30 a minute.
   *
   * Higher than the chat limit because these are cheap writes a customer may legitimately make in
   * a burst while tidying up budgets, and lower than the general API limit because each one is a
   * write to their own configuration.
   */
  const finWriteLimiter = rateLimit({
    store: sharedRateLimitStore("fin-write"),
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: finLimitKey,
    message: { message: "Too many changes at once. Please wait a moment and try again." },
  });

  /**
   * Confirming a proposed action. 10 a minute — the same allowance as `financialLimiter`.
   *
   * Tighter than the write limiter on purpose: these are the requests that create mandates, and one
   * of them carries a PIN. A tight bucket here also bounds PIN-guessing against this route,
   * independently of the account lockout that the PIN gate applies.
   */
  const finActionLimiter = rateLimit({
    store: sharedRateLimitStore("fin-action"),
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: finLimitKey,
    message: { message: "Too many confirmations at once. Please wait a moment." },
  });

  app.get("/api/ai/fin/conversation", isAuthenticated, async (req: any, res) => {
    try {
      const conversation = await loadActiveConversation(getUserId(req));
      res.json(
        conversation ?? { id: null, title: null, turns: [] },
      );
    } catch (e: any) {
      console.error("[Fin] Could not load the conversation:", e?.message);
      res.json({ id: null, title: null, turns: [], unavailable: true });
    }
  });

  app.get("/api/ai/fin/conversations", isAuthenticated, async (req: any, res) => {
    try {
      res.json({ conversations: await listConversations(getUserId(req)) });
    } catch (e: any) {
      console.error("[Fin] Could not list conversations:", e?.message);
      res.json({ conversations: [], unavailable: true });
    }
  });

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

  app.post("/api/ai/fin/conversation/new", isAuthenticated, async (req: any, res) => {
    try {
      await startNewConversation(getUserId(req));
      res.json({ success: true, turns: [] });
    } catch (e: any) {
      internalError(res, e, "Could not start a new conversation");
    }
  });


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
        categories: BUDGETABLE_CATEGORIES,
        suggestions: suggestBudgets({ monthlyByCategory: monthly }).filter(
          (s) => !budgets.some((b) => b.category === s.category),
        ),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load your budgets");
    }
  });

  app.put("/api/fin/budgets/:category", isAuthenticated, finWriteLimiter, async (req: any, res) => {
    try {
      const limit = Number(req.body?.limit);
      const budget = await setBudget(getUserId(req), String(req.params.category), limit);
      res.json({ budget });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not save that budget");
    }
  });

  app.delete("/api/fin/budgets/:category", isAuthenticated, finWriteLimiter, async (req: any, res) => {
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
        if (stated !== null || income > 0) monthlySurplus = (stated ?? income) - spend;
      }

      res.json({
        goals: goalProgress({
          goals,
          vaultBalances: await vaultBalancesFor(userId),
          monthlySurplus,
          now,
        }),
        vaults: await db
          .select({ id: vaultSavings.id, name: vaultSavings.name, saved: vaultSavings.savedAmount })
          .from(vaultSavings)
          .where(and(eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false))),
      });
    } catch (e: any) {
      internalError(res, e, "Could not load your goals");
    }
  });

  app.post("/api/fin/goals", isAuthenticated, finWriteLimiter, async (req: any, res) => {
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

  app.patch("/api/fin/goals/:id", isAuthenticated, finWriteLimiter, async (req: any, res) => {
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
      if (!goal) { res.status(404).json({ message: "Goal not found" }); return; }
      res.json({ goal });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not update that goal");
    }
  });

  app.delete("/api/fin/goals/:id", isAuthenticated, finWriteLimiter, async (req: any, res) => {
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

  app.put("/api/fin/memory/:kind", isAuthenticated, finWriteLimiter, async (req: any, res) => {
    try {
      const entry = await setMemory(getUserId(req), String(req.params.kind), req.body?.value);
      res.json({ entry });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not save that");
    }
  });

  app.delete("/api/fin/memory/:kind", isAuthenticated, finWriteLimiter, async (req: any, res) => {
    try {
      const removed = await forgetMemory(getUserId(req), String(req.params.kind));
      if (!removed) { res.status(404).json({ message: "Fin was not keeping that" }); return; }
      res.json({ success: true });
    } catch (e: any) {
      if (finInputError(res, e)) return;
      internalError(res, e, "Could not remove that");
    }
  });

  app.delete("/api/fin/memory", isAuthenticated, finWriteLimiter, async (req: any, res) => {
    try {
      const removed = await forgetMemory(getUserId(req));
      res.json({ success: true, removed });
    } catch (e: any) {
      internalError(res, e, "Could not clear what Fin remembers");
    }
  });

  /*
   * ── Confirming a Fin action ────────────────────────────────────────────────────────────────
   *
   * This is what makes a Fin action real. Before it, Fin handed the CLIENT an endpoint, a method
   * and a body; the client called it and rendered its own success message. Nothing on the server
   * recorded that the action had been offered, and nothing ever told Fin whether it worked — so it
   * could not confirm a success and could not report a failure.
   *
   * The request now names only an ID. The server looks up what it offered, decides what that id
   * means, executes it through the product's own service, and writes the real outcome back into the
   * conversation. Fin says "done" because the backend said so, and says "that failed" otherwise.
   *
   * ## Why the body no longer carries an endpoint
   *
   * A client-supplied endpoint is a request to proxy an arbitrary call through Fin's confirmation
   * UI. It happened to be safe because `proposeActions` only ever emitted three fixed paths, but
   * that was a property of one function rather than of the design. An id whose meaning is resolved
   * server-side against an allowlist cannot name a route at all — least of all one that moves money.
   *
   * ## PIN
   *
   * Actions that create a debit mandate (Auto Fund, a future-dated bill) pass through the product's
   * existing PIN gate, unchanged, because that is what the Vault and subscription screens already
   * require for the same records. Fin gets no relaxation. The PIN is read by the gate from the
   * request body and is never written to `fin_pending_actions` or to the audit trail.
   */
  app.post(
    "/api/fin/actions/:id/confirm",
    isAuthenticated,
    finActionLimiter,
    checkSuspension,
    requireNoLockout,
    async (req: any, res) => {
      const userId = getUserId(req);
      const ip = getClientIp(req);
      const actionId = String(req.params.id ?? "");

      try {
        const existing = await loadAction(userId, actionId);
        // 404 rather than 403, matching the conversation routes: a 403 would confirm that an action
        // with this id exists and belongs to somebody else.
        if (!existing) { res.status(404).json({ message: "That action is no longer available." }); return; }

        // Replay: return what happened rather than doing it twice. A double tap on a slow
        // connection must not create two budgets.
        if (existing.status === "executed" && existing.result) {
          res.json({
            success: true,
            alreadyExecuted: true,
            message: String(existing.result.message ?? "That was already done."),
            action: { id: existing.id, kind: existing.kind },
          });
          return;
        }

        if (existing.expiresAt.getTime() <= Date.now()) {
          res.status(410).json({
            message: "That suggestion has expired. Ask Fin again and it will offer it afresh.",
          });
          return;
        }

        if (!isSafeFinAction(existing.kind)) {
          await auditFinActionForbidden({ userId, ipAddress: ip, kind: String(existing.kind), actionId });
          res.status(400).json({ message: "Fin cannot perform that action." });
          return;
        }

        // The PIN gate runs BEFORE the row is claimed, so a wrong PIN leaves the action pending and
        // retryable instead of consuming it.
        //
        // `PIN_REQUIRED_ACTIONS` is EMPTY now — nothing Fin can do needs a credential, because the one
        // thing that did (setting up automatic saving) moved to the Vault screen. This gate stays
        // anyway: the kind-based set is a FLOOR a proposal cannot lower, the stored flag can raise it,
        // and keeping both means a future PIN-gated kind is gated the moment it is added rather than
        // needing the gate rebuilt. A stored proposal from before the change can still carry the flag.
        let pinVerified = false;
        if (requiresPin(existing.kind) || existing.requiresPin) {
          const outcome = await checkPinForDebit(userId, req.body?.pin, {
            biometricAuthorized: consumeBiometricAuthorization(req, "transfer"),
            webauthnAuthorized: consumeWebauthnAuthorization(req, "transfer"),
          });
          if (!outcome.ok) { res.status(outcome.status).json(outcome.body); return; }
          if (req.session) req.session.stepUpVerifiedAt = Date.now();
          pinVerified = true;
        }

        // Claiming is the idempotency guarantee: an UPDATE ... WHERE status = 'pending' that two
        // concurrent requests race for in the database, so exactly one proceeds.
        const claimed = await claimForExecution(userId, actionId);
        if (!claimed) {
          const latest = await loadAction(userId, actionId);
          if (latest?.status === "executed" && latest.result) {
            res.json({
              success: true,
              alreadyExecuted: true,
              message: String(latest.result.message ?? "That was already done."),
              action: { id: latest.id, kind: latest.kind },
            });
            return;
          }
          res.status(409).json({ message: "That action is already being processed." });
          return;
        }

        const outcome = await executeFinAction({
          kind: claimed.kind,
          payload: claimed.payload,
          ctx: { userId, pinVerified, now: new Date() },
        });

        if (!outcome.ok) {
          await markFailed({ userId, id: actionId, reason: outcome.message.slice(0, 300) });
          await auditFinActionFailed({
            userId,
            ipAddress: ip,
            kind: claimed.kind,
            actionId,
            // A short code, not the customer-facing message: an error string can carry a balance.
            reason: outcome.status === 401 ? "pin_required" : `rejected_${outcome.status}`,
          });
          // Recorded in the conversation so Fin cannot later imply it succeeded.
          await noteActionOutcome(
            userId,
            claimed.conversationId,
            `That did not go through. ${outcome.message}`,
          );
          res.status(outcome.status).json({ success: false, message: outcome.message });
          return;
        }

        await markExecuted({ userId, id: actionId, result: { message: outcome.message, ...(outcome.record ?? {}) } });
        await auditFinActionExecuted({
          userId,
          ipAddress: ip,
          kind: claimed.kind,
          actionId,
          recordId: (outcome.record?.id as string | number | undefined) ?? null,
          recordType: claimed.kind,
        });
        await noteActionOutcome(userId, claimed.conversationId, outcome.message);

        res.json({
          success: true,
          message: outcome.message,
          action: { id: claimed.id, kind: claimed.kind },
          record: outcome.record ?? null,
          /*
           * The other half of the savings plan, offered the moment there is a Vault to attach it to.
           *
           * This is the answer to "Fin created it, now what?". Fin opens the Vault; the money going in
           * by itself needs the customer's PIN and belongs to the Vault screen. Handing back the
           * destination here means the customer taps once from the confirmation they are already
           * looking at, instead of being told to go and find the Vaults section — which is what
           * happened before this existed.
           *
           * Only for a Vault, and only when the executor actually returned its id.
           */
          ...(() => {
            if (claimed.kind !== "create_vault") return {};
            const vaultId = Number(outcome.record?.id);
            if (!Number.isInteger(vaultId) || vaultId <= 0) return {};
            // A Flexible vault cannot take Auto Fund, so offering its setup would be a dead end.
            if (outcome.record?.locked !== true) return {};
            return {
              destination: autoFundDestination({
                id: vaultId,
                name: String(outcome.record?.name ?? "your Vault"),
              }),
            };
          })(),
        });
      } catch (e: any) {
        if (e instanceof ForbiddenFinActionError) {
          await auditFinActionForbidden({ userId, ipAddress: ip, kind: e.kind, actionId });
          res.status(400).json({ message: "Fin cannot perform that action." });
          return;
        }
        // Release the claim so a transient fault does not strand the customer's button forever.
        await releaseClaim(userId, actionId);
        console.error("[Fin] action confirm failed:", e?.message ?? e);
        res.status(500).json({ success: false, message: "That could not be completed. Please try again." });
      }
    },
  );

  app.post("/api/ai/money-chat", isAuthenticated, aiChatLimiter, async (req: any, res) => {
    try {
      const { message } = req.body;
      if (!message?.trim()) { res.status(400).json({ message: "Message required" }); return; }

      const userId = getUserId(req);

      // Every financial read below goes through fin/dataAccess.ts, and this is the only place a
      // scope is created. It is resolved from the SESSION user id — never from the body, a query
      // parameter or a path segment — so no accessor can be aimed at another customer's money.
      const scope = await resolveFinScope(userId);
      if (!scope) { res.status(404).json({ reply: "Wallet not found." }); return; }

      const walletBalance = await getCurrentBalance(scope);
      if (!walletBalance) { res.status(404).json({ reply: "Wallet not found." }); return; }

      const now = new Date();
      const windowStart = startOfPreviousLagosMonth(now);
      const recentTxs = await getTransactionHistory(scope, { since: windowStart, limit: 400 });

      let dailyBalances: Array<{ date: string; closing: number }> | undefined;
      try {
        const balanceFloor = startOfLagosDay(
          new Date(now.getTime() - BALANCE_HISTORY_DAYS * 24 * 60 * 60 * 1000),
        );
        const snapshots = await getBalanceSnapshots(scope, { since: balanceFloor });
        const derived = dailyClosingBalances(snapshots, now, BALANCE_HISTORY_DAYS);
        if (derived.length) dailyBalances = derived;
      } catch (e: any) {
        console.error(`[Fin] balance history unavailable (${e?.message}) — answering without it.`);
      }

      const txsWithCounterparty = await enrichCounterparties(scope, recentTxs);

      let commitments: Commitment[] | undefined;
      let vaultBalance = 0;
      let vaultsContext: VaultsContext | undefined;
      /**
       * Vaults that could take an Auto Fund, carrying the live schedule id where one exists.
       *
       * Built from the raw rows rather than from `vaultsContext`, which deliberately does not expose
       * primary keys — the prompt has no use for an id, and putting one in the model's context so
       * that a route could read it back out would be the wrong reason to widen it.
       *
       * Only vaults still saving qualify: a completed or broken vault cannot be funded, and offering
       * to fund one would produce a confirmation that always fails.
       */
      let eligibleVaults: Array<{ id: number; name: string; scheduleId: number | null }> = [];
      let recurringPayments: SubscriptionsContext | undefined;
      let budgetsWithProgress: BudgetProgress[] | undefined;
      let goalsWithProgress: GoalProgress[] | undefined;
      let memory: MemoryEntry[] | undefined;
      let budgetSuggestions: BudgetSuggestion[] = [];

      // ── Three independent failure boundaries, not one ──────────────────────────────────
      //
      // These reads used to share a single try/catch, and sharing one is how a customer asking
      // "how often is my Auto Fund?" gets told the schedule cannot be seen because an unrelated
      // budget query failed. The Vault answer has nothing to do with the budgets table, so a
      // fault in one must not take the other down.
      //
      // Each block therefore fails alone and logs its own cause. Fin answers with whatever
      // survived, which is the same bargain every other optional block here makes.

      // 1. Recurring payments. Feeds both the 45-day commitment horizon that cash flow and
      //    affordability are built on, and the full register of every subscription state.
      try {
        const subs = await getRecurringPayments(scope);
        commitments = upcomingCommitments(subs, now);
        recurringPayments = buildSubscriptionsContext({
          subscriptions: subs,
          now,
          monthEnd: startOfNextLagosMonth(now),
        });
      } catch (e: any) {
        console.error(`[Fin] subscriptions unavailable (${e?.message}) — answering without them.`);
        commitments = undefined;
        recurringPayments = undefined;
      }

      // 2. Vaults and Auto Fund. Isolated deliberately: this is the block that answers how much
      //    is saved, how often the Auto Fund runs and when the next contribution falls, and it
      //    must not be lost to a failure anywhere else in this handler.
      try {
        const vaultRows = await getVaults(scope);
        const [autoFundSchedules, autoFundOccurrences, configVersions, payouts] = await Promise.all([
          getAutoFundSchedules(scope),
          getAutoFundOccurrences(scope),
          // The authoritative answer to "what was my Auto Fund before". Passed in so the prompt can
          // read a recorded configuration instead of deducing one from past contributions.
          listConfigHistory(userId),
          // Dates for withdrawals. `vault_savings` records THAT a vault was broken and not when, so
          // without this Fin cannot tell a vault emptied yesterday from one emptied in March.
          getVaultClosures(scope),
        ]);

        /*
         * Attach each withdrawal's date, then decide whether the old ones belong in this turn.
         *
         * A vault withdrawn months ago is not part of the savings picture — the money is gone and the
         * plan is finished — so it is left out by default and Fin stops volunteering it. The moment the
         * customer's own words are about one, the same turn carries it: the gate reads their message,
         * so there is no round trip where Fin would have to offer to go and look, which it cannot do.
         */
        const closures = resolveVaultClosures(payouts);
        const datedVaults = vaultRows.map((v) => ({
          ...v,
          closedAt: closures.get(Number(v.id)) ?? null,
        }));

        const includeClosed = closedVaultQuestion({
          message,
          closedVaultNames: staleClosedVaultNames(datedVaults, now),
        });

        vaultsContext = buildVaultsContext({
          vaults: datedVaults,
          schedules: autoFundSchedules,
          occurrences: autoFundOccurrences,
          configVersions,
          now,
          includeClosed,
        });

        // Deliberately NOT vaultsContext.totalSaved: the health indicator scores money the
        // customer still has set aside, so a completed or broken vault must not count. Changing
        // this would move every existing health score.
        vaultBalance = vaultRows
          .filter((v) => !v.isCompleted && !v.isBroken)
          .reduce((sum, v) => sum + (Number(v.savedAmount) || 0), 0);

        // A vault keeps at most one live schedule, so the first active-or-paused row is the one an
        // edit would target. A cancelled row is ignored: the customer would be creating afresh.
        const liveScheduleByVault = new Map<number, number>();
        for (const s of autoFundSchedules) {
          const status = String(s.status ?? "").trim().toLowerCase();
          if (status !== "active" && status !== "paused") continue;
          if (typeof s.vaultId === "number" && !liveScheduleByVault.has(s.vaultId)) {
            liveScheduleByVault.set(s.vaultId, s.id);
          }
        }

        // Auto Fund is for locked vaults only. A Flexible vault is still eligible when it already has
        // a live schedule from before that rule, so "change my auto fund" can reach it — but Fin never
        // points somebody at a Flexible vault to START one, because the server would refuse it.
        eligibleVaults = vaultRows
          .filter((v) => !v.isCompleted && !v.isBroken && typeof v.id === "number")
          .filter(
            (v) => vaultAcceptsNewAutoFund(v) || liveScheduleByVault.has(v.id as number),
          )
          .map((v) => ({
            id: v.id as number,
            name: String(v.name ?? "").trim() || "Vault",
            scheduleId: liveScheduleByVault.get(v.id as number) ?? null,
          }));
      } catch (e: any) {
        console.error(`[Fin] vault data unavailable (${e?.message}) — answering without it.`);
        vaultsContext = undefined;
        vaultBalance = 0;
        // Left empty so no Auto Fund is offered against vaults that could not be read. An offer
        // built on a failed read would be a confirmation that cannot succeed.
        eligibleVaults = [];
      }

      // 3. The planning store: what the customer set up themselves.
      try {
        memory = await getMemory(userId);
        const budgets = await listBudgets(userId);
        budgetsWithProgress = budgetProgress(budgets, txsWithCounterparty, now);

        const monthly = [namedPeriods(now).lastMonth].map((w) => {
          const inWindow = txsWithCounterparty.filter((t) => {
            const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
            return !Number.isNaN(at.getTime()) && at >= w.from && at < w.to;
          });
          return new Map(spendByCategory(inWindow).map((r) => [r.key, r.total]));
        });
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
            monthlySurplus: Number.isFinite(surplus) ? surplus : null,
            now,
          });
        } else {
          goalsWithProgress = [];
        }
      } catch (e: any) {
        console.error(`[Fin] planning data unavailable (${e?.message}) — answering without it.`);
        budgetsWithProgress = undefined;
        goalsWithProgress = undefined;
        memory = undefined;
      }

      // Fees, and the balance reconciliation, in their own failure boundary. Both are additive:
      // if either read fails Fin answers with everything else rather than returning an error, which
      // is the same bargain the planning block above makes.
      let fees: FeeContext | undefined;
      let balanceChange: BalanceReconciliation | undefined;
      let dailyChanges: DailyBalanceChange[] | undefined;
      try {
        const windows = namedPeriods(now);
        const inWindow = (from: Date, to: Date) =>
          txsWithCounterparty.filter((t) => {
            const at = t.createdAt instanceof Date ? t.createdAt : new Date(String(t.createdAt));
            return !Number.isNaN(at.getTime()) && at >= from && at < to;
          });

        const feeWindows = [windows.thisMonth, windows.lastMonth].map((w) =>
          buildFeeWindow({
            label: w.label,
            from: lagosDateString(w.from),
            to: lagosDateString(new Date(w.to.getTime() - 1)),
            transactions: inWindow(w.from, w.to),
          }),
        );

        // Transfer fees are read from bank_transfers because the margin is folded into the ledger
        // amount and has no row of its own. Reported separately — see fin/fees.ts.
        const transferFeeWindows = [];
        for (const w of [windows.thisMonth, windows.lastMonth]) {
          const rows = await getTransferFees(scope, { from: w.from, to: w.to });
          transferFeeWindows.push(
            buildTransferFeeWindow({
              label: w.label,
              from: lagosDateString(w.from),
              to: lagosDateString(new Date(w.to.getTime() - 1)),
              transfers: rows,
            }),
          );
        }

        fees = { windows: feeWindows, transferFees: transferFeeWindows };

        // "Why did my balance drop?" — reconciled from the most recent end-of-day close to the
        // balance now. `dailyBalances` excludes today on purpose, so its first entry is the last
        // completed day and the window below is exactly "today so far".
        if (dailyBalances?.length) {
          const lastClose = dailyBalances[0]!;
          const todayStart = startOfLagosDay(now);
          const reconciliation = buildBalanceReconciliation({
            fromLabel: `at the end of ${lastClose.date}`,
            fromBalance: lastClose.closing,
            toLabel: "now",
            toBalance: walletBalance.balance,
            transactions: inWindow(todayStart, new Date(now.getTime() + 1)),
          });
          if (reconciliation.movementCount > 0) balanceChange = reconciliation;

          const changes = buildDailyBalanceChanges({
            dailyBalances,
            transactions: txsWithCounterparty,
            dayOf: lagosDateString,
          });
          if (changes.length) dailyChanges = changes;
        }
      } catch (e: any) {
        console.error(`[Fin] fee and balance detail unavailable (${e?.message}) — answering without it.`);
        fees = undefined;
        balanceChange = undefined;
        dailyChanges = undefined;
      }

      /*
       * A row in the narration search result set.
       *
       * Built from `TransactionLike` rather than from the accessor's return type because the set is
       * now a union of two searches: ledger rows, and transfers whose narration matched but whose
       * ledger note did not. Typing it from one of the two would make the other unassignable, and
       * `TransactionLike` is exactly the shape `buildFinancialContext` consumes.
       */
      type NarrationRow = TransactionLike & { gatewayTransactionReference?: string | null };
      /*
       * What the customer has actually confirmed recently, with the words the backend reported.
       *
       * Without this Fin has no memory of what it helped them do. Somebody deleted three goals,
       * watched three buttons turn to Done, asked "is my goal deleted?", and was told "neither is
       * deleted" — true of the two that remained, and no answer to the question.
       */
      // Thirty days, not six hours: "how they settled it" is exactly what a customer expects Fin to
      // remember weeks later, and an Auto Fund set up last month is still the live answer to "did I
      // sort that out?".
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      let completedActions: Array<{ kind: string; message: string; at: string }> | undefined;
      try {
        const done = await recentlyExecuted(userId, THIRTY_DAYS_MS, 8);
        if (done.length) {
          completedActions = done.map((a) => ({
            kind: a.kind,
            message: String(a.result?.message ?? "Completed."),
            at: a.executedAt ? lagosHumanTimestamp(a.executedAt) : "recently",
          }));
        }
      } catch (e: any) {
        console.error(`[Fin] could not read completed actions (${e?.message}).`);
      }

      /*
       * Month-by-month totals, from a window that reaches well past the transaction list.
       *
       * Its own failure boundary: a customer losing six-month trends must not cost them the answer to
       * "what did I spend yesterday". Rows are narrow and bucketed before anything reaches the prompt.
       */
      let monthlyHistory: MonthlyHistory | undefined;
      try {
        const historyFloor = startOfLagosMonth(
          new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHLY_HISTORY_MONTHS - 1), 1)),
        );
        const rows = await getMonthlyAggregateRows(scope, { since: historyFloor });
        monthlyHistory = buildMonthlyHistory({ transactions: rows, now, months: MONTHLY_HISTORY_MONTHS });
      } catch (e: any) {
        console.error(`[Fin] monthly history unavailable (${e?.message}) — answering without it.`);
      }

      /*
       * "Find the receipt where I wrote food stuff."
       *
       * Two columns hold that text. `transactions.note` is a sentence PulsePay composed around the
       * customer's words; `bank_transfers.narration` is the words themselves, and it is the only one
       * of the two that sits beside the recipient's name and bank. Both are searched, the transfer
       * results are reduced to what the ledger search missed, and the union is enriched through the
       * same counterparty join the recent-ledger list uses — which is the whole point: the answer to
       * this question is a name, a bank and a time, and none of the three is on a ledger row.
       *
       * Its own failure boundary, like every other optional read: a customer who cannot be told who
       * they paid must still be told their balance.
       */
      let noteSearch: { term: string; rows: NarrationRow[]; truncated: boolean } | undefined;
      const searchTerms = searchTermCandidates(message);
      // Merging two result sets means re-establishing "newest first", which each query guaranteed
      // only within itself. A row with no usable timestamp sorts last rather than throwing.
      const recordedAt = (value: Date | string | null | undefined): number => {
        if (!value) return 0;
        const at = value instanceof Date ? value : new Date(value);
        return Number.isNaN(at.getTime()) ? 0 : at.getTime();
      };
      for (const searchTerm of searchTerms) {
        try {
          const pattern = `%${escapeLikeTerm(searchTerm)}%`;

          const [ledgerHits, transferHits] = await Promise.all([
            searchTransactionNarration(scope, { pattern, limit: MAX_NOTE_SEARCH_RESULTS + 1 }),
            searchTransferNarration(scope, { pattern, limit: MAX_NOTE_SEARCH_RESULTS + 1 }),
          ]);

          const extraTransfers: NarrationRow[] = transfersMissingFromLedger(
            ledgerHits,
            transferHits,
          ).map((t) => ({
            amount: t.amount,
            type: "bank_transfer",
            direction: "DEBIT",
            status: t.status,
            createdAt: t.createdAt,
            note: t.narration,
            counterparty: [t.name, t.bank].filter(Boolean).join(" · ") || null,
            counterpartyName: t.name ?? null,
            counterpartyBank: t.bank ?? null,
            // Null on purpose, and not passed through `enrichCounterparties`: these are the transfers
            // with NO matching ledger row, so there is no reference to join on and the name and bank
            // above already came from the authoritative columns.
            gatewayTransactionReference: null,
          }));

          const enrichedLedger = await enrichCounterparties(scope, ledgerHits);

          const found: NarrationRow[] = [...enrichedLedger, ...extraTransfers].sort(
            (a, b) => recordedAt(b.createdAt) - recordedAt(a.createdAt),
          );

          noteSearch = {
            term: searchTerm,
            rows: found.slice(0, MAX_NOTE_SEARCH_RESULTS),
            truncated: found.length > MAX_NOTE_SEARCH_RESULTS,
          };

          // A narrower fallback term exists precisely for the case where the first one matched
          // nothing. Stop as soon as something is found, so the widest term that hits is the one
          // reported — "rent for August" in preference to every row containing "rent".
          if (found.length > 0) break;
        } catch (e: any) {
          console.error(
            `[Fin] narration search failed (${e?.message}) — answering without it.`,
          );
          noteSearch = undefined;
          break;
        }
      }

      const context = buildFinancialContext({
        balance: walletBalance.balance,
        currency: walletBalance.currency,
        periodLabel: `${lagosMonthName(windowStart)} to date`,
        transactions: txsWithCounterparty,
        recentLimit: 40,
        now,
        dailyBalances,
        commitments,
        vaultBalance,
        budgets: budgetsWithProgress,
        goals: goalsWithProgress,
        memory,
        affordabilityAmount: spendAmountInQuestion(message),
        noteSearch,
        fees,
        vaults: vaultsContext,
        recurringPayments,
        balanceChange,
        dailyChanges,
        completedActions,
        monthlyHistory,
      });

      /*
       * Loaded BEFORE the proposal, because the proposal needs to see earlier turns.
       *
       * Only for one thing: the Vault name. A customer said they were saving for a house, then sent a
       * correction — "sorry, the amount I want to save automatically, my target is 10k" — which names
       * no purpose. The proposer read that one line, fell back to "Savings", and created a Vault
       * called Savings while Fin's own reply said "a Vault called House", because the model could see
       * the conversation and the proposer could not. See `vaultNameFor`.
       */
      const conversationId = await getOrCreateActiveConversation(userId);
      const existing = await loadActiveConversation(userId);
      const priorTurns = existing ? historyForModel(existing.turns) : [];
      const priorCustomerMessages = priorTurns
        .filter((t) => t.role === "user")
        .map((t) => t.text);

      const proposedActions = proposeActions({
        message,
        priorMessages: priorCustomerMessages,
        existingBudgetCategories: (budgetsWithProgress ?? []).map((b) => b.category),
        suggestions: budgetSuggestions,
        hasStatedIncome: memory ? statedMonthlyIncome(memory) !== null : false,
        now,
        eligibleVaults,
        // So a goal that already exists is never offered again. Without this, asking the same thing
        // twice produced two identical goals.
        existingGoals: (goalsWithProgress ?? [])
          .filter((g) => g.achievedAt === null)
          .map((g) => ({
            id: g.id,
            name: g.name,
            target: g.target,
            targetDate: g.targetDate,
            vaultId: g.vaultId ?? null,
          })),
        makeId: newActionId,
      });

      /*
       * Persist what was offered, so confirming it later is a lookup rather than a client-supplied
       * instruction. Best-effort: if this write fails the customer still gets their answer, and the
       * buttons simply will not confirm — which is the safe direction to fail in.
       */
      /*
       * An action is only OFFERED if it was successfully recorded.
       *
       * This used to log a failure and carry on, which produced the worst outcome available: a
       * button whose id does not exist server-side. Tapping it answers 404, and a customer who has
       * just been told they can confirm something is told it is "no longer available".
       *
       * So a failed write withdraws the buttons instead. Fin's reply still arrives, the customer is
       * simply not offered something that cannot happen, and they can ask again.
       */
      let offeredActions: typeof proposedActions = [];
      if (proposedActions.length) {
        try {
          await recordProposedActions({
            userId,
            conversationId,
            actions: proposedActions.map((a) => ({
              id: a.id,
              kind: a.kind,
              label: a.label,
              summary: a.summary,
              payload: a.payload,
              requiresPin: a.requiresPin,
            })),
            now,
          });
          offeredActions = proposedActions;
        } catch (e: any) {
          console.error(
            `[Fin] could not record proposed actions (${e?.message}) — offering none, ` +
              `because a button that cannot be confirmed is worse than no button.`,
          );
        }
      }

      /*
       * The instruction is built from what was actually OFFERED, not from what was proposed.
       *
       * Built before persistence, it could describe a button the customer never received — Fin would
       * say "you can confirm this" next to nothing. Telling a customer they can do something they
       * cannot is the failure this ordering exists to prevent.
       */
      /*
       * A screen to offer, for the half of a savings plan Fin cannot arrange.
       *
       * Fin opens a Vault; the amount, day and time that money goes in by itself needs the customer's
       * transaction PIN and happens on the Vault screen. Without this the removal of that capability
       * would read to a customer as "I can't", which is the dead end the whole feature exists to
       * remove — so the reply carries one thing to tap that lands them there.
       *
       * Deliberately NOT an element of `actions`: everything in that array is executable, is recorded
       * in `fin_pending_actions`, and is POSTed by app builds already in customers' hands. See
       * fin/destinations.ts.
       */
      const offeredDestinations = proposeDestinations({
        message,
        // Subscriptions are reachable too: a recurring TV or electricity bill needs the PIN plus the
        // KYC, compliance and fraud checks that screen runs, so Fin points at it rather than
        // reproducing them.
        vaults: eligibleVaults.map((v) => ({
          id: v.id,
          name: v.name,
          hasSchedule: Boolean(v.scheduleId),
        })),
        // A Vault being offered this turn has nothing to open yet. The handoff comes back on the
        // confirmation instead, which is when there is a real Vault to point at.
        offeringVaultCreation: offeredActions.some((a) => a.kind === "create_vault"),
      });

      const turnInstructions: string[] = [];
      if (offeredActions.length) turnInstructions.push(buildActionInstruction(offeredActions));
      const destinationInstruction = buildDestinationInstruction(offeredDestinations);
      if (destinationInstruction) turnInstructions.push(destinationInstruction);
      if (looksLikeMoneyMovement(message)) turnInstructions.push(MONEY_MOVEMENT_REFUSAL);
      if (turnInstructions.length) context.turnInstructions = turnInstructions;

      /*
       * One audit line per turn naming the CATEGORIES read, never the figures.
       *
       * Fire-and-forget: an audit write must not delay or fail a customer's answer. Per turn rather
       * than per query, because a dozen rows per question produces a table nobody inspects — which
       * is the appearance of oversight rather than the substance of it.
       */
      void auditFinDataAccess({
        userId,
        ipAddress: getClientIp(req),
        categories: [
          "balance",
          "transactions",
          ...(fees ? ["fees"] : []),
          ...(vaultsContext ? ["vaults", "auto_fund"] : []),
          ...(recurringPayments ? ["subscriptions"] : []),
          ...(budgetsWithProgress ? ["budgets"] : []),
          ...(goalsWithProgress ? ["goals"] : []),
          ...(noteSearch ? ["narration_search"] : []),
        ],
      }).catch(() => {});

      await appendTurn(userId, conversationId, { role: "user", text: String(message).slice(0, 4000) });
      await titleIfUnset(userId, conversationId, String(message));

      /*
       * What they discussed in earlier threads, so a new chat is not a blank slate.
       *
       * Read after the conversation id is known so the active thread — whose turns are supplied in
       * full as history — is excluded rather than summarised twice. Best-effort: losing the digest
       * costs continuity, and that must not cost them their answer.
       */
      try {
        const prior = await priorConversations(userId, conversationId);
        if (prior.length) context.priorConversations = prior;
      } catch (e: any) {
        console.error(`[Fin] could not read earlier conversations (${e?.message}).`);
      }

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


      res.json({
        reply: result.reply,
        ...(result.degraded ? { degraded: true, reason: result.reason } : {}),
        // Only what was recorded. An id the confirm route cannot find is not an offer.
        ...(offeredActions.length ? { actions: offeredActions } : {}),
        /*
         * Screens, not actions. Nothing here is executable and nothing here is persisted — a client
         * that does not recognise the field ignores it, which is exactly what older app builds do.
         */
        ...(offeredDestinations.length ? { destinations: offeredDestinations } : {}),
      });
    } catch (e: any) {
      console.error("[Fin] money-chat failed before analysis:", e?.message ?? e);
      res.status(503).json({
        reply: "Fin can't reach your account data right now. Please try again shortly.",
        degraded: true,
        reason: "DATA_UNAVAILABLE",
      });
    }
  });


  app.get("/api/money/summary", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const now = new Date();
      const period = String(req.query.period || "this-month");
      const requestedMonth = parseMonthKey(req.query.month);

      let start: Date;
      let until: Date;
      let periodLabel: string;
      let prevStart: Date;
      let prevUntil: Date;
      let monthKey: { year: number; month: number } | null = null;

      if (requestedMonth) {
        monthKey = clampMonth(requestedMonth, now);
        const w = lagosMonthWindow(monthKey.year, monthKey.month);
        const prev = shiftMonth(monthKey, -1);
        const pw = lagosMonthWindow(prev.year, prev.month);
        start = w.from;
        until = w.until;
        periodLabel = w.label;
        prevStart = pw.from;
        prevUntil = pw.until;
      } else {
        const current = currentLagosMonth(now);
        switch (period) {
          case "last-month": {
            monthKey = shiftMonth(current, -1);
            const w = lagosMonthWindow(monthKey.year, monthKey.month);
            const prev = shiftMonth(monthKey, -1);
            const pw = lagosMonthWindow(prev.year, prev.month);
            start = w.from; until = w.until; periodLabel = w.label;
            prevStart = pw.from; prevUntil = pw.until;
            break;
          }
          case "3-months": {
            const first = shiftMonth(current, -2);
            start = lagosMonthWindow(first.year, first.month).from;
            until = lagosMonthWindow(current.year, current.month).until;
            periodLabel = "Last 3 months";
            const prevFirst = shiftMonth(current, -5);
            prevStart = lagosMonthWindow(prevFirst.year, prevFirst.month).from;
            prevUntil = start;
            break;
          }
          case "6-months": {
            const first = shiftMonth(current, -5);
            start = lagosMonthWindow(first.year, first.month).from;
            until = lagosMonthWindow(current.year, current.month).until;
            periodLabel = "Last 6 months";
            const prevFirst = shiftMonth(current, -11);
            prevStart = lagosMonthWindow(prevFirst.year, prevFirst.month).from;
            prevUntil = start;
            break;
          }
          case "all": {
            start = lagosMonthWindow(2020, 1).from;
            until = lagosMonthWindow(current.year, current.month).until;
            periodLabel = "All time";
            prevStart = start;
            prevUntil = start;
            break;
          }
          default: {
            monthKey = current;
            const w = lagosMonthWindow(current.year, current.month);
            const prev = shiftMonth(current, -1);
            const pw = lagosMonthWindow(prev.year, prev.month);
            start = w.from; until = w.until; periodLabel = w.label;
            prevStart = pw.from; prevUntil = pw.until;
            break;
          }
        }
      }

      const summaryColumns = {
        status: transactions.status,
        direction: transactions.direction,
        type: transactions.type,
        amount: transactions.amount,
        createdAt: transactions.createdAt,
      };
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
            gte(transactions.createdAt, start),
            lt(transactions.createdAt, until)
          )
        ),
        period !== "all" || requestedMonth
          ? db.select(summaryColumns).from(transactions).where(
              and(
                storage.walletStatementScope(wallet.id),
                gte(transactions.createdAt, prevStart),
                lt(transactions.createdAt, prevUntil)
              )
            )
          : Promise.resolve<SummaryRow[]>([]),
      ]);

      const totals = netMoneyFlow(allTxs);
      const moneyIn = totals.moneyIn;
      const moneyOut = totals.moneyOut;
      const excludedUnsettled = totals.excluded.unsettled;
      const excludedInternal = totals.excluded.internal;
      const excludedRefunds = totals.excluded.refunds;

      const categoryBreakdown = totals.categories
        .map((row) => ({
          category: row.key,
          label: categoryLabel(row.key),
          total: row.total,
          count: row.count,
          percentage: moneyOut > 0 ? Math.round((row.total / moneyOut) * 1000) / 10 : 0,
        }));

      const previousPeriodOut = netMoneyFlow(prevTxs).moneyOut;

      const MIN_BASELINE_SHARE = 0.1;
      const comparable =
        previousPeriodOut > 0 && previousPeriodOut >= moneyOut * MIN_BASELINE_SHARE;

      const changePercent = comparable
        ? Math.round(((moneyOut - previousPeriodOut) / previousPeriodOut) * 100)
        : 0;
      const direction = !comparable && previousPeriodOut > 0
        ? "incomparable"
        : changePercent > 0
          ? "up"
          : changePercent < 0
            ? "down"
            : "same";

      const elapsedUntil = Math.min(now.getTime(), until.getTime());
      const daysDiff = Math.max(1, Math.ceil((elapsedUntil - start.getTime()) / (1000 * 60 * 60 * 24)));
      const dailyAverage = Math.round((moneyOut / daysDiff) * 100) / 100;

      res.json({
        moneyIn: Math.round(moneyIn * 100) / 100,
        moneyOut: Math.round(moneyOut * 100) / 100,
        net: Math.round((moneyIn - moneyOut) * 100) / 100,
        periodLabel,
        month: monthKey ? formatMonthKey(monthKey) : null,
        canGoForward: monthKey ? !isFutureMonth(shiftMonth(monthKey, 1), now) : false,
        windowStart: start.toISOString(),
        windowUntil: until.toISOString(),
        transactionCount: allTxs.length,
        excluded: {
          unsettled: excludedUnsettled,
          internal: excludedInternal,
          refunds: excludedRefunds,
        },
        dailyAverage,
        categoryBreakdown,
        periodComparison: {
          previousPeriodOut: Math.round(previousPeriodOut * 100) / 100,
          changePercent,
          direction,
          hasPrevious: previousPeriodOut > 0,
          comparable,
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

      const currentMonth = currentLagosMonth(now);
      const firstMonth = shiftMonth(currentMonth, -(months - 1));
      const start = lagosMonthWindow(firstMonth.year, firstMonth.month).from;
      const until = lagosMonthWindow(currentMonth.year, currentMonth.month).until;

      const allTxs = await db.select({
        status: transactions.status,
        direction: transactions.direction,
        type: transactions.type,
        amount: transactions.amount,
        createdAt: transactions.createdAt,
      }).from(transactions).where(
        and(
          storage.walletStatementScope(wallet.id),
          gte(transactions.createdAt, start),
          lt(transactions.createdAt, until)
        )
      );

      const monthMap: Record<string, { moneyIn: number; moneyOut: number }> = {};
      for (let i = 0; i < months; i++) {
        monthMap[formatMonthKey(shiftMonth(firstMonth, i))] = { moneyIn: 0, moneyOut: 0 };
      }

      for (const tx of allTxs) {
        if (!isSettled(tx)) continue;
        const flow = categorise(tx).flow;
        if (flow === "internal") continue;
        const d = tx.createdAt ? new Date(tx.createdAt) : null;
        if (!d || isNaN(d.getTime())) continue;
        const parts = lagosParts(d);
        const key = formatMonthKey({ year: parts.year, month: parts.month });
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

      let thisMonthOut = 0;
      let lastMonthOut = 0;
      const thisMonthCategories: Record<string, number> = {};
      const lastMonthCategories: Record<string, number> = {};
      let thisMonthDays = Math.max(1, Math.ceil((now.getTime() - thisMonthStart.getTime()) / (1000 * 60 * 60 * 24)));

      for (const tx of recentTxs) {
        if (!isSettled(tx)) continue;
        const cat = categorise(tx);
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

  app.get("/api/transactions/:id", isAuthenticated, async (req: any, res, next: any) => {
    if (!/^\d+$/.test(String(req.params.id))) { return next(); }
    try {
      const userId = getUserId(req);
      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Wallet not found" }); return; }

      const txId = parseInt(req.params.id);
      if (isNaN(txId)) { res.status(400).json({ message: "Invalid transaction ID" }); return; }

      const [tx] = await db.select().from(transactions).where(and(eq(transactions.id, txId), storage.walletStatementScope(wallet.id)));
      if (!tx) { res.status(404).json({ message: "Transaction not found" }); return; }

      const [enriched] = await withCounterparties([tx], wallet.id);
      res.json(enriched ?? tx);
    } catch (e: any) {
      console.error("[TransactionDetails] Error:", e.message);
      res.status(500).json({ message: "Failed to fetch transaction details" });
    }
  });

  app.post("/api/user/pin/set", isAuthenticated, checkSuspension, financialLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { pin, oldPin, password } = req.body;
      if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
        { res.status(400).json({ message: "PIN must be exactly 4 digits." }); return; }
      }
      const [u] = await db.select({
        transferPinHash: users.transferPinHash,
        forcesPinReset: users.forcesPinReset,
        passwordHash: users.passwordHash,
      }).from(users).where(eq(users.id, userId));

      const hasExistingPin = !!u?.transferPinHash;
      const isPinReset = !!u?.forcesPinReset;
      // What must be proved, and whether transfers pause afterwards. See `pinSetRequirement` for why.
      const requirement = pinSetRequirement({
        hasExistingPin,
        forcesPinReset: isPinReset,
      });

      if (requirement.proof === "CURRENT_PIN") {
        if (!oldPin) { res.status(400).json({ code: "OLD_PIN_REQUIRED", message: "Your current PIN is required to change it." }); return; }
        const result = await verifyTransferPin(userId, oldPin);
        if (result.locked) { res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Account locked. Too many failed attempts.", lockedUntil: result.lockedUntil }); return; }
        if (!result.valid) { res.status(401).json({ code: "WRONG_PIN", message: "Incorrect current PIN.", attemptsLeft: result.attemptsLeft }); return; }
      } else {
        // No current PIN to prove — a first PIN, or one cleared by a forced reset.
        /*
         * Every PulsePay account registers with a password; there is no SSO. A row without one is
         * an anomaly, and the PulsePay way out of it is the normal one — "Forgot password" sets a
         * password — never a PIN set on the session alone.
         */
        if (!u?.passwordHash) {
          res.status(403).json({
            code: "PASSWORD_NOT_SET",
            message: "Set a password for your account with \"Forgot password\" on the sign-in screen, then set your PIN.",
          });
          return;
        }
        if (typeof password !== "string" || password.length === 0) {
          res.status(400).json({
            code: "PASSWORD_REQUIRED",
            message: "Enter your account password to set your transaction PIN.",
          });
          return;
        }
        const passwordOk = await bcrypt.compare(password, u.passwordHash);
        if (!passwordOk) {
          logSecurityEvent("pin_set_password_rejected", {
            userId,
            ipAddress: getClientIp(req),
            endpoint: req.path,
            details: isPinReset
              ? "Wrong password while setting a PIN after a forced reset"
              : "Wrong password while setting a first transaction PIN",
          });
          res.status(401).json({ code: "WRONG_PASSWORD", message: "That password is not right." });
          return;
        }
      }

      await setTransferPin(userId, pin);

      logSecurityEvent("pin_set", {
        userId,
        ipAddress: getClientIp(req),
        details:
          requirement.proof === "CURRENT_PIN"
            ? "Transfer PIN changed"
            : isPinReset
              ? "Transfer PIN set after a forced reset (password confirmed)"
              : "Transfer PIN set for first time (password confirmed)",
      });

      let holdUntil: Date | null = null;
      if (requirement.holdReason) {
        holdUntil = await applyTransferHold(
          userId,
          TRANSFER_HOLD_REASON.PIN_CHANGED,
          {
            ip: getClientIp(req),
            currentSid: String((req as any).sessionID ?? "") || undefined,
          },
        );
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

  app.post("/api/pin/reset-request", isAuthenticated, financialLimiter, otpLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      if (!u?.email) { res.status(404).json({ message: "User not found." }); return; }

      const issued = await issueCode({
        userId,
        channel: "PIN_RESET",
        destination: u.email,
        firstName: u.firstName,
      });

      logSecurityEvent("pin_reset_otp_sent", {
        userId,
        ipAddress: getClientIp(req),
        details: `PIN reset OTP sent to ${issued.masked}`,
      });

      res.json({ sent: issued.sent, maskedEmail: issued.masked, undeliverable: issued.undeliverable });
    } catch (e: any) {
      internalError(res, e, "Failed to send reset code.");
    }
  });

  app.post("/api/pin/reset-verify", isAuthenticated, financialLimiter, otpLimiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { otp, newPin } = req.body;
      if (!otp || !newPin || !/^\d{4}$/.test(newPin)) {
        { res.status(400).json({ message: "Valid 6-digit OTP and 4-digit PIN are required." }); return; }
      }

      const outcome = await verifyCode({ userId, channel: "PIN_RESET", code: String(otp) });
      if (!outcome.ok) {
        res.status(400).json({
          code: outcome.code,
          message: outcome.message,
          ...(outcome.code === "INCORRECT" ? { attemptsLeft: outcome.attemptsLeft } : {}),
        });
        return;
      }

      await setTransferPin(userId, newPin);
      logSecurityEvent("pin_reset", { userId, ipAddress: getClientIp(req), details: "Transfer PIN reset via OTP" });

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

  app.post("/api/admin/users/:userId/trigger-pin-reset", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/users/:userId/unblock", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/users/:userId/unlock-login", isAdminMiddleware, async (req: any, res) => {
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


  app.get("/api/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const currentToken = req.session?.id ?? "";
      const rows = await db
        .select({
          id: activeSessions.id,
          deviceInfo: activeSessions.deviceInfo,
          deviceModel: activeSessions.deviceModel,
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

  app.post("/api/pin/verify", pinVerifyLimiter, async (req: any, res) => {
    try {
      let userId: string | undefined;
      if (req.session?.userId) {
        userId = req.session.userId;
      }
      if (!userId) {
        { res.json({ valid: false, error: "Session expired. Please log in again." }); return; }
      }
      const { pin, scope } = req.body;
      if (!pin) { res.json({ valid: false, error: "PIN is required" }); return; }
      const result =
        scope === "card-view"
          ? await verifyPinForRead(userId, pin)
          : await verifyTransferPin(userId, pin);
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
      await revokeFamiliesForSession(row.sessionToken, "session_revoked_by_user");
      await db.delete(activeSessions).where(eq(activeSessions.id, row.id));
      await db.execute(sql`DELETE FROM sessions WHERE sid = ${row.sessionToken}`);
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `Session ${req.params.id} revoked by user` });
      res.json({ success: true, message: "Session revoked." });
    } catch (e: any) { internalError(res, e); }
  });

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
        await revokeFamiliesForSession(s.sessionToken, "other_sessions_revoked_by_user");
        await db.delete(activeSessions).where(eq(activeSessions.id, s.id));
        await db.execute(sql`DELETE FROM sessions WHERE sid = ${s.sessionToken}`);
      }
      logSecurityEvent("session_revoked", { userId, ipAddress: getClientIp(req), details: `${toRevoke.length} other session(s) revoked` });
      res.json({ success: true, revoked: toRevoke.length });
    } catch (e: any) { internalError(res, e); }
  });


  app.patch("/api/admin/users/:userId/rbac", isSuperAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/users/:userId/cards", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const cards = await db.select().from(virtualCards).where(eq(virtualCards.userId, userId)).orderBy(desc(virtualCards.createdAt));
      res.json(cards);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/users/:userId/card-transactions", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const { userId } = req.params;
      const txs = await db.select().from(cardTransactions).where(eq(cardTransactions.userId, userId)).orderBy(desc(cardTransactions.createdAt)).limit(100);
      res.json(txs);
    } catch (e: any) { internalError(res, e); }
  });


const SECURITY_EVENT_TOTAL_CAP = 10_000;

  app.get("/api/admin/security-events", isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "100")) || 100, 1), 500);
      const offset = Math.max(parseInt(String(req.query.offset ?? "0")) || 0, 0);
      const severity = typeof req.query.severity === "string" ? req.query.severity.trim() : "";
      const type = typeof req.query.type === "string" ? req.query.type.trim() : "";
      const state = typeof req.query.state === "string" ? req.query.state.trim() : "";
      const since = typeof req.query.since === "string" ? new Date(req.query.since) : null;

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
        db.execute(sql`
          SELECT count(*)::int AS n FROM (
            SELECT 1 FROM ${securityEvents}
            ${where ? sql`WHERE ${where}` : sql``}
            LIMIT ${SECURITY_EVENT_TOTAL_CAP + 1}
          ) capped
        `),
      ]);

      const counted = Number((totalRow as any).rows?.[0]?.n ?? (totalRow as any)[0]?.n ?? 0);
      const totalIsCapped = counted > SECURITY_EVENT_TOTAL_CAP;
      const total = totalIsCapped ? SECURITY_EVENT_TOTAL_CAP : counted;
      res.json({
        events: rows,
        total,
        totalIsCapped,
        limit,
        offset,
        hasMore: totalIsCapped || offset + rows.length < total,
      });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/security-events/summary", isAdminMiddleware, async (_req: any, res) => {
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
        needsAttention: Number(bySeverity.high ?? 0) + Number(bySeverity.critical ?? 0),
        total: rows.reduce((sum, row) => sum + Number(row.n), 0),
      });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/security-events/acknowledge", isAdminMiddleware, async (req: any, res) => {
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


  app.get("/api/admin/security/verify", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runVerificationSuite();
      res.json(report);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/audit-log", isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
      const offset = Math.max(Number(req.query.offset) || 0, 0);

      const staffFilter = normaliseStaffId(req.query.staffId as string | undefined);

      const rows = await db
        .select()
        .from(adminAuditLogs)
        .where(staffFilter ? eq(adminAuditLogs.adminStaffId, staffFilter) : undefined)
        .orderBy(desc(adminAuditLogs.createdAt), desc(adminAuditLogs.id))
        .limit(limit)
        .offset(offset);

      const logs = rows.map((row) => {
        let metadata: unknown = {};
        if (row.details) {
          try {
            metadata = JSON.parse(row.details);
          } catch {
            metadata = { detail: row.details };
          }
        }
        return {
          log_id: row.logId,
          admin_id: row.adminStaffId,
          admin_user_id: row.adminId,
          admin_email: row.adminEmail,
          admin_role: row.adminRole,
          action: row.action,
          category: row.category,
          target_user_id: row.targetId,
          target_type: row.targetType,
          ip_address: row.ipAddress,
          user_agent: row.userAgent,
          timestamp: row.createdAt,
          metadata,
        };
      });

      return res.json({ logs, limit, offset, hasMore: rows.length === limit });
    } catch (e: any) { return internalError(res, e); }
  });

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

      const alertTo = emailConfig.customerInboxEmail;
      {
        enqueueEmail({
          dedupeKey: `guest-ticket:${row.id}`,
          to: alertTo,
          userId: null,
          category: "guest_ticket_alert",
          subject: `New landing-page enquiry from ${guestName?.trim() || "a visitor"}`,
          ...(guestEmail?.trim() ? { replyTo: guestEmail.trim() } : {}),
          html: guestTicketAlertEmailHtml({
            fromEmail: guestEmail?.trim() || "no address supplied",
            type: "info",
            subject: `Guest enquiry — ${thread.slice(0, 8)}`,
            message: message.trim(),
          }),
        });
      }

      return res.json({ success: true, id: row.id, sessionId: thread });
    } catch (e: any) { return internalError(res, e); }
  });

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

  app.get("/api/admin/guest-support", isAdminMiddleware, async (_req: any, res) => {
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

  app.patch("/api/admin/guest-support/:sessionId/read", isAdminMiddleware, async (req: any, res) => {
    try {
      await db.update(guestSupportMessages).set({ isRead: true })
        .where(eq(guestSupportMessages.sessionId, req.params.sessionId));
      return res.json({ success: true });
    } catch (e: any) { return internalError(res, e); }
  });

  app.post("/api/admin/webhooks/enable-ip-allowlist", isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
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


  app.post("/api/admin/audit-log/client", isAdminMiddleware, async (req: any, res) => {
    try {
      const { action, category, targetId, details } = req.body;
      if (!action || !category) return res.status(400).json({ message: "action and category required" });
      await logAdminAction(req, { action, category, targetId, details });
      return res.json({ success: true });
    } catch (e: any) { return internalError(res, e); }
  });

  app.get("/api/admin/security/audit", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const report = await runAuditSuite();
      res.json(report);
    } catch (e: any) { internalError(res, e); }
  });




  app.get("/api/pricing/tiers", async (_req, res) => {
    try {
      const tiers = await getPricingTiers();
      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300, stale-while-revalidate=600");
      res.json(tiers);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/pricing-tiers", isAdminMiddleware, async (_req, res) => {
    try {
      const tiers = await db.select().from(adminPricingTiers).orderBy(adminPricingTiers.sortOrder, adminPricingTiers.minAmount);
      res.json(tiers);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/pricing-tiers/audit", isAdminMiddleware, async (_req, res) => {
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

  app.post("/api/admin/pricing-tiers", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const { label, minAmount, maxAmount, standardFee, sortOrder, isActive } = req.body;
      if (!label || minAmount == null || standardFee == null) {
        { res.status(400).json({ message: "label, minAmount and standardFee are required" }); return; }
      }
      const maxForBracket = maxAmount != null ? Number(maxAmount) : null;
      const floor = minimumFeeForAmountRange(maxForBracket);
      if (Number(standardFee) < floor) {
        res.status(400).json({
          message:
            `₦${Number(standardFee).toLocaleString()} is below the ₦${floor} 9PSB charges us for a transfer ` +
            `at the top of this bracket, so every transfer near that amount would lose money. ` +
            `Set at least ₦${floor}.`,
          minimumFee: floor,
        });
        return;
      }
      const derivedTokenFee = minimumFeeForAmountRange(maxForBracket);
      const [tier] = await db.insert(adminPricingTiers).values({
        label,
        minAmount: String(minAmount),
        maxAmount: maxAmount != null ? String(maxAmount) : null,
        standardFee: String(standardFee),
        tokenFee: derivedTokenFee.toFixed(2),
        sortOrder: sortOrder ?? 0,
        isActive: isActive !== false,
        updatedBy: adminId,
      }).returning();
      await auditLog(req, "PRICING_TIER_CREATE", "control", String(tier.id), { label, minAmount, maxAmount, standardFee, tokenFee: derivedTokenFee });
      res.status(201).json(tier);
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/admin/pricing-tiers/:id", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const adminId = getUserId(req);
      const tierId = parseInt(req.params.id, 10);
      const { label, minAmount, maxAmount, standardFee, sortOrder, isActive } = req.body;

      const [current] = await db.select().from(adminPricingTiers).where(eq(adminPricingTiers.id, tierId));
      if (!current) { res.status(404).json({ message: "Pricing bracket not found" }); return; }

      const effectiveMax =
        maxAmount !== undefined
          ? (maxAmount != null ? Number(maxAmount) : null)
          : (current.maxAmount != null ? Number(current.maxAmount) : null);
      const floor = minimumFeeForAmountRange(effectiveMax);

      if (standardFee != null && Number(standardFee) < floor) {
        res.status(400).json({
          message:
            `₦${Number(standardFee).toLocaleString()} is below the ₦${floor} 9PSB charges us for a transfer ` +
            `at the top of this bracket, so every transfer near that amount would lose money. ` +
            `Set at least ₦${floor}.`,
          minimumFee: floor,
        });
        return;
      }

      const updates: Record<string, any> = { updatedAt: new Date(), updatedBy: adminId };
      if (label != null) updates.label = label;
      if (minAmount != null) updates.minAmount = String(minAmount);
      if (maxAmount !== undefined) updates.maxAmount = maxAmount != null ? String(maxAmount) : null;
      if (standardFee != null) updates.standardFee = String(standardFee);
      if (sortOrder != null) updates.sortOrder = sortOrder;
      if (isActive != null) updates.isActive = isActive;
      updates.tokenFee = floor.toFixed(2);
      const [updated] = await db.update(adminPricingTiers).set(updates).where(eq(adminPricingTiers.id, tierId)).returning();
      if (!updated) { res.status(404).json({ message: "Tier not found" }); return; }
      await auditLog(req, "PRICING_TIER_UPDATE", "control", String(tierId), updates);
      res.json(updated);
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/pricing-tiers/:id", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const tierId = parseInt(req.params.id, 10);
      await db.delete(adminPricingTiers).where(eq(adminPricingTiers.id, tierId));
      await auditLog(req, "PRICING_TIER_DELETE", "control", String(tierId), {});
      res.json({ success: true });
    } catch (e: any) { internalError(res, e); }
  });


  app.get("/api/user/referral", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [userRow] = await db
        .select({ referralCode: users.referralCode, freeTransferTokens: users.freeTransferTokens })
        .from(users).where(eq(users.id, userId));
      if (!userRow) { res.status(404).json({ message: "User not found" }); return; }

      const referralCode = userRow.referralCode ?? (await ensureReferralCode(userId));

      const [stats, rewardPerSideNgn, fundingThresholdNgn, programmeEnabled] = await Promise.all([
        getUserReferralStats(userId),
        getReferralRewardNgn(),
        getFundingThresholdNgn(),
        isReferralProgrammeEnabled(),
      ]);

      res.json({
        referralCode,
        programmeEnabled,
        freeTransferTokens: userRow.freeTransferTokens,
        rewardPerSideNgn,
        fundingThresholdNgn,
        stats,
        shareLink: referralCode
          ? `https://pulsepay.com.ng/signup?ref=${referralCode}`
          : null,
      });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/pricing/fee-preview", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const amount = parseFloat(String(req.query.amount || "0"));
      if (isNaN(amount) || amount <= 0) { res.status(400).json({ message: "Valid amount required" }); return; }
      /*
       * `type=pulsepay` quotes the PulsePay-to-PulsePay rule; anything else (and no type, which is
       * what every existing client sends) quotes the bank-transfer brackets exactly as before.
       */
      if (String(req.query.type ?? "").toLowerCase() === "pulsepay") {
        const wallet = await getOrCreateWallet(userId);
        const quote = await previewP2PTransferFee(wallet.id);
        res.json({
          ...quote,
          amount,
          total: koboToNumber(addKobo(toKobo(amount), toKobo(quote.fee))),
        });
        return;
      }
      const result = await previewTransferFee(userId, amount);
      res.json({
        ...result,
        amount,
        total: koboToNumber(addKobo(toKobo(amount), toKobo(result.fee))),
        minimumTransferNgn: MINIMUM_TRANSFER_NGN,
        belowMinimum: amount < MINIMUM_TRANSFER_NGN,
      });
    } catch (e: any) { internalError(res, e); }
  });


  /*
   * The PulsePay-to-PulsePay rule as it stands, in words, for the admin panel's status line. Edited
   * through the generic PATCH /api/admin/controls/:key (super admin, audit-logged) like every other
   * control — this only reads.
   */
  app.get("/api/admin/pricing/pulsepay", isAdminMiddleware, async (_req, res) => {
    try {
      const config = await loadP2PPricing();
      const free = config.mode === "free" || (config.feeAfterAllowance === 0);
      const naira = (n: number) => `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
      const window = config.reset === "lagos_day" ? "per day (resets at midnight, Lagos time)" : "per rolling 24 hours";
      res.json({
        ...config,
        effectivelyFree: free,
        status:
          config.mode === "free"
            ? "Completely free — unlimited PulsePay-to-PulsePay transfers, no fee."
            : config.feeAfterAllowance === 0
              ? `Free in practice — the allowance is ${config.freePerDay} ${window}, but the fee after it is ₦0.`
              : config.freePerDay === 0
                ? `Every PulsePay-to-PulsePay transfer costs ${naira(config.feeAfterAllowance)}.`
                : `${config.freePerDay} free ${window}, then ${naira(config.feeAfterAllowance)} per transfer.`,
        bankTransfersUnaffected: true,
      });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/referrals/summary", isAdminMiddleware, async (_req, res) => {
    try {
      res.json(await getReferralSummary());
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/referrals/search", isAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/referrals", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/referrals/:id/approve", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/referrals/:id/reject", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/referrals/approve-batch", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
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

  app.patch("/api/admin/users/:id/adjust-tokens", isSuperAdminMiddleware, async (req: any, res) => {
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
      const requested = Number(req.query?.limit);
      const items = await storage.getNotifications(
        userId,
        Number.isFinite(requested) ? requested : undefined,
      );
      res.json(items);
    } catch (e: any) { internalError(res, e); }
  });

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

  app.delete("/api/notifications", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      if (!userId) { res.status(401).json({ message: "Unauthorized" }); return; }
      await storage.deleteAllNotifications(userId);
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e, "Failed to delete notifications"); }
  });

  app.post("/api/admin/notifications/audience", isAdminMiddleware, async (req: any, res) => {
    try {
      const { resolveAudience, validateAudience } = await import("../notifications/audience.js");
      const filter = {
        kycTiers: Array.isArray(req.body?.kycTiers)
          ? req.body.kycTiers.map((n: any) => Number.parseInt(String(n), 10)).filter(Number.isFinite)
          : undefined,
        minBalance: req.body?.minBalance === undefined || req.body?.minBalance === null || req.body?.minBalance === ""
          ? undefined
          : Number(req.body.minBalance),
        maxBalance: req.body?.maxBalance === undefined || req.body?.maxBalance === null || req.body?.maxBalance === ""
          ? undefined
          : Number(req.body.maxBalance),
        usdCard: req.body?.usdCard === "with" || req.body?.usdCard === "without" ? req.body.usdCard : undefined,
      };

      const invalid = validateAudience(filter);
      if (invalid) { res.status(400).json({ ok: false, message: invalid }); return; }

      const resolved = await resolveAudience(filter, { countOnly: true });
      res.json({
        ok: true,
        total: resolved.total,
        scope: resolved.scope,
        description: resolved.description,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/notifications/send", isAdminMiddleware, async (req, res) => {
    try {
      const schema = z.object({
        target: z.enum(["all", "user"]),
        userId: z.string().optional(),
        title: z.string().min(1).max(120),
        body: z.string().min(1).max(500),
        type: z.enum(["info", "success", "warning", "alert"]).default("info"),
        imageUrl: z
          .string()
          .trim()
          .url()
          .refine((u) => u.startsWith("https://"), "Image URL must be https://")
          .optional(),
        linkUrl: z.string().trim().max(200).optional(),

        category: z.enum(["MONEY", "SECURITY", "ACCOUNT", "NEWS"]).optional(),
        iconType: z.enum(["wallet", "shield", "bell", "gift", "card", "info", "alert", "trending-up"]).optional(),
        shortSummary: z.string().trim().max(160).optional(),
        actionType: z.enum(["INTERNAL_ROUTE", "EXTERNAL_URL", "NONE"]).optional(),
        actionTarget: z.string().trim().max(200).optional(),
        actionLabel: z.string().trim().max(48).optional(),
        inApp: z.boolean().default(true),
        push: z.boolean().default(true),

        audience: z
          .object({
            kycTiers: z.array(z.number().int().min(0).max(3)).optional(),
            minBalance: z.number().nonnegative().optional(),
            maxBalance: z.number().nonnegative().optional(),
            usdCard: z.enum(["with", "without"]).optional(),
          })
          .optional(),
      })
      .refine((d) => d.inApp || d.push, {
        message: "Select at least one delivery method — in-app feed or push.",
      })
      .refine((d) => d.actionType !== "INTERNAL_ROUTE" && d.actionType !== "EXTERNAL_URL"
        ? true
        : !!(d.actionTarget && d.actionLabel), {
        message: "A call-to-action needs both a target and a button label.",
      })
      .refine((d) => d.actionType !== "EXTERNAL_URL" || !!d.actionTarget?.startsWith("https://"), {
        message: "An external call-to-action must be an https:// URL.",
      });
      const data = schema.parse(req.body);
      const tapData = { url: data.linkUrl && data.linkUrl.startsWith("/") ? data.linkUrl : "/" };

      const rich = {
        category: data.category ?? null,
        iconType: data.iconType ?? null,
        shortSummary: data.shortSummary ?? null,
        actionType: data.actionType ?? null,
        actionTarget: data.actionTarget ?? null,
        actionLabel: data.actionLabel ?? null,
        inApp: data.inApp,
      } as const;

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
          broadcastId,
          ...rich,
        });
        res.json({ ok: true, broadcastId, sent: 1, queued: outcome.queued, audience: "1 specific customer" });
      } else {
        const { resolveAudience, validateAudience, describeAudience } = await import(
          "../notifications/audience.js"
        );
        const filter = data.audience ?? {};
        const invalid = validateAudience(filter);
        if (invalid) { res.status(400).json({ message: invalid }); return; }

        let resolved;
        try {
          resolved = await resolveAudience(filter);
        } catch (err: any) {
          res.status(400).json({ message: err?.message ?? "Could not resolve the audience." });
          return;
        }

        if (resolved.total === 0) {
          res.status(400).json({
            message: `This audience matches no customers (${resolved.description}). Check the filters.`,
            code: "EMPTY_AUDIENCE",
          });
          return;
        }

        const outcome = await notifyAllUsers(resolved.userIds, {
          title: data.title,
          body: data.body,
          type: data.type,
          channelId: "general",
          data: tapData,
          imageUrl: data.imageUrl ?? null,
          dedupeKeyPrefix: broadcastId,
          broadcastId,
          ...rich,
        });

        await auditLog(req, "BROADCAST_SENT", "notification", broadcastId, {
          title: data.title,
          category: data.category ?? null,
          audience: resolved.description,
          scope: resolved.scope,
          recipients: resolved.total,
          delivery: { inApp: data.inApp, push: data.push },
        });

        res.json({
          ok: true,
          broadcastId,
          sent: resolved.total,
          queued: outcome.queued,
          audience: resolved.description,
        });
      }
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/notifications/list", isAdminMiddleware, async (_req, res) => {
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

      const seen = new Map<string, any>();
      for (const row of rows) {
        const key = `${row.title}||${row.body}`;
        if (!seen.has(key)) {
          seen.set(key, { ...row, recipientCount: 1 });
        } else {
          seen.get(key).recipientCount++;
          if (seen.get(key).recipientCount > 1) {
            seen.get(key).target = "all";
          }
        }
      }
      const unique = Array.from(seen.values());
      res.json(unique);
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/notifications/:id", isAdminMiddleware, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) { res.status(400).json({ message: "Invalid id" }); return; }
      const [target] = await db.select({ title: notifications.title, body: notifications.body })
        .from(notifications).where(eq(notifications.id, id));
      if (!target) { res.status(404).json({ message: "Notification not found" }); return; }
      await db.delete(notifications).where(
        and(eq(notifications.title, target.title), eq(notifications.body, target.body))
      );
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/notifications/:id/user/:userId", isAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const targetUserId = req.params.userId;
      if (isNaN(id)) { res.status(400).json({ message: "Invalid id" }); return; }
      if (!targetUserId) { res.status(400).json({ message: "Missing userId" }); return; }
      const [target] = await db.select({ id: notifications.id, userId: notifications.userId })
        .from(notifications).where(and(eq(notifications.id, id), eq(notifications.userId, targetUserId)));
      if (!target) { res.status(404).json({ message: "Notification not found" }); return; }
      await db.delete(notifications).where(
        and(
          eq(notifications.id, id),
          eq(notifications.userId, targetUserId)
        )
      );
      res.json({ ok: true });
    } catch (e: any) { internalError(res, e); }
  });



  const broadcastFilterFromBody = (body: any) => ({
    kycTiers: Array.isArray(body?.kycTiers)
      ? body.kycTiers.map((n: any) => Number.parseInt(String(n), 10)).filter(Number.isFinite)
      : undefined,
    minBalance:
      body?.minBalance === undefined || body?.minBalance === null || body?.minBalance === ""
        ? undefined
        : Number(body.minBalance),
    maxBalance:
      body?.maxBalance === undefined || body?.maxBalance === null || body?.maxBalance === ""
        ? undefined
        : Number(body.maxBalance),
    usdCard: body?.usdCard === "with" || body?.usdCard === "without" ? body.usdCard : undefined,
  });

  app.post("/api/admin/email-broadcasts/preview", isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { previewBroadcast, validateBroadcast } = await import("../email/broadcast.js");
      const draft = {
        subject: String(req.body?.subject ?? ""),
        bodyText: String(req.body?.bodyText ?? ""),
        filter: broadcastFilterFromBody(req.body),
      };
      const invalid = validateBroadcast(draft);
      if (invalid) { res.status(400).json({ ok: false, message: invalid }); return; }

      const preview = await previewBroadcast(draft);
      res.json({ ok: true, ...preview });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email-broadcasts/test", isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { renderBroadcast, validateBroadcast } = await import("../email/broadcast.js");
      const { sendEmail } = await import("../email/send.js");

      const draft = {
        subject: String(req.body?.subject ?? ""),
        bodyText: String(req.body?.bodyText ?? ""),
        filter: broadcastFilterFromBody(req.body),
      };
      const invalid = validateBroadcast(draft);
      if (invalid) { res.status(400).json({ ok: false, message: invalid }); return; }

      const actor = await storage.getUserById(getUserId(req));
      if (!actor?.email) {
        res.status(400).json({ ok: false, message: "Your admin account has no email address to send a test to." });
        return;
      }

      const result = await sendEmail({
        to: actor.email,
        subject: `[TEST] ${draft.subject.trim()}`,
        html: renderBroadcast(draft),
      });
      if (!result.ok) {
        res.status(502).json({ ok: false, message: result.skipped ?? result.error ?? "The provider refused it." });
        return;
      }
      res.json({ ok: true, sentTo: actor.email });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/email-broadcasts", isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const { sendBroadcast, validateBroadcast } = await import("../email/broadcast.js");

      const draft = {
        subject: String(req.body?.subject ?? ""),
        bodyText: String(req.body?.bodyText ?? ""),
        filter: broadcastFilterFromBody(req.body),
      };
      const invalid = validateBroadcast(draft);
      if (invalid) { res.status(400).json({ ok: false, message: invalid }); return; }

      if (req.body?.confirm !== true) {
        res.status(428).json({
          ok: false,
          code: "CONFIRMATION_REQUIRED",
          message: "This sends an email to every customer in the audience and cannot be recalled. Re-send with confirm: true to proceed.",
          requires: { confirm: true },
        });
        return;
      }

      const actorId = getUserId(req);
      const actor = await storage.getUserById(actorId);

      const result = await sendBroadcast(draft, { id: actorId, email: actor?.email ?? null });
      if (result.recipientCount === 0) {
        res.status(422).json({
          ok: false,
          code: "EMPTY_AUDIENCE",
          message: "That audience matched nobody who can be emailed. Nothing was sent.",
          broadcastId: result.broadcastId,
          skippedCount: result.skippedCount,
        });
        return;
      }
      res.status(201).json({ ok: true, ...result });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/email-broadcasts", isAdminMiddleware, isSuperAdminMiddleware, async (_req, res) => {
    try {
      const { listBroadcasts } = await import("../email/broadcast.js");
      res.json(await listBroadcasts());
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/email-preferences", isAuthenticated, async (req: any, res) => {
    try {
      const { broadcastOptOutState } = await import("../email/broadcast.js");
      res.json(await broadcastOptOutState(getUserId(req)));
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/email-preferences/unsubscribe", isAuthenticated, async (req: any, res) => {
    try {
      const { optOutOfBroadcasts } = await import("../email/broadcast.js");
      const { changed } = await optOutOfBroadcasts(getUserId(req));
      res.json({
        ok: true,
        changed,
        optedOut: true,
        message: "You will no longer receive PulsePay announcements. Alerts about your account and your money will continue.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/email-preferences/resubscribe", isAuthenticated, async (req: any, res) => {
    try {
      const { optInToBroadcasts } = await import("../email/broadcast.js");
      const { changed } = await optInToBroadcasts(getUserId(req));
      res.json({ ok: true, changed, optedOut: false });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/email-preferences/categories", isAuthenticated, async (req: any, res) => {
    try {
      const { getEmailPreferences } = await import("../email/preferences.js");
      const { EMAIL_CATEGORY_LABELS } = await import("../email/categories.js");
      const prefs = await getEmailPreferences(getUserId(req));
      res.json({
        ...prefs,
        categories: prefs.categories.map((c) => ({
          ...c,
          label: EMAIL_CATEGORY_LABELS[c.category],
        })),
        note: "Alerts about your account and your money always continue.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/email-preferences/categories", isAuthenticated, async (req: any, res) => {
    try {
      const { setEmailPreference } = await import("../email/preferences.js");
      const category = String(req.body?.category ?? "");
      const subscribed = req.body?.subscribed === true;
      const result = await setEmailPreference(getUserId(req), category, subscribed);

      if (result.ok) {
        res.json({ ok: true, changed: result.changed, category, subscribed });
        return;
      }
      if (result.reason === "unknown_category") {
        res.status(400).json({ message: `Unknown email category: ${category}` });
        return;
      }
      if (result.reason === "required_category") {
        res.status(409).json({
          message:
            "This kind of email cannot be switched off. It covers your account, your security, your payments and replies from our team.",
          category: result.category,
        });
        return;
      }
      res.status(404).json({ message: "Account not found." });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/email/unsubscribe/:token", async (req, res) => {
    const { unsubscribeLandingHtml } = await import("../email/unsubscribePage.js");
    res
      .status(200)
      .type("html")
      .send(unsubscribeLandingHtml({ token: String(req.params.token ?? ""), state: "confirm" }));
  });

  app.post("/api/email/unsubscribe/:token", async (req, res) => {
    try {
      const { resolveUnsubscribeToken } = await import("../email/campaigns.js");
      const { setEmailPreference, optOutOfAllOptional } = await import("../email/preferences.js");
      const { isOptionalCategory } = await import("../email/categories.js");
      const { suppressAddress } = await import("../email/suppression.js");
      const { unsubscribeLandingHtml } = await import("../email/unsubscribePage.js");
      const { resolveBroadcastUnsubscribeToken } = await import(
        "../email/broadcastUnsubscribe.js"
      );

      const rawToken = String(req.params.token ?? "");

      const broadcastUserId = resolveBroadcastUnsubscribeToken(rawToken);
      if (broadcastUserId) {
        const { optOutOfBroadcasts } = await import("../email/broadcast.js");
        await optOutOfBroadcasts(broadcastUserId);
        res
          .status(200)
          .type("html")
          .send(unsubscribeLandingHtml({ token: rawToken, state: "done" }));
        return;
      }

      const resolved = await resolveUnsubscribeToken(rawToken);

      if (resolved?.userId) {
        if (isOptionalCategory(resolved.category)) {
          await setEmailPreference(resolved.userId, resolved.category, false);
        } else {
          await optOutOfAllOptional(resolved.userId);
        }

        if (resolved.email) {
          await suppressAddress(resolved.email, "unsubscribe", `campaign ${resolved.campaignId}`).catch(
            (err) =>
              console.error(
                `[email:unsubscribe] preference saved but address not suppressed: ` +
                  `${err instanceof Error ? err.message : String(err)}`,
              ),
          );
        }
      }

      if (String(req.get("accept") ?? "").includes("text/html")) {
        const { unsubscribeLandingHtml } = await import("../email/unsubscribePage.js");
        res
          .status(200)
          .type("html")
          .send(unsubscribeLandingHtml({ token: String(req.params.token ?? ""), state: "done" }));
        return;
      }
      res.status(200).json({ ok: true, message: "You have been unsubscribed." });
    } catch (e: any) {
      console.error("[email:unsubscribe]", e?.message ?? e);
      if (String(req.get("accept") ?? "").includes("text/html")) {
        const { unsubscribeLandingHtml } = await import("../email/unsubscribePage.js");
        res
          .status(200)
          .type("html")
          .send(unsubscribeLandingHtml({ token: String(req.params.token ?? ""), state: "done" }));
        return;
      }
      res.status(200).json({ ok: true, message: "You have been unsubscribed." });
    }
  });



  app.post("/api/disputes", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);

      const transactionRef = String(req.body?.transactionRef ?? "").trim();
      const issueType = String(req.body?.issueType ?? "").trim();
      const rawComment = req.body?.userComment;
      const userComment =
        rawComment === undefined || rawComment === null ? null : String(rawComment).slice(0, 2000);

      if (!transactionRef || !issueType) {
        res.status(400).json({ message: "A transaction reference and an issue type are required." });
        return;
      }
      if (issueType.length > 120) {
        res.status(400).json({ message: "That issue type is not recognised." });
        return;
      }

      const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) { res.status(404).json({ message: "Transaction not found" }); return; }

      const [tx] = await db
        .select()
        .from(transactions)
        .where(
          and(
            or(
              eq(sql`${transactions.walletTransactionReference}::text`, transactionRef),
              eq(transactions.gatewayTransactionReference, transactionRef),
            ),
            storage.walletStatementScope(wallet.id),
          ),
        );
      if (!tx) { res.status(404).json({ message: "Transaction not found" }); return; }

      const [dispute] = await db
        .insert(disputes)
        .values({
          userId,
          transactionRef,
          issueType,
          userComment,
          transactionType: tx.type,
          amount: tx.amount,
        })
        .returning();

      await db.insert(notifications).values({
        userId,
        title: "Dispute Filed",
        body: `Your dispute for transaction ${dispute.transactionRef} has been received. We'll review it and update you shortly.`,
        type: "info",
      });

      res.json({ ok: true, dispute });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/disputes/my", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const myDisputes = await db.select().from(disputes)
        .where(eq(disputes.userId, userId))
        .orderBy(desc(disputes.createdAt));
      res.json(myDisputes);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/disputes", isAdminMiddleware, async (_req, res) => {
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

  app.patch("/api/admin/disputes/:id", isAdminMiddleware, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { status, adminNotes } = req.body;

      const [updated] = await db.update(disputes)
        .set({ status, adminNotes, updatedAt: new Date() })
        .where(eq(disputes.id, id))
        .returning();

      if (!updated) { res.status(404).json({ message: "Dispute not found" }); return; }

      if (status === "INVESTIGATING" || status === "RESOLVED") {
        const statusMessages: Record<string, { title: string; body: string; type: string }> = {
          INVESTIGATING: {
            title: "Dispute Update — Under Investigation",
            body: `Your dispute for transaction ${updated.transactionRef} is now being actively investigated by our team. We'll resolve this within 24–72 hours.`,
            type: "warning",
          },
          RESOLVED: {
            title: "Dispute Resolved",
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

        const [userRow] = await db.select({ email: users.email, firstName: users.firstName })
          .from(users).where(eq(users.id, updated.userId));

        if (userRow?.email) {
          sendEmail({
            to: userRow.email,
            subject: `PulsePay — ${notif.title}`,
            html: brandedNoticeEmailHtml({
              heading: notif.title,
              bodyHtml:
                `<p>Hello ${userRow.firstName || "Customer"},</p>` +
                `<p>${notif.body}</p>` +
                `<p style="font-size:13px;color:#6b7280;margin-top:20px">Transaction reference: <strong>${updated.transactionRef}</strong><br>` +
                `Dispute ID: ${updated.id}</p>`,
              preheader: notif.body.slice(0, 120),
            }),
          }).catch(() => {});
        }
      }

      res.json({ ok: true, dispute: updated });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/push/expo-token", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { token, platform, deviceId } = req.body ?? {};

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

      res.json({ ok: true, deliveryConfigured: pushConfig.configured });
    } catch (e: any) { internalError(res, e); }
  });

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

  app.get("/api/cards/:cardId/transactions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const rawCardId = String(req.params.cardId ?? "").trim();
      if (!rawCardId) { res.status(400).json({ message: "Card id is required" }); return; }
      const numericId = /^\d+$/.test(rawCardId) ? Number(rawCardId) : null;
      const [card] = await db
        .select({ id: virtualCards.id, issuerCardId: virtualCards.cardId })
        .from(virtualCards)
        .where(
          and(
            numericId === null
              ? eq(virtualCards.cardId, rawCardId)
              : or(eq(virtualCards.cardId, rawCardId), eq(virtualCards.id, numericId)),
            eq(virtualCards.userId, userId),
          ),
        );
      if (!card) { res.status(404).json({ message: "Card not found" }); return; }
      const rawTransactions = await db.select().from(cardTransactions).where(eq(cardTransactions.cardId, card.issuerCardId)).orderBy(desc(cardTransactions.createdAt)).limit(100);
      const txs = collapseExactFundingDuplicates(rawTransactions);

      const brands = await cardMerchantService.merchantsForKeys(txs.map((t) => t.merchantKey));

      const enriched = txs.map((tx) => {
        const merchant = tx.merchantKey ? brands.get(tx.merchantKey) ?? null : null;

        const parsed = merchant
          ? null
          : parseMerchantDescriptor(descriptorFor({ merchantName: tx.merchantName, description: tx.description }));

        const customerOperation = merchant ? null : customerCardOperationLabel(tx);
        const displayLabel =
          merchant?.label ?? customerOperation ?? parsed?.label ?? tx.description ?? "Card transaction";

        const { merchantMid: _withheld, ...rest } = tx;
        return { ...rest, displayLabel, merchant };
      });

      res.json(enriched);
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/gateway/inflows", isAdminMiddleware, async (req: any, res) => {
    try {
      const days = parseInt(String(req.query.days ?? "30"));
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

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
      const uniqueUsers = 0;

      res.json({ inflows, summary: { total: totalInflow, count: inflows.length, uniqueUsers, days } });
    } catch (e: any) { internalError(res, e); }
  });

  app.get("/api/admin/bills/catalog", isAdminMiddleware, async (req: any, res) => {
    try {
      const provider = String(req.query?.provider ?? "psb").trim().toLowerCase();
      if (provider === "flutterwave" || provider === "flw") {
        res.json(await bills.getFlutterwaveBillerCategories());
        return;
      }
      const { categoryCode, billerCode } = req.query;
      if (billerCode) { res.json(await bills.getBillerProducts(String(billerCode))); return; }
      if (categoryCode) { res.json(await bills.listBillers(String(categoryCode))); return; }
      { res.json(await bills.getBillerCategories()); return; }
    } catch (err: any) {
      console.error("[route] provider failure:", err?.stack ?? err?.message);
      res.status(502).json({ message: "Failed to load the bills catalog. Ensure VAS/Bills Payment is activated for your 9PSB (or Flutterwave) account." });
    }
  });

  const BILL_MAP_PROVIDERS = {
    psb: { get: () => bills.getProductMap(), set: (m: any) => bills.setProductMap(m) },
    flutterwave: { get: () => bills.getFlutterwaveProductMap(), set: (m: any) => bills.setFlutterwaveProductMap(m) },
    vtpass: { get: () => bills.getVtpassProductMap(), set: (m: any) => bills.setVtpassProductMap(m) },
  } as const;

  const billMapFor = (raw: unknown) => {
    const key = String(raw ?? "psb").trim().toLowerCase();
    const name = key === "9psb" ? "psb" : key === "flw" ? "flutterwave" : key;
    return BILL_MAP_PROVIDERS[name as keyof typeof BILL_MAP_PROVIDERS] ?? null;
  };

  app.get("/api/admin/bills/mapping", isAdminMiddleware, async (req: any, res) => {
    try {
      const target = billMapFor(req.query?.provider);
      if (!target) { res.status(400).json({ message: `Unknown bill provider. Expected one of: ${Object.keys(BILL_MAP_PROVIDERS).join(", ")}.` }); return; }
      res.json(await target.get());
    } catch (err: any) { internalError(res, err, "Failed to load bills mapping"); }
  });

  app.put("/api/admin/bills/mapping", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      const target = billMapFor(req.query?.provider);
      if (!target) { res.status(400).json({ message: `Unknown bill provider. Expected one of: ${Object.keys(BILL_MAP_PROVIDERS).join(", ")}.` }); return; }
      const map = req.body && typeof req.body === "object" ? req.body : {};
      await target.set(map);
      res.json({ success: true, provider: String(req.query?.provider ?? "psb"), map: await target.get() });
    } catch (err: any) {
      internalError(res, err, "Failed to save bills mapping");
    }
  });

  app.get(["/api/diag/vtpass", "/api/admin/diag/vtpass"], isAdminMiddleware, async (_req, res) => {
    const cfg = paymentConfig.vtpass;
    const out: Record<string, unknown> = {
      configured: cfg.enabled,
      baseUrl: cfg.baseUrl,
      mode: cfg.isLive ? "live" : "sandbox",
      keys: { apiKey: !!cfg.apiKey, publicKey: !!cfg.publicKey, secretKey: !!cfg.secretKey },
      lowBalanceThreshold: cfg.lowBalanceThreshold,
      callbackUrl: `${(process.env.APP_URL ?? "https://pulsepay.com.ng").replace(/\/+$/, "")}/api/webhooks/vtpass`,
      catalogue: vtpassCatalogueStatus(),
    };
    if (!cfg.enabled) {
      out.hint = "Set VTPASS_API_KEY, VTPASS_PUBLIC_KEY and VTPASS_SECRET_KEY. All three are required — VTpass authenticates GET with the public key and POST with the secret key.";
      res.json(out);
      return;
    }
    try {
      const balance = await vtpassApi.walletBalance();
      out.balance = balance;
      out.balanceReadable = balance !== null;
      out.lowBalance = balance !== null && balance < cfg.lowBalanceThreshold;
      if (out.lowBalance) {
        out.warning = `VTpass wallet is below ₦${cfg.lowBalanceThreshold.toLocaleString("en-NG")}. Vends will start failing with code 018 (LOW WALLET BALANCE).`;
      }
    } catch (err: any) {
      out.balanceReadable = false;
      out.error = String(err?.message ?? err);
    }
    res.json(out);
  });

  app.get("/api/admin/velocity", isAdminMiddleware, async (_req, res) => {
    try {
      const velKeys = ["max_daily_transfer_ngn", "max_single_transfer_ngn", "min_transfer_ngn", "max_add_funds_daily_ngn"];
      const rows = await db.select().from(bankControls).where(inArray(bankControls.key, velKeys));
      res.json(rows);
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/admin/velocity", isSuperAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.VELOCITY_LIMITS_UPDATE), async (req: any, res) => {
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

  app.get("/api/admin/pending-actions", isAdminMiddleware, async (req: any, res) => {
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
        isExpired: new Date(r.expiresAt).getTime() <= now,
        isOwnRequest: r.requestedBy === me,
      })));
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/admin/pending-actions/:id/approve", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/pending-actions/:id/reject", isAdminMiddleware, async (req: any, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid approval id" }); return; }
      const adminId = getUserId(req);
      const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : null;
      const [row] = await db.select().from(adminPendingActions).where(eq(adminPendingActions.id, id));
      if (!row) { res.status(404).json({ message: "Not found" }); return; }
      const target = nextState(row.state, "reject");
      if (!target) { res.status(409).json({ message: `Cannot reject a request that is ${row.state}.` }); return; }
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

  app.get("/api/admin/provider-float", isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const walletRows = await db.select({ balance: wallets.balance }).from(wallets);
      const totalUserFunds = koboToNumber(sumKobo(walletRows.map((w) => w.balance)));

      const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const recentTxs = await db.select({ type: transactions.type, amount: transactions.amount }).from(transactions).where(and(gte(transactions.createdAt, since30), eq(transactions.status, "completed")));

      const sumOfTypes = (types: string[]) =>
        koboToNumber(sumKobo(recentTxs.filter((t) => types.includes(t.type)).map((t) => t.amount)));
      const totalInflows30d = sumOfTypes(["funding", "topup"]);
      const totalOutflows30d = sumOfTypes(["transfer_out", "withdrawal"]);
      const cardFees30d = sumOfTypes([
        "card_maintenance_fee",
        "card_issuance_fee",
        "card_failed_txn_fee",
        "card_fee_recovery",
      ]);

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

  (function scheduleFloatMonitor() {
    async function checkProviderFloat() {
      try {
        const thresholdUsd = await getControlNumber("float_alert_threshold_usd");
        if (!(thresholdUsd > 0)) {
          return;
        }
        const usdWallets = await db
          .select({ balance: wallets.balance })
          .from(wallets)
          .where(eq(wallets.currency, "USD"));
        const totalUsd = koboToNumber(sumKobo(usdWallets.map((w) => w.balance)));
        if (toKobo(totalUsd) < toKobo(thresholdUsd)) {
          console.warn(`[FloatMonitor] ⚠ Provider float ${formatMoney(totalUsd, "USD")} is below alert threshold ${formatMoney(thresholdUsd, "USD")}`);
          const admins = await db.select({ email: users.email, firstName: users.firstName })
            .from(users).where(sql`${users.isAdmin} = true OR ${users.isSuperAdmin} = true`);
          await logSecurityEvent("provider_float_low", {
            severity: "high",
            details:
              `Provider float ${formatMoney(totalUsd, "USD")} is below the alert threshold ` +
              `${formatMoney(thresholdUsd, "USD")}. New card issuance depends on it.`,
          });
          for (const admin of admins.filter(a => a.email)) {
            const [adminUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, admin.email!));
            if (adminUser?.id) {
              await db.insert(notifications).values({
                userId: adminUser.id,
                title: "Provider Float Low",
                body: `Card provider balance ${formatMoney(totalUsd, "USD")} is below alert threshold ${formatMoney(thresholdUsd, "USD")}. Top up immediately.`,
                type: "alert",
              }).catch(() => {});
            }
          }
        } else {
          console.log(`[FloatMonitor] ✓ Provider float ${formatMoney(totalUsd, "USD")} — above threshold ${formatMoney(thresholdUsd, "USD")}`);
        }
      } catch (err: any) {
        console.error("[FloatMonitor] Cron error:", err.message);
      }
    }
    /*
     * On the durable scheduler, and it was the worst case of the four-hour variety.
     *
     * This was a bare `setInterval(checkProviderFloat, 4h)` with NO boot run, so the first check came
     * four hours after start-up and every deploy pushed it four hours out again. A float alarm that
     * only fires if the process survives four uninterrupted hours is not an alarm. Now the schedule
     * lives in the database, so a restart cannot defer it and cannot double it either.
     */
    scheduleJob(
      {
        name: "provider-float-monitor",
        intervalMs: 4 * 60 * 60 * 1000,
        bootDelayMs: 60_000,
        jitterMs: 60_000,
        timeoutMs: 2 * 60_000,
        critical: true,
      },
      checkProviderFloat,
    );
  })();

  (function scheduleReconciliation() {
    /**
     * The nightly close.
     *
     * `ctx.dueAt` is the 23:59 anchor this pass is accountable for, NOT the current time, and the
     * difference is the whole point. Derived from `new Date()`, a pass that recovered a missed close at
     * 00:30 would file a report dated today containing thirty minutes of data and a clean bill of
     * health. Anchored, it reports the day that actually ended.
     */
    async function runReconciliation(ctx?: Partial<JobContext>) {
      const asOf = ctx?.dueAt ?? new Date();
      const { periodStart, periodEnd, reportingDay: day } = dailyReportingPeriod(asOf);

      console.log(
        `[Reconcile] Running nightly reconciliation for ${day} (${BUSINESS_TIMEZONE}) — ` +
          `${periodStart.toISOString()} to ${periodEnd.toISOString()}`,
      );
      try {
        /*
         * Bounded at BOTH ends. These filtered on `>= periodStart` alone, which was harmless only
         * because the job could not run except at 23:59 — an unbounded "today onwards" and "today" are
         * the same window at that moment. They stop being the same the first time a pass runs after
         * midnight, which is exactly what recovery does, and the report would then silently absorb the
         * following day's rows.
         */
        const todayWebhooks = await db.select().from(webhookLogs)
          .where(and(eq(webhookLogs.provider, "flutterwave"), eq(webhookLogs.status, "processed"), gte(webhookLogs.processedAt, periodStart), lte(webhookLogs.processedAt, periodEnd)));

        const todayFunding = await db.select({ amount: transactions.amount, note: transactions.note, createdAt: transactions.createdAt })
          .from(transactions)
          .where(and(eq(transactions.type, "funding"), gte(transactions.createdAt, periodStart), lte(transactions.createdAt, periodEnd)));

        const webhookCount = todayWebhooks.length;
        const txCount = todayFunding.length;
        const webhookTotal = 0;
        const txTotal = koboToNumber(sumKobo(todayFunding.map((t) => t.amount)));

        const discrepancyCount = Math.abs(webhookCount - txCount);
        const discrepancyAmount = 0;
        const status = discrepancyCount > 0 ? "discrepancy" : "ok";

        const details = discrepancyCount > 0 ? JSON.stringify([{
          date: day,
          webhookCount,
          txCount,
          difference: webhookCount - txCount,
          note: "Count mismatch between processed gateway webhooks and funding transactions",
        }]) : null;

        const figures = {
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
          notes: `Nightly run for ${day}`,
        };

        /*
         * Upsert on the business day, matching the partial unique index.
         *
         * Re-running a close is legitimate — that is what catch-up after an outage is — and the right
         * answer is to restate the day, not to insert a rival report or to throw. A plain insert gave
         * two identical rows for 2026-09-27, both claiming to be that day's close; failing loudly
         * instead would turn a recoverable re-run into a job that alarms every minute.
         */
        await db
          .insert(reconciliationReports)
          .values({ reportingDay: day, ...figures })
          .onConflictDoUpdate({
            target: reconciliationReports.reportingDay,
            targetWhere: sql`reporting_day IS NOT NULL AND superseded_at IS NULL`,
            set: { runDate: new Date(), ...figures },
          });

        if (status === "discrepancy") {
          console.warn(`[Reconcile] ⚠ Discrepancy found: ${discrepancyCount} mismatches`);
          await logSecurityEvent("reconciliation_mismatch", {
            severity: "high",
            details:
              `Nightly reconciliation for ${day} found ` +
              `${discrepancyCount} mismatch(es) worth ₦${discrepancyAmount.toFixed(2)} between processed ` +
              `gateway webhooks and funding transactions. Full report: Admin → Reconciliation.`,
          });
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

    /*
     * Same broken pattern as card maintenance, and the consequence here is a compliance record rather
     * than a fee: a missed 23:59 meant no reconciliation report existed for that day at all, and the
     * gap was only visible afterwards by noticing a date absent from a table. On the scheduler the
     * close runs on recovery, correctly dated, because `dueAt` carries the day it belongs to.
     */
    scheduleJob(
      {
        name: "daily-reconciliation-report",
        /*
         * 23:59 WAT. Anchored at 23:59 UTC this closed the Nigerian day at 00:59 the following morning,
         * so an hour of every day was counted against the day before it.
         */
        dailyAt: { hour: 23, minute: 59, timezone: BUSINESS_TIMEZONE },
        intervalMs: 24 * 60 * 60 * 1000,
        bootDelayMs: 150_000,
        jitterMs: 30_000,
        timeoutMs: 10 * 60_000,
        critical: true,
      },
      runReconciliation,
    );
  })();

  (function startWebhookQueueProcessor() {
    async function processQueue() {
      try {
        const swept = await replayInboundWebhookQueue();
        if (swept.replayed > 0 || swept.exhausted > 0) {
          console.log(
            `[WebhookQueue] replay sweep — examined=${swept.examined} recovered=${swept.replayed} ` +
            `exhausted=${swept.exhausted} deferred=${swept.skipped}`,
          );
        }

        const unrecovered = await countUnrecoveredWebhooks();
        if (unrecovered > 0) {
          console.warn(
            `[WebhookQueue] ${unrecovered} inbound event(s) exhausted BOTH provider retries and ` +
            `automatic replay (${REPLAY_ATTEMPT_BUDGET} attempts each) and were never credited — ` +
            `manual reconciliation required. See /api/admin/diag/webhook-failures.`,
          );
        }

        const stalled = await countStalledWebhooks();
        if (stalled > 0) {
          console.warn(
            `[WebhookQueue] ${stalled} inbound event(s) have been mid-processing for far longer ` +
            `than the replay window without their attempt counter advancing. Automatic recovery ` +
            `is NOT progressing for them — investigate before assuming they are in hand.`,
          );
        }
      } catch (err: any) {
        console.error("[WebhookQueue] Processor error:", err.message);
      }
    }
    /*
     * The recovery path for money that arrived and was not banked — on the durable scheduler.
     *
     * This replayer is what stands between "a webhook was refused or dropped" and "the customer never
     * got their money or their tier". It is the single most important job in this file to be able to
     * PROVE has been running, which a bare `setInterval` could never do. It is also the one that must
     * not run twice at once: two replicas re-driving the same queued delivery is duplicate provider
     * work on a path that writes customer state.
     */
    scheduleJob(
      {
        name: "webhook-queue-replay",
        intervalMs: 5 * 60 * 1000,
        bootDelayMs: 20_000,
        jitterMs: 20_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      processQueue,
    );
  })();

  (function startIdempotencyReconciliation() {
    async function pass() {
      try {
        const r = await reconcileBoundIdempotencyKeys();
        if (r.promoted || r.released || r.unresolvable) {
          console.log(
            `[IdempotencyRecon] promoted=${r.promoted} released=${r.released} ` +
            `awaiting=${r.stillInFlight} unresolvable=${r.unresolvable}`,
          );
        }
        const parked = await describeParkedIdempotencyKeys();
        if (parked.needsAHuman > 0) {
          console.warn(
            `[IdempotencyRecon] ${parked.needsAHuman} parked payment(s) cannot be released ` +
            `automatically — their binding does not resolve to a transaction. A customer is ` +
            `blocked until somebody looks. See /api/admin/diag/webhook-failures.`,
          );
        }
      } catch (e: any) {
        console.error("[IdempotencyRecon] pass failed:", e?.message);
      }
    }
    /*
     * Parked payments, where a customer is blocked until somebody or something releases the binding.
     * Critical for the same reason as the replayer: the failure mode is a customer waiting and no
     * symptom anywhere.
     */
    scheduleJob(
      {
        name: "idempotency-reconcile",
        intervalMs: 10 * 60 * 1000,
        bootDelayMs: 40_000,
        jitterMs: 20_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      pass,
    );
  })();

  (function startBillReconciliation() {
    bills.reconcilePendingBills().catch((e: any) => console.error("[BillRecon] Boot run failed:", e?.message));
    setInterval(() => {
      bills.reconcilePendingBills().catch((e: any) => console.error("[BillRecon] Interval run failed:", e?.message));
    }, 1000 * 60 * 10);
  })();

  startVoucherReconciliation();

  startVoucherFloatMonitor();

  (function startBillerLogoRefresh() {
    const runRefresh = (label: string) =>
      billerBrandService
        .refreshBrandLogos()
        .then((r) => {
          if (r.composed > 0) {
            console.log(`[BillerLogos] ${label}: composed ${r.composed}, skipped ${r.skipped}`);
          }
        })
        .catch((e: any) => console.warn(`[BillerLogos] ${label} failed:`, e?.message));

    setTimeout(() => void runRefresh("Boot run"), 30_000);
    setInterval(() => void runRefresh("Daily run"), 1000 * 60 * 60 * 24);
  })();

  (function startCardMerchantResolution() {
    const runResolve = (label: string) =>
      cardMerchantService
        .resolveOutstandingMerchants({ limit: 25 })
        .then((r) => {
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

  (function startCardReconciliation() {
    const FUNDING_INTERVAL_MS = 2 * 60 * 1000;
    const DRIFT_INTERVAL_MS = 30 * 60 * 1000;
    const DEFERRED_INTERVAL_MS = 20 * 1000;

    const runFunding = (label: string) =>
      cardFundingReconciler
        .reconcileIndeterminateFundings()
        .catch((e: any) => console.error(`[CardFundRecon] ${label} failed:`, e?.message));

    const runDrift = (label: string) =>
      sweepCardBalanceDrift().catch((e: any) =>
        console.error(`[CardDrift] ${label} failed:`, e?.message),
      );

    const runDeferred = (label: string) =>
      replayDeferredCardEvents().catch((e: any) =>
        console.error(`[DeferredCardEvents] ${label} failed:`, e?.message),
      );

    /*
     * These four are on the durable scheduler because each one is about MONEY disagreeing with itself.
     *
     * Unlike the jobs fixed earlier, they were not starved — every one had a boot run, so a restart
     * re-ran them rather than deferring them. Their problems were the other three: no persisted record
     * of when a sweep last actually completed, no cross-instance lock (so two replicas duplicate every
     * provider call and every finding), and a re-run on every single restart, which in a crash loop is a
     * burst against the card issuer.
     *
     * `critical` on all four: a drift sweep that silently stops is the failure mode with no symptom —
     * PulsePay and the issuer disagree about a balance and nothing says so.
     */
    scheduleJob(
      {
        name: "card-funding-reconcile",
        intervalMs: FUNDING_INTERVAL_MS,
        bootDelayMs: 60_000,
        jitterMs: 30_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      () => runFunding("Scheduled run"),
    );

    scheduleJob(
      {
        name: "card-balance-drift",
        intervalMs: DRIFT_INTERVAL_MS,
        bootDelayMs: 120_000,
        jitterMs: 60_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      () => runDrift("Scheduled run"),
    );

    scheduleJob(
      {
        name: "deferred-card-events",
        intervalMs: DEFERRED_INTERVAL_MS,
        bootDelayMs: 30_000,
        jitterMs: 15_000,
        timeoutMs: 2 * 60_000,
      },
      () => runDeferred("Scheduled run"),
    );

    const runWalletDrift = (label: string) =>
      sweepWalletBalanceDrift().catch((e: any) =>
        console.error(`[WalletDrift] ${label} failed:`, e?.message),
      );
    scheduleJob(
      {
        name: "wallet-balance-drift",
        intervalMs: DRIFT_INTERVAL_MS,
        bootDelayMs: 150_000,
        jitterMs: 60_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      () => runWalletDrift("Scheduled run"),
    );

    const runLedgerVerify = (label: string) =>
      sweepLedgerVerification().catch((e: any) =>
        console.error(`[LedgerVerify] ${label} failed:`, e?.message),
      );
    scheduleJob(
      {
        name: "ledger-verification-sweep",
        intervalMs: DRIFT_INTERVAL_MS,
        bootDelayMs: 180_000,
        jitterMs: 60_000,
        timeoutMs: 10 * 60_000,
        critical: true,
      },
      () => runLedgerVerify("Scheduled run"),
    );

    const VAS_PREPAID_INTERVAL_MS = 60 * 60 * 1000;
    const runVasPrepaid = (label: string) =>
      sweepVasPrepaid().catch((e: any) =>
        console.error(`[VasPrepaid] ${label} failed:`, e?.message),
      );
    setTimeout(() => void runVasPrepaid("Boot run"), 210_000);
    setInterval(() => void runVasPrepaid("Scheduled run"), VAS_PREPAID_INTERVAL_MS);

    console.log(
      "[CardRecon] funding reconciliation every 2 min; balance drift detection every 30 min; " +
        "deferred webhook replay every 20 s; wallet drift detection every 30 min; " +
        "ledger verification every 30 min; VTpass prepaid reconciliation every 60 min.",
    );
  })();

  (function startTransferReconciliation() {
    const SETTLE_MINUTES = 10;
    const HARD_FAIL_MINUTES = 30;
    const ESCALATE_MINUTES = 60;

    async function reconcilePendingTransfers() {
      try {
        const stale = await storage.getStalePendingTransfers(SETTLE_MINUTES);
        if (stale.length === 0) return;
        console.log(`[TransferRecon] Checking ${stale.length} stale pending transfer(s)`);

        for (const t of stale) {
          const ageMin = (Date.now() - new Date(t.createdAt ?? Date.now()).getTime()) / 60000;
          try {
            if (transfers.transferProviderEnabled) {
              const providerRef = transferProviderReference(t);
              let providerStatus = "PENDING";
              let providerEvidence = "";
              try {
                const srcVa = await storage.getVirtualAccount(t.userId);
                const result = await transfers.getDisbursementStatus(providerRef, {
                  amount: Number(t.amount),
                  accountNumber: srcVa?.accountNumber,
                  transactionDate: t.createdAt ?? undefined,
                });
                providerStatus = (result?.status || "PENDING").toUpperCase();
                if (result?.providerResponseCode) {
                  providerEvidence =
                    ` (9PSB responseCode ${result.providerResponseCode}: ${result.providerMessage || "no message"})`;
                }
              } catch (qErr: any) {
                if (ageMin >= ESCALATE_MINUTES) notifyAdminsOfStuckTransfer(t, Math.round(ageMin)).catch(() => {});
                continue;
              }

              if (providerStatus === "SUCCESS") {
                await storage.updateBankTransferStatus(t.id, "completed", providerRef);
                console.log(`[TransferRecon] Transfer ${t.id} confirmed SUCCESS → completed`);
              } else if (providerStatus === "FAILED" || providerStatus === "REVERSED") {
                const outcome = await storage.autoReverseFailedTransfer(
                  t.id,
                  `The provider reported the transfer failed.${providerEvidence} No money left PulsePay. ` +
                    `Returned automatically by reconciliation.`,
                );
                if (outcome && "returned" in outcome) {
                  console.log(
                    `[TransferRecon] Transfer ${t.id} confirmed FAILED → \u20A6${outcome.returned} returned automatically`,
                  );
                } else if (outcome) {
                  console.error(
                    `[TransferRecon] Transfer ${t.id} confirmed FAILED but the automatic return did not ` +
                      `apply → left in the admin refund queue`,
                  );
                  notifyAdminsOfStuckTransfer(t, Math.round(ageMin), true).catch(() => {});
                }
              } else if (ageMin >= ESCALATE_MINUTES) {
                console.warn(`[TransferRecon] Transfer ${t.id} still PENDING after ${Math.round(ageMin)}min — escalating to admins`);
                notifyAdminsOfStuckTransfer(t, Math.round(ageMin)).catch(() => {});
              }
            } else {
              if (ageMin >= HARD_FAIL_MINUTES) {
                const outcome = await storage.autoReverseFailedTransfer(
                  t.id,
                  "No transfer provider was available for longer than the hard-fail window, so the " +
                    "payout was never dispatched and no money left PulsePay. Returned automatically.",
                );
                if (outcome && "returned" in outcome) {
                  console.log(
                    `[TransferRecon] Manual-mode transfer ${t.id} timed out → \u20A6${outcome.returned} returned automatically`,
                  );
                } else if (outcome) {
                  console.error(
                    `[TransferRecon] Manual-mode transfer ${t.id} timed out but the automatic return did ` +
                      `not apply → left in the admin refund queue`,
                  );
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

    /*
     * Raise a stuck transfer with the admins, once per transfer.
     *
     * The "once" used to be a `new Set<number>()` declared here. It was process-local, so a deploy
     * or a crash emptied it and the next pass re-raised every still-pending transfer at severity
     * `high` — including ones an admin was already working — and it could not deduplicate across
     * two replicas at all. `stuck_escalated_at` on the row does both, and survives the restart.
     */
    async function notifyAdminsOfStuckTransfer(t: any, ageMin: number, needsRefund = false) {
      if (needsRefund) return notifyAdminsTransferNeedsRefund(t);

      // The conditional UPDATE is the lock: whoever moves the column off NULL owns the alert.
      if (!(await storage.claimTransferStuckEscalation(t.id))) return;

      try {
        await logSecurityEvent("transfer_stuck_pending", {
          severity: "high",
          userId: t.userId ?? null,
          details:
            `Transfer #${t.id} to ${t.recipientAccountName ?? "an unnamed beneficiary"} ` +
            `(${t.recipientAccountNumber ?? "unknown account"}) for ₦${t.amount} has been pending for ` +
            `${ageMin} minutes and the provider has not confirmed an outcome. Do NOT refund unless the ` +
            `provider confirms it failed — the funds may still be in flight.`,
        });
      } catch (err: any) {
        /*
         * Give the claim back. Keeping it would mean this transfer is recorded as escalated while
         * nobody was actually told — the claim would suppress every future attempt, and a customer
         * whose money is in limbo would wait on an alert that no longer exists. A repeated alert is
         * the acceptable failure here; a swallowed one is not.
         */
        await storage.releaseTransferStuckEscalation(t.id).catch(() => {});
        console.error(`[TransferRecon] Failed to raise stuck transfer ${t.id}, claim released:`, err?.message);
        throw err;
      }
    }

    /*
     * Customers who have been debited and are waiting for the provider to say what happened.
     *
     * This had NO boot run — a bare `setInterval`, so the first pass came five minutes after start-up
     * and a restart inside that window pushed it out again. Five minutes is not the two weeks the Tier 2
     * poll lost, but this is the money-out path: every pass either settles a transfer, returns money
     * automatically on a confirmed failure, or escalates one that is stuck. It should not be the job
     * that a deploy quietly delays.
     */
    scheduleJob(
      {
        name: "pending-transfer-reconcile",
        intervalMs: 5 * 60 * 1000,
        bootDelayMs: 30_000,
        jitterMs: 20_000,
        timeoutMs: 5 * 60_000,
        critical: true,
      },
      reconcilePendingTransfers,
    );
  })();

  app.get("/api/admin/reconciliation", isAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 30, 90);
      const reports = await db.select().from(reconciliationReports).orderBy(desc(reconciliationReports.runDate)).limit(limit);
      res.json(reports);
    } catch (e: any) { internalError(res, e); }
  });

  app.patch("/api/admin/float-threshold", isSuperAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/export", isAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/temporary-invites", isSuperAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/temporary-invites", isSuperAdminMiddleware, async (_req, res) => {
    try {
      const rows = await db.select().from(temporaryInvites).orderBy(desc(temporaryInvites.createdAt)).limit(100);
      res.json(rows);
    } catch (e: any) { internalError(res, e); }
  });

  app.delete("/api/admin/temporary-invites/:id", isSuperAdminMiddleware, async (req: any, res) => {
    try {
      await db.delete(temporaryInvites).where(eq(temporaryInvites.id, parseInt(req.params.id)));
      res.json({ success: true });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/invites/validate", async (req, res) => {
    try {
      const { token, fingerprint } = req.body as { token?: string; fingerprint?: string };
      if (!token) { res.status(400).json({ code: "MISSING_TOKEN", message: "Token is required." }); return; }

      const [invite] = await db.select().from(temporaryInvites).where(eq(temporaryInvites.token, token)).limit(1);
      if (!invite) { res.status(403).json({ code: "INVALID", message: "This link is invalid or does not exist." }); return; }
      if (new Date() > new Date(invite.expiresAt)) { res.status(403).json({ code: "EXPIRED", message: "This invite link has expired." }); return; }

      if (invite.deviceFingerprint) {
        if (fingerprint && invite.deviceFingerprint !== fingerprint) {
          { res.status(403).json({ code: "DEVICE_MISMATCH", message: "This link has already been opened on a different device and cannot be shared." }); return; }
        }
      } else if (fingerprint) {
        await db.update(temporaryInvites).set({ deviceFingerprint: fingerprint, isUsed: true }).where(eq(temporaryInvites.id, invite.id));
      }

      res.json({ valid: true, recipientName: invite.recipientName });
    } catch (e: any) { internalError(res, e); }
  });

  app.post("/api/wallet/fund-card/initialize", isAuthenticated, checkSuspension, financialLimiter, enforceKycLimits, enforceComplianceLimits, enforceFraudControls("wallet.fundCard"), async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const cardCheck = parseCustomerAmount(req.body?.amount);
      if (!cardCheck.ok) {
        res.status(400).json({
          code: cardCheck.reason === "TOO_PRECISE" ? "AMOUNT_PRECISION" : "INVALID_AMOUNT",
          message: cardCheck.message,
        });
        return;
      }
      const numAmount = Number(cardCheck.naira);
      if (cardCheck.kobo < 10_000) { res.status(400).json({ message: "Minimum card funding is ₦100" }); return; }
      if (cardCheck.kobo > 100_000_000) { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }

      const reference = `PP-${Date.now()}-${userId.slice(0, 8)}-${randomBytes(4).toString("hex")}`;

      const [u] = await db.select({ email: users.email, firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, userId));
      if (!u?.email) { res.status(400).json({ message: "User email not found" }); return; }

      const customerName = [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || undefined;

      const appReturn = req.body?.channel === "mobile_app";
      const callbackBase = `${(req.headers["x-forwarded-proto"] as string) || req.protocol || "https"}://${(req.headers["x-forwarded-host"] as string) || req.get("host") || ""}/api/flutterwave/callback`;

      const init = await PaymentService.initializeCardPayment({
        email: u.email,
        amountNgn: numAmount,
        reference,
        customerName,
        callbackUrl: appReturn ? `${callbackBase}?channel=mobile` : callbackBase,
        metadata: { userId, fundingType: "card", ...(appReturn ? { channel: "mobile" } : {}) },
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

      const flwErr = e instanceof flutterwave.FlutterwaveError
        ? e
        : (e?.originalError instanceof flutterwave.FlutterwaveError ? e.originalError : null);

      if (flwErr) {
        if (flwErr.httpStatus === 503 && /not configured/i.test(flwErr.message)) {
          res.status(503).json({ code: "PROVIDER_NOT_CONFIGURED", message: "Card funding is temporarily unavailable. Please try again shortly, or fund by bank transfer." });
          return;
        }
        if (flwErr.httpStatus === 0) {
          res.status(503).json({ code: "PROVIDER_NETWORK_ERROR", message: "We couldn't start that payment. Please check your connection and try again." });
          return;
        }
        if (flwErr.httpStatus >= 400 && flwErr.httpStatus < 500) {
          res.status(503).json({ code: "PROVIDER_REJECTED", message: "We couldn't start that payment just now. Please try again in a moment." });
          return;
        }
      }

      res.status(503).json({ code: "CARD_FUNDING_UNAVAILABLE", message: "Card funding is temporarily unavailable. Please try again shortly." });
    }
  });

  app.post("/api/wallet/fund-card/verify", isAuthenticated, checkSuspension, requireNoPnd, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { reference, amount } = req.body;
      if (!reference) { res.status(400).json({ message: "Reference required" }); return; }
      if (!String(reference).startsWith("PP-")) { res.status(400).json({ message: "Invalid reference format" }); return; }

      const isTestMode = !providerConfigured(primaryProviderFor("card_funding"));
      let creditAmount = parseFloat(amount || "0");
      let savedCard: NonNullable<Awaited<ReturnType<typeof PaymentService.verifyCardPayment>>["savedCard"]> | undefined;

      if (isTestMode) {
        if (!testModeAllowed) {
          { res.status(503).json({ message: "Card funding is not available right now." }); return; }
        }
        if (!creditAmount || isNaN(creditAmount) || creditAmount < 100) { res.status(400).json({ message: "Invalid amount" }); return; }
        if (creditAmount > 1_000_000) { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }
      } else {
        let verified: Awaited<ReturnType<typeof PaymentService.verifyCardPayment>>;
        try {
          verified = await PaymentService.verifyCardPayment(reference);
        } catch (verifyErr: any) {
          console.error("[fund-card/verify] verify failed for", reference, "-", verifyErr?.message);
          { res.status(400).json({ code: "PAYMENT_NOT_CONFIRMED", message: "We haven't received this payment yet. If you completed it, your wallet will update automatically." }); return; }
        }
        if (verified.status !== "success") {
          { res.status(400).json({ code: "PAYMENT_NOT_CONFIRMED", message: "We haven't received this payment yet. If you completed it, your wallet will update automatically." }); return; }
        }
        const ownerUserId = verified.metadata?.userId as string | undefined;
        const referenceParts = String(reference).split("-");
        const referenceOwnerTag = referenceParts[referenceParts.length - 2] ?? "";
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
        creditAmount = verified.amount;
        savedCard = verified.savedCard;
      }

      if (!creditAmount || isNaN(creditAmount) || creditAmount < 100) { res.status(400).json({ message: "Invalid amount" }); return; }

      const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference });
      const wallet = await getOrCreateWallet(userId);
      const capLimit = await balanceCapForWallet(db, wallet.id);

      const inboundFee = await computeInboundFee(creditAmount);
      const netCredit = koboToNumber(subKobo(toKobo(creditAmount), toKobo(inboundFee)));

      let result: { transaction?: { id: number }; wallet: { balance: string } };
      try {
        const credited = await storage.creditWallet(
          wallet.id,
          netCredit,
          noteTag,
          "card_funding",
          { gatewayReference: String(reference), capLimit },
        );
        result = { transaction: credited.transaction, wallet: credited.wallet };
        await recordCardFundingFee({ reference: String(reference), grossNgn: creditAmount, inboundFee, netCredit });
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

      void notifyUser({
        userId,
        title: "Wallet funded",
        body: `₦${netCredit.toLocaleString("en-NG")} has been credited to your wallet by card payment.`,
        type: "success",
        category: "MONEY",
        iconType: "wallet",
        channelId: "transactions",
        data: { url: "/" },
        dedupeKey: `wallet-funded:${reference}`,
      });

      const [u] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
      if (u?.email) {
        sendEmail({
          to: u.email,
          subject: `Card Funding of ₦${formatAmount(netCredit)} Successful`,
          html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Card Funding", amount: netCredit, description: "Funded via ATM/Debit Card", newBalance: parseFloat(result.wallet.balance) }),
        }).catch(() => {});
      }

      res.json({ success: true, amount: netCredit, newBalance: result.wallet.balance, transactionId: result.transaction?.id, cardSaved });
    } catch (e: any) { { internalError(res, e); return; } }
  });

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
        if (!numAmount || isNaN(numAmount) || numAmount < 100) {
          { res.status(400).json({ message: "Minimum card funding is ₦100" }); return; }
        }
        if (numAmount > 1_000_000) {
          { res.status(400).json({ message: "Maximum single card funding is ₦1,000,000" }); return; }
        }

        const saved = await loadChargeableToken(userId, cardId);
        if (!saved) {
          { res.status(404).json({
            code: "CARD_UNAVAILABLE",
            message: "That card can no longer be used. Add it again to continue.",
          }); return; }
        }

        const [u] = await db.select({ email: users.email, firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, userId));
        if (!u?.email) { res.status(400).json({ message: "User email not found" }); return; }

        const customerName = [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || undefined;

        const reference = `PP-${Date.now()}-${userId.slice(0, 8)}-${randomBytes(4).toString("hex")}`;

        let charge: Awaited<ReturnType<typeof flutterwave.chargeSavedCard>>;
        try {
          charge = await flutterwave.chargeSavedCard({
            token: saved.token,
            email: u.email,
            amountNgn: numAmount,
            txRef: reference,
            customerName,
            metadata: { userId, fundingType: "card", savedCardId: cardId },
          });
        } catch (e: any) {
          console.error("[fund-card/charge-saved] provider failure:", e?.message);
          { res.status(503).json({
            code: "CARD_FUNDING_UNAVAILABLE",
            message: "We couldn't complete that payment just now. Please try again in a moment, or fund by bank transfer.",
          }); return; }
        }

        if (charge.status !== "SUCCESSFUL") {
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

        const creditAmount = Number(charge.amount);
        if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
          console.error("[fund-card/charge-saved] provider returned an unusable amount for", reference);
          { res.status(503).json({ code: "CARD_FUNDING_UNAVAILABLE", message: "We couldn't complete that payment just now. Please try again." }); return; }
        }

        const noteTag = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference });
        const wallet = await getOrCreateWallet(userId);
        const capLimit = await balanceCapForWallet(db, wallet.id);

        const inboundFee = await computeInboundFee(creditAmount);
        const netCredit = koboToNumber(subKobo(toKobo(creditAmount), toKobo(inboundFee)));

        let credited: { transaction?: { id: number }; wallet: { balance: string } };
        try {
          const done = await storage.creditWallet(
            wallet.id,
            netCredit,
            noteTag,
            "card_funding",
            { gatewayReference: String(reference), capLimit },
          );
          credited = { transaction: done.transaction, wallet: done.wallet };
          await recordCardFundingFee({ reference: String(reference), grossNgn: creditAmount, inboundFee, netCredit });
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

        await touchFundingCard(userId, cardId);

        void notifyUser({
          userId,
          title: "Wallet funded",
          body: `₦${netCredit.toLocaleString("en-NG")} has been credited to your wallet by the card ending ${saved.last4 ?? "••••"}.`,
          type: "success",
          category: "MONEY",
          iconType: "wallet",
          channelId: "transactions",
          data: { url: "/" },
          dedupeKey: `wallet-funded:${reference}`,
        });

        if (u.email) {
          sendEmail({
            to: u.email,
            subject: `Card Funding of ₦${formatAmount(netCredit)} Successful`,
            html: billPaidEmailHtml({ firstName: u.firstName || "there", type: "Card Funding", amount: netCredit, description: `Funded with your saved card ending ${saved.last4 ?? "••••"}`, newBalance: parseFloat(credited.wallet.balance) }),
          }).catch(() => {});
        }

        res.json({
          success: true,
          amount: netCredit,
          newBalance: credited.wallet.balance,
          transactionId: credited.transaction?.id,
        });
      } catch (e: any) { { internalError(res, e); return; } }
    },
  );

  app.get("/api/subscriptions/card-merchants", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const merchants = await listRecurringMerchants(getUserId(req));
      res.json({ merchants });
    } catch (e: any) { { internalError(res, e); return; } }
  });

  app.get("/api/wallet/funding-cards", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const cards = await listFundingCards(getUserId(req));
      res.json({ cards });
    } catch (e: any) { { internalError(res, e); return; } }
  });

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

  app.post("/api/transactions/statement", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { startDate, endDate, month, year } = req.body ?? {};
      const period = resolveStatementPeriod({ startDate, endDate, month, year });
      if (!period.ok) {
        return res.status(400).json({ code: period.code, message: period.message });
      }

      const user = await storage.getUserById(userId!);
      const destination = user?.email;
      if (!destination) {
        return res.status(400).json({ message: "No verified email address on your account." });
      }

      const { from: start, to: end } = period;
      const periodLabel = statementPeriodLabel(start, end);

      const data = await issueStatement({ userId: userId!, from: start, to: end });

      const pdf = await renderStatementPdfToBuffer(data);

      const html = statementDeliveryEmailHtml({
        customerName: data.customer.name,
        periodLabel,
        accountNumber: data.account.accountNumber,
      });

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

  app.get("/api/transactions/statement", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const wallet = await getOrCreateWallet(userId);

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

  app.get("/api/transactions/statement.pdf", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);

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
      res.setHeader("Cache-Control", "private, no-store");

      const pdf = await renderStatementPdfToBuffer(data);
      res.setHeader("Content-Length", String(pdf.length));
      res.end(pdf);
    } catch (e: any) {
      console.error("[GET /api/transactions/statement.pdf] Error:", e?.message);
      if (!res.headersSent) {
        res.status(500).json({ message: "Could not generate your statement. Please try again." });
      } else {
        res.end();
      }
    }
  });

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

  app.get("/api/admin/retention-policy", isAdminMiddleware, (_req, res) => {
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

  app.get("/api/admin/accounts/lifecycle", isAdminMiddleware, async (req: any, res) => {
    try {
      const state = typeof req.query.state === "string" ? req.query.state : undefined;
      const accounts = await listLifecycleAccounts(state as any);
      res.json({ count: accounts.length, accounts });
    } catch (e: any) {
      internalError(res, e, "Failed to load lifecycle accounts");
    }
  });

  app.get("/api/admin/members", isAdminMiddleware, async (req: any, res) => {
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


  app.post("/api/admin/force-reset", adminAuthLimiter, async (req: any, res) => {
    const ip = getClientIp(req);
    try {
      const RESET_SECRET = process.env.ADMIN_RESET_SECRET ?? "";

      if (!RESET_SECRET || RESET_SECRET.length < 24) {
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

      { res.json({ message: "Password updated successfully", email: ADMIN_EMAIL }); return; }
    } catch (e: any) {
      console.error("[ForceReset] error:", e?.message);
      { res.status(500).json({ message: "Internal error" }); return; }
    }
  });


  app.get("/api/admin/compliance/users", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(50, parseInt(req.query.limit as string) || 20);
      const offset = (page - 1) * limit;

      const [summary] = await executeRows(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE risk_rating = 'HIGH')::int AS high,
          COUNT(*) FILTER (WHERE risk_rating = 'BLOCKED')::int AS blocked,
          ROUND(AVG(failed_verification_count)::numeric, 2) AS avg_failed
        FROM users
        WHERE is_admin = FALSE AND is_super_admin = FALSE
      `);
      const total = parseInt(summary?.total ?? "0", 10);

      const userRows = await executeRows(sql`
        SELECT
          u.id, u.email, u.first_name, u.last_name,
          u.identity_status,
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
      `);

      const cardIssuerStatusByUser = new Map<string, { status: string | null; eligible: boolean | null }>();
      try {
        const ids = userRows.map((u: any) => String(u.id));
        if (ids.length > 0) {
          const pcRows = await executeRows(sql`
            SELECT DISTINCT ON (user_id) user_id, status, card_eligible
            FROM provider_customers
            WHERE user_id IN ${ids}
            ORDER BY user_id, last_synced_at DESC NULLS LAST, updated_at DESC NULLS LAST
          `);
          for (const r of pcRows) {
            cardIssuerStatusByUser.set(String(r.user_id), {
              status: r.status ?? null,
              eligible: r.card_eligible === null || r.card_eligible === undefined ? null : Boolean(r.card_eligible),
            });
          }
        }
      } catch (err: any) {
        console.error(
          `[Compliance] could not read card-issuer KYC status: ${err?.message ?? err}. ` +
            `The list is being returned without that column.`,
        );
      }

      const userList = userRows.map((u: any) => ({
        id: u.id,
        email: u.email,
        firstName: u.first_name,
        lastName: u.last_name,
        identityStatus: u.identity_status,
        cardIssuerStatus: cardIssuerStatusByUser.get(String(u.id))?.status ?? null,
        cardEligible: cardIssuerStatusByUser.get(String(u.id))?.eligible ?? null,
        bvnVerified: u.bvn_verified,
        ninVerified: u.nin_verified,
        bvnHash: u.bvn_encrypted ? u.bvn_encrypted.slice(-8) : null,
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

  app.patch("/api/admin/compliance/users/:id/override", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/cards/:cardId/freeze", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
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
          : `Card blocked in PulsePay and unusable, but the issuer has NOT confirmed (${result.syncStatus}). Automatic retry scheduled — treat this card as possibly still live at the issuer until sync is CONFIRMED.`,
      });
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });

  app.post("/api/admin/cards/:cardId/unfreeze", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { cardId } = req.params;
      const adminId = getUserId(req);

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

  app.post("/api/admin/cards/:cardId/terminate", isAdminMiddleware, isSuperAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/cards/:cardId/risk", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/cards/sync-health", isAdminMiddleware, isCardAdminMiddleware, async (_req, res) => {
    try {
      const [counts] = await executeRows(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE sync_status = 'CONFIRMED')::int AS confirmed,
          COUNT(*) FILTER (WHERE sync_status = 'PENDING')::int   AS pending,
          COUNT(*) FILTER (WHERE sync_status = 'FAILED')::int    AS failed,
          COUNT(*) FILTER (WHERE sync_status = 'UNKNOWN')::int   AS unknown,
          COUNT(*) FILTER (WHERE status IN ('freeze_pending','unfreeze_pending','termination_pending'))::int AS in_transition
        FROM virtual_cards
      `);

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
        needsAttention: diverged,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/cards/:cardId/reconcile", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const outcome = await cardLifecycle.retryPendingCard(req.params.cardId);
      await auditLog(req, "ADMIN_CARD_RECONCILE", "card", req.params.cardId, outcome);
      res.json(outcome);
    } catch (e: any) {
      if (e instanceof cardLifecycle.CardLifecycleError) { res.status(e.httpStatus).json({ code: e.code, message: e.message }); return; }
      internalError(res, e);
    }
  });


  app.get("/api/admin/card-withdrawals/needs-review", isAdminMiddleware, isCardAdminMiddleware, async (_req, res) => {
    try {
      const rows = await cardWithdrawal.withdrawalsNeedingReview(200);
      res.json({
        count: rows.length,
        unmatchable: rows.filter((r) => !r.providerTransactionId).length,
        withdrawals: rows,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/card-withdrawals/reconcile", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const outcome = await cardWithdrawalReconciler.reconcileUnsettledWithdrawals({
        olderThanMinutes: 0,
        limit: 200,
      });
      await auditLog(req, "ADMIN_CARD_WITHDRAWAL_RECONCILE", "card_withdrawal", "backlog", outcome);
      res.json(outcome);
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.get("/api/admin/card-withdrawals/:withdrawalId/issuer-view", isAdminMiddleware, isCardAdminMiddleware, async (req, res) => {
    try {
      const withdrawalId = Number(req.params.withdrawalId);
      if (!Number.isInteger(withdrawalId) || withdrawalId <= 0) {
        return res.status(400).json({ message: "withdrawalId must be a positive integer" });
      }

      const row = await cardWithdrawal.withdrawalById(withdrawalId);
      if (!row) return res.status(404).json({ message: "No such withdrawal" });

      const siblings = await cardWithdrawal.unresolvedWithdrawalsForCard(row.cardId);

      let issuer: {
        reachable: boolean;
        error: string | null;
        entryCount: number;
        entries: issuerLedgerMatch.LedgerEntryVerdict[];
      } = { reachable: false, error: null, entryCount: 0, entries: [] };
      let verdict: Record<string, unknown> = { matched: false, reason: "issuer not read" };

      try {
        const ledger = await cardAdapter.getCardTransactions(
          row.cardId,
          row.currency as any,
          (row as { provider?: string | null }).provider ?? null,
        );
        const analysis = issuerLedgerMatch.analyseLedgerForWithdrawal(row as any, ledger as any);
        issuer = {
          reachable: true,
          error: null,
          entryCount: ledger.length,
          entries: analysis.entries,
        };

        const matchStatus = analysis.match ? String(analysis.match.status ?? "").toUpperCase() : null;
        verdict = {
          matched: !!analysis.match,
          matchedBy: analysis.match ? analysis.matchedBy : null,
          ambiguous: analysis.ambiguous,
          issuerStatus: matchStatus,
          nextAction:
            !analysis.match
              ? analysis.ambiguous
                ? "nothing — more than one issuer entry fits, so a human must decide"
                : "nothing — the issuer's ledger has no entry that settles this withdrawal"
              : matchStatus === "SUCCESS"
                ? `credit the wallet ₦${row.netNgn} — the issuer approved it`
                : ["DECLINED", "FAILED", "REVERSED"].includes(matchStatus ?? "")
                  ? `release the hold and return ${row.currency} ${row.amount} to the card — the issuer refused it`
                  : `wait — the issuer still reports this as ${matchStatus}`,
        };
      } catch (err: any) {
        issuer = { reachable: false, error: err?.message ?? String(err), entryCount: 0, entries: [] };
        verdict = { matched: false, reason: "the issuer could not be reached" };
      }

      return res.json({
        withdrawal: {
          id: row.id,
          cardId: row.cardId,
          status: row.status,
          amount: row.amount,
          currency: row.currency,
          netNgn: row.netNgn,
          feeNgn: row.feeNgn,
          providerTransactionId: row.providerTransactionId,
          failureReason: (row as { failureReason?: string | null }).failureReason ?? null,
          createdAt: row.createdAt,
        },
        card: {
          unresolvedCount: siblings.length,
          heldTotal: siblings.reduce((sum, w) => sum + parseFloat(String(w.amount)), 0).toFixed(2),
          unresolved: siblings.map((w) => ({
            id: w.id,
            status: w.status,
            amount: w.amount,
            currency: w.currency,
            providerTransactionId: w.providerTransactionId,
            createdAt: w.createdAt,
          })),
        },
        issuer,
        verdict,
      });
    } catch (e: any) {
      return internalError(res, e);
    }
  });

  app.get("/api/admin/inbound-funding/reconcile", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const lookbackDays = Math.min(Math.max(Number(req.query?.days ?? 2) || 2, 1), 30);
      const outcome = await inboundFundingReconciler.reconcileInboundFunding({ lookbackDays });
      await auditLog(req, "ADMIN_INBOUND_FUNDING_RECONCILE", "inbound_funding", "sweep", {
        lookbackDays,
        accountsExamined: outcome.accountsExamined,
        unaccounted: outcome.unaccounted.length,
        errors: outcome.errors.length,
      });
      return res.json(outcome);
    } catch (e: any) {
      return internalError(res, e);
    }
  });

  app.post("/api/admin/users/:userId/device-compromise", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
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

  app.post("/api/admin/users/:userId/freeze-cards", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { userId } = req.params;
      const adminId = getUserId(req);
      if (isBootstrapSuperAdmin(userId)) { res.status(403).json({ message: "This account cannot be restricted." }); return; }

      const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }

      const frozen = await cardLifecycle.freezeAllCardsForUser({
        userId,
        actorType: "ADMIN",
        actorId: adminId,
        reason: "ADMIN_RISK",
        note: reason,
        ipAddress: getClientIp(req),
      });

      logSecurityEvent("admin_cards_frozen", {
        userId,
        endpoint: "/api/admin/users/:userId/freeze-cards",
        severity: "high",
        details: `Admin ${adminId} froze ${frozen.length} card(s). Reason: ${reason}`,
      });
      await logComplianceAudit({
        actorId: adminId,
        actionType: "MANUAL_OVERRIDE",
        provider: "SYSTEM",
        payload: { action: "ADMIN_FREEZE_CARDS", subjectUserId: userId, reason, cardsFrozen: frozen.map((f) => ({ status: f.status, providerConfirmed: f.ok })) },
        severity: "CRITICAL",
      });
      await auditLog(req, "ADMIN_FREEZE_CARDS", "user", userId, { reason, cardsFrozen: frozen.length });

      const unconfirmed = frozen.filter((f) => !f.ok).length;
      res.json({
        ok: true,
        cardsFrozen: frozen.length,
        cardsAwaitingIssuerConfirmation: unconfirmed,
        ...(unconfirmed > 0
          ? { warning: `${unconfirmed} card(s) are blocked in PulsePay but not yet confirmed frozen at the issuer. Automatic retry is scheduled.` }
          : {}),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/users/:userId/unfreeze-cards", isAdminMiddleware, isCardAdminMiddleware, async (req: any, res) => {
    try {
      const reason = requireReason(req, res);
      if (!reason) return;
      const { userId } = req.params;
      const adminId = getUserId(req);

      const [target] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
      if (!target) { res.status(404).json({ message: "User not found" }); return; }

      const targets = await db
        .select({ cardId: virtualCards.cardId })
        .from(virtualCards)
        .where(and(eq(virtualCards.userId, userId), eq(virtualCards.status, "frozen"), eq(virtualCards.freezeReason, "ADMIN_RISK")));

      let unfrozen = 0;
      let unconfirmed = 0;
      for (const { cardId } of targets) {
        try {
          const result = await cardLifecycle.transition({
            cardId,
            action: "UNFREEZE",
            actorType: "ADMIN",
            actorId: adminId,
            note: reason,
            overridePolicy: true,
            ipAddress: getClientIp(req),
          });
          if (result.ok) unfrozen++; else unconfirmed++;
        } catch (err) {
          console.error(`[unfreeze-cards] card ${cardId} failed`, err);
          unconfirmed++;
        }
      }

      logSecurityEvent("admin_cards_unfrozen", {
        userId,
        endpoint: "/api/admin/users/:userId/unfreeze-cards",
        severity: "medium",
        details: `Admin ${adminId} unfroze ${unfrozen} admin-frozen card(s). Reason: ${reason}`,
      });
      await logComplianceAudit({
        actorId: adminId,
        actionType: "MANUAL_OVERRIDE",
        provider: "SYSTEM",
        payload: { action: "ADMIN_UNFREEZE_CARDS", subjectUserId: userId, reason, cardsUnfrozen: unfrozen, cardsConsidered: targets.length },
        severity: "WARNING",
      });
      await auditLog(req, "ADMIN_UNFREEZE_CARDS", "user", userId, { reason, cardsUnfrozen: unfrozen });

      res.json({
        ok: true,
        cardsUnfrozen: unfrozen,
        cardsAwaitingIssuerConfirmation: unconfirmed,
        note: "Only cards frozen by an admin risk hold were lifted. Cards frozen for fraud, PND, device compromise, or by the customer remain frozen.",
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });


  app.get("/api/admin/vault/summary", isAdminMiddleware, isFinanceAdminMiddleware, async (_req, res) => {
    try {
      const [totals] = await executeRows(sql`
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
      `);

      const [penalties] = await executeRows(sql`
        SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS total
        FROM platform_revenue WHERE type = 'vault_break_penalty'
      `);

      res.json({
        counts: {
          all: totals?.all_vaults ?? 0,
          active: totals?.active_vaults ?? 0,
          locked: totals?.locked_vaults ?? 0,
          broken: totals?.broken_vaults ?? 0,
          completed: totals?.completed_vaults ?? 0,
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

  app.get("/api/admin/vault/list", isAdminMiddleware, isFinanceAdminMiddleware, async (req: any, res) => {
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

      const rows = await executeRows(sql`
        SELECT v.id, v.user_id, v.name, v.target_amount, v.saved_amount, v.lock_until,
               v.is_locked, v.is_broken, v.is_completed, v.created_at,
               u.email, u.first_name, u.last_name
        FROM vault_savings v
        LEFT JOIN users u ON u.id = v.user_id
        ${where}
        ORDER BY v.created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `);

      const [countRow] = await executeRows(sql`
        SELECT COUNT(*)::int AS total FROM vault_savings v ${where}
      `);

      res.json({
        vaults: rows.map((r: any) => {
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
          amount: props.amount ?? (owner.code.fixedAmount ? Number(owner.code.fixedAmount) : null),
          type: props.type || owner.code.type,
          orderSn: props.orderSn,
        });
      } catch (e: any) {
        internalError(res, e, "Could not read that QR code");
      }
    },
  );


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
        .select({
          accountType: users.accountType,
          kycTier: users.kycTier,
          premiumVipDailyNgn: users.premiumVipDailyNgn,
          premiumVipPerTxnNgn: users.premiumVipPerTxnNgn,
          premiumVipBalanceUncapped: users.premiumVipBalanceUncapped,
        })
        .from(users)
        .where(eq(users.id, userId));

      const effective = limitsFor({
        tier: user?.kycTier,
        accountType: user?.accountType,
        premiumVip: user ? premiumVipGrantFrom(user) : null,
      });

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

      if (!tin?.trim()) {
        res.status(400).json({
          code: "TIN_REQUIRED",
          message: "Your Tax Identification Number is required. Your bank uses it to identify the business.",
        });
        return;
      }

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

      const directorCheck = validateDirectors(directors);
      if (!directorCheck.ok) {
        res.status(400).json({ code: directorCheck.code, message: directorCheck.message });
        return;
      }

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
        limitsChanged: false,
      });
    } catch (e: any) {
      internalError(res, e, "Could not submit business verification");
    }
  });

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
          documents: next.map((d) => ({ kind: d.kind, name: d.name, uploadedAt: d.uploadedAt })),
        });
      } catch (e: any) {
        internalError(res, e, "Could not attach that document");
      }
    },
  );

  app.get("/api/admin/business/verifications", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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
          directors: maskStoredDirectors(r.directors),
          documents: (() => { try { return r.documents ? JSON.parse(r.documents) : null; } catch { return r.documents; } })(),
          owner: byId.get(r.userId) ?? null,
        })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/business/verifications/:id/decide", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) { res.status(400).json({ message: "Invalid application id" }); return; }

      const { decision, note } = req.body ?? {};
      if (decision !== "APPROVED" && decision !== "REJECTED") {
        res.status(400).json({ message: "decision must be APPROVED or REJECTED" });
        return;
      }
      if (decision === "REJECTED" && !note?.trim()) {
        res.status(400).json({ message: "A note explaining the rejection is required." });
        return;
      }

      const adminId = getUserId(req);

      const result = await db.transaction(async (tx) => {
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

  app.post("/api/admin/business/verifications/:id/submit-to-provider", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/business/verifications/:id/provider-status", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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
        declinedItems: status.declinedItems ?? null,
        members: status.members ?? null,
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  app.post("/api/admin/business/:userId/revoke", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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


  app.get("/api/admin/fraud/alerts", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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

      const rows = await executeRows(sql`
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
      `);

      const [countRow] = await executeRows(sql`
        SELECT COUNT(*)::int AS total
        FROM fraud_alerts a
        LEFT JOIN LATERAL (
          SELECT id FROM fraud_alert_reviews rr WHERE rr.alert_id = a.id LIMIT 1
        ) r ON true
        ${where}
      `);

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

  app.get("/api/admin/fraud/summary", isAdminMiddleware, isComplianceAdminMiddleware, async (_req: any, res) => {
    try {
      const [counts] = await executeRows(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE decision = 'BLOCK')::int AS blocked,
          COUNT(*) FILTER (WHERE decision = 'REVIEW')::int AS flagged,
          COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS last24h,
          COALESCE(SUM(amount) FILTER (WHERE decision = 'BLOCK'), 0) AS amount_blocked
        FROM fraud_alerts
      `);

      const [openRow] = await executeRows(sql`
        SELECT COUNT(*)::int AS open
        FROM fraud_alerts a
        WHERE NOT EXISTS (SELECT 1 FROM fraud_alert_reviews r WHERE r.alert_id = a.id)
      `);

      const ruleRows = await executeRows(sql`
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
      `);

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

  app.post("/api/admin/fraud/alerts/:id/review", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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

      if (actionTaken === "BLOCK_USER") {
        await db.update(users).set({ riskRating: "BLOCKED", updatedAt: new Date() }).where(eq(users.id, alert.userId));
      } else if (actionTaken === "UNBLOCK_USER") {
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

  app.get("/api/admin/fraud/users/:userId/alerts", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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

  app.get("/api/admin/compliance/audit-logs", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 100);
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const offset = (page - 1) * limit;
      const actionType = req.query.actionType as string | undefined;

      const condition = actionType
        ? sql`WHERE action_type = ${actionType}`
        : sql``;

      const auditRows = await executeRows(sql`
        SELECT id, timestamp, actor_id, action_type, provider, payload, severity
        FROM compliance_audit_logs
        ${condition}
        ORDER BY timestamp DESC
        LIMIT ${limit} OFFSET ${offset}
      `);

      const [countRow] = await executeRows(sql`
        SELECT COUNT(*)::int AS total FROM compliance_audit_logs ${condition}
      `);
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

  app.get("/api/admin/compliance/transactions", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const limit = Math.min(200, parseInt(req.query.limit as string) || 100);

      const txRows = await executeRows(sql`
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
      `);

      const [stats] = await executeRows(sql`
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
      `);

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

  app.get("/api/admin/compliance/str-export", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
    try {
      const format = (req.query.format as string) || "json";
      const preview = req.query.preview === "1";
      const limitVal = preview ? 50 : 5000;

      const strRows = await executeRows(sql`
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
      `);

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

      const [stat] = await executeRows(sql`
        SELECT
          COUNT(DISTINCT t.id)::int AS total,
          COALESCE(SUM(t.amount::numeric), 0) AS total_amount,
          COUNT(DISTINCT w.user_id)::int AS unique_users
        FROM transactions t
        JOIN wallets w ON t.from_wallet_id = w.id
        JOIN users u ON w.user_id = u.id
        WHERE u.risk_rating IN ('HIGH', 'BLOCKED') AND t.status = 'completed'
      `);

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

  app.get("/api/admin/compliance/documents", isAdminMiddleware, isComplianceAdminMiddleware, async (_req, res) => {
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

  app.post("/api/admin/compliance/documents", isAdminMiddleware, isComplianceAdminMiddleware, async (req: any, res) => {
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



  (() => {
    let failCount = 0;
    const CHECK_INTERVAL = 5 * 60 * 1000;

    setInterval(async () => {
      try {
        await db.execute(sql`SELECT 1`);
        if (failCount > 0) {
          failCount = 0;
          const alertEmail = emailConfig.internalAlertEmail;
          if (alertEmail) {
            sendEmail({
              to: alertEmail,
              subject: "PulsePay is back online",
              html: `<p>PulsePay recovered at ${new Date().toISOString()}. Database is responding normally.</p>`,
            }).catch(() => {});
          }
        }
      } catch (err: any) {
        failCount++;
        console.error(`[Monitor] Health check failed (${failCount}/3):`, err.message);
        const alertEmail = emailConfig.internalAlertEmail;
        if (failCount >= 3 && alertEmail) {
          sendEmail({
            to: alertEmail,
            subject: "PulsePay is DOWN — database unreachable",
            html: `
              <h2 style="color:#dc2626">🚨 PulsePay Alert</h2>
              <p><strong>Time:</strong> ${new Date().toISOString()}</p>
              <p><strong>Issue:</strong> Database health check failed 3 times in a row.</p>
              <p><strong>Error:</strong> ${err.message}</p>
              <p>Check Railway dashboard immediately: <a href="https://railway.app">railway.app</a></p>
            `,
          }).catch(() => {});
          failCount = 0;
        }
      }
    }, CHECK_INTERVAL);
  })();

  return httpServer;
}
