/**
 * Inbound webhook provider registry.
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS FILE IS THE ONLY PLACE THAT NEEDS TO CHANGE TO SWAP OR ADD A PROVIDER.
 *
 * To add one:
 *   1. Write a class implementing `InboundWebhookProvider`.
 *   2. Add it to PROVIDERS below.
 * It is immediately reachable at `POST /api/webhooks/<name>` — no route edits,
 * no changes to the crediting pipeline.
 *
 * To change which provider owns bank-transfer inflows, set the env var:
 *   INBOUND_CREDIT_PROVIDER=psb        (default)
 * No code change required.
 */

import type { InboundWebhookProvider } from "./InboundWebhookProvider";
import { PsbInboundWebhook } from "./PsbInboundWebhook";
import { FlutterwaveInboundWebhook } from "./FlutterwaveInboundWebhook";

const PROVIDERS: InboundWebhookProvider[] = [
  new PsbInboundWebhook(),
  new FlutterwaveInboundWebhook(),
];

const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));

/** Resolve a provider by URL slug. Returns undefined for unknown slugs. */
export function getInboundWebhookProvider(name: string): InboundWebhookProvider | undefined {
  return BY_NAME.get(name.toLowerCase());
}

export function listInboundWebhookProviders(): InboundWebhookProvider[] {
  return [...PROVIDERS];
}

/**
 * Which provider is authoritative for bank-transfer (NUBAN) inflows.
 * Config-driven so switching banking providers needs no code edit.
 */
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
