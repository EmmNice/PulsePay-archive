/**
 * Typed date entry — re-exported from the shared workspace package.
 *
 * The implementation lives in `@workspace/date-input` because both clients ask for
 * the same dates and a second copy of a date mask is how the two apps drift apart.
 * See that module's header for the defect this fixes.
 *
 * Re-exported through `@/lib/dateInput` so screens keep a single, local import path
 * — the same convention `lib/kycTier2.ts` and `lib/kyc.ts` already use.
 */
export {
  DATE_INPUT_PLACEHOLDER,
  DATE_INPUT_MAX_LENGTH,
  DATE_OF_BIRTH_RULE,
  ID_ISSUE_DATE_RULE,
  ID_EXPIRY_DATE_RULE,
  formatDateInput,
  isCompleteDateInput,
  toDateInputDisplay,
  parseDateInput,
  type DateInputRule,
  type DateInputResult,
} from '@workspace/date-input';
