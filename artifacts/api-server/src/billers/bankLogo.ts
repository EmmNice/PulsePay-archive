import { bankDomain } from "@workspace/nigeria";
import { buildLogoUrl } from "./brandLogo.js";

/**
 * A bank's logo URL from the logo service, by the bank's own website. Null when we do not know
 * the bank's domain or the logo service is not configured; the app then shows the bank's tile.
 */
export function bankLogoUrl(input: { code?: string | null; name?: string | null }): string | null {
  return buildLogoUrl(bankDomain(input));
}
