const ERA_PATTERN = /^[A-Z][A-Z0-9]$/;

export function psbReferenceEraIssue(raw: string | null | undefined): string | null {
  const era = String(raw ?? "").trim().toUpperCase();
  if (!era) return "PSB_VAS_REFERENCE_ERA is not configured";
  if (!ERA_PATTERN.test(era)) {
    return "PSB_VAS_REFERENCE_ERA must be two uppercase alphanumeric characters and start with a letter";
  }
  return null;
}

export function configuredPsbReferenceEra(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.PSB_VAS_REFERENCE_ERA;
  if (psbReferenceEraIssue(raw)) return null;
  return String(raw).trim().toUpperCase();
}
