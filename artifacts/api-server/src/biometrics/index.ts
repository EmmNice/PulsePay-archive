/**
 * Facial verification — public surface.
 *
 * Features import from here. Nothing outside this directory should import an
 * adapter or the factory directly; the exceptions are tests, which use
 * `overrideFacialProvider` to substitute an engine.
 */
export { FacialVerificationService, resolveMethod, type FacialVerificationDecision } from "./FacialVerificationService.js";
export { biometricConfig } from "./config/BiometricConfig.js";
export {
  getFacialProvider,
  overrideFacialProvider,
  resetFacialProvider,
} from "./FacialVerificationProviderFactory.js";
export {
  FacialVerificationError,
  type FacialComparisonRequest,
  type FacialComparisonResult,
  type FacialProviderName,
  type FacialVerificationMethod,
  type FacialVerificationPurpose,
  type IFacialVerificationProvider,
} from "./types/IFacialVerificationProvider.js";
export {
  MockFacialProvider,
  MOCK_FACE_MISMATCH_MARKER,
  MOCK_FACE_OUTAGE_MARKER,
} from "./adapters/MockFacialProvider.js";
export { PsbFacialProvider } from "./adapters/PsbFacialProvider.js";
