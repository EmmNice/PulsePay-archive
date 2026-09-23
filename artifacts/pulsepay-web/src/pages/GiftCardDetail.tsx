/**
 * One gift card, and the code inside it.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## This page holds a bearer instrument
 *
 * A voucher code plus its PIN is spendable by whoever has them — the same property a card number plus
 * CVV has. So it copies `VirtualCards.tsx`'s reveal rather than a normal detail page, and specifically
 * these three decisions:
 *
 *  1. **PIN step-up every time.** Not once per session.
 *  2. **Hiding DISCARDS.** The revealed code is dropped from state, so showing it again goes back through
 *     the owner-checked, rate-limited endpoint. The card page's docblock records the bug this fixes: the
 *     PAN previously stayed in memory for the rest of the visit, so one authorisation revealed it
 *     indefinitely.
 *  3. **Never in the query cache.** React Query's cache is shared and inspectable, and
 *     `query-cache-leak.test.ts` exists because per-user secrets landing there is a known failure. The
 *     code lives in component state and nowhere else.
 *
 * Displayed grouped in fours, copied bare: a code pasted into a merchant's checkout with spaces in it
 * does not work, and the customer cannot tell why.
 */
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

  /*
   * Fetch the LIVE remaining balance when the card is opened.
   *
   * A gift card is spent at a merchant till PulsePay never sees, so the stored balance goes stale the
   * moment the customer uses it elsewhere. This asks the server (which asks the provider) once per
   * open, for an issued card only, then refreshes the row so the "₦X left" line is current. The
   * endpoint degrades to the last-known figure, so a failure never blocks the page; the ref stops it
   * re-firing on every re-render or query refetch.
   */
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
        /* Last-known balance already shows; a refresh failure is not worth surfacing. */
      }
    })();
  }, [id, voucher?.status, queryClient]);

  /*
   * A raw `fetch` rather than `apiRequest`, matching the card reveal: this needs the response BODY on
   * failure to keep a wrong PIN inside the sheet, and `apiRequest` throws before the body is readable in
   * the shape wanted here.
   */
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
      /* The server stamps `revealedAt`/`revealCount`, so the row is now stale. */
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
                /*
                 * A gift card is not spend-once: the provider supports partial redemption, so what is
                 * LEFT is a different number from what it was worth. Shown WITH when we last checked,
                 * because this is a stored snapshot of a figure the provider owns and implying it is live
                 * would be a wrong number presented as a right one.
                 */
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
                  /* Hiding discards. Re-showing therefore re-authorises. */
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
                  /* The server's sentence, not copy invented here. */
                  <p className="text-caption text-muted-foreground">{reveal.warning}</p>
                )}
              </Card>
            )}

            <Card className="divide-y divide-border p-0">
              {voucher.voucherSerial && !reveal && (
                /*
                 * The serial is shown WITHOUT a reveal on purpose: it identifies the card to support
                 * without being spendable — the same trade a card's last four makes — so a customer
                 * raising a ticket has something safe to quote.
                 */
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

/** A revealed value. `copyValue` exists because a code is shown grouped and copied bare. */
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
      /* Clipboard denied. The value is on screen and selectable, so there is nothing to recover. */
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
