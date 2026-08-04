/**
 * Bank transfer provider dispatcher — single switch point between Monnify and
 * 9PSB WAAS for outbound bank transfers.
 *
 * DEFAULT: "monnify" — matches current production behavior exactly. Nothing
 * changes for live traffic until TRANSFER_PROVIDER=9psb is explicitly set on
 * Railway AND real users have 9PSB wallets provisioned (open_wallet's
 * accountNumber is confirmed NIBSS/NIP-routable as of 2026-08-04 — see
 * psb-transfers.ts). Note: 9PSB sandbox can only simulate 9PSB-to-9PSB
 * transfers; other-bank transfers require production credentials.
 *
 * routes.ts imports this module (not monnify.ts / psb-transfers.ts directly)
 * so the whole app switches providers from one env var, with no per-call-site
 * changes needed.
 */
import * as monnify from "./monnify";
import * as psb from "./psb-transfers";

const ACTIVE = (process.env.TRANSFER_PROVIDER || "monnify").trim().toLowerCase();

const provider = ACTIVE === "9psb" ? psb : monnify;

if (ACTIVE === "9psb") {
  console.log("[Transfers] Active bank transfer provider: 9PSB WAAS");
} else {
  console.log("[Transfers] Active bank transfer provider: Monnify (default)");
}

export const getBanks = provider.getBanks;
export const verifyBankAccount = provider.verifyBankAccount;
export const sendMoney = provider.sendMoney;
export const getDisbursementStatus = provider.getDisbursementStatus;
export const queryTransaction = provider.queryTransaction;
export const activeTransferProvider = ACTIVE === "9psb" ? "9psb" : "monnify";
export const transferProviderEnabled = provider.transferProviderEnabled;
