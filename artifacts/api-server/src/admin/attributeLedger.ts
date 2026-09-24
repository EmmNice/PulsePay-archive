import { eq, sql } from "drizzle-orm";

import { transactions, virtualAccounts, wallets } from "@workspace/db";

import { db } from "../db";
import {
  attributeRail,
  attributionConflict,
  describeReference,
  type RailAttribution,
  type ReferenceOrigin,
} from "./providerAttribution.js";

export interface LedgerAttribution {
  row: RailAttribution;
  reference: ReferenceOrigin;
  conflict: string | null;
}

export const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

const INBOUND_LEDGER_TYPES = new Set(["deposit", "funding", "inbound_transfer"]);

export async function cardIssuerFor(
  ownerId: string | null,
  at: Date | null,
): Promise<{ reference: string | null; provider: string | null }> {
  const NONE = { reference: null, provider: null };
  if (!ownerId) return NONE;
  try {
    const when = at ?? new Date();
    const rows = await db.execute(sql`
      SELECT ct.provider_ref, vc.provider
        FROM card_transactions ct
        LEFT JOIN virtual_cards vc ON vc.card_id = ct.card_id
       WHERE ct.provider_ref IS NOT NULL
         AND ct.user_id = ${ownerId}
         AND ct.created_at BETWEEN ${new Date(when.getTime() - 90_000)} AND ${new Date(when.getTime() + 90_000)}
       ORDER BY ct.created_at DESC
       LIMIT 1
    `);
    const list =
      (rows as unknown as {
        rows?: Array<{ provider_ref?: string | null; provider?: string | null }>;
      }).rows ?? [];
    const hit = list[0];
    if (!hit) return NONE;
    return { reference: hit.provider_ref ?? null, provider: hit.provider ?? null };
  } catch {
    return NONE;
  }
}

async function fundingAccountProviderFor(ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  try {
    const [account] = await db
      .select({ provider: virtualAccounts.provider })
      .from(virtualAccounts)
      .where(eq(virtualAccounts.userId, ownerId))
      .limit(1);
    return account?.provider ?? null;
  } catch {
    return null;
  }
}

async function ownerOf(ledger: {
  fromWalletId: number | null;
  toWalletId: number | null;
}): Promise<string | null> {
  const walletId = ledger.fromWalletId ?? ledger.toWalletId;
  if (walletId == null) return null;
  try {
    const [w] = await db
      .select({ userId: wallets.userId })
      .from(wallets)
      .where(eq(wallets.id, walletId))
      .limit(1);
    return w?.userId ?? null;
  } catch {
    return null;
  }
}

export async function attributeLedgerRow(
  ledger: typeof transactions.$inferSelect,
  opts: {
    knownOwnerId?: string | null;
    knownGatewayReference?: string | null;
    knownCardProvider?: string | null;
  } = {},
): Promise<LedgerAttribution> {
  const type = String(ledger.type ?? "").toLowerCase();
  const ownerId = opts.knownOwnerId !== undefined ? opts.knownOwnerId : await ownerOf(ledger);

  let gatewayReference = opts.knownGatewayReference ?? ledger.gatewayTransactionReference ?? null;
  let cardProvider: string | null | undefined;
  if (CARD_LEDGER_TYPES.has(type)) {
    if ("knownCardProvider" in opts) {
      cardProvider = opts.knownCardProvider;
    } else {
      const card = await cardIssuerFor(ownerId, ledger.createdAt ?? null);
      cardProvider = card.provider;
      if (!gatewayReference) gatewayReference = card.reference;
    }
  }

  let fundingAccountProvider: string | null | undefined;
  if (INBOUND_LEDGER_TYPES.has(type)) {
    fundingAccountProvider = await fundingAccountProviderFor(ownerId);
  }

  const row = attributeRail({
    type: ledger.type,
    billProvider: (ledger as { billProvider?: string | null }).billProvider ?? null,
    cardProvider,
    fundingAccountProvider,
    hasTransferLeg: Boolean(gatewayReference) && !CARD_LEDGER_TYPES.has(type),
  });
  const reference = describeReference(gatewayReference);
  return { row, reference, conflict: attributionConflict(row, reference) };
}
