import { UtilityFeeSettings } from "./UtilityFeeSettings";
import { DiscountSettings } from "./BrandsPanel";

export function BillerPricingPanel() {
  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-semibold">Biller pricing</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Cashback on airtime and data, and the fees on cable and electricity. The server applies
          these at checkout; the apps only display them.
        </p>
      </div>

      <DiscountSettings />
      <UtilityFeeSettings />
    </div>
  );
}

