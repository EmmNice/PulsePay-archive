import type { SmsProvider } from "./types.js";
import { smsConfig, SUPPORTED_SMS_PROVIDERS } from "./config.js";
import { TermiiProvider } from "./providers/TermiiProvider.js";

const PROVIDERS: SmsProvider[] = [new TermiiProvider()];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

export function listSmsProviders(): SmsProvider[] {
  return [...PROVIDERS];
}

export function getSmsProvider(name: string): SmsProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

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

export function activeSmsProvider(): SmsProvider | null {
  return BY_NAME.get(smsConfig.providerName) ?? null;
}

export function activeSmsProviderName(): string {
  return smsConfig.providerName;
}

export function smsDeliverable(): boolean {
  return activeSmsProvider()?.enabled === true;
}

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
