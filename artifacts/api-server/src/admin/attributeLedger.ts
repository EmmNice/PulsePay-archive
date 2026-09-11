/**
 * The reads behind provider attribution, in one place.
 *
 * `providerAttribution.ts` is pure by design — the rules, with no I/O, so they are testable without
 * a database. This is the other half: the queries that fetch the stored provider columns those rules
 * need, so that everything asking "whose system holds this?" asks it the same way.
 *
 * ## Why this exists as its own module
 *
 * Because the alternative is two implementations. The transaction trace computes attribution, and
 * the support console now needs it too — an agent working a payment complaint has to know which
 * provider to check before they promise a customer anything. Reimplementing the lookups there would
 * mean two places deciding which rail a movement is on, drifting apart the first time either is
 * touched. That is the exact failure this codebase has already paid for twice: the first-person
 * voice test that only walked one of two apps, and the webhook dedupe that compared one of two
 * identifier fields.
 *
 * So the support console and the trace call this, and if attribution is ever wrong it is wrong in one
 * place and fixed once.
 *
 * Read-only. Every query here is a `SELECT`, and each is independently guarded: attribution is shown
 * on screens people open when something has already gone wrong, so one failed supporting read must
 * degrade the answer to "not established" rather than take the page down.
 */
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
  /** Set only when the row and its reference point at different providers. */
  conflict: string | null;
}

/** Ledger types whose provider is the CARD issuer rather than the bank rail. */
export const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

/** Ledger types where money arrived from outside. */
const INBOUND_LEDGER_TYPES = new Set(["deposit", "funding", "inbound_transfer"]);

/**
 * The issuer of the card a ledger row belongs to, and the issuer's reference for it.
 *
 * There is no foreign key between `transactions` and `card_transactions`, so this correlates on
 * customer and time rather than joining. **Scoped by `user_id`** — see the note in
 * `transactionTrace.ts`: the original version of this query matched on time alone, which meant the
 * newest card transaction anywhere on the platform could be presented as evidence on a different
 * customer's case.
 *
 * `virtual_cards.provider` is a stored column, which is what lets a card row's rail be `proven`
 * rather than inferred. `null` is returned as `null` and never defaulted to the issuer we happen to
 * use: an empty provider column is a data gap to report, not a blank to fill in.
 */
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

/**
 * The provider that opened the account an inbound credit landed in.
 *
 * `virtual_accounts.provider` is `NOT NULL`, and it exists because of an incident recorded in
 * `schema.ts`: before it, telling one provider's account from another's meant regexing a bank name,
 * and a `?? "9PSB"` fallback stamped the approved provider's name onto records it never opened. So
 * this is the one attribution that is genuinely settled in the data — read, never assumed.
 *
 * Two exact hops, keyed by user because `virtual_accounts` has no wallet id. No time window and no
 * amount matching, so unlike the card leg there is no ambiguity to concede.
 */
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

/** The owner of a ledger row, reached through whichever of its wallets is present. */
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

/**
 * Attribute a ledger row to a provider, doing whatever reads that needs.
 *
 * `knownOwnerId` and `knownGatewayReference` let a caller that has already done those reads pass
 * them in — the trace has both to hand, and repeating them would be two extra queries on a screen
 * that already makes a dozen.
 */
export async function attributeLedgerRow(
  ledger: typeof transactions.$inferSelect,
  opts: {
    knownOwnerId?: string | null;
    knownGatewayReference?: string | null;
    /**
     * The card issuer, when the caller has already resolved it.
     *
     * `undefined` means "not supplied, look it up"; an explicit `null` means "looked up and the
     * column was empty" and is passed straight through, because `attributeRail` reports those two
     * cases differently and only one of them is a data gap to go and fix.
     */
    knownCardProvider?: string | null;
  } = {},
): Promise<LedgerAttribution> {
  const type = String(ledger.type ?? "").toLowerCase();
  const ownerId = opts.knownOwnerId !== undefined ? opts.knownOwnerId : await ownerOf(ledger);

  let gatewayReference = opts.knownGatewayReference ?? ledger.gatewayTransactionReference ?? null;
  /*
   * `undefined` until looked up, and the distinction is carried through to the operator:
   * `attributeRail` says "the card's provider column is empty" for `null` and "no card row was
   * matched" for `undefined`, because only the first is a data gap somebody should go and fix.
   */
  let cardProvider: string | null | undefined;
  if (CARD_LEDGER_TYPES.has(type)) {
    if ("knownCardProvider" in opts) {
      // The trace resolves this itself, because it also needs the reference for its transfer lookup.
      cardProvider = opts.knownCardProvider;
    } else {
      const card = await cardIssuerFor(ownerId, ledger.createdAt ?? null);
      cardProvider = card.provider;
      // Only adopted when the wallet column is empty, so a card ref cannot mask the wallet leg's.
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
