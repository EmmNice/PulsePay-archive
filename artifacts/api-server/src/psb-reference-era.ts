/**
 * Kept as an environment-variable name for deployment compatibility. This is a
 * permanent provider-global namespace, not a short-lived database era.
 *
 * 9PSB deduplicates transaction references beyond a single PulsePay database.
 * The eight fixed characters create a large identity domain while leaving room
 * for the 13-digit local transaction id inside 9PSB's 18–25 character limit.
 */
export const PSB_REFERENCE_NAMESPACE_LENGTH = 8;
export const PSB_REFERENCE_NAMESPACE_PATTERN = new RegExp(
  `^[A-Z][A-Z0-9]{${PSB_REFERENCE_NAMESPACE_LENGTH - 1}}$`,
);

export function psbReferenceEraIssue(raw: string | null | undefined): string | null {
  const namespace = String(raw ?? "").trim().toUpperCase();
  if (!namespace) return "PSB_VAS_REFERENCE_ERA is not configured";
  if (!PSB_REFERENCE_NAMESPACE_PATTERN.test(namespace)) {
    return (
      "PSB_VAS_REFERENCE_ERA must be a permanent eight-character uppercase alphanumeric " +
      "namespace and start with a letter"
    );
  }
  return null;
}

export function configuredPsbReferenceEra(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.PSB_VAS_REFERENCE_ERA;
  if (psbReferenceEraIssue(raw)) return null;
  return String(raw).trim().toUpperCase();
}
