import { useEffect, useRef, useState } from "react";
import { useParams, useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Eye, EyeOff } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PinConfirmSheet } from "@/components/PinConfirmSheet";
import { API_BASE } from "@/lib/queryClient";
import { formatNaira, formatDate } from "@/lib/format";
import { useToast } from "@/hooks/use-toast";
import {
  canRevealVoucher,
  groupVoucherCode,
  shouldShowBalance,
  voucherStatusLabel,
  type VoucherOrderSummary,
} from "@/lib/giftCards";

interface VoucherReveal {
  code: string;
  pin: string | null;
  serial: string | null;
  expiresAt: string | null;
  warning?: string | null;
}

export default function GiftCardDetail() {
  const params = useParams<{ id?: string }>();
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const id = params.id ?? "";

  const [askingPin, setAskingPin] = useState(false);
  const [reveal, setReveal] = useState<VoucherReveal | null>(null);
  const [busy, setBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const voucherQ = useQuery<VoucherOrderSummary>({
    queryKey: ["/api/vouchers", id],
    enabled: !!id,
    retry: 1,
  });

  const voucher = voucherQ.data ?? null;
  const state = voucherStatusLabel(voucher?.status);
  const revealable = canRevealVoucher(voucher?.status);

  const balanceRefreshedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!id || voucher?.status !== "issued") return;
    if (balanceRefreshedFor.current === id) return;
    balanceRefreshedFor.current = id;
    void (async () => {
      try {
        await fetch(`${API_BASE}/api/vouchers/${encodeURIComponent(id)}/refresh-balance`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          credentials: "include",
        });
        queryClient.invalidateQueries({ queryKey: ["/api/vouchers", id] });
      } catch {
      }
    })();
  }, [id, voucher?.status, queryClient]);

  async function submitReveal(pin?: string, webauthnAuthorization?: string) {
    setBusy(true);
    setPinError(null);
    try {
      const r = await fetch(`${API_BASE}/api/vouchers/${encodeURIComponent(id)}/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(pin ? { pin } : {}),
          ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
        }),
        credentials: "include",
      });
      const data = await r.json().catch(() => ({}) as Record<string, unknown>);

      if (!r.ok) {
        const code = (data as any)?.code;
        if (code === "WRONG_PIN" || code === "PIN_INVALID" || code === "PIN_REQUIRED") {
          setPinError(((data as any)?.message as string) ?? "That PIN was not correct.");
          const left = (data as any)?.attemptsLeft;
          setAttemptsLeft(typeof left === "number" ? left : null);
          return;
        }
        setAskingPin(false);
        toast({
          title: "Could not show that code",
          description: ((data as any)?.message as string) ?? "Please try again in a moment.",
          variant: "destructive",
        });
        return;
      }

      setReveal(data as VoucherReveal);
      setAskingPin(false);
      queryClient.invalidateQueries({ queryKey: ["/api/vouchers", id] });
    } catch {
      setAskingPin(false);
      toast({
        title: "Could not show that code",
        description: "Please check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Layout title={voucher?.productName ?? "Gift card"} onBack={() => navigate("/gift-cards")}>
      <div className="mx-auto w-full max-w-lg space-y-4">
        {voucherQ.isLoading && (
          <Card className="p-card">
            <p className="text-label text-muted-foreground">Loading…</p>
          </Card>
        )}

        {voucherQ.isError && (
          <Card className="p-card">
            <p className="text-label text-muted-foreground">
              We could not load this gift card. Please try again.
            </p>
          </Card>
        )}

        {voucher && (
          <>
            <Card className="space-y-1 p-card">
              <p className="text-label text-muted-foreground">Card value</p>
              <p className="text-display text-foreground">{formatNaira(voucher.faceValue)}</p>

              {shouldShowBalance(voucher) && (
                <p className="text-body-strong text-foreground" data-testid="text-voucher-balance">
                  {formatNaira(voucher.balance)} left
                  {voucher.balanceUpdatedAt && (
                    <span className="ml-2 text-caption font-normal text-muted-foreground">
                      as of {formatDate(voucher.balanceUpdatedAt)}
                    </span>
                  )}
                </p>
              )}

              <p
                className={`pt-1 text-label ${
                  state.tone === "negative" ? "text-destructive" : "text-muted-foreground"
                }`}
              >
                {state.detail}
              </p>
            </Card>

            {revealable && (
              <Button
                block
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (reveal) {
                    setReveal(null);
                    return;
                  }
                  setPinError(null);
                  setAttemptsLeft(null);
                  setAskingPin(true);
                }}
                data-testid="button-toggle-code"
              >
                {reveal ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                {reveal ? "Hide code" : "Show code"}
              </Button>
            )}

            {reveal && (
              <Card className="space-y-4 p-card" data-testid="card-revealed-code">
                <RevealRow label="Code" display={groupVoucherCode(reveal.code)} copyValue={reveal.code} />
                {reveal.pin && <RevealRow label="PIN" display={reveal.pin} copyValue={reveal.pin} />}
                {reveal.serial && (
                  <RevealRow label="Serial" display={reveal.serial} copyValue={reveal.serial} />
                )}
                {reveal.warning && (
                  <p className="text-caption text-muted-foreground">{reveal.warning}</p>
                )}
              </Card>
            )}

            <Card className="divide-y divide-border p-0">
              {voucher.voucherSerial && !reveal && (
                <MetaRow label="Serial" value={voucher.voucherSerial} />
              )}
              {voucher.createdAt && <MetaRow label="Bought" value={formatDate(voucher.createdAt)} />}
              {voucher.amountPaid !== undefined && voucher.amountPaid !== null && (
                <MetaRow label="You paid" value={formatNaira(voucher.amountPaid)} />
              )}
            </Card>
          </>
        )}
      </div>

      <PinConfirmSheet
        open={askingPin}
        summary={`Show the code for your ${voucher?.productName ?? "gift"} card.`}
        note="Your code is shown once and is not stored on this device. Anyone who has it can spend it."
        confirming={busy}
        error={pinError}
        attemptsLeft={attemptsLeft}
        onConfirm={(pin) => void submitReveal(pin)}
        onCancel={() => {
          setAskingPin(false);
          setPinError(null);
        }}
        webauthnScope="voucher_reveal"
        onWebauthnAuthorized={(nonce) => void submitReveal(undefined, nonce)}
      />
    </Layout>
  );
}

function RevealRow({
  label,
  display,
  copyValue,
}: {
  label: string;
  display: string;
  copyValue: string;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(copyValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
    }
  }

  return (
    <div className="space-y-1">
      <p className="text-caption text-muted-foreground">{label}</p>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 break-all font-mono text-subheading tabular-nums text-foreground">
          {display}
        </span>
        <button
          type="button"
          onClick={copy}
          aria-label={`Copy ${label}`}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          data-testid={`button-copy-${label.toLowerCase()}`}
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );
}

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 px-card py-3.5">
      <span className="text-label text-muted-foreground">{label}</span>
      <span className="text-body text-foreground">{value}</span>
    </div>
  );
}
