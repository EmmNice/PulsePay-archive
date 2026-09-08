/**
 * Email provider registry.
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS FILE AND config.ts ARE THE ONLY PLACES THAT CHANGE TO SWAP PROVIDERS.
 *
 * To add one:
 *   1. Write a class implementing `EmailProvider` in providers/.
 *   2. Add it to PROVIDERS below and to SUPPORTED_EMAIL_PROVIDERS in config.ts.
 * Then `EMAIL_PROVIDER=<name>` in Railway selects it. No support-module changes,
 * no route changes, no schema changes, no ticket migration.
 *
 * Mirrors webhooks/registry.ts deliberately — the codebase already solved
 * "swappable inbound provider" for money, and a second, differently-shaped
 * solution for email would be one more thing to learn.
 */

import { emailConfig } from "./config.js";
import { ResendProvider } from "./providers/ResendProvider.js";
import { SesProvider } from "./providers/SesProvider.js";
import type { EmailProvider } from "./types.js";

const PROVIDERS: EmailProvider[] = [new ResendProvider(), new SesProvider()];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

/** Every adapter this build has, regardless of configuration. */
export function listEmailProviders(): EmailProvider[] {
  return [...PROVIDERS];
}

export function getEmailProvider(name: string): EmailProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

/**
 * Why the configured provider could not be resolved, or null when it resolved.
 *
 * Separated from the lookup so callers can report the reason without repeating the
 * decision logic, and so the readiness endpoint and the send path cannot disagree
 * about whether email is usable.
 */
export function activeEmailProviderProblem(): string | null {
  const name = emailConfig.providerName;
  if (BY_NAME.has(name)) return null;
  if (emailConfig.providerAnnounced) {
    return `EMAIL_PROVIDER="${name}" is announced but not implemented in this build. Its API is not published yet; no adapter exists. Set EMAIL_PROVIDER=resend until it is available.`;
  }
  return `EMAIL_PROVIDER="${name}" is not a supported email provider. Supported: ${[...BY_NAME.keys()].join(", ")}.`;
}

/**
 * The configured provider, or null when the configuration names one this build
 * cannot talk to.
 *
 * Returning null rather than silently substituting Resend is the important part. A
 * fallback would produce a deployment that believes it has switched providers while
 * still sending through the previous one — invisible, and far harder to diagnose
 * than mail that plainly stops. The failure is loud in logs and in
 * /api/diag/readiness, and it never throws on the send path, because a
 * misconfigured mailer must not take wallets and transfers down with it.
 */
export function activeEmailProvider(): EmailProvider | null {
  return BY_NAME.get(emailConfig.providerName) ?? null;
}

/** Swap in a stub. Tests only. */
export function overrideEmailProvider(provider: EmailProvider): void {
  BY_NAME.set(provider.name, provider);
}

export function resetEmailProviders(): void {
  BY_NAME.clear();
  for (const p of PROVIDERS) BY_NAME.set(p.name, p);
}

export function logEmailProviderStatus(): void {
  const problem = activeEmailProviderProblem();
  if (problem) {
    console.error(`[Email] ${problem}`);
    return;
  }
  const active = activeEmailProvider();
  if (!active) return;
  console.log(
    `[Email] provider "${active.name}" — send ${active.enabled ? "✅ configured" : "❌ no API key"}, ` +
      `inbound ${active.inboundEnabled ? "✅ configured" : "❌ no signing secret"}`,
  );
}
