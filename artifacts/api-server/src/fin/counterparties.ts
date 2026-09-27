// Who was on the other side of a transaction.
//
// ## Why this is a module and not four lines in the handler
//
// A ledger row records that money left a wallet. It does not record who received it: `transactions`
// carries `from_wallet_id`, `to_wallet_id` and a gateway reference, and nothing else about the other
// party. The name and the bank live one table over, in `bank_transfers`, reachable only by parsing
// the transfer id back out of `gateway_transaction_reference`.
//
// That join used to be written inline in the money-chat handler, and it was applied to exactly one
// of the two lists of transactions Fin reads. The recent-ledger list got names; the narration search
// results did not. So a customer who asked "find the transfer I described as food stuff" was answered
// from rows that had no counterparty at all, and the only reason Fin could name anyone was
// `extractMerchant` scraping the name back out of the composed note with a regex — which cannot
// recover the bank, because the bank was never written into the note.
//
// Enriching one list and not the other is not a bug you fix once. It is a bug you fix once per list,
// forever, unless the join has a single home. This is that home.
//
// ## Name and bank are separate fields
//
// `counterparty` stays a single "NAME · BANK" label because that is what the prompt's transaction
// lines already render and what the existing tests pin. But a caller that wants to say "GTBank"
// cannot get there by splitting a string on a separator that may also appear in a company name, so
// the parts are carried alongside it. Nothing here re-derives one field from another.
//
// ## What it deliberately does not return
//
// No account number, no email, no phone, no balance — `getTransferRecords` and
// `getCounterpartyNames` do not select them, so they are absent rather than filtered.

import {
  getCounterpartyNames,
  getTransferRecords,
  type FinScope,
} from "./dataAccess.js";

/** The reference PulsePay writes on the ledger row for an external transfer. */
const TRANSFER_REFERENCE = /^PP-XFER-(\d+)$/;

/** The only fields the join needs. Any ledger-shaped row satisfies it. */
export interface CounterpartyJoinable {
  gatewayTransactionReference?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
}

export interface CounterpartyLabels {
  /** "ADAEZE OKONKWO · GTBank" for an external transfer, "Adaeze Okonkwo" for an internal one. */
  counterparty: string | null;
  /** The name on its own, so a caller can say it without parsing the label. */
  counterpartyName: string | null;
  /** The bank on its own. Null for internal transfers — there is no other bank involved. */
  counterpartyBank: string | null;
}

/**
 * Attach the other party's name and bank to every row that has one.
 *
 * External transfers resolve through `bank_transfers`; wallet-to-wallet movements resolve through
 * the counterparty's first and last name. A row that is neither — airtime, a bill, a card funding —
 * comes back with nulls, which is the honest answer: there is no counterparty to name.
 *
 * One round trip per source regardless of how many rows are passed in.
 */
export async function enrichCounterparties<T extends CounterpartyJoinable>(
  scope: FinScope,
  rows: readonly T[],
): Promise<Array<T & CounterpartyLabels>> {
  if (rows.length === 0) return [];

  const transferIds = [
    ...new Set(
      rows
        .map((r) => r.gatewayTransactionReference?.match(TRANSFER_REFERENCE)?.[1])
        .filter((v): v is string => Boolean(v)),
    ),
  ];

  const externalByRef = new Map<string, CounterpartyLabels>();
  if (transferIds.length > 0) {
    for (const r of await getTransferRecords(scope, { ids: transferIds.map(Number) })) {
      const name = r.name?.trim() || null;
      const bank = r.bank?.trim() || null;
      const label = [name, bank].filter(Boolean).join(" · ");
      if (label) {
        externalByRef.set(`PP-XFER-${r.id}`, {
          counterparty: label,
          counterpartyName: name,
          counterpartyBank: bank,
        });
      }
    }
  }

  const otherWalletIds = rows
    .flatMap((r) => [r.fromWalletId, r.toWalletId])
    .filter((id): id is number => typeof id === "number");

  const nameByWalletId = new Map<number, string>();
  for (const r of await getCounterpartyNames(scope, { walletIds: otherWalletIds })) {
    const label = [r.firstName, r.lastName].filter(Boolean).join(" ");
    if (label) nameByWalletId.set(r.walletId, label);
  }

  return rows.map((row) => {
    const external = externalByRef.get(row.gatewayTransactionReference ?? "");
    if (external) return { ...row, ...external };

    const otherWallet = row.fromWalletId === scope.walletId ? row.toWalletId : row.fromWalletId;
    const internal =
      typeof otherWallet === "number" ? nameByWalletId.get(otherWallet) : undefined;

    return {
      ...row,
      counterparty: internal ?? null,
      counterpartyName: internal ?? null,
      // An internal transfer has no second bank. Saying "PulsePay" here would invent a fact the
      // ledger does not record, and Fin would repeat it as though we had looked it up.
      counterpartyBank: null,
    };
  });
}
