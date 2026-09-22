import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import {
  CheckCircle2,
  Clock,
  XCircle,
  Share2,
  Download,
  Copy,
  RotateCcw,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";

import { copyText } from "@/lib/clipboard";
/*
 * No `maskAccount` here any more, deliberately.
 *
 * The destination account used to print as `•••• 1234`, reasoned as "a receipt is made to be
 * shared, so the full number should not travel with it". That gets the audience backwards: the
 * person a transfer receipt is shared WITH is the beneficiary, and this document's whole job is to
 * prove the money reached THEIR account. A masked number cannot prove it, and they already know
 * their own number anyway.
 *
 * The meter and smartcard numbers were never masked for the same reason — a number the customer
 * checks against the real world has to be complete — and the phone number on an airtime receipt was
 * already unmasked here while mobile masked it, so the two platforms printed the same document
 * differently. They now agree.
 */
import { PulsePayMark } from "@/components/brand/PulsePayMark";
import { printReceipt } from "@/features/receipts/receiptDocument";
export interface UnifiedReceiptProps {
  status: "success" | "pending" | "failed";
  type: "internal" | "external" | "airtime" | "data" | "electricity" | "cable";
  amount: number;
  fee?: number;
  reference: string;
  timestamp: string;
  recipientName?: string;
  recipientAccount?: string;
  recipientBank?: string;
  narration?: string;
  // Electricity-specific
  electricityToken?: string;
  meterNumber?: string;
  disco?: string;
  // Airtime/Data specific
  network?: string;
  phoneNumber?: string;
  dataPlan?: string;
  // Cable specific
  provider?: string;
  smartcardNumber?: string;
  plan?: string;
  // Actions
  onDone: () => void;
  onSendAgain?: () => void;
}

const TYPE_LABELS: Record<string, string> = {
  internal: "PulsePay Transfer",
  external: "Bank Transfer",
  airtime: "Airtime Top-up",
  data: "Data Purchase",
  electricity: "Electricity Bill",
  cable: "Cable TV",
};

function formatCurrency(n: number) {
  return `\u20A6${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function UnifiedReceipt({
  status,
  type,
  amount,
  fee,
  reference,
  timestamp,
  recipientName,
  recipientAccount,
  recipientBank,
  narration,
  electricityToken,
  meterNumber,
  disco,
  network,
  phoneNumber,
  dataPlan,
  provider,
  smartcardNumber,
  plan,
  onDone,
  onSendAgain,
}: UnifiedReceiptProps) {
  const { toast } = useToast();
  const total = amount + (fee ?? 0);

  const statusConfig = {
    success: {
      icon: CheckCircle2,
      bg: "bg-success-surface",
      text: "text-success",
      label: "Successful",
      ringColor: "bg-success",
      // Foreground for content sitting ON the solid status colour. In dark
      // mode these colours are light, so white content on them is unreadable
      // — always pair a solid status fill with its own foreground token.
      onSolid: "text-success-foreground",
      onSolidSurface: "bg-success-foreground/25",
      onSolidChip: "bg-success-foreground/15",
    },
    pending: {
      icon: Clock,
      bg: "bg-pending-surface",
      text: "text-pending",
      label: "Pending",
      ringColor: "bg-pending",
      onSolid: "text-pending-foreground",
      onSolidSurface: "bg-pending-foreground/25",
      onSolidChip: "bg-pending-foreground/15",
    },
    failed: {
      icon: XCircle,
      bg: "bg-destructive-surface",
      text: "text-destructive",
      label: "Failed",
      ringColor: "bg-destructive",
      onSolid: "text-destructive-foreground",
      onSolidSurface: "bg-destructive-foreground/25",
      onSolidChip: "bg-destructive-foreground/15",
    },
  };

  const config = statusConfig[status];
  const StatusIcon = config.icon;

  // Build receipt text for share/download
  const receiptLines = [
    "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
    "        PulsePay Receipt",
    "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
    `Type:        ${TYPE_LABELS[type] ?? type}`,
    `Amount:      ${formatCurrency(amount)}`,
    fee ? `Fee:         ${formatCurrency(fee)}` : null,
    `Status:      ${config.label}`,
    `Date:        ${formatDate(timestamp, "dd MMM yyyy, h:mm a")}`,
    `Reference:   ${reference}`,
    recipientName ? `Recipient:   ${recipientName}` : null,
    recipientAccount ? `Account:     ${recipientAccount}` : null,
    recipientBank ? `Bank:        ${recipientBank}` : null,
    phoneNumber ? `Phone:       ${phoneNumber}` : null,
    network ? `Network:     ${network}` : null,
    dataPlan ? `Data Plan:   ${dataPlan}` : null,
    meterNumber ? `Meter:       ${meterNumber}` : null,
    disco ? `DISCO:       ${disco}` : null,
    electricityToken ? `Token:       ${electricityToken}` : null,
    provider ? `Provider:    ${provider}` : null,
    smartcardNumber ? `Smartcard:   ${smartcardNumber}` : null,
    plan ? `Plan:        ${plan}` : null,
    narration ? `Narration:   ${narration}` : null,
    "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501",
    "PulsePay - Licensed Payment Service",
  ].filter(Boolean).join("\n");

  const handleShare = async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title: "PulsePay Receipt", text: receiptLines });
        return;
      } catch {}
    }
    /*
     * The bare `await` here reported success unconditionally: if the copy rejected, the
     * toast never ran and the rejection went unhandled, so the customer pressed Share and
     * got no response of any kind. Told either way now.
     */
    try {
      await copyText(receiptLines);
      toast({ title: "Receipt copied to clipboard" });
    } catch {
      toast({
        title: "Could not share the receipt",
        description: "Use Download instead to save a copy.",
        variant: "destructive",
      });
    }
  };

  /**
   * A real document, not a text file.
   *
   * This used to write `PulsePay-<ref>.txt` — plain text with box-drawing characters for a
   * border. Nobody disputing a payment or filing an expense is asked for a `.txt`, and it
   * looks broken in any viewer that is not monospaced. The mobile app had the same defect and
   * that is what the customer actually reported.
   *
   * Printing rather than a PDF library: every browser already turns HTML into a proper PDF,
   * the dialog is the one users recognise ("Save as PDF"), and it also lets them genuinely
   * print — which a bank receipt is sometimes for. A library would add a quarter of a
   * megabyte to reimplement something already on the device.
   */
  const handleDownload = () => {
    const started = printReceipt({
      title: TYPE_LABELS[type] ?? type,
      amount: formatCurrency(amount),
      incoming: false,
      statusLabel: config.label,
      statusTone: status === "success" ? "success" : status === "pending" ? "pending" : "destructive",
      reference,
      timestamp,
      rows: [
        { label: "Type", value: TYPE_LABELS[type] ?? type },
        { label: "Amount", value: formatCurrency(amount) },
        { label: "Fee", value: fee ? formatCurrency(fee) : null },
        { label: "Status", value: config.label },
        { label: "Recipient", value: recipientName },
        { label: "Account", value: recipientAccount ?? null },
        { label: "Bank", value: recipientBank },
        { label: "Phone", value: phoneNumber },
        { label: "Network", value: network },
        { label: "Data plan", value: dataPlan },
        { label: "Meter", value: meterNumber },
        { label: "DISCO", value: disco },
        { label: "Token", value: electricityToken },
        { label: "Provider", value: provider },
        { label: "Smartcard", value: smartcardNumber },
        { label: "Plan", value: plan },
        { label: "Narration", value: narration },
      ],
    });

    if (!started) {
      /*
       * Told, not silent. A Download button that does nothing is exactly the complaint being
       * fixed here, and print can legitimately fail — a sandboxed iframe, a blocked dialog, a
       * browser without a print engine.
       */
      toast({
        title: "Could not open the receipt",
        description: "Your browser blocked the print dialog. Try again, or use Share to copy the details.",
        variant: "destructive",
      });
    }
  };

  const handleCopyRef = async () => {
    try {
      await copyText(reference);
      toast({ title: "Reference copied" });
    } catch {
      // The reference is short and already on screen, so showing it is a real fallback.
      toast({ title: "Could not copy", description: reference, variant: "destructive" });
    }
  };

  const handleCopyToken = async () => {
    if (electricityToken) {
      try {
        await copyText(electricityToken);
        toast({ title: "Token copied to clipboard" });
      } catch {
        /*
         * A meter token is the whole point of an electricity purchase — it is what the
         * customer types into the meter. Failing silently here would look like the token
         * was never issued, so it is shown in full instead.
         */
        toast({
          title: "Could not copy the token",
          description: electricityToken,
          variant: "destructive",
        });
      }
    }
  };

  // Build detail rows based on type
  const detailRows: { label: string; value: string }[] = [];

  if (recipientName) detailRows.push({ label: "Recipient", value: recipientName });
  if (recipientBank) detailRows.push({ label: "Bank", value: recipientBank });
  if (recipientAccount) detailRows.push({ label: "Account", value: recipientAccount });
  if (network) detailRows.push({ label: "Network", value: network });
  if (phoneNumber) detailRows.push({ label: "Phone Number", value: phoneNumber });
  if (dataPlan) detailRows.push({ label: "Data Plan", value: dataPlan });
  if (disco) detailRows.push({ label: "Provider (DISCO)", value: disco });
  if (meterNumber) detailRows.push({ label: "Meter Number", value: meterNumber });
  if (provider) detailRows.push({ label: "Provider", value: provider });
  if (smartcardNumber) detailRows.push({ label: "Smartcard Number", value: smartcardNumber });
  if (plan) detailRows.push({ label: "Plan", value: plan });
  if (narration) detailRows.push({ label: "Narration", value: narration });

  return (
    <div className="max-w-md mx-auto flex flex-col items-center gap-5 pb-10">
      {/* Status Hero */}
      <div className="flex flex-col items-center gap-3 pt-6">
        <div className="relative">
          <div className={`w-20 h-20 rounded-full ${config.ringColor} flex items-center justify-center shadow-xl`}>
            <StatusIcon className={`w-10 h-10 ${config.onSolid}`} />
          </div>
          {status === "success" && (
            <div
              className="absolute inset-0 rounded-full bg-success/20 animate-ping"
              style={{ animationDuration: "2s", animationIterationCount: 3 }}
            />
          )}
        </div>
        <div className="text-center space-y-1">
          <p className={`text-sm font-semibold ${config.text}`}>{config.label}</p>
          <p className="text-3xl font-black text-foreground tracking-tight">
            {formatCurrency(amount)}
          </p>
          <p className="text-xs text-muted-foreground">
            {TYPE_LABELS[type] ?? type}
          </p>
        </div>
      </div>

      {/* Electricity Token Display */}
      {electricityToken && status === "success" && (
        <div className="w-full rounded-2xl border-2 border-success/30 bg-success-surface p-5">
          <div className="flex items-center gap-2 mb-3">
            <Zap className="w-5 h-5 text-success" />
            <p className="text-sm font-bold text-success uppercase tracking-wide">Electricity Token</p>
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-2xl font-mono font-black text-foreground tracking-widest break-all">
              {electricityToken}
            </p>
            <button
              onClick={handleCopyToken}
              className="shrink-0 flex items-center gap-1.5 px-3 py-2 rounded-xl bg-success/10 border border-success/30 text-success text-sm font-semibold hover:bg-success/20 transition-colors active:scale-95"
            >
              <Copy className="w-4 h-4" /> Copy
            </button>
          </div>
          <p className="text-xs text-muted-foreground mt-2">
            Enter this token on your meter to activate your credit.
          </p>
        </div>
      )}

      {/* Receipt Card */}
      <div
        className="relative w-full overflow-hidden rounded-3xl shadow-lg border border-border/40"
        style={{ background: "linear-gradient(135deg, hsl(var(--card)) 0%, hsl(var(--muted)/0.3) 100%)" }}
      >
        {/*
          ── THE WATERMARK ───────────────────────────────────────────────────────────
          
          Requested on all transaction receipts. This card had none — the mark went onto the two
          mobile receipt surfaces and the web ones were missed, so the same payment produced a
          watermarked document on a phone and an unmarked one on a laptop.
          
          `text-foreground` with a low opacity rather than `text-primary`: the card's own background
          is a coral-tinted gradient, and coral on coral at 5% is invisible. Ink picks up the theme
          so the mark survives light and dark.
          
          `inset-0` + `grid place-items-center` centres it on the card whatever the card's height,
          and `pointer-events-none` keeps it from swallowing a click on the copy-reference button
          below. It is the first child, so it paints under everything; the sections that follow are
          all `relative` already or sit in normal flow above an absolutely positioned sibling.
          
          `aria-hidden` because `PulsePayMark` without a `title` is already decorative — stated
          twice deliberately, since this is the one usage where announcing "PulsePay" between the
          amount and the reference would be actively confusing.
        */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 grid place-items-center opacity-[0.10] text-foreground"
        >
          <PulsePayMark size={200} variant="mono" className="-rotate-[24deg]" />
        </div>

        {/*
          Every section below carries `relative z-10`, and that is not cosmetic.

          A positioned element paints ABOVE its static siblings regardless of source order, so
          without this the watermark — which is `absolute` — would sit on top of the amount and the
          reference rather than behind them. At 5% opacity it would have looked "fine" in a
          screenshot while actually tinting the figures on a document used as proof of payment.
        */}
        {/* Card top band */}
        <div className={`relative z-10 px-5 py-3 flex items-center justify-between ${
          status === "success" ? "bg-primary" : status === "pending" ? "bg-pending" : "bg-destructive"
        } ${status === "success" ? "text-primary-foreground" : config.onSolid}`}>
          <div className="flex items-center gap-2">
            <div className={`w-5 h-5 rounded-full ${status === "success" ? "bg-primary-foreground/25" : config.onSolidSurface} flex items-center justify-center`}>
              <StatusIcon className="w-3 h-3" />
            </div>
            <p className="text-xs font-bold uppercase tracking-widest">Receipt</p>
          </div>
          <span className={`text-micro opacity-80 font-semibold ${status === "success" ? "bg-primary-foreground/15" : config.onSolidChip} px-2 py-0.5 rounded-full`}>
            {TYPE_LABELS[type] ?? type}
          </span>
        </div>

        {/* Dashed divider */}
        <div className="relative z-10">
          <div className="absolute left-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
          <div className="absolute right-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
          <div className="mx-4 border-t-2 border-dashed border-border/60" />
        </div>

        {/* Transaction Details */}
        <div className="relative z-10 px-5 py-4 space-y-3">
          {detailRows.map(({ label, value }) => (
            <div key={label} className="flex items-start justify-between gap-4">
              <span className="text-xs text-muted-foreground shrink-0 pt-0.5">{label}</span>
              <span className="text-sm font-semibold text-right break-all text-foreground">{value}</span>
            </div>
          ))}
          <div className="flex items-start justify-between gap-4">
            <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Amount</span>
            <span className="text-sm font-semibold text-right text-foreground">{formatCurrency(amount)}</span>
          </div>
          {(fee ?? 0) > 0 && (
            <div className="flex items-start justify-between gap-4">
              <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Fee</span>
              <span className="text-sm font-semibold text-right text-foreground">{formatCurrency(fee!)}</span>
            </div>
          )}
          {(fee ?? 0) > 0 && (
            <div className="flex items-start justify-between gap-4 border-t border-border/40 pt-2">
              <span className="text-xs font-bold text-foreground shrink-0 pt-0.5">Total</span>
              <span className="text-sm font-black text-right text-foreground">{formatCurrency(total)}</span>
            </div>
          )}
          <div className="flex items-start justify-between gap-4">
            <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Date</span>
            <span className="text-sm font-semibold text-right text-foreground">
              {formatDate(timestamp, "dd MMM yyyy, h:mm a")}
            </span>
          </div>
          <div className="flex items-start justify-between gap-4">
            <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Status</span>
            <span className={`text-sm font-semibold text-right ${config.text}`}>{config.label}</span>
          </div>
        </div>

        {/* Dashed divider bottom */}
        <div className="relative z-10">
          <div className="absolute left-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
          <div className="absolute right-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
          <div className="mx-4 border-t-2 border-dashed border-border/60" />
        </div>

        {/* Reference row */}
        <div className="relative z-10 px-5 py-3 flex items-center justify-between gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-micro text-muted-foreground uppercase tracking-wider mb-0.5">Reference ID</p>
            <p className="text-xs font-mono font-bold text-foreground truncate">{reference}</p>
          </div>
          <button
            onClick={handleCopyRef}
            className="flex items-center gap-1 text-xs text-primary font-semibold hover:underline shrink-0"
          >
            <Copy className="w-3 h-3" /> Copy
          </button>
        </div>

        {/* Footer */}
        <div className="relative z-10 bg-muted/30 px-5 py-2.5 border-t border-border/30 text-center">
          <p className="text-micro text-muted-foreground">
            Powered by <span className="font-bold text-primary">PulsePay</span> - Secure Digital Wallet
          </p>
        </div>
      </div>

      {/* Pending/Failed messaging */}
      {status === "pending" && (
        <div className="w-full rounded-2xl border border-pending/30 bg-pending-surface p-4 text-center">
          <p className="text-sm font-medium text-pending">
            This transaction is being processed. Check back in a few minutes.
          </p>
        </div>
      )}

      {status === "failed" && (
        <div className="w-full rounded-2xl border border-destructive/30 bg-destructive-surface p-4 text-center">
          <p className="text-sm font-medium text-destructive">
            This transaction failed. Your account has not been debited.
          </p>
        </div>
      )}

      {/* Action Buttons */}
      <div className="w-full space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Button
            variant="outline"
            className="rounded-2xl h-12 gap-2 font-semibold border-border/60"
            onClick={handleShare}
          >
            <Share2 className="w-4 h-4" /> Share
          </Button>
          <Button
            variant="outline"
            className="rounded-2xl h-12 gap-2 font-semibold border-border/60"
            onClick={handleDownload}
          >
            <Download className="w-4 h-4" /> Download
          </Button>
        </div>

        {status === "failed" && onSendAgain && (
          <Button
            variant="outline"
            className="w-full rounded-2xl h-12 gap-2 font-semibold border-destructive/40 text-destructive hover:bg-destructive/5"
            onClick={onSendAgain}
          >
            <RotateCcw className="w-4 h-4" /> Try Again
          </Button>
        )}

        {status !== "failed" && onSendAgain && (
          <Button
            variant="outline"
            className="w-full rounded-2xl h-12 gap-2 font-semibold border-border/60"
            onClick={onSendAgain}
          >
            Send Again
          </Button>
        )}

        <Button
          className="w-full rounded-2xl h-12 font-bold shadow-md"
          onClick={onDone}
        >
          Done
        </Button>
      </div>
    </div>
  );
}
