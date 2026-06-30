// client/src/components/PaymentReceipt.tsx
// ─────────────────────────────────────────────────────────────
// Professional Nigerian fintech payment receipt + dispute form
// ─────────────────────────────────────────────────────────────
import { useState } from "react";
import { format } from "date-fns";
import { CheckCircle2, XCircle, Copy, Share2, Download, AlertTriangle, ChevronDown, Loader2, X, BadgeCheck } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

export interface ReceiptData {
  reference: string;
  type: string;           // "internal" | "external" | "airtime" | etc.
  amount: number;
  fee?: number;
  status: "SUCCESSFUL" | "FAILED" | "PENDING";
  timestamp: string;
  // Sender
  senderName?: string;
  senderAccount?: string;
  // Beneficiary
  recipientName?: string;
  recipientAccount?: string;
  recipientBank?: string;
  // Description
  narration?: string;
}

const ISSUE_TYPES = [
  { value: "FAILED_TRANSFER", label: "Transfer did not reach recipient" },
  { value: "DOUBLE_DEBIT",    label: "I was charged twice" },
  { value: "WRONG_RECIPIENT", label: "Sent to wrong account" },
  { value: "OTHER",           label: "Other issue" },
];

const TYPE_LABEL: Record<string, string> = {
  internal: "PulsePay Transfer",
  external: "Bank Transfer",
  vault: "Vault Savings",
  airtime: "Airtime Recharge",
  data: "Data Top-up",
  electricity: "Electricity Bill",
  cable: "Cable TV Subscription",
};

function maskAccount(acct: string) {
  if (!acct || acct.length < 6) return acct;
  return acct.slice(0, 3) + "****" + acct.slice(-3);
}

function formatCurrency(n: number) {
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ── Dispute Form ──────────────────────────────────────────────
function DisputeForm({ receipt, onClose }: { receipt: ReceiptData; onClose: () => void }) {
  const { toast } = useToast();
  const [issueType, setIssueType] = useState("");
  const [comment, setComment] = useState("");

  const mutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/disputes", {
        transactionRef: receipt.reference,
        transactionType: receipt.type,
        amount: receipt.amount,
        issueType,
        userComment: comment,
        recipientName: receipt.recipientName,
        recipientBank: receipt.recipientBank,
      });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Dispute submitted ✓", description: "We'll investigate and update you within 24–72 hours." });
      onClose();
    },
    onError: (e: any) => toast({ title: "Failed to submit", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/50 backdrop-blur-sm" onClick={onClose}>
      <div
        className="w-full max-w-md bg-card rounded-3xl shadow-2xl border border-border/50 overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border/40">
          <div>
            <h3 className="font-bold text-base text-foreground">Report a Problem</h3>
            <p className="text-xs text-muted-foreground mt-0.5">We'll review and update you within 72 hours</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-muted transition-colors">
            <X className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Auto-filled ref + amount */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-muted/50 rounded-xl px-3 py-2.5">
              <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide mb-0.5">Transaction Ref</p>
              <p className="text-xs font-mono font-bold text-foreground truncate">{receipt.reference}</p>
            </div>
            <div className="bg-muted/50 rounded-xl px-3 py-2.5">
              <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide mb-0.5">Amount</p>
              <p className="text-xs font-bold text-foreground">{formatCurrency(receipt.amount)}</p>
            </div>
          </div>

          {/* Issue type */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Issue Type *</label>
            <div className="relative">
              <select
                value={issueType}
                onChange={e => setIssueType(e.target.value)}
                className="w-full h-11 pl-3 pr-8 rounded-xl border border-input bg-background text-sm appearance-none focus:outline-none focus:ring-2 focus:ring-ring/40 text-foreground"
              >
                <option value="" disabled>Select issue type…</option>
                {ISSUE_TYPES.map(t => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
              <ChevronDown className="absolute right-3 top-3 w-4 h-4 text-muted-foreground pointer-events-none" />
            </div>
          </div>

          {/* Comment */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Additional Details</label>
            <textarea
              value={comment}
              onChange={e => setComment(e.target.value)}
              placeholder="Describe the issue in detail…"
              maxLength={600}
              rows={3}
              className="w-full px-3 py-2.5 rounded-xl border border-input bg-background text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring/40 text-foreground placeholder:text-muted-foreground"
            />
            <p className="text-[10px] text-muted-foreground text-right">{comment.length}/600</p>
          </div>

          {/* Submit */}
          <button
            onClick={() => mutation.mutate()}
            disabled={!issueType || mutation.isPending}
            className="w-full h-12 rounded-2xl bg-primary text-primary-foreground font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50 transition-all hover:opacity-90"
          >
            {mutation.isPending ? <><Loader2 className="w-4 h-4 animate-spin" /> Submitting…</> : "Submit Dispute"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Main Receipt Component ────────────────────────────────────
export function PaymentReceipt({ receipt, onDone }: { receipt: ReceiptData; onDone?: () => void }) {
  const { toast } = useToast();
  const [showDispute, setShowDispute] = useState(false);

  const isSuccess = receipt.status === "SUCCESSFUL";
  const isFailed  = receipt.status === "FAILED";

  const receiptText = [
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    "       PULSEPAY PAYMENT RECEIPT",
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    `Reference:  ${receipt.reference}`,
    `Type:       ${TYPE_LABEL[receipt.type] || receipt.type}`,
    `Amount:     ${formatCurrency(receipt.amount)}`,
    receipt.fee != null ? `Fee:        ${formatCurrency(receipt.fee)}` : null,
    `Status:     ${receipt.status}`,
    `Date/Time:  ${format(new Date(receipt.timestamp), "dd-MM-yyyy HH:mm:ss")}`,
    receipt.recipientName ? `To:         ${receipt.recipientName}` : null,
    receipt.recipientBank ? `Bank:       ${receipt.recipientBank}` : null,
    "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    "  PulsePay · pulsepay.com.ng",
  ].filter(Boolean).join("\n");

  const handleCopyRef = async () => {
    await navigator.clipboard.writeText(receipt.reference);
    toast({ title: "Reference copied" });
  };

  const handleShare = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: "PulsePay Receipt", text: receiptText }); return; } catch {}
    }
    await navigator.clipboard.writeText(receiptText);
    toast({ title: "Receipt copied to clipboard" });
  };

  const handleDownload = () => {
    const blob = new Blob([receiptText], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `PulsePay-${receipt.reference}.txt`;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a); URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="w-full max-w-md mx-auto space-y-5 pb-8">

        {/* ── Status Hero ── */}
        <div className="flex flex-col items-center gap-3 pt-4">
          <div className="relative">
            <div className={`w-20 h-20 rounded-full flex items-center justify-center shadow-xl ${
              isSuccess ? "bg-gradient-to-br from-green-400 to-emerald-500 shadow-green-500/25"
              : isFailed ? "bg-gradient-to-br from-red-400 to-rose-500 shadow-red-500/25"
              : "bg-gradient-to-br from-amber-400 to-yellow-500 shadow-amber-500/25"
            }`}>
              {isSuccess ? <CheckCircle2 className="w-10 h-10 text-white" />
               : isFailed ? <XCircle className="w-10 h-10 text-white" />
               : <AlertTriangle className="w-10 h-10 text-white" />}
            </div>
            {isSuccess && <div className="absolute inset-0 rounded-full bg-green-400/20 animate-ping" style={{ animationDuration:"2s", animationIterationCount:"3" as any }} />}
          </div>

          <div className="text-center space-y-1">
            <span className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1 rounded-full ${
              isSuccess ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400"
              : isFailed ? "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400"
              : "bg-amber-100 text-amber-700"
            }`}>
              {isSuccess && <BadgeCheck className="w-3.5 h-3.5" />}
              {receipt.status}
            </span>
            <p className="text-3xl font-black text-foreground tracking-tight">{formatCurrency(receipt.amount)}</p>
            {receipt.recipientName && (
              <p className="text-sm text-muted-foreground">
                to <span className="font-semibold text-foreground">{receipt.recipientName.split(" ")[0]}</span>
              </p>
            )}
          </div>
        </div>

        {/* ── Receipt Card ── */}
        <div className="rounded-3xl border border-border/40 overflow-hidden shadow-lg"
          style={{ background: "linear-gradient(135deg, hsl(var(--card)) 0%, hsl(var(--muted)/0.3) 100%)" }}>

          {/* Card header band */}
          <div className={`px-5 py-3 flex items-center justify-between ${
            isSuccess ? "bg-gradient-to-r from-emerald-600 to-emerald-500"
            : isFailed ? "bg-gradient-to-r from-rose-600 to-red-500"
            : "bg-gradient-to-r from-amber-500 to-yellow-500"
          }`}>
            <div className="flex items-center gap-2">
              <div className="w-5 h-5 rounded-full bg-white/25 flex items-center justify-center text-white text-[10px] font-black">P</div>
              <p className="text-xs font-bold text-white tracking-widest uppercase">PulsePay Receipt</p>
            </div>
            <span className="text-[10px] text-white/90 font-bold bg-white/20 px-2.5 py-0.5 rounded-full uppercase tracking-wide">
              {TYPE_LABEL[receipt.type] || receipt.type}
            </span>
          </div>

          {/* Physical receipt tear */}
          <div className="relative">
            <div className="absolute left-0 top-0 w-3.5 h-3.5 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
            <div className="absolute right-0 top-0 w-3.5 h-3.5 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
            <div className="mx-4 border-t-2 border-dashed border-border/60" />
          </div>

          <div className="px-5 py-4 space-y-0">
            {/* Amount */}
            <div className="flex items-center justify-between py-2.5 border-b border-border/20">
              <span className="text-xs font-semibold text-muted-foreground">Amount</span>
              <span className="text-base font-black text-foreground">{formatCurrency(receipt.amount)}</span>
            </div>

            {/* Fee */}
            <div className="flex items-center justify-between py-2.5 border-b border-border/20">
              <span className="text-xs font-semibold text-muted-foreground">Transaction Fee</span>
              <span className="text-sm font-semibold text-foreground">{formatCurrency(receipt.fee ?? 0)}</span>
            </div>

            {/* Sender */}
            {receipt.senderName && (
              <div className="flex items-start justify-between py-2.5 border-b border-border/20 gap-4">
                <span className="text-xs font-semibold text-muted-foreground shrink-0">From</span>
                <div className="text-right">
                  <p className="text-sm font-semibold text-foreground">{receipt.senderName}</p>
                  {receipt.senderAccount && <p className="text-xs text-muted-foreground font-mono">{maskAccount(receipt.senderAccount)}</p>}
                </div>
              </div>
            )}

            {/* Recipient */}
            {receipt.recipientName && (
              <div className="flex items-start justify-between py-2.5 border-b border-border/20 gap-4">
                <span className="text-xs font-semibold text-muted-foreground shrink-0">To</span>
                <div className="text-right">
                  <p className="text-sm font-semibold text-foreground">{receipt.recipientName}</p>
                  {receipt.recipientAccount && <p className="text-xs text-muted-foreground font-mono">{maskAccount(receipt.recipientAccount)}</p>}
                  {receipt.recipientBank && <p className="text-xs text-muted-foreground">{receipt.recipientBank}</p>}
                </div>
              </div>
            )}

            {/* Date & Time */}
            <div className="flex items-center justify-between py-2.5 border-b border-border/20">
              <span className="text-xs font-semibold text-muted-foreground">Date & Time</span>
              <span className="text-xs font-semibold text-foreground tabular-nums">
                {format(new Date(receipt.timestamp), "dd-MM-yyyy HH:mm:ss")}
              </span>
            </div>

            {/* Status */}
            <div className="flex items-center justify-between py-2.5 border-b border-border/20">
              <span className="text-xs font-semibold text-muted-foreground">Status</span>
              <span className={`text-xs font-bold ${isSuccess ? "text-emerald-600" : isFailed ? "text-rose-600" : "text-amber-600"}`}>
                {isSuccess ? "✓ " : "✕ "}{receipt.status}
              </span>
            </div>

            {/* Reference */}
            <div className="flex items-center justify-between py-2.5 gap-4">
              <span className="text-xs font-semibold text-muted-foreground shrink-0">Reference</span>
              <button onClick={handleCopyRef} className="flex items-center gap-1.5 group">
                <span className="text-xs font-mono font-bold text-foreground group-hover:text-primary transition-colors break-all text-right">{receipt.reference}</span>
                <Copy className="w-3 h-3 text-muted-foreground group-hover:text-primary transition-colors shrink-0" />
              </button>
            </div>
          </div>

          {/* Receipt footer tear */}
          <div className="relative">
            <div className="absolute left-0 top-0 w-3.5 h-3.5 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
            <div className="absolute right-0 top-0 w-3.5 h-3.5 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
            <div className="mx-4 border-t-2 border-dashed border-border/60" />
          </div>
          <div className="px-5 py-3 flex items-center justify-center">
            <p className="text-[10px] text-muted-foreground font-medium tracking-wide">Powered by PulsePay · pulsepay.com.ng</p>
          </div>
        </div>

        {/* ── Action Buttons ── */}
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <button onClick={handleShare} className="h-12 rounded-2xl border border-border/60 flex items-center justify-center gap-2 text-sm font-semibold text-foreground hover:bg-muted transition-colors">
              <Share2 className="w-4 h-4" /> Share
            </button>
            <button onClick={handleDownload} className="h-12 rounded-2xl border border-border/60 flex items-center justify-center gap-2 text-sm font-semibold text-foreground hover:bg-muted transition-colors">
              <Download className="w-4 h-4" /> Download
            </button>
          </div>

          {/* Report a Problem */}
          <button
            onClick={() => setShowDispute(true)}
            className="w-full h-11 rounded-2xl border border-amber-300/60 bg-amber-50/50 dark:bg-amber-900/10 dark:border-amber-700/40 flex items-center justify-center gap-2 text-sm font-semibold text-amber-700 dark:text-amber-400 hover:bg-amber-100/70 transition-colors"
          >
            <AlertTriangle className="w-4 h-4" /> Report a Problem / Contact Support
          </button>

          {onDone && (
            <button
              onClick={onDone}
              className="w-full h-12 rounded-2xl bg-primary text-primary-foreground font-bold text-sm hover:opacity-90 transition-opacity"
            >
              Done
            </button>
          )}
        </div>
      </div>

      {showDispute && (
        <DisputeForm receipt={receipt} onClose={() => setShowDispute(false)} />
      )}
    </>
  );
}
