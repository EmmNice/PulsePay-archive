import { emailConfig } from "./config.js";
import { ResendProvider } from "./providers/ResendProvider.js";
import { SesProvider } from "./providers/SesProvider.js";
import type { EmailProvider } from "./types.js";

const PROVIDERS: EmailProvider[] = [new ResendProvider(), new SesProvider()];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

export function listEmailProviders(): EmailProvider[] {
  return [...PROVIDERS];
}

export function getEmailProvider(name: string): EmailProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

export function activeEmailProviderProblem(): string | null {
  const name = emailConfig.providerName;
  if (BY_NAME.has(name)) return null;
  if (emailConfig.providerAnnounced) {
    return `EMAIL_PROVIDER="${name}" is announced but not implemented in this build. Its API is not published yet; no adapter exists. Set EMAIL_PROVIDER=resend until it is available.`;
  }
  return `EMAIL_PROVIDER="${name}" is not a supported email provider. Supported: ${[...BY_NAME.keys()].join(", ")}.`;
}

export function activeEmailProvider(): EmailProvider | null {
  return BY_NAME.get(emailConfig.providerName) ?? null;
}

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
