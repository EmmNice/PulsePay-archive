interface InsufficientFundsAlertProps {
  amountNeeded: number;
  balance: number;
}

/**
 * Shared insufficient funds warning banner used across bill payment pages.
 * Eliminates the duplicated red alert UI in Airtime, DataTopup, Electricity, CableTV.
 */
export function InsufficientFundsAlert({ amountNeeded, balance }: InsufficientFundsAlertProps) {
  return (
    <div className="px-4 py-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl text-sm text-red-700 dark:text-red-400 font-medium">
      Insufficient balance. You need ₦{amountNeeded.toLocaleString()} but have ₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}.
    </div>
  );
}
