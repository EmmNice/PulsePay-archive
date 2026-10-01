/**
 * PulsePay's money rules, written once for every client.
 *
 * Anything that decides an amount, a total or whether a payment can proceed lives here, so the mobile
 * app and the web app cannot disagree about money. Copies of these rules used to live in both apps and
 * had already drifted: mobile could not read the string balances the API sends, so its affordability
 * check approved everything, and both history screens counted failed transfers as spending.
 *
 * Presentation — icons, colours, badge wording — stays in each app.
 */
export { toKobo, fromKobo, toMoneyNumber } from "./kobo";
export {
  sanitiseAmountInput,
  groupAmountInput,
  parseAmountInput,
  canonicalAmountLabel,
} from "./amountInput";
export { checkAffordability, type Affordability } from "./affordability";
export {
  quoteDiscount,
  type BillKind,
  type DiscountRules,
  type DiscountQuote,
} from "./discounts";
export { canQuoteTotal, utilityCharge, utilityTotal, type UtilityCharge } from "./utilityFee";
export {
  FALLBACK_REWARD_NGN,
  FALLBACK_FUNDING_THRESHOLD_NGN,
  PUBLIC_SIGNUP_URL,
  referralDisplay,
  formatNgn,
  referralShareLink,
  referralShareMessage,
  rewardHeadline,
  qualifyingCriteria,
  paidTotalLabel,
  reviewNotice,
  howItWorksSteps,
  payoutExplainer,
  type ReferralStats,
  type ReferralInfo,
  type ReferralDisplay,
} from "./referrals";
export {
  TRANSACTION_TYPES,
  CARD_TX_TYPES,
  FILTERABLE_CATEGORIES,
  categoryLabel,
  classifyTransaction,
  transactionTypeKey,
  humaniseType,
  txDirection,
  isSettled,
  historyTotals,
  type TxDirection,
  type TxCategory,
  type TxClassification,
  type ClassifiableTransaction,
  type HistoryTotals,
} from "./transactions";
