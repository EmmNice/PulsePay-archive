// Who was on the other side of a transaction.
//
// `transactions` does not record the other party. External transfers are joined to `bank_transfers`
// via the id in `gateway_transaction_reference`; internal ones via the other wallet's owner. Every
// list Fin reads must go through this one join.
// `counterparty` stays a "NAME · BANK" label for the prompt, with name and bank also carried
// separately because a company name may contain the separator. No account number, email, phone or
// balance is selected.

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
  /** The bank on its own. Null for internal transfers. */
  counterpartyBank: string | null;
}

/**
 * Attach the other party's name and bank to every row that has one. Rows with no counterparty
 * (airtime, bills, card funding) get nulls. One query per source regardless of row count.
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
      // Not "PulsePay": the ledger does not record a bank for internal transfers, and Fin would repeat it.
      counterpartyBank: null,
    };
  });
}
