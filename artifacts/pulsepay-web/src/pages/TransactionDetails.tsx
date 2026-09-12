import { useQuery } from "@tanstack/react-query";
import { useParams, useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { formatDate } from "@/lib/formatDate";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Copy,
  Share2,
  CheckCircle2,
  Clock,
  XCircle,
  AlertCircle,
  Loader2,
  ShieldAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";

import { copyText } from "@/lib/clipboard";
import { customerTransactionReference } from "@/lib/customerTransactionReference";
function fmt(n: number | string) {
  const v = typeof n === "string" ? parseFloat(n) : n;
  if (isNaN(v)) return "\u20a6--";
  return "\u20a6" + v.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function typeLabel(t: string) {
  const map: Record<string, string> = {
    transfer: "Transfer",
    internal: "Internal Transfer",
    external: "Bank Transfer",
    topup: "Wallet Top-up",
    credit: "Credit",
    debit: "Debit",
    airtime: "Airtime",
    data: "Data",
    electricity: "Electricity",
    cable: "Cable TV",
    vault: "Vault",
  };
  return map[t] || t;
}

function isIncoming(tx: any) {
  return tx.direction === "CREDIT" || tx.type === "topup" || tx.type === "credit" || tx.type === "transfer_in";
}

function statusConfig(status: string) {
  switch (status) {
    case "completed":
    case "success":
      return { label: "Completed", icon: CheckCircle2, color: "text-money-in", bg: "bg-success-surface" };
    case "pending":
    case "processing":
      return { label: "Pending", icon: Clock, color: "text-pending", bg: "bg-pending-surface" };
    case "failed":
      return { label: "Failed", icon: XCircle, color: "text-destructive", bg: "bg-destructive/10" };
    default:
      return { label: status || "Unknown", icon: AlertCircle, color: "text-muted-foreground", bg: "bg-muted" };
  }
}

export default function TransactionDetails() {
  const params = useParams<{ id: string }>();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const id = params.id;

  const { data: tx, isLoading, error } = useQuery<any>({
    queryKey: ["/api/transactions", id],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/transactions/${id}`);
      return res.json();
    },
    enabled: !!id,
  });

  const copyToClipboard = (text: string, label: string) => {
    copyText(text)
      .then(() => {
        toast({ title: "Copied", description: `${label} copied to clipboard` });
      })
      .catch(() => {
        toast({ title: `Could not copy ${label}`, description: text, variant: "destructive" });
      });
  };

  const handleShare = async () => {
    if (!tx) return;
    const reference = customerTransactionReference(tx);
    const shareText = `Transaction: ${typeLabel(tx.type)}\nAmount: ${fmt(tx.amount)}\nStatus: ${tx.status}\nRef: ${reference || "N/A"}\nDate: ${tx.createdAt ? formatDate(tx.createdAt, "PPpp") : "N/A"}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: "Transaction Receipt", text: shareText });
      } catch {}
    } else {
      copyToClipboard(shareText, "Receipt");
    }
  };

  if (isLoading) {
    return (
      <Layout title="Transaction">
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">Loading transaction...</p>
        </div>
      </Layout>
    );
  }

  if (error || !tx) {
    return (
      <Layout title="Transaction">
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 px-6 text-center">
          <div className="w-14 h-14 rounded-full bg-destructive/10 flex items-center justify-center">
            <AlertCircle className="w-7 h-7 text-destructive" />
          </div>
          <h2 className="text-lg font-bold text-foreground">Transaction Not Found</h2>
          <p className="text-sm text-muted-foreground">This transaction could not be found or does not belong to your account.</p>
          <button
            onClick={() => navigate("/transactions")}
            className="px-5 py-2.5 rounded-xl bg-primary-fill text-primary-foreground text-sm font-semibold hover:opacity-90 active:scale-[0.97] transition-all"
          >
            Back to Transactions
          </button>
        </div>
      </Layout>
    );
  }

  const incoming = isIncoming(tx);
  const status = statusConfig(tx.status);
  const StatusIcon = status.icon;
  const createdAt = tx.createdAt ? new Date(tx.createdAt) : null;
  const customerReference = customerTransactionReference(tx);

  // Status timeline steps
  const timelineSteps = [
    { label: "Created", done: true },
    { label: "Processing", done: tx.status !== "pending" || tx.status === "completed" || tx.status === "success" || tx.status === "failed" },
    { label: tx.status === "failed" ? "Failed" : "Completed", done: tx.status === "completed" || tx.status === "success" || tx.status === "failed" },
  ];

  return (
    <Layout title="Transaction Details">
      <div className="px-4 py-4 space-y-4">
        {/*
          No inline "Back to Transactions" here.

          The shell header already renders a back chevron above this content, so
          the two sat stacked — the double back arrow the customer reported. The
          "Transaction Not Found" state below keeps its button, because that is a
          dead end with nothing else on the screen to act on, not a second copy of
          a control that is already present.
        */}

        {/* Main card */}
        <div className="rounded-2xl bg-card border border-border/60 overflow-hidden">
          {/* Top section - type icon + status */}
          <div className="p-5 flex items-center justify-between border-b border-border/40">
            <div className="flex items-center gap-3">
              <div className={cn("w-11 h-11 rounded-xl flex items-center justify-center", incoming ? "bg-success-surface" : "bg-muted")}>
                {incoming
                  ? <ArrowDownLeft className="w-5 h-5 text-money-in" />
                  : <ArrowUpRight className="w-5 h-5 text-muted-foreground" />}
              </div>
              <div>
                <p className="text-sm font-semibold text-foreground">{typeLabel(tx.type)}</p>
                {/*
                  `displayTitle` is the server's read-time cleaning of `note` for cable and
                  electricity rows, which arrived here as machine text ("DSTV (dstv-padi-n4-400)
                  for IUC: 2488624255"). Sent only when it differs from the note, so the fallback
                  chain is the normal path. The raw note is still shown in full in its own detail
                  row below — this is the summary line, not the audit record.
                */}
                <p className="text-xs text-muted-foreground">
                  {tx.displayTitle || tx.note || tx.transferNote || "No description"}
                </p>
              </div>
            </div>
            <div className={cn("flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium", status.bg, status.color)}>
              <StatusIcon className="w-3.5 h-3.5" />
              {status.label}
            </div>
          </div>

          {/* Amount */}
          <div className="p-5 text-center border-b border-border/40">
            <p className="text-xs text-muted-foreground mb-1">{incoming ? "Amount Received" : "Amount Sent"}</p>
            <p className={cn("text-2xl font-bold", incoming ? "text-money-in" : "text-foreground")}>
              {incoming ? "+" : "-"}{fmt(tx.amount)}
            </p>
          </div>

          {/* Status timeline */}
          <div className="px-5 py-4 border-b border-border/40">
            <div className="flex items-center justify-between relative">
              {/* Connecting line */}
              <div className="absolute top-3 left-6 right-6 h-0.5 bg-border" />
              <div
                className="absolute top-3 left-6 h-0.5 bg-primary transition-all"
                style={{
                  width: tx.status === "completed" || tx.status === "success" || tx.status === "failed"
                    ? "calc(100% - 3rem)"
                    : tx.status === "processing"
                    ? "calc(50% - 1.5rem)"
                    : "0%",
                }}
              />
              {timelineSteps.map((step, i) => (
                <div key={i} className="flex flex-col items-center gap-1.5 relative z-10">
                  <div
                    className={cn(
                      "w-6 h-6 rounded-full flex items-center justify-center border-2",
                      step.done
                        ? i === 2 && tx.status === "failed"
                          ? "bg-destructive border-destructive text-white"
                          : "bg-primary-fill border-primary text-primary-foreground"
                        : "bg-card border-border",
                    )}
                  >
                    {step.done && (
                      i === 2 && tx.status === "failed"
                        ? <XCircle className="w-3 h-3" />
                        : <CheckCircle2 className="w-3 h-3" />
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{step.label}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Detail rows */}
          <div className="divide-y divide-border/40">
            <DetailRow label="Type" value={typeLabel(tx.type)} />
            {tx.note && <DetailRow label="Note" value={tx.note} />}
            {tx.transferNote && <DetailRow label="Transfer Note" value={tx.transferNote} />}
            {customerReference && (
              <DetailRow
                label="Reference"
                value={customerReference}
                action={() => copyToClipboard(customerReference, "Reference")
                }
                actionIcon={<Copy className="w-3.5 h-3.5" />}
              />
            )}
            {tx.type !== "bank_transfer" && tx.gatewayTransactionReference && (
              <DetailRow label="Provider reference" value={tx.gatewayTransactionReference} />
            )}
            {/*
              `createdAt` above is `tx.createdAt ? new Date(tx.createdAt) : null`, and an
              unparseable timestamp makes that an *Invalid Date* — which is truthy, so this
              guard passed it straight into `format()` and threw `RangeError` on the whole
              screen. `formatDate` is the check that actually holds.
            */}
            {createdAt && <DetailRow label="Date" value={formatDate(createdAt, "PPP")} />}
            {createdAt && <DetailRow label="Time" value={formatDate(createdAt, "p")} />}
            <DetailRow label="Status" value={status.label} />
            <DetailRow label="Amount" value={fmt(tx.amount)} />
            {tx.direction && <DetailRow label="Direction" value={tx.direction} />}
          </div>
        </div>

        {/* Actions */}
        <div className="flex gap-3">
          <button
            onClick={handleShare}
            className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl border border-border bg-card text-foreground text-sm font-semibold hover:bg-muted active:scale-[0.97] transition-all"
          >
            <Share2 className="w-4 h-4" />
            Share Receipt
          </button>
          {customerReference && (
            <button
              onClick={() => copyToClipboard(customerReference, "Reference")}
              className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl border border-border bg-card text-foreground text-sm font-semibold hover:bg-muted active:scale-[0.97] transition-all"
            >
              <Copy className="w-4 h-4" />
              Copy Reference
            </button>
          )}
        </div>

        {/*
          Report a problem — on every transaction, not only failed ones.
          A successful-looking transfer the recipient never received is the single
          most common complaint a bank gets, and it was previously unreportable
          from here: the old button only appeared on status === "failed" and, when
          it did appear, dropped the customer into a generic support page carrying
          none of the transaction details they were looking at.
        */}
        <button
          onClick={() => navigate(`/support/report?transaction=${tx.id}`)}
          className={`w-full flex items-center justify-center gap-2 py-3 rounded-xl text-sm font-semibold active:scale-[0.97] transition-all ${
            tx.status === "failed"
              ? "bg-primary-fill text-primary-foreground hover:opacity-90"
              : "border border-border bg-card text-foreground hover:bg-muted"
          }`}
          data-testid="btn-report-transaction-problem"
        >
          <ShieldAlert className="w-4 h-4" />
          Report a problem
        </button>
      </div>
    </Layout>
  );
}

function DetailRow({
  label,
  value,
  action,
  actionIcon,
}: {
  label: string;
  value: string;
  action?: () => void;
  actionIcon?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between px-5 py-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <p className="text-sm font-medium text-foreground text-right max-w-[200px] truncate">{value}</p>
        {action && (
          <button
            onClick={action}
            className="p-1 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
          >
            {actionIcon}
          </button>
        )}
      </div>
    </div>
  );
}
