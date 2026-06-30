// client/src/components/PaymentReceipt.tsx
// Professional banking-standard payment receipt + dispute form
import { useState } from "react";
import { format } from "date-fns";
import { CheckCircle2, XCircle, Clock, Copy, Share2, AlertTriangle, ChevronDown, Loader2, X, BadgeCheck, Download } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

export interface ReceiptData {
  reference: string;
  type: string;
  amount: number;
  fee?: number;
  status: "SUCCESSFUL" | "FAILED" | "PENDING";
  timestamp: string;
  senderName?: string;
  senderAccount?: string;
  recipientName?: string;
  recipientAccount?: string;
  recipientBank?: string;
  narration?: string;
  recipient?: string;
  destination?: string;
}

const ISSUE_TYPES = [
  { value: "FAILED_TRANSFER",  label: "Transfer did not reach recipient" },
  { value: "DOUBLE_DEBIT",     label: "I was charged twice" },
  { value: "WRONG_RECIPIENT",  label: "Sent to wrong account" },
  { value: "OTHER",            label: "Other issue" },
];

const TYPE_LABEL: Record<string, string> = {
  internal:    "PulsePay Transfer",
  external:    "Bank Transfer",
  vault:       "Vault Savings",
  airtime:     "Airtime Recharge",
  data:        "Data Top-up",
  electricity: "Electricity Bill",
  cable:       "Cable TV Subscription",
};

function maskAccount(acct: string) {
  if (!acct || acct.length < 6) return acct;
  return acct.slice(0, 3) + "****" + acct.slice(-3);
}

function fmt(n: number) {
  return "\u20a6" + n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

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
        recipientName: receipt.recipientName || receipt.recipient,
        recipientBank: receipt.recipientBank || receipt.destination,
      });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Dispute submitted ✓", description: "We'll investigate within 24-72 hours." });
      onClose();
    },
    onError: (e: any) => toast({ title: "Failed to submit", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="w-full max-w-md bg-card rounded-2xl shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div>
            <h3 className="font-bold text-base">Report a Problem</h3>
            <p className="text-xs text-muted-foreground mt-0.5">Ref: {receipt.reference}</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-xl hover:bg-muted">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 space-y-4">
          <div className="space-y-2">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Issue Type</label>
            <div className="grid grid-cols-2 gap-2">
              {ISSUE_TYPES.map(t => (
                <button key={t.value} onClick={() => setIssueType(t.value)}
                  className={"text-xs px-3 py-2.5 rounded-xl border font-medium text-left transition-all " + (issueType === t.value ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted")}>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Additional Details</label>
            <textarea
              className="w-full min-h-[80px] rounded-xl border border-border bg-background px-3 py-2.5 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary/40"
              placeholder="Describe the issue in detail..."
              value={comment}
              onChange={e => setComment(e.target.value)}
            />
          </div>
          <button
            onClick={() => mutation.mutate()}
            disabled={!issueType || mutation.isPending}
            className="w-full h-12 rounded-xl bg-destructive text-destructive-foreground font-semibold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
            {mutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <AlertTriangle className="w-4 h-4" />}
            Submit Dispute
          </button>
        </div>
      </div>
    </div>
  );
}

export function PaymentReceipt({ receipt: r, onDone }: { receipt: ReceiptData; onDone: () => void }) {
  const { toast } = useToast();
  const [showDispute, setShowDispute] = useState(false);

  // Safety guard — no hooks called conditionally
  const isSuccess = r.status === "SUCCESSFUL";
  const isFailed  = r.status === "FAILED";
  const isPending = r.status === "PENDING";

  const recipientDisplay = r.recipientName || r.recipient || "Recipient";
  const bankDisplay      = r.recipientBank  || r.destination || "";
  const recipientAcct    = r.recipientAccount ? maskAccount(r.recipientAccount) : "";
  const senderDisplay    = r.senderName || "You";
  const senderAcct       = r.senderAccount ? maskAccount(r.senderAccount) : "";
  const totalDebit       = r.amount + (r.fee ?? 0);
  const typeLabel        = TYPE_LABEL[r.type] || r.type;
  const formattedTime    = r.timestamp ? format(new Date(r.timestamp), "dd MMM yyyy, h:mm a") : "";

  function copyRef() {
    navigator.clipboard.writeText(r.reference).catch(() => {});
    toast({ title: "Copied!", description: "Reference number copied." });
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-start bg-background pt-6 pb-16 px-4">
      {/* Status Icon */}
      <div className={"w-20 h-20 rounded-full flex items-center justify-center mb-4 " + (isSuccess ? "bg-emerald-100 dark:bg-emerald-900/30" : isFailed ? "bg-red-100 dark:bg-red-900/30" : "bg-amber-100 dark:bg-amber-900/30")}>
        {isSuccess ? (
          <CheckCircle2 className="w-10 h-10 text-emerald-600 dark:text-emerald-400" />
        ) : isFailed ? (
          <XCircle className="w-10 h-10 text-red-500" />
        ) : (
          <Clock className="w-10 h-10 text-amber-500" />
        )}
      </div>

      {/* Amount */}
      <p className="text-3xl font-extrabold tracking-tight text-foreground">{fmt(r.amount)}</p>
      <p className={"text-sm font-semibold mt-1 " + (isSuccess ? "text-emerald-600 dark:text-emerald-400" : isFailed ? "text-red-500" : "text-amber-500")}>
        {isSuccess ? "Transfer Successful" : isFailed ? "Transfer Failed" : "Processing…"}
      </p>
      <p className="text-xs text-muted-foreground mt-0.5">{formattedTime}</p>

      {/* Receipt Card */}
      <div className="w-full max-w-sm mt-6 rounded-2xl border border-border bg-card shadow-md overflow-hidden">
        {/* Header stripe */}
        <div className="px-5 py-3 bg-muted/40 border-b border-border flex items-center justify-between">
          <span className="text-xs font-bold text-muted-foreground uppercase tracking-widest">{typeLabel}</span>
          <span className={"text-xs font-semibold px-2.5 py-1 rounded-full " + (isSuccess ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" : isFailed ? "bg-red-100 text-red-500" : "bg-amber-100 text-amber-600")}>
            {r.status}
          </span>
        </div>

        {/* Details rows */}
        <div className="divide-y divide-border/60">
          <Row label="Transaction Reference">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs text-foreground">{r.reference}</span>
              <button onClick={copyRef} className="p-1 rounded hover:bg-muted"><Copy className="w-3 h-3 text-muted-foreground" /></button>
            </div>
          </Row>
          <Row label="From">
            <div className="text-right">
              <p className="font-semibold text-sm">{senderDisplay}</p>
              {senderAcct && <p className="text-xs text-muted-foreground">{senderAcct}</p>}
            </div>
          </Row>
          <Row label="To">
            <div className="text-right">
              <p className="font-semibold text-sm">{recipientDisplay}</p>
              {recipientAcct && <p className="text-xs text-muted-foreground">{recipientAcct}</p>}
              {bankDisplay && <p className="text-xs text-muted-foreground">{bankDisplay}</p>}
            </div>
          </Row>
          <Row label="Amount"><span className="font-bold text-foreground">{fmt(r.amount)}</span></Row>
          {(r.fee ?? 0) > 0 && (
            <Row label="Transfer Fee"><span className="text-muted-foreground text-sm">{fmt(r.fee!)}</span></Row>
          )}
          {(r.fee ?? 0) > 0 && (
            <Row label="Total Debited"><span className="font-bold text-foreground">{fmt(totalDebit)}</span></Row>
          )}
          {r.narration && (
            <Row label="Narration"><span className="text-sm text-muted-foreground text-right max-w-[160px] truncate">{r.narration}</span></Row>
          )}
        </div>

        {/* Verified stamp */}
        <div className="px-5 py-3 bg-muted/20 flex items-center gap-2 border-t border-border">
          <BadgeCheck className="w-4 h-4 text-primary shrink-0" />
          <p className="text-xs text-muted-foreground">Verified by PulsePay · {formattedTime}</p>
        </div>
      </div>

      {/* Actions */}
      <div className="w-full max-w-sm mt-5 space-y-3">
        <button onClick={onDone}
          className="w-full h-12 rounded-xl bg-primary text-primary-foreground font-semibold text-sm">
          Back to Dashboard
        </button>
        {isSuccess && (
          <button onClick={() => setShowDispute(true)}
            className="w-full h-11 rounded-xl border border-border text-muted-foreground font-medium text-sm hover:bg-muted flex items-center justify-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            Report a Problem
          </button>
        )}
      </div>

      {showDispute && <DisputeForm receipt={r} onClose={() => setShowDispute(false)} />}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 py-3">
      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">{label}</span>
      <div className="flex-1 flex justify-end">{children}</div>
    </div>
  );
}
