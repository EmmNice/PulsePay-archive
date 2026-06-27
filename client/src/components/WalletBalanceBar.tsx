import { Wallet } from "lucide-react";

interface WalletBalanceBarProps {
  balance: number;
}

/**
 * Shared wallet balance display bar used across bill payment pages.
 * Eliminates the duplicated balance UI in Airtime, DataTopup, Electricity, CableTV.
 */
export function WalletBalanceBar({ balance }: WalletBalanceBarProps) {
  return (
    <div className="flex items-center justify-between px-4 py-3 bg-muted/50 border border-border/50 rounded-xl">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Wallet className="w-4 h-4" />
        <span>Wallet Balance</span>
      </div>
      <span className="font-bold text-sm">
        ₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}
      </span>
    </div>
  );
}
