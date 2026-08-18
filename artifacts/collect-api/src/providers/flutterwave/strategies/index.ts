/**
 * Strategy selection.
 *
 * The single place the merchant-structure decision is read. Everything downstream —
 * the adapter, the payment engine, the ledger — depends on the interface, so
 * answering `FLW-MERCHANT-STRUCTURE` means changing one environment variable and
 * nothing else.
 */
import type { MerchantStructure } from "../../../config/flutterwave.js";
import { collectionSubaccountSplitStrategy } from "./collectionSubaccountSplit.js";
import { payoutSubaccountWalletStrategy } from "./payoutSubaccountWallet.js";
import { platformOfRecordStrategy } from "./platformOfRecord.js";
import type { MerchantStructureStrategy } from "./types.js";

const STRATEGIES: Readonly<Record<MerchantStructure, MerchantStructureStrategy>> = {
  collection_subaccount_split: collectionSubaccountSplitStrategy,
  payout_subaccount_wallet: payoutSubaccountWalletStrategy,
  platform_of_record: platformOfRecordStrategy,
};

export function strategyFor(structure: MerchantStructure): MerchantStructureStrategy {
  const strategy = STRATEGIES[structure];
  if (!strategy) {
    throw new Error(
      `No merchant-structure strategy for "${structure}". ` +
        `Known structures: ${Object.keys(STRATEGIES).join(", ")}.`,
    );
  }
  return strategy;
}

/** All strategies, for the test that asserts each candidate stays representable. */
export function allStrategies(): readonly MerchantStructureStrategy[] {
  return Object.values(STRATEGIES);
}

export type { MerchantStructureStrategy } from "./types.js";
export { collectionSubaccountSplitStrategy, payoutSubaccountWalletStrategy, platformOfRecordStrategy };
