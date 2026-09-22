/**
 * Who was on the other side of a transaction?
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The problem this exists to solve
 *
 * A transaction row's title in every client was the customer's own narration — the free-text
 * `note` they typed. So a transfer to a colleague appeared in the history as "carry buy airtime",
 * and a statement read like a list of half-remembered errands rather than a record of who was paid.
 *
 * The obvious fix — "use the recipient's name instead" — could not be applied, because the name was
 * not there. `transactions` carries `from_wallet_id`, `to_wallet_id`, a `type`, a `direction` and a
 * free-text `note`. There is no counterparty column of any kind. For an internal PulsePay transfer
 * the identity was never persisted at all: both legs were written with `note: note || "Transfer to
 * user"`, and the sender's and recipient's names were only loaded AFTER the transaction committed,
 * purely to address an email.
 *
 * ## Why this resolves on READ rather than adding a column
 *
 * Adding `counterparty_name` to `transactions` and populating it at the two insert sites would work
 * for transfers made from now on, and would leave every existing row NULL for ever. The customer's
 * complaint is about the history they can see, so a fix that only applies going forward is not a fix
 * — it is a start date, and the old rows would keep showing "carry buy airtime" indefinitely.
 *
 * Resolving from the data already recorded fixes the entire ledger at once, including rows written
 * before this file existed. The relationships needed are all present:
 *
 *   `transfer_out` / `transfer_in`   both legs carry BOTH wallet ids, so the counterparty is
 *                                    whichever of the two is not mine → `wallets` → `users`.
 *   `bank_transfer`                  the ledger row's `gateway_transaction_reference` is
 *                                    `PP-XFER-<bank_transfers.id>` by construction, and that table
 *                                    already stores `recipient_account_name`, the bank and the
 *                                    account number as proper columns.
 *
 * A column could still be added later as a cache. It would not change what a client renders, which
 * is the point of putting the decision here.
 *
 * ## Batched, because this is the hottest read path in the product
 *
 * `GET /api/transactions` returns up to 100 rows and the dashboard polls it. A per-row lookup would
 * be the N+1 that has already taken the security queue down once. So a whole page is resolved in at
 * most TWO queries regardless of its size: one for every counterparty wallet on the page, one for
 * every bank transfer on it. Both are keyed on primary keys or unique indexes.
 *
 * ## It never throws, and an unresolved name is not an error
 *
 * A missing counterparty is normal: an airtime purchase has no counterparty, a deleted user leaves a
 * wallet with no `users` row, and a legacy bank transfer may predate the reference convention. Every
 * such case yields `null`, and the client falls back to the type label exactly as it did before. A
 * failure here must never take the history screen down — the names are an improvement to the display,
 * not a precondition for it.
 */

import { and, eq, inArray } from "drizzle-orm";

import { db } from "../db.js";
import { bankTransfers, users, wallets } from "@workspace/db";
import { isInternalReference, sanitizeCustomerNote } from "./customerFacing.js";
import { customerReference, referenceDate } from "./customerReference.js";
import { sanitizeProductTitle } from "../bills/productTitle.js";

/** The ledger fields this module reads. Deliberately structural, so tests need no table. */
export interface CounterpartySource {
  id: number;
  type?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  gatewayTransactionReference?: string | null;
  /**
   * The free-text note. Read here only to CLEAN it (strip internal parentheticals like
   * "(admin-approved)") before it reaches a customer — see the map in `withCounterparties`.
   */
  note?: string | null;
  /**
   * The row's own timestamp. Read only to date the derived `customerReference`, so that the
   * reference a customer quotes matches the date they see beside it.
   */
  createdAt?: Date | string | null;
}

export interface Counterparty {
  /** The full name of the person or account on the other side. Null when there isn't one. */
  name: string | null;
  /** "PulsePay" for an internal transfer, the recipient's bank for an external one. */
  bank?: string | null;
  /** The destination account number, for external transfers. */
  accountNumber?: string | null;
}

/** Ledger types whose counterparty is another PulsePay wallet. */
const WALLET_TO_WALLET = new Set(["transfer_out", "transfer_in"]);

/**
 * The `bank_transfers` row a ledger row points at, or null.
 *
 * The link is a STRING CONVENTION, not a foreign key: the external transfer path writes
 * `gateway_transaction_reference = 'PP-XFER-' || bank_transfers.id`. Parsed strictly — anchored, and
 * the remainder must be all digits — because a provider reference that merely happens to begin with
 * the same characters must not be read as one of our ids and silently name the wrong recipient.
 */
export function bankTransferIdFrom(reference: string | null | undefined): number | null {
  const m = /^PP-XFER-(\d+)$/.exec(String(reference ?? "").trim());
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The wallet on the other side of a wallet-to-wallet row, or null.
 *
 * Both legs of an internal transfer store the SAME `from`/`to` pair — the leg is distinguished by
 * `type`, not by column order — so "the other wallet" cannot be read off one column. It is decided
 * from `type` first, because that is what the ledger scope itself uses and therefore what makes this
 * agree with which leg the customer is actually looking at.
 *
 * Returns null when the row names my wallet on both sides, which is a self-transfer and has no
 * counterparty worth printing.
 */
export function counterpartyWalletId(
  tx: CounterpartySource,
  myWalletId: number,
): number | null {
  const type = String(tx.type ?? "").trim().toLowerCase();
  const from = tx.fromWalletId ?? null;
  const to = tx.toWalletId ?? null;

  if (type === "transfer_out") return to !== null && to !== myWalletId ? to : null;
  if (type === "transfer_in") return from !== null && from !== myWalletId ? from : null;

  /*
   * No usable `type`. Fall back to "whichever side is not mine", which is right for every row that
   * genuinely has two wallets and harmless for the ones that do not.
   */
  if (from === myWalletId) return to !== null && to !== myWalletId ? to : null;
  if (to === myWalletId) return from !== null && from !== myWalletId ? from : null;
  return null;
}

/**
 * Join a first and last name into something worth printing, or null.
 *
 * Null rather than an empty string when neither part exists, so a caller can fall back to the type
 * label instead of rendering a blank title. A row titled with nothing at all is worse than one
 * titled "Transfer sent".
 */
export function fullNameOf(
  user: { firstName?: string | null; lastName?: string | null } | null | undefined,
): string | null {
  const parts = [user?.firstName, user?.lastName]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

/**
 * Resolve the counterparty for a whole page of ledger rows.
 *
 * Keyed by transaction id. Rows with no counterparty are simply absent from the map rather than
 * present with a null name, so a caller can tell "not applicable" from "looked up and found nothing"
 * — and `res.json` does not gain a field on every airtime purchase.
 */
export async function resolveCounterparties(
  rows: readonly CounterpartySource[],
  myWalletId: number,
): Promise<Map<number, Counterparty>> {
  return (await resolveCounterpartiesAndReferences(rows, myWalletId)).counterparties;
}

/**
 * Counterparties AND customer-facing references, from the same two queries.
 *
 * `resolveCounterparties` is kept as the narrow wrapper above because it is the published surface
 * several tests drive directly. This is the wider one, added rather than duplicated so the
 * `bank_transfers` page load happens once — the whole reason this module batches at all.
 */
export async function resolveCounterpartiesAndReferences(
  rows: readonly CounterpartySource[],
  myWalletId: number,
): Promise<{ counterparties: Map<number, Counterparty>; publicReferences: Map<number, string> }> {
  const out = new Map<number, Counterparty>();
  const publicRefByTx = new Map<number, string>();
  if (!rows.length) return { counterparties: out, publicReferences: publicRefByTx };

  /* ── Wallet-to-wallet: one query for every counterparty wallet on the page ── */
  const walletIdByTx = new Map<number, number>();
  for (const tx of rows) {
    const type = String(tx.type ?? "").trim().toLowerCase();
    if (!WALLET_TO_WALLET.has(type)) continue;
    const other = counterpartyWalletId(tx, myWalletId);
    if (other !== null) walletIdByTx.set(tx.id, other);
  }

  if (walletIdByTx.size) {
    const wanted = [...new Set(walletIdByTx.values())];
    const people = await db
      .select({
        walletId: wallets.id,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(wallets)
      .innerJoin(users, eq(users.id, wallets.userId))
      .where(inArray(wallets.id, wanted))
      .catch((err: any) => {
        console.warn(`[Counterparty] could not resolve transfer counterparties: ${err?.message}`);
        return [] as { walletId: number; firstName: string | null; lastName: string | null }[];
      });

    const nameByWallet = new Map<number, string | null>();
    for (const p of people) nameByWallet.set(p.walletId, fullNameOf(p));

    for (const [txId, walletId] of walletIdByTx) {
      const name = nameByWallet.get(walletId) ?? null;
      /*
       * Only recorded when a name was actually found. A wallet whose `users` row is gone — a closed
       * account — leaves the row titled by its type label, which is honest.
       */
      if (name) out.set(txId, { name, bank: "PulsePay" });
    }
  }

  /* ── External bank transfers: one query for every referenced transfer ─────── */
  const transferIdByTx = new Map<number, number>();
  for (const tx of rows) {
    const id = bankTransferIdFrom(tx.gatewayTransactionReference);
    if (id !== null) transferIdByTx.set(tx.id, id);
  }

  if (transferIdByTx.size) {
    const wanted = [...new Set(transferIdByTx.values())];
    const details = await db
      .select({
        id: bankTransfers.id,
        name: bankTransfers.recipientAccountName,
        bank: bankTransfers.recipientBankName,
        accountNumber: bankTransfers.recipientAccountNumber,
        /*
         * The customer-facing reference, fetched on the query that is ALREADY loading this row.
         *
         * `gateway_transaction_reference` is `PP-XFER-<id>` — the row's own primary key — and both
         * clients render it, with a copy button on mobile. That disclosed the platform's cumulative
         * transfer count to the sender, and the same value goes to the provider as the transfer
         * reference, which typically lands on the RECIPIENT's bank statement.
         *
         * Substituted here rather than in each client for two reasons: one place instead of two, and
         * the internal value then never leaves the API at all — so a future client cannot reintroduce
         * the leak by rendering a field it was handed.
         */
        publicReference: bankTransfers.publicReference,
      })
      .from(bankTransfers)
      .where(inArray(bankTransfers.id, wanted))
      .catch((err: any) => {
        console.warn(`[Counterparty] could not resolve bank transfers: ${err?.message}`);
        return [] as {
          id: number;
          name: string;
          bank: string;
          accountNumber: string;
          publicReference: string | null;
        }[];
      });

    const byId = new Map(details.map((d) => [d.id, d]));
    for (const [txId, transferId] of transferIdByTx) {
      const d = byId.get(transferId);
      const publicReference = String(d?.publicReference ?? "").trim() || null;
      if (publicReference) publicRefByTx.set(txId, publicReference);

      const name = String(d?.name ?? "").trim();
      if (!name) continue;
      out.set(txId, {
        name,
        bank: String(d?.bank ?? "").trim() || null,
        accountNumber: String(d?.accountNumber ?? "").trim() || null,
      });
    }
  }

  return { counterparties: out, publicReferences: publicRefByTx };
}

/**
 * Attach counterparty fields to a page of rows, for `res.json`.
 *
 * Additive only. The response stays a plain array of the same objects with up to three extra keys, so
 * a client that knows nothing about them is unaffected — which matters because the transactions list
 * is parsed against a shared contract and two clients read it.
 *
 * Never rejects. A resolution failure yields the rows exactly as they arrived, because a history
 * screen that shows narration titles is a cosmetic regression and one that shows an error is an
 * outage.
 */
export async function withCounterparties<T extends CounterpartySource>(
  rows: readonly T[],
  myWalletId: number,
): Promise<(T & {
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  displayTitle?: string;
  /** The reference to SHOW. Always present — see the note at its assignment. */
  customerReference?: string;
})[]> {
  const enriched = await resolveCounterpartiesAndReferences(rows, myWalletId).catch((err: any) => {
    console.warn(`[Counterparty] enrichment failed, serving raw rows: ${err?.message}`);
    return {
      counterparties: new Map<number, Counterparty>(),
      publicReferences: new Map<number, string>(),
    };
  });

  return rows.map((row) => {
    const c = enriched.counterparties.get(row.id);
    const publicReference = enriched.publicReferences.get(row.id);

    /*
     * ── THE CUSTOMER-FACING REFERENCE ─────────────────────────────────────────
     *
     * Three cases, in order:
     *   1. A `publicReference` exists → OVERWRITE with it. This is the PP-XFER→random substitution
     *      the docblock below describes: the field the clients already read is replaced, so no
     *      client change is needed and the internal sequential value never leaves the API.
     *   2. No public reference, but the gateway reference is one of PulsePay's OWN reconciliation
     *      keys (`XFER-REFUND-<id>` on a reversal, `REFUND-<id>`, `VAULT-AF-…`) → DROP it (null), so
     *      no client renders it as "Reference"/"Gateway Ref". The client falls back to the
     *      transaction's own wallet reference, exactly as it does for any row with no gateway
     *      reference. This is the reported "XFER-REFUND-7 still showing", fixed for web and for every
     *      historical row at once — the mobile-only render fix could not reach either.
     *   3. Otherwise leave it: a legacy PP-XFER transfer with no `publicReference` keeps its old
     *      reference rather than losing the only identifier the customer can quote to support.
     *
     * Sending both a public and an internal value would leave the internal one in the payload for a
     * client to render, which is the leak this prevents.
     */
    let referenceOverride: { gatewayTransactionReference?: string | null } = {};
    if (publicReference) referenceOverride = { gatewayTransactionReference: publicReference };
    else if (isInternalReference(row.gatewayTransactionReference))
      referenceOverride = { gatewayTransactionReference: null };
    const hasReferenceOverride = "gatewayTransactionReference" in referenceOverride;

    /*
     * The note, cleaned. Strips operations wording like "(admin-approved)" — reported on a reversal
     * receipt, and now inaccurate anyway since auto-reversals have no admin. Applied on read, so
     * existing rows are fixed too; the source-side note change only covered new refunds. A note that
     * carries no internal token is returned unchanged and not overwritten.
     */
    const cleanNote = sanitizeCustomerNote(row.note);
    const noteOverride =
      row.note && cleanNote !== row.note ? { note: cleanNote } : {};

    /*
     * ── A TITLE A HUMAN WANTS TO READ ─────────────────────────────────────────
     *
     * Cable and electricity rows were noted with machine text: `DStv DStv Padi`, or
     * `DSTV (dstv-padi-n4-400) for IUC: 2488624255` — the brand twice, the provider's own slug,
     * and a bare fourteen-digit run. See bills/productTitle.ts.
     *
     * Added as a NEW field rather than overwriting `note`, for two reasons. `note` is the audit
     * text — the thing that says what was actually recorded against the money — and a support
     * agent reading this same row through a different surface needs it intact. And the cleaner is
     * lossy by design (it deletes the identifier clause), so writing it over `note` would destroy
     * information the reference/identifier fields do not carry.
     *
     * Emitted only when it DIFFERS from the cleaned note, so the payload does not grow by a
     * duplicate string on the overwhelming majority of rows (transfers, which have nothing to
     * clean). A client reads `displayTitle ?? note`; both old and new clients behave correctly.
     *
     * Read-time, so every row already in the ledger is fixed without a migration.
     */
    const displayTitle = sanitizeProductTitle(cleanNote);
    const titleOverride = displayTitle && displayTitle !== cleanNote ? { displayTitle } : {};

    /*
     * ── ONE REFERENCE A CUSTOMER CAN ACTUALLY QUOTE ───────────────────────────
     *
     * Emitted on EVERY row, which is why the "nothing to change" fast path above is gone.
     *
     * The three cases immediately above decide what the *gateway* reference is allowed to be,
     * and case 2 deliberately drops an internal key to null so that the clients fall back to
     * `wallet_transaction_reference`. That fallback is correct but it is a UUID, and a UUID is
     * not a reference a person can use: nobody reads out thirty-six hex characters to a support
     * agent, and nobody matches one against their own records by eye. A vault deposit showed
     * `Reference  f5a58724-351a-4d6a-…`.
     *
     * So the server now answers the question "what reference do I show?" once, here, instead of
     * leaving each client to reimplement a fallback chain over three columns — which is how the
     * two clients would come to disagree, and how the receipt and the detail screen would drift
     * apart. `gatewayTransactionReference` has already been filtered for internal keys at this
     * point, so a real provider reference still wins and only rows with none get the derived
     * `TXN-YYYYMMDD-NNNN` form.
     *
     * ADDITIVE, on the `displayTitle` precedent a few lines up: nothing is overwritten and the
     * wallet UUID is still on the row, so an older client keeps working unchanged and the
     * guaranteed-unique identifier is never lost. The clients render it as "Transaction ID".
     */
    const referenceForDisplay = hasReferenceOverride
      ? referenceOverride.gatewayTransactionReference
      : row.gatewayTransactionReference;
    const customerReferenceOverride = {
      customerReference: customerReference({
        reference: referenceForDisplay,
        transactionId: row.id,
        at: referenceDate(row.createdAt),
      }),
    };

    return {
      ...row,
      ...referenceOverride,
      ...customerReferenceOverride,
      ...noteOverride,
      ...titleOverride,
      ...(c
        ? {
            counterpartyName: c.name,
            ...(c.bank !== undefined ? { counterpartyBank: c.bank } : {}),
            ...(c.accountNumber !== undefined
              ? { counterpartyAccountNumber: c.accountNumber }
              : {}),
          }
        : {}),
    };
  });
}
