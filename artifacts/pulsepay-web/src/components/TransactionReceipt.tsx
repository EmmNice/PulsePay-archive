import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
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

// Human-readable transaction type labels (bank-grade wording)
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

// Strips legacy "admin credit:" / "admin debit:" internal prefixes from notes
// so only the human-readable narrative is shown to customers.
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
  const ref = tx.referenceId || tx.reference || `TXN-${tx.id}`;
  const dateObj = new Date(tx.createdAt);

  const copy = (text: string, what: string) => {
    copyText(text)
      .then(() => {
        toast({ title: `${what} copied`, description: text });
      })
      // No .catch() here meant a rejected copy became an unhandled rejection, and the
      // customer got no feedback at all. The value goes in the description either way, so
      // it can be selected by hand when the clipboard is unavailable.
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

        {/*
          ── THE WATERMARK ───────────────────────────────────────────────────────────
          
          Requested on all transaction receipts. This sheet is the web equivalent of the mobile
          transaction-detail receipt, and it is the surface a customer screenshots when support asks
          them to prove a payment — so it needs the mark for the same reason the exported PDF does.
          
          `overflow-hidden` on the sheet above is what keeps a rotated 190px mark inside the rounded
          top corners instead of bleeding over them.
          
          Every sibling below carries `relative z-10`: an absolutely positioned element paints above
          its static siblings whatever the source order, so without it the mark would tint the amount
          rather than sit behind it.
        */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 grid place-items-center opacity-[0.05] text-foreground"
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
          {/*
            The sign is its own element with its own tracking, for the reason `ReceiptCard.tsx` on
            mobile documents at length: a minus set immediately before ₦ welds onto the naira sign's
            crossbars and the amount renders looking STRUCK THROUGH. It was reported three times
            there before the cause was found, and the same defect was live on the printable web
            receipt until the document was rendered and looked at.

            Monospace makes it less likely here — each glyph gets its own cell — but `tracking-tight`
            is pulling in the wrong direction and "less likely" is not a property worth relying on
            for an amount on a receipt. `tracking-normal` plus a small explicit gap costs nothing.
          */}
          <p className={`text-3xl font-bold font-mono tracking-tight ${isCredit ? "text-money-in" : "text-foreground"}`}>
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
