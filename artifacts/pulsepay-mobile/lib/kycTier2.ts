/**
 * Tier 2 (9PSB `wallet_upgrade`) logic — re-exported from the shared workspace
 * package.
 *
 * The implementation lives in `@workspace/kyc-tier2` because BOTH clients have to
 * send the same §6a document bundle, and the original defect was exactly that
 * they did not: the web app sent `{ nin }` while the provider adapter required
 * fourteen fields and five images. Two copies of that field list is how the bug
 * happened, so there is now one copy and both apps import it.
 *
 * Re-exported through `@/lib/kycTier2` so screens keep a single, local import
 * path — the same convention `lib/kyc.ts` uses for `lib/kycLogic.ts`.
 */
export {
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_SPEC,
  TIER2_STEPS,
  TIER2_STEP_LABELS,
  TIER2_STEP_IMAGES,
  TIER2_IMAGE_MAX_BYTES,
  TIER2_TOTAL_MAX_BYTES,
  PSB_IMAGE_MAX_BASE64_CHARS,
  TIER2_COMPRESSION_LADDER,
  base64CharLength,
  withinProviderImageLimit,
  scaledDimensions,
  type Tier2CompressionStep,
  PEP_OPTIONS,
  emptyTier2Draft,
  requiresExpiry,
  requiresSeparateNin,
  ninForUpgrade,
  isValidNigerianPostcode,
  base64Length,
  decodedByteLength,
  totalImageBytes,
  missingImages,
  isIsoDate,
  validateTier2Step,
  validateTier2All,
  isTier2Complete,
  buildTier2Documents,
  nextStep,
  previousStep,
  stepNumber,
  tier2MilestoneState,
  type Tier2MilestoneState,
  type Tier2StatusLike,
  type Tier2ImageField,
  type CapturedImage,
  type Tier2Draft,
  type Tier2Errors,
  type Tier2Step,
  type Tier2Documents,
} from '@workspace/kyc-tier2';
