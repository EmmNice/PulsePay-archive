const CLIENT_ID = process.env.BRANDFETCH_CLIENT_ID?.trim() ?? "";

const API_KEY = process.env.BRANDFETCH_API_KEY?.trim() ?? "";

export const brandfetchEnabled = CLIENT_ID.length > 0;

export const brandApiConfigured = API_KEY.length > 0;

const LOGO_FALLBACK_MODE = process.env.BRANDFETCH_FALLBACK?.trim() === "404" ? "404" : "lettermark";

export type LogoTheme = "light" | "dark";

export const LOGO_REFERER = (process.env.APP_URL?.trim() || "https://pulsepay.com.ng").replace(/\/$/, "");

const LOGO_SIZE = 400;

export function normaliseDomain(input: string | null | undefined): string | null {
  let value = String(input ?? "").trim().toLowerCase();
  if (!value) return null;

  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.split("/")[0];
  value = value.split("?")[0].split("#")[0];
  value = value.replace(/^www\./, "");
  value = value.replace(/:\d+$/, "");

  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value)) return null;
  return value;
}

export function buildLogoUrl(
  domain: string | null | undefined,
  theme?: LogoTheme,
): string | null {
  if (!brandfetchEnabled) return null;
  const host = normaliseDomain(domain);
  if (!host) return null;

  const path = [
    `domain/${encodeURIComponent(host)}`,
    `w/${LOGO_SIZE}`,
    `h/${LOGO_SIZE}`,
    ...(theme ? [`theme/${theme}`] : []),
    `fallback/${LOGO_FALLBACK_MODE}`,
    "type/icon",
  ].join("/");

  return `https://cdn.brandfetch.io/${path}.png?c=${encodeURIComponent(CLIENT_ID)}`;
}

const RECHECK_OK_MS = 30 * 24 * 60 * 60 * 1000;
const RECHECK_MISS_MS = 24 * 60 * 60 * 1000;

export function shouldResolveLogo(row: {
  domain: string | null;
  logoUrl: string | null;
  logoUrlDark?: string | null;
  logoCheckedAt: Date | null;
  logoOk: boolean | null;
}): boolean {
  if (!brandfetchEnabled) return false;
  if (!normaliseDomain(row.domain)) return false;

  if (!row.logoCheckedAt) return true;
  if (!row.logoUrl) return true;

  if (!row.logoUrlDark) return true;

  const age = Date.now() - new Date(row.logoCheckedAt).getTime();
  return row.logoOk ? age > RECHECK_OK_MS : age > RECHECK_MISS_MS;
}

export function isRenderableLogoUrl(url: string | null | undefined): boolean {
  const value = String(url ?? "").trim();
  if (!value.startsWith("https://")) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}
