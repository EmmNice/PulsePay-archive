/**
 * Bills provider dispatcher — single switch point between Monnify and 9PSB
 * VAS for bill payments (airtime, data, electricity, cable).
 *
 * DEFAULT: "monnify" — matches current production behavior exactly. Nothing
 * changes for live traffic until BILL_PROVIDER=9psb is explicitly set on
 * Railway, AND 9PSB VAS credentials + biller product map are populated.
 *
 * routes.ts imports this module (not monnify-bills.ts / psb-bills.ts
 * directly) so the whole app switches providers from one env var, with no
 * per-call-site changes needed.
 */
import * as monnify from "./monnify-bills";
import * as psb from "./psb-bills";

const ACTIVE = (process.env.BILL_PROVIDER || "monnify").trim().toLowerCase();

const provider = ACTIVE === "9psb" ? psb : monnify;

if (ACTIVE === "9psb") {
  console.log("[Bills] Active bill payment provider: 9PSB VAS");
} else {
  console.log("[Bills] Active bill payment provider: Monnify (default)");
}

export const deliverBill = provider.deliverBill;
export const getBillerCategories = monnify.getBillerCategories; // admin catalog browsing stays on Monnify's shape for now
export const listBillers = monnify.listBillers;
export const getBillerProducts = monnify.getBillerProducts;
export const setProductMap = monnify.setProductMap;
export const getProductMap = monnify.getProductMap;
export const reconcilePendingBills = async () => {
  await monnify.reconcilePendingBills();
  if (ACTIVE === "9psb") await psb.reconcilePendingBills();
};
export const activeBillProvider = ACTIVE === "9psb" ? "9psb" : "monnify";
