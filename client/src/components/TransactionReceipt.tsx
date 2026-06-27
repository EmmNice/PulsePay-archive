import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { format } from "date-fns";
import {
  ArrowDownLeft, ArrowUpRight, CheckCircle2, Clock, Copy,
  Share2, Receipt, Banknote, CreditCard, Wifi, Tv, Zap, RefreshCw,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";

interface TxReceiptProps {
  tx: any | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function getTxIcon(type: string) {
  if (type === "topup" || type === "credit") return ArrowDownLeft;
  if (type === "transfer" || type === "debit") return ArrowUpRight;
  if (type === "airtime") return Wifi;
  if (type === "data") return Wifi;
  if (type === "cable") return Tv;
  if (type === "electricity") return Zap;
  if (type === "card") return CreditCard;
  if (type === "vault") return Banknote;
  if (type === "reversal") return RefreshCw;
  return Receipt;
}

function getTxLabel(note: string | null, type: string): string {
  if (note) return note;
  const map: Record<string, string> = {
    topup: "Wallet Funded",
    credit: "Credit Received",
    transfer: "Transfer Sent",
    debit: "Debit",
    airtime: "Airtime Purchase",
    data: "Data Purchase",
    cable: "Cable TV Payment",
    electricity: "Electricity Payment",
    card: "Card Transaction",
    vault: "Vault Savings",
    reversal: "Transaction Reversal",
  };
  return map[type] ?? type;
}

export function TransactionReceipt({ tx, open, onOpenChange }: TxReceiptProps) {
  const { toast } = useToast();
  if (!tx) return null;

  const isCredit = tx.type === "topup" || tx.type === "credit";
  const Icon = getTxIcon(tx.type);
  const label = getTxLabel(tx.note, tx.type);
  const ref = tx.referenceId || tx.reference || `TXN-${tx.id}`;
  const dateObj = new Date(tx.createdAt);

  const copy = (text: string, what: string) => {
    navigator.clipboard.writeText(text).then(() => {
      toast({ title: `${what} copied`, description: text });
    });
  };

  const shareReceipt = () => {
    const text =
      `PulsePay Transaction Receipt\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `${label}\n` +
      `Amount: ${isCredit ? "+" : "-"}₦${Number(tx.amount).toLocaleString("en-NG")}\n` +
      `Date: ${format(dateObj, "EEEE, MMMM d, yyyy 'at' h:mm a")}\n` +
      `Reference: ${ref}\n` +
      `Status: ${tx.status}\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `Sent from PulsePay`;
    if (navigator.share) {
      navigator.share({ title: "PulsePay Receipt", text }).catch(() => copy(text, "Receipt"));
    } else {
      copy(text, "Receipt");
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="rounded-t-3xl pb-10 px-5 [&>button]:hidden">
        <SheetTitle className="sr-only">Transaction Receipt</SheetTitle>

        <div className="mx-auto w-10 h-1.5 bg-muted rounded-full mb-5 mt-1" />

        <div className="flex flex-col items-center mb-6 text-center">
          <div className={`w-16 h-16 rounded-2xl flex items-center justify-center mb-3 shadow-sm ${
            isCredit ? "bg-green-100 dark:bg-green-900/30" : "bg-slate-100 dark:bg-slate-800/60"
          }`}>
            <Icon className={`w-8 h-8 ${isCredit ? "text-green-600 dark:text-green-400" : "text-slate-500 dark:text-slate-400"}`} />
          </div>
          <p className={`text-3xl font-bold font-mono tracking-tight ${isCredit ? "text-green-600 dark:text-green-400" : "text-foreground"}`}>
            {isCredit ? "+" : "−"}₦{Number(tx.amount).toLocaleString("en-NG")}
          </p>
          <p className="text-sm text-muted-foreground mt-1 font-medium">{label}</p>
          <span className={`mt-2 inline-flex items-center gap-1 text-xs font-semibold px-3 py-1 rounded-full ${
            tx.status === "completed"
              ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400"
              : "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-400"
          }`}>
            {tx.status === "completed"
              ? <CheckCircle2 className="w-3 h-3" />
              : <Clock className="w-3 h-3" />}
            {tx.status === "completed" ? "Successful" : tx.status}
          </span>
        </div>

        <div className="bg-muted/40 rounded-2xl divide-y divide-border/50 mb-5 overflow-hidden">
          <Row label="Date">
            {format(dateObj, "EEE, MMM d, yyyy")}
          </Row>
          <Row label="Time">
            {format(dateObj, "h:mm:ss a")}
          </Row>
          <Row label="Type">
            <span className="capitalize">{tx.type}</span>
          </Row>
          {tx.description && (
            <Row label="Description">{tx.description}</Row>
          )}
          <Row label="Reference">
            <span className="font-mono text-xs">{ref}</span>
            <button
              onClick={() => copy(ref, "Reference")}
              className="ml-2 p-1 rounded-lg hover:bg-muted transition-colors"
              data-testid="copy-reference"
            >
              <Copy className="w-3.5 h-3.5 text-muted-foreground" />
            </button>
          </Row>
        </div>

        <div className="flex gap-3">
          <Button
            variant="outline"
            className="flex-1 gap-2 rounded-xl h-11"
            onClick={shareReceipt}
            data-testid="share-receipt"
          >
            <Share2 className="w-4 h-4" />
            Share Receipt
          </Button>
          <Button
            variant="outline"
            className="flex-1 gap-2 rounded-xl h-11"
            onClick={() => copy(`${label} | ${isCredit ? "+" : "-"}₦${Number(tx.amount).toLocaleString("en-NG")} | ${format(dateObj, "MMM d, yyyy h:mm a")} | Ref: ${ref}`, "Transaction")}
            data-testid="copy-receipt"
          >
            <Copy className="w-4 h-4" />
            Copy Details
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-4 py-3 text-sm">
      <span className="text-muted-foreground font-medium">{label}</span>
      <span className="font-semibold text-foreground flex items-center">{children}</span>
    </div>
  );
}
