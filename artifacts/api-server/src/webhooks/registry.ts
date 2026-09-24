import type { InboundWebhookProvider } from "./InboundWebhookProvider";
import { PsbInboundWebhook } from "./PsbInboundWebhook";
import { FlutterwaveInboundWebhook } from "./FlutterwaveInboundWebhook";

const PROVIDERS: InboundWebhookProvider[] = [
  new PsbInboundWebhook(),
  new FlutterwaveInboundWebhook(),
];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

export function getInboundWebhookProvider(name: string): InboundWebhookProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

export function listInboundWebhookProviders(): InboundWebhookProvider[] {
  return [...PROVIDERS];
}

export function activeBankCreditProvider(): string {
  return (process.env.INBOUND_CREDIT_PROVIDER || "psb").toLowerCase();
}

export function logInboundWebhookStatus(): void {
  const active = activeBankCreditProvider();
  for (const p of PROVIDERS) {
    const role = p.name === active ? " (bank-credit owner)" : "";
    console.log(
      `[Webhooks] /api/webhooks/${p.name} — ${p.enabled ? "✅ configured" : "❌ disabled"}${role}`,
    );
  }
}
