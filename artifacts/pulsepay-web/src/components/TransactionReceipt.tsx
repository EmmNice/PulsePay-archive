import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { displayReferenceFromUuid } from "@/lib/displayReference";
import { Button } from "@/components/ui/button";
import { format } from "date-fns";
import {
  ArrowDownLeft, ArrowUpRight, CheckCircle2, Clock, Copy,
  Share2, Receipt, Banknote, CreditCard, Wifi, Tv, Zap, RefreshCw,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";

import { copyText } from "@/lib/clipboard";
import { PulsePayMark } from "@/components/brand/PulsePayMark";

interface TxReceiptProps {
  tx: any | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const TX_TYPE_LABELS: Record<string, string> = {
  credit:           "System Adjustment",
  debit:            "Balance Adjustment",
  topup:            "Wallet Funding",
  funding:          "Bank Transfer In",
  transfer_out:     "Transfer Sent",
  transfer_in:      "Transfer Received",
  transfer:         "Transfer",
  airtime:          "Airtime Purchase",
  data:             "Data Bundle",
  cable:            "Cable TV Subscription",
  electricity:      "Electricity Payment",
  subscription:     "Subscription Payment",
  card_funding:     "Card Funding",
  card_withdrawal:  "Card Withdrawal",
  vault_deposit:    "Vault Deposit",
  vault_withdrawal: "Vault Withdrawal",
  reversal:         "Reversal Settlement",
};

function getTxIcon(type: string) {
  if (["topup", "credit", "funding", "transfer_in", "vault_withdrawal", "card_withdrawal"].includes(type)) return ArrowDownLeft;
  if (["transfer", "transfer_out", "debit"].includes(type)) return ArrowUpRight;
  if (type === "airtime" || type === "data") return Wifi;
  if (type === "cable") return Tv;
  if (type === "electricity") return Zap;
  if (type === "card" || type === "card_funding") return CreditCard;
  if (type === "vault" || type === "vault_deposit") return Banknote;
  if (type === "reversal") return RefreshCw;
  return Receipt;
}

function getTxLabel(note: string | null, type: string): string {
  if (note) {
    const n = note.toLowerCase();
    if (n.startsWith("admin credit:")) return note.replace(/^admin credit:\s*/i, "").trim();
    if (n.startsWith("admin debit:"))  return note.replace(/^admin debit:\s*/i, "").trim();
    if (n.includes("vault matured"))   return note.replace(/admin credit:\s*/i, "").trim();
    return note;
  }
  return TX_TYPE_LABELS[type] ?? type.replace(/_/g, " ");
}

function getTxTypeLabel(type: string): string {
  return TX_TYPE_LABELS[type] ?? type.replace(/_/g, " ");
}

export function TransactionReceipt({ tx, open, onOpenChange }: TxReceiptProps) {
  const { toast } = useToast();
  if (!tx) return null;

  const isCredit = ["topup", "credit", "funding", "transfer_in", "vault_withdrawal", "card_withdrawal"].includes(tx.type);
  const Icon = getTxIcon(tx.type);
  const label = getTxLabel(tx.note, tx.type);
  // Never the sequential row id: a guessable reference is a forgery aid. See lib/displayReference.ts.
  const ref = tx.referenceId || tx.reference || displayReferenceFromUuid(tx.walletTransactionReference) || "—";
  const dateObj = new Date(tx.createdAt);

  const copy = (text: string, what: string) => {
    copyText(text)
      .then(() => {
        toast({ title: `${what} copied`, description: text });
      })
      .catch(() => {
        toast({ title: `Could not copy ${what}`, description: text, variant: "destructive" });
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
      <SheetContent
        side="bottom"
        className="relative overflow-hidden rounded-t-3xl pb-10 px-5 [&>button]:hidden"
      >
        <SheetTitle className="sr-only">Transaction Receipt</SheetTitle>

        {}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 grid place-items-center opacity-[0.10] text-foreground"
        >
          <PulsePayMark size={190} variant="mono" className="-rotate-[24deg]" />
        </div>

        <div className="relative z-10 mx-auto w-10 h-1.5 bg-muted rounded-full mb-5 mt-1" />

        <div className="relative z-10 flex flex-col items-center mb-6 text-center select-none">
          <div className={`w-16 h-16 rounded-2xl flex items-center justify-center mb-3 shadow-sm ${
            isCredit ? "bg-money-in-surface" : "bg-muted"
          }`}>
            <Icon className={`w-8 h-8 ${isCredit ? "text-money-in" : "text-muted-foreground"}`} />
          </div>
          {}
          <p className={`text-3xl font-bold font-mono ${isCredit ? "text-money-in" : "text-foreground"}`}>
            <span className="tracking-normal mr-1">{isCredit ? "+" : "−"}</span>
            ₦{Number(tx.amount).toLocaleString("en-NG")}
          </p>
          <p className="text-sm text-muted-foreground mt-1 font-medium">{label}</p>
          <span className={`mt-2 inline-flex items-center gap-1 text-xs font-semibold px-3 py-1 rounded-full ${
            tx.status === "completed"
              ? "bg-success-surface text-success"
              : "bg-pending-surface text-pending"
          }`}>
            {tx.status === "completed"
              ? <CheckCircle2 className="w-3 h-3" />
              : <Clock className="w-3 h-3" />}
            {tx.status === "completed" ? "Successful" : tx.status}
          </span>
        </div>

        <div className="relative z-10 bg-muted/40 rounded-2xl divide-y divide-border/50 mb-5 overflow-hidden select-none">
          <Row label="Date">
            {format(dateObj, "EEE, MMM d, yyyy")}
          </Row>
          <Row label="Time">
            {format(dateObj, "h:mm:ss a")}
          </Row>
          <Row label="Transaction Type">
            {getTxTypeLabel(tx.type)}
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

        <div className="relative z-10 flex gap-3">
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
