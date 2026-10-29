import type { ComponentType } from "react";

import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  CreditCard,
  Gift,
  Globe,
  Landmark,
  Percent,
  ShoppingBag,
  SlidersHorizontal,
  PiggyBank,
  Receipt,
  RefreshCw,
  Repeat,
  ShieldCheck,
  Smartphone,
  Tv,
  Undo2,
  Wifi,
  Zap,
} from "lucide-react";

import {
  CARD_TX_TYPES,
  classifyTransaction as classifyShared,
  transactionTypeKey,
  type ClassifiableTransaction,
  type TxClassification,
} from "@workspace/money-rules";

/*
 * What a transaction IS — label, category, direction, and whether it is a move between the customer's
 * own balances — is decided once, in @workspace/money-rules, and shared with mobile. This file adds only
 * web's icons.
 */
export {
  CARD_TX_TYPES,
  FILTERABLE_CATEGORIES,
  categoryLabel,
  historyTotals,
  isSettled,
  txDirection,
  type TxCategory,
  type TxDirection,
} from "@workspace/money-rules";

export type TxMeta = TxClassification & { icon: ComponentType<{ className?: string }> };

export type RawTransaction = ClassifiableTransaction & {
  createdAt?: string | Date | null;
  note?: string | null;
};

const TYPE_ICONS: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  transfer_out: ArrowUpRight,
  bank_transfer: Landmark,
  transfer_in: ArrowDownLeft,
  credit: Banknote,
  funding: Banknote,
  topup: Banknote,
  airtime: Smartphone,
  data: Wifi,
  electricity: Zap,
  cable: Tv,
  bill_refund: Undo2,
  card_funding: CreditCard,
  card_withdrawal: CreditCard,
  card_maintenance_fee: Receipt,
  vault_deposit: PiggyBank,
  vault_withdrawal: PiggyBank,
  vault_maturity: PiggyBank,
  vault_break_penalty: Receipt,
  subscription: Repeat,
  kyc_lookup_fee: ShieldCheck,
  p2p_transfer_fee: Receipt,
  fee: Receipt,
  reversal: RefreshCw,
  chargeback: Undo2,
  voucher_refund: Undo2,
  card_issuance_refund: Undo2,
  cashback: Gift,
  cashback_redemption: Gift,
  cashback_restore: Gift,
  referral_reward: Gift,
  referral_bonus: Gift,
  voucher_purchase: Gift,
  gift_card: Gift,
  card_spend: ShoppingBag,
  card_issuance_fee: CreditCard,
  card_creation_fee: CreditCard,
  card_failed_txn_fee: CreditCard,
  card_decline_fee: CreditCard,
  card_fee_recovery: CreditCard,
  broadband: Globe,
  interest: Percent,
  vault_interest: Percent,
  stamp_duty: Receipt,
  inbound_fee: Receipt,
  admin_credit: Banknote,
  test_certification_funding: Banknote,
  balance_adjustment: SlidersHorizontal,
  debit: ArrowUpRight,
};

export function classifyTransaction(tx: RawTransaction, myWalletId?: number | null): TxMeta {
  const meta = classifyShared(tx, myWalletId);
  // A bank-rail row the server proved was PulsePay-to-PulsePay is drawn as the transfer it is.
  const peer = tx.counterpartyIsPulsePay === true && meta.category === "transfer";
  const icon = peer
    ? (meta.direction === "in" ? ArrowDownLeft : ArrowUpRight)
    : TYPE_ICONS[transactionTypeKey(tx)] ?? (meta.direction === "in" ? ArrowDownLeft : ArrowUpRight);
  return { ...meta, icon };
}
