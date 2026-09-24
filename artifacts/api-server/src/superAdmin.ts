export function bootstrapSuperAdminId(): string | null {
  const raw = (process.env.ADMIN_USER_ID ?? "").trim();
  return raw.length > 0 ? raw : null;
}

export function isBootstrapSuperAdmin(userId: string | null | undefined): boolean {
  if (!userId) return false;
  const configured = bootstrapSuperAdminId();
  return configured !== null && userId === configured;
}
