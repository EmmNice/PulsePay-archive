import { toKobo } from "../money";

/**
 * The most PulsePay may credit for a successful card collection: never more than Flutterwave
 * settles to us.
 *
 * With "customer pays the fee" set on the Flutterwave account, the card is charged amount + fee
 * and the full amount is settled, so the full amount is credited. If the merchant bore the fee
 * instead (the setting was switched off), the settled figure is less than the amount, and that
 * settled figure is what is credited, so a top-up can never cost PulsePay its processing fee.
 */
export function creditableCardAmount(s: {
  amount: string | number;
  chargedAmount?: string | number;
  appFee?: string | number;
  amountSettled?: string | number;
}): { credit: number; merchantBoreFee: boolean; fee: number } {
  const kobo = (v: string | number | undefined) => (v === undefined || v === "" ? null : toKobo(v));
  const amount = kobo(s.amount) ?? 0;
  const charged = kobo(s.chargedAmount) ?? amount;
  const fee = Math.max(0, kobo(s.appFee) ?? 0);
  const settled = kobo(s.amountSettled);
  const customerPaidFee = fee === 0 || charged >= amount + fee;
  let credit = amount;
  if (!customerPaidFee) credit = Math.min(amount, settled ?? amount - fee);
  if (settled !== null && settled > 0) credit = Math.min(credit, settled);
  credit = Math.max(0, credit);
  return { credit: credit / 100, merchantBoreFee: credit < amount, fee: fee / 100 };
}
