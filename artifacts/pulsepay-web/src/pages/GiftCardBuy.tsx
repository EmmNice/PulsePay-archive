/**
 * Buying one gift card.
 * ─────────────────────────────────────────────────────────────────────────────
 * amount → review → PIN → result. The same step machine as `Airtime.tsx`, including the `"pin"` step,
 * whose absence there WAS a bug: the endpoint is guarded by `requirePinForDebit`, so a request without a
 * PIN is refused and the refusal was being rendered as a failed receipt.
 *
 * ## Where the money comes from, said out loud
 *
 * The review step states the wallet and the exact figure that will leave it. A customer authorising a
 * debit should not have to infer either. The figure shown is the one the request carries, and the server
 * re-validates it against the product before debiting — nothing here computes a price, a fee or a
 * discount.
 *
 * ## Three outcomes, and a fourth thing that is not an outcome
 *
 *   201 `issued`   — done, with somewhere to go.
 *   202 `pending`  — money gone, card coming. Must NOT read as a failure and must NOT offer a retry.
 *   409 `refunded` — nothing bought; says whether the refund landed.
 *   409 with an idempotency code — the server REFUSING a repeat. Not an outcome of this purchase, and
 *       the one reply where "try again" is exactly the wrong thing to offer.
 */
import { useMemo, useState } from "react";
import { useParams, useLocation } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, XCircle, CheckCircle2, Loader2 } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CurrencyInput } from "@/components/CurrencyInput";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { ApiError, apiRequest, newIdempotencyKey, queryClient as qc } from "@/lib/queryClient";
import { formatNaira, toAmount } from "@/lib/format";
import { toUserMessage } from "@/lib/errors";
import { useToast } from "@/hooks/use-toast";
import {
  PULSEGIFTS_NAME,
  amountOptionsFor,
  describeIdempotencyConflict,
  describeVoucherPurchase,
  formatPlainNaira,
  validateVoucherAmount,
  type VoucherProduct,
  type VoucherPurchaseResponse,
} from "@/lib/giftCards";

type Step = "amount" | "review" | "pin" | "processing" | "result" | "conflict";

export default function GiftCardBuy() {
  const params = useParams<{ code?: string }>();
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const productCode = decodeURIComponent(params.code ?? "");

  const [step, setStep] = useState<Step>("amount");
  const [amountText, setAmountText] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [result, setResult] = useState<VoucherPurchaseResponse | null>(null);
  const [conflict, setConflict] = useState<{ title: string; message: string } | null>(null);

  /*
   * Minted ONCE per page visit, not per attempt. A key regenerated per attempt turns a retry after a
   * timeout into a second purchase — for a gift card, paying twice for one code.
   */
  const [idempotencyKey] = useState(() => newIdempotencyKey());

  const catalogueQ = useQuery<{ products: VoucherProduct[] }>({
    queryKey: ["/api/vouchers/catalogue"],
    staleTime: 10 * 60 * 1000,
    refetchInterval: false,
    retry: 1,
  });

  const walletQ = useQuery<{ balance?: string | number }>({ queryKey: ["/api/wallet"] });

  const product = useMemo(
    () => (catalogueQ.data?.products ?? []).find((p) => p.code === productCode) ?? null,
    [catalogueQ.data, productCode],
  );

  const amount = toAmount(amountText);
  const picker = product ? amountOptionsFor(product) : null;
  const validity = product ? validateVoucherAmount(product, amount) : { ok: false, message: null };

  const mutation = useMutation({
    mutationFn: async (auth: { pin?: string; webauthnAuthorization?: string } = {}) => {
      const res = await apiRequest(
        "POST",
        "/api/vouchers/purchase",
        {
          productCode,
          amount: String(amount),
          ...(auth.pin ? { pin: auth.pin } : {}),
          ...(auth.webauthnAuthorization ? { webauthnAuthorization: auth.webauthnAuthorization } : {}),
        },
        { idempotencyKey },
      );
      return (await res.json()) as VoucherPurchaseResponse;
    },
    onSuccess: (body) => {
      /*
       * BOTH 201 and 202 land here — `apiRequest` only throws for `!res.ok` — so the branch is on the
       * body's `status`, not on the HTTP code.
       */
      setResult(body);
      setStep("result");
      invalidate();
    },
    onError: (e: unknown) => {
      const code = e instanceof ApiError ? e.code : undefined;

      /*
       * A refused repeat. Checked BEFORE the refunded branch because both are 409 and only this one must
       * not offer another attempt.
       */
      const refused = describeIdempotencyConflict(code);
      if (refused) {
        setConflict(refused);
        setStep("conflict");
        invalidate();
        return;
      }

      // A wrong PIN keeps the modal open so the customer can correct it.
      if (code === "WRONG_PIN" || code === "PIN_INVALID" || code === "PIN_REQUIRED") {
        setPinError(toUserMessage(e, "bill"));
        const left = (e as any)?.data?.attemptsLeft;
        setPinAttemptsLeft(typeof left === "number" ? left : null);
        setStep("pin");
        return;
      }

      /*
       * The voucher route's own refund reply. `data` is the whole JSON body, so the outcome the server
       * described is rendered rather than a generic failure.
       */
      const body = e instanceof ApiError ? (e.data as VoucherPurchaseResponse | undefined) : undefined;
      if (e instanceof ApiError && e.status === 409 && body?.status) {
        setResult(body);
        setStep("result");
        invalidate();
        return;
      }

      setStep("review");
      toast({
        title: "Could not buy that gift card",
        description: toUserMessage(e, "bill"),
        variant: "destructive",
      });
      invalidate();
    },
  });

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
    queryClient.invalidateQueries({ queryKey: ["/api/vouchers"] });
  }

  function submitPurchase(pin?: string, webauthnAuthorization?: string) {
    setStep("processing");
    mutation.mutate({ pin, webauthnAuthorization });
  }

  // ── A refused repeat ───────────────────────────────────────────────────────

  if (step === "conflict" && conflict) {
    return (
      <Layout title={conflict.title} onBack={() => navigate("/gift-cards")}>
        <div className="mx-auto w-full max-w-lg space-y-4">
          <Card className="space-y-3 p-card text-center">
            <Clock className="mx-auto h-10 w-10 text-muted-foreground" aria-hidden="true" />
            <p className="text-heading text-foreground">{conflict.title}</p>
            <p className="text-body text-muted-foreground">{conflict.message}</p>
          </Card>
          {/* One action, and deliberately not "try again". */}
          <Button block onClick={() => navigate("/gift-cards")} data-testid="button-see-gift-cards">
            See my gift cards
          </Button>
        </div>
      </Layout>
    );
  }

  // ── The outcome ────────────────────────────────────────────────────────────

  if (step === "result" && result) {
    const described = describeVoucherPurchase(result);
    const Icon =
      described.outcome === "issued" ? CheckCircle2 : described.outcome === "refunded" ? XCircle : Clock;
    const iconTone =
      described.outcome === "issued"
        ? "text-foreground"
        : described.outcome === "refunded"
          ? "text-destructive"
          : "text-muted-foreground";

    return (
      <Layout title={described.title} onBack={() => navigate("/gift-cards")}>
        <div className="mx-auto w-full max-w-lg space-y-4">
          <Card className="space-y-3 p-card text-center" data-testid={`text-result-${described.outcome}`}>
            <Icon className={`mx-auto h-10 w-10 ${iconTone}`} aria-hidden="true" />
            <p className="text-heading text-foreground">{described.title}</p>
            <p className="text-body text-muted-foreground">{described.message}</p>
            {result.amount !== undefined && result.amount !== null && (
              /* The server's figure, not the form's. */
              <p className="text-title text-foreground">{formatNaira(result.amount)}</p>
            )}
          </Card>

          {described.canViewCode && result.orderId ? (
            <Button block onClick={() => navigate(`/gift-cards/${result.orderId}`)} data-testid="button-see-code">
              See my code
            </Button>
          ) : (
            <Button block variant="outline" onClick={() => navigate("/gift-cards")}>
              Done
            </Button>
          )}
        </div>
      </Layout>
    );
  }

  // ── Processing ─────────────────────────────────────────────────────────────

  if (step === "processing") {
    return (
      <Layout title="Buying gift card" hideBack>
        <div className="mx-auto flex w-full max-w-lg flex-col items-center gap-3 py-16 text-center">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" aria-hidden="true" />
          <p className="text-body-strong text-foreground">Buying your gift card…</p>
          <p className="text-label text-muted-foreground">
            This can take a few seconds. Please do not close this page.
          </p>
        </div>
      </Layout>
    );
  }

  // ── Review ─────────────────────────────────────────────────────────────────

  /*
   * `"pin"` renders the REVIEW behind the modal, not the amount picker.
   *
   * The step machine reaches `pin` from `review`, so falling through to the amount screen would put the
   * customer's own form behind a PIN prompt — asking them to authorise a payment while the thing on
   * screen is the editable figure rather than the summary they just agreed to.
   */
  if ((step === "review" || step === "pin") && product && amount !== null) {
    return (
      <Layout title="Confirm purchase" onBack={() => setStep("amount")}>
        <div className="mx-auto w-full max-w-lg space-y-4">
          <Card className="divide-y divide-border p-0">
            <Row label="Gift card" value={product.name} />
            <Row label="Card value" value={formatNaira(amount)} />
            {/*
              * Named explicitly. A customer authorising a debit should not have to infer which balance it
              * leaves from, and there is exactly one: the main PulsePay wallet.
              */}
            <Row label="Paying from" value="PulsePay wallet" />
            <Row
              label="Amount to be deducted"
              value={formatNaira(amount)}
              emphasis
              testId="text-amount-to-deduct"
            />
          </Card>

          <p className="px-1 text-label text-muted-foreground">
            Your code is kept in the app and shown only after you confirm your PIN. Anyone who has the code
            and PIN can spend it, so treat it like cash.
          </p>

          <Button
            block
            onClick={() => {
              setPinError(null);
              setPinAttemptsLeft(null);
              setStep("pin");
            }}
            data-testid="button-confirm-purchase"
          >
            Confirm and pay
          </Button>
        </div>

        {step === "pin" && (
          <PinVerifyModal
            open
            onClose={() => {
              setStep("review");
              setPinError(null);
            }}
            pinError={pinError}
            attemptsLeft={pinAttemptsLeft}
            onVerified={(pin) => submitPurchase(pin)}
            webauthnScope="voucher_purchase"
            onWebauthnAuthorized={(nonce) => submitPurchase(undefined, nonce)}
            loading={mutation.isPending}
          />
        )}
      </Layout>
    );
  }

  // ── Amount ─────────────────────────────────────────────────────────────────

  return (
    <Layout title={product?.name ?? PULSEGIFTS_NAME} onBack={() => navigate("/gift-cards")}>
      <div className="mx-auto w-full max-w-lg space-y-5">
        {catalogueQ.isLoading && (
          <Card className="p-card">
            <p className="text-label text-muted-foreground">Loading…</p>
          </Card>
        )}

        {!catalogueQ.isLoading && !product && (
          <Card className="space-y-1 p-card">
            <p className="text-body-strong text-foreground">This gift card is not available</p>
            <p className="text-label text-muted-foreground">
              Nothing has been charged. Please choose another one.
            </p>
          </Card>
        )}

        {product && picker && (
          <>
            {picker.options.length > 0 && (
              <div className="space-y-2">
                <p className="px-1 text-overline text-muted-foreground">
                  {picker.allowsCustomAmount ? "Popular amounts" : "Available amounts"}
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {picker.options.map((value) => (
                    <Button
                      key={value}
                      type="button"
                      variant={amount === value ? "default" : "outline"}
                      onClick={() => setAmountText(String(value))}
                      data-testid={`button-amount-${value}`}
                    >
                      {formatPlainNaira(value)}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {picker.allowsCustomAmount && (
              <div className="space-y-2">
                <p className="px-1 text-overline text-muted-foreground">Or enter an amount</p>
                <CurrencyInput
                  value={amountText}
                  onChangeValue={setAmountText}
                  error={amount !== null && !validity.ok ? (validity.message ?? undefined) : undefined}
                  data-testid="input-gift-card-amount"
                />
                {(picker.min !== null || picker.max !== null) && (
                  <p className="px-1 text-caption text-muted-foreground">
                    {picker.min !== null && picker.max !== null
                      ? `Between ${formatPlainNaira(picker.min)} and ${formatPlainNaira(picker.max)}`
                      : picker.min !== null
                        ? `From ${formatPlainNaira(picker.min)}`
                        : `Up to ${formatPlainNaira(picker.max!)}`}
                  </p>
                )}
              </div>
            )}

            <Card className="p-card">
              <p className="text-label text-muted-foreground">
                Paying from your PulsePay wallet
                {walletQ.data?.balance !== undefined && (
                  <> · balance {formatNaira(walletQ.data.balance)}</>
                )}
              </p>
            </Card>

            <Button
              block
              disabled={!validity.ok}
              onClick={() => setStep("review")}
              data-testid="button-continue"
            >
              Continue
            </Button>
          </>
        )}
      </div>

    </Layout>
  );
}

function Row({
  label,
  value,
  emphasis = false,
  testId,
}: {
  label: string;
  value: string;
  emphasis?: boolean;
  testId?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-card py-3.5">
      <span className="text-label text-muted-foreground">{label}</span>
      <span
        className={emphasis ? "text-body-strong text-foreground" : "text-body text-foreground"}
        data-testid={testId}
      >
        {value}
      </span>
    </div>
  );
}
