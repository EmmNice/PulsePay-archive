import * as psb from "./psb-transfers";

console.log("[Transfers] Active bank transfer provider: 9PSB WAAS");

export const getBanks = psb.getBanks;
export const verifyBankAccount = psb.verifyBankAccount;
export const sendMoney = psb.sendMoney;
export const getDisbursementStatus = psb.getDisbursementStatus;
export const queryTransaction = psb.queryTransaction;
export const activeTransferProvider = "9psb" as const;
export const transferProviderEnabled = psb.transferProviderEnabled;
export const isRefusedBeforeDispatch = psb.isRefusedBeforeDispatch;
