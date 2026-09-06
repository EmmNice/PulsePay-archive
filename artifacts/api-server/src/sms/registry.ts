/**
 * Which SMS provider is active.
 * ─────────────────────────────────────────────────────────────────────────────
 * Mirrors `email/registry.ts`, including the one decision in it that matters most: an unresolvable
 * provider name returns **null** rather than silently falling back to the default.
 *
 * A fallback would produce a deployment that believes it has switched providers while still sending
 * through the previous one — invisible, and far harder to diagnose than messages that plainly stop.
 * For SMS there is a second reason: `sandboxPhoneCode()` disarms itself as soon as any provider
 * reports `enabled`, so a quiet fallback could leave phone verification apparently working while
 * pointing at a courier nobody intended to use.
 */

import type { SmsProvider } from "./types.js";
import { smsConfig, SUPPORTED_SMS_PROVIDERS } from "./config.js";
import { TermiiProvider } from "./providers/TermiiProvider.js";

/**
 * THIS ARRAY IS THE ONLY PLACE THAT NEEDS TO CHANGE TO ADD OR SWAP A PROVIDER.
 *
 * Write a class implementing `SmsProvider`, add it here, add its name to
 * `SUPPORTED_SMS_PROVIDERS`, and `SMS_PROVIDER=<name>` selects it. Nothing in `sms.ts`,
 * `contactVerification.ts`, `localAuth.ts` or `readiness.ts` names a vendor.
 */
const PROVIDERS: SmsProvider[] = [new TermiiProvider()];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

export function listSmsProviders(): SmsProvider[] {
  return [...PROVIDERS];
}

export function getSmsProvider(name: string): SmsProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

/**
 * A human-readable reason the configured provider cannot be used, or null when it can.
 *
 * Separated from `activeSmsProvider()` so readiness can EXPLAIN the gap rather than just report a
 * boolean — telling an operator who set `SMS_PROVIDER=vtpass` to go and set `TERMII_API_KEY` is
 * worse than saying nothing.
 */
export function activeSmsProviderProblem(): string | null {
  const name = smsConfig.providerName;
  if (BY_NAME.has(name)) return null;
  if (smsConfig.providerAnnounced) {
    return (
      `SMS_PROVIDER="${name}" is announced but not implemented in this build. ` +
      `VTpass Messaging is a separate product from their bills API — its own dashboard and its own ` +
      `X-Token/X-Secret key pair — and its send endpoint is not published, so it has deliberately ` +
      `not been guessed. Set SMS_PROVIDER=termii until it is available.`
    );
  }
  return (
    `SMS_PROVIDER="${name}" is not a supported SMS provider. ` +
    `Supported: ${SUPPORTED_SMS_PROVIDERS.join(", ")}.`
  );
}

/** The configured provider, or null when the name cannot be resolved. Never throws. */
export function activeSmsProvider(): SmsProvider | null {
  return BY_NAME.get(smsConfig.providerName) ?? null;
}

/** The active provider's name for diagnostics, even when it cannot be resolved. */
export function activeSmsProviderName(): string {
  return smsConfig.providerName;
}

/**
 * Can an SMS actually be delivered right now?
 *
 * The single question the rest of the platform asks. It is deliberately "is there a working
 * courier?" and NOT "is Termii configured?" — the old `smsDeliverable()` asked the second and was
 * therefore the reason seven unrelated modules read `TERMII_API_KEY` directly.
 */
export function smsDeliverable(): boolean {
  return activeSmsProvider()?.enabled === true;
}

/** Test seam, matching `overrideEmailProvider`. */
export function overrideSmsProvider(provider: SmsProvider): void {
  BY_NAME.set(provider.name, provider);
}

export function resetSmsProviders(): void {
  BY_NAME.clear();
  for (const p of PROVIDERS) BY_NAME.set(p.name, p);
}

export function logSmsProviderStatus(): void {
  const problem = activeSmsProviderProblem();
  if (problem) {
    console.error(`[SMS] ${problem}`);
    return;
  }
  const active = activeSmsProvider();
  if (!active) return;
  console.log(
    `[SMS] provider "${active.name}" — ${active.enabled ? "✅ configured" : "❌ no credentials"}` +
      `, sender "${smsConfig.senderId}"`,
  );
}
