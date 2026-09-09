/**
 * Bank transfer provider — 9PSB WAAS.
 *
 * This module used to be a Monnify/9PSB dispatcher. Monnify was removed
 * entirely on 2026-08-12, so 9PSB is now the sole outbound-transfer provider
 * and this file is a thin, stable re-export seam.
 *
 * Why keep the seam? routes.ts imports `transfers` rather than psb-transfers
 * directly, so if a second disbursement provider is ever authorized it can be
 * introduced here without touching any call site.
 *
 * IMPORTANT — Flutterwave is NOT a fallback for transfers. Its authorized scope
 * is card/ATM wallet funding and bill payments only. Outbound bank transfers
 * must never be routed to it.
 *
 * Production prerequisites (unchanged):
 *   • 9PSB requires IP whitelisting of the deployment's egress address.
 *   • The sender must have a provisioned 9PSB wallet — psb-transfers.sendMoney
 *     throws when `sourceAccountNumber` is absent rather than guessing.
 */
import * as psb from "./psb-transfers";

console.log("[Transfers] Active bank transfer provider: 9PSB WAAS");

export const getBanks = psb.getBanks;
export const verifyBankAccount = psb.verifyBankAccount;
export const sendMoney = psb.sendMoney;
export const getDisbursementStatus = psb.getDisbursementStatus;
export const queryTransaction = psb.queryTransaction;
export const activeTransferProvider = "9psb" as const;
export const transferProviderEnabled = psb.transferProviderEnabled;
/**
 * "Is it provable that no money left?" — the question that decides whether a
 * debited customer can be refunded now or must wait for reconciliation.
 */
export const isRefusedBeforeDispatch = psb.isRefusedBeforeDispatch;
