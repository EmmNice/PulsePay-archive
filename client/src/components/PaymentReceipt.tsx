import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { Share2, Download, CheckCircle2, X, ChevronRight, Flag } from "lucide-react";

export interface ReceiptData {
  reference: string;
  type: string;
  amount: number;
  fee?: number;
  status?: "SUCCESSFUL" | "FAILED" | "PENDING";
  timestamp: string;
  senderName?: string;
  senderAccount?: string;
  senderBank?: string;
  recipientName?: string;
  recipientAccount?: string;
  recipientBank?: string;
  recipient?: string;
  destination?: string;
  narration?: string;
}

interface Props {
  receipt: ReceiptData;
  onDone: () => void;
  onDispute?: () => void;
}

function mask(acct?: string) {
  if (!acct || acct.length < 6) return acct ?? "—";
  return acct.slice(0, 3) + "****" + acct.slice(-3);
}

function typeLabel(type: string) {
  const map: Record<string, string> = {
    internal: "PulsePay Transfer",
    external: "Bank Transfer",
    airtime: "Airtime Top-up",
    data: "Data Purchase",
    electricity: "Electricity Bill",
    cable: "Cable TV",
    vault: "Vault Savings",
    "card-fund": "Card Funding",
    "card-withdraw": "Card Withdrawal",
  };
  return map[type] ?? type;
}

export function PaymentReceipt({ receipt, onDone, onDispute }: Props) {
  const { toast } = useToast();
  const isSuccess = !receipt.status || receipt.status === "SUCCESSFUL";
  const total = receipt.amount + (receipt.fee ?? 0);

  const lines = [
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    "        PulsePay Receipt",
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    `Type:        ${typeLabel(receipt.type)}`,
    `Amount:      ₦${receipt.amount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`,
    receipt.fee ? `Fee:         ₦${receipt.fee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}` : null,
    `Status:      ${receipt.status ?? "SUCCESSFUL"}`,
    `Date:        ${format(new Date(receipt.timestamp), "dd MMM yyyy, h:mm a")}`,
    `Reference:   ${receipt.reference}`,
    receipt.recipientName ? `Recipient:   ${receipt.recipientName}` : null,
    receipt.recipientAccount ? `Account:     ${mask(receipt.recipientAccount)}` : null,
    receipt.recipientBank ? `Bank:        ${receipt.recipientBank}` : null,
    receipt.senderName ? `Sender:      ${receipt.senderName}` : null,
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    "PulsePay · Licensed Payment Service",
  ].filter(Boolean).join("\n");

  const handleShare = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: "PulsePay Receipt", text: lines }); return; } catch {}
    }
    await navigator.clipboard.writeText(lines);
    toast({ title: "Receipt copied to clipboard" });
  };

  const handleDownload = () => {
    const blob = new Blob([lines], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `PulsePay-${receipt.reference}.txt`;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a); URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background overflow-y-auto">
      {/* ── Header ── */}
      <div className="flex items-center justify-between px-4 pt-5 pb-3">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Transaction Receipt</p>
        <button onClick={onDone}
          className="w-8 h-8 rounded-full flex items-center justify-center hover:bg-muted transition-colors">
          <X className="w-4 h-4 text-muted-foreground" />
        </button>
      </div>

      <div className="flex-1 px-4 pb-8 max-w-sm mx-auto w-full">

        {/* ── Status hero ── */}
        <div className="flex flex-col items-center py-8 gap-3">
          <div className={`w-16 h-16 rounded-full flex items-center justify-center ${
            isSuccess ? "bg-emerald-500/10" : "bg-destructive/10"
          }`}>
            <CheckCircle2 className={`w-8 h-8 ${isSuccess ? "text-emerald-500" : "text-destructive"}`} />
          </div>
          <div className="text-center">
            <p className="text-3xl font-black text-foreground tracking-tight">
              ₦{receipt.amount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
            </p>
            <p className={`text-sm font-semibold mt-1 ${isSuccess ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
              {receipt.status ?? "Successful"}
            </p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {format(new Date(receipt.timestamp), "MMM dd, yyyy · h:mm a")}
            </p>
          </div>
        </div>

        {/* ── Receipt card ── */}
        <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">

          {/* Transaction type pill */}
          <div className="px-5 py-3 border-b border-border/40 flex items-center justify-between">
            <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
              {typeLabel(receipt.type)}
            </span>
            <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${
              isSuccess
                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive"
            }`}>{receipt.status ?? "Successful"}</span>
          </div>

          <div className="divide-y divide-border/40">

            {/* Recipient */}
            {(receipt.recipientName || receipt.recipient) && (
              <div className="px-5 py-3.5">
                <p className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider mb-2">Recipient</p>
                <p className="text-sm font-bold text-foreground">{receipt.recipientName ?? receipt.recipient}</p>
                {receipt.recipientAccount && (
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {receipt.recipientBank ?? "—"} · {mask(receipt.recipientAccount)}
                  </p>
                )}
                {!receipt.recipientAccount && receipt.destination && (
                  <p className="text-xs text-muted-foreground mt-0.5">{receipt.destination}</p>
                )}
              </div>
            )}

            {/* Sender */}
            {receipt.senderName && (
              <div className="px-5 py-3.5">
                <p className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider mb-2">Sender</p>
                <p className="text-sm font-bold text-foreground">{receipt.senderName}</p>
                {receipt.senderBank && (
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {receipt.senderBank}{receipt.senderAccount ? ` · ${mask(receipt.senderAccount)}` : ""}
                  </p>
                )}
              </div>
            )}

            {/* Amount breakdown */}
            <div className="px-5 py-3.5 space-y-2">
              <p className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider mb-2">Amount Details</p>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Amount</span>
                <span className="font-semibold text-foreground">
                  ₦{receipt.amount.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </span>
              </div>
              {(receipt.fee ?? 0) > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Transaction Fee</span>
                  <span className="font-semibold text-foreground">
                    ₦{(receipt.fee ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                  </span>
                </div>
              )}
              <div className="border-t border-border/50 pt-2 flex justify-between">
                <span className="font-bold text-sm text-foreground">Total Debited</span>
                <span className="font-black text-sm text-foreground">
                  ₦{total.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </span>
              </div>
            </div>

            {/* Reference */}
            <div className="px-5 py-3.5 space-y-2.5">
              <p className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider mb-2">Transaction Details</p>
              <div className="flex justify-between items-start gap-4">
                <span className="text-xs text-muted-foreground shrink-0">Reference</span>
                <span className="text-xs font-mono font-semibold text-foreground text-right break-all">{receipt.reference}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-xs text-muted-foreground">Date & Time</span>
                <span className="text-xs font-semibold text-foreground">
                  {format(new Date(receipt.timestamp), "dd MMM yyyy, h:mm a")}
                </span>
              </div>
              {receipt.narration && (
                <div className="flex justify-between items-start gap-4">
                  <span className="text-xs text-muted-foreground shrink-0">Narration</span>
                  <span className="text-xs font-semibold text-foreground text-right">{receipt.narration}</span>
                </div>
              )}
            </div>
          </div>

          {/* Footer note */}
          <div className="px-5 py-3.5 bg-muted/30 border-t border-border/40">
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              PulsePay is a licensed payment service. This receipt is your proof of transaction.
              Keep it safe for your records.
            </p>
          </div>
        </div>

        {/* ── Action buttons ── */}
        <div className="flex gap-3 mt-5">
          <button onClick={handleShare}
            className="flex-1 flex items-center justify-center gap-2 h-12 rounded-2xl border border-border/60 bg-card text-sm font-semibold text-foreground hover:bg-muted transition-colors active:scale-95">
            <Share2 className="w-4 h-4" /> Share
          </button>
          <button onClick={handleDownload}
            className="flex-1 flex items-center justify-center gap-2 h-12 rounded-2xl border border-border/60 bg-card text-sm font-semibold text-foreground hover:bg-muted transition-colors active:scale-95">
            <Download className="w-4 h-4" /> Download
          </button>
        </div>

        {/* Report a problem */}
        {onDispute && (
          <button onClick={onDispute}
            className="w-full mt-3 flex items-center justify-between px-4 h-12 rounded-2xl border border-border/60 bg-card hover:bg-muted transition-colors active:scale-95">
            <div className="flex items-center gap-2.5 text-sm font-semibold text-muted-foreground">
              <Flag className="w-4 h-4" />
              Report a Problem
            </div>
            <ChevronRight className="w-4 h-4 text-muted-foreground" />
          </button>
        )}

        {/* Done */}
        <button onClick={onDone}
          className="w-full mt-3 h-13 py-3.5 rounded-2xl bg-primary text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all">
          Done
        </button>

        {/* PulsePay branding — subtle, professional */}
        <p className="text-center text-[11px] text-muted-foreground/50 mt-5 font-medium tracking-wide">
          PulsePay · Secure · Reliable · Fast
        </p>
      </div>
    </div>
  );
}
