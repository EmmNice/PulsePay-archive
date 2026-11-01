import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CreditCard, RefreshCw, Search, Undo2, Wallet } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { CardActivityPanel } from "./CardActivityPanel";
import { API_BASE } from "@/lib/queryClient";

const SEARCH_TYPES = [
  { value: "contact", label: "Email or phone", hint: "what the customer reads out" },
  { value: "last4", label: "Card last 4", hint: "never the full number" },
  { value: "rrn", label: "Provider reference / RRN", hint: "from a statement or provider ticket" },
  { value: "txId", label: "Transaction ID", hint: "PulsePay's own id" },
  { value: "cardId", label: "Issuer card ID", hint: "from a webhook or provider ticket" },
  { value: "userId", label: "Customer ID", hint: "internal id" },
] as const;

type SearchType = (typeof SEARCH_TYPES)[number]["value"];

interface CardRow {
  id: number;
  cardId: string;
  maskedNumber: string | null;
  currency: string | null;
  balance: string;
  status: string;
  provider: string | null;
  issuer?: string;
  userId: string;
  createdAt: string | null;
}

interface TxRow {
  id: number;
  cardId: string;
  userId: string;
  amount: string;
  currency: string;
  type: string;
  status: string;
  description: string | null;
  providerRef: string | null;
  reversedAt: string | null;
  createdAt: string | null;
  merchantName?: string | null;
}

interface DisputeRow {
  id: number;
  txId: number | null;
  status: string;
  reason: string;
  rrn: string | null;
  createdAt: string | null;
}

interface IssuanceReviewRow {
  issuanceId: string;
  userId: string;
  provider: string;
  currency: string;
  status: "OUTCOME_UNKNOWN" | "NEEDS_REVIEW";
  issuanceFeeNgn: number;
  providerCardId: string | null;
  lastErrorCode: string | null;
  reason: string | null;
  updatedAt: string | null;
}

const money = (amount: string | number, currency?: string | null) => {
  const n = Number(amount ?? 0);
  const symbol = currency === "USD" ? "$" : "₦";
  return `${symbol}${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "—";

const isRefundable = (tx: TxRow) =>
  (tx.type === "DEBIT" || tx.type === "FEE") && !tx.reversedAt;

export function CardSupportPanel({ active }: { active: boolean }) {
  const { toast } = useToast();

  const [searchType, setSearchType] = useState<SearchType>("contact");
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");

  const [pending, setPending] = useState<
    { kind: "refund-to-card" | "reverse-to-wallet"; tx: TxRow } | null
  >(null);
  const [reason, setReason] = useState("");
  const [activityCardId, setActivityCardId] = useState<string | null>(null);
  const [issuanceInputs, setIssuanceInputs] = useState<Record<string, { providerCardId: string; attested: boolean }>>({});

  const issuanceReviews = useQuery<{ count: number; attempts: IssuanceReviewRow[] }>({
    queryKey: ["/api/admin/card-issuances/review"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/card-issuances/review")).json(),
    enabled: active,
    staleTime: 0,
    refetchInterval: active ? 30_000 : false,
  });

  const resolveIssuance = useMutation({
    mutationFn: async (args: { attempt: IssuanceReviewRow; action: "link" | "refund" }) => {
      const input = issuanceInputs[args.attempt.issuanceId] ?? { providerCardId: "", attested: false };
      const body = args.action === "link"
        ? { providerCardId: input.providerCardId.trim(), provider: args.attempt.provider, reason: "PROVIDER_CARD_CONFIRMED" }
        : { providerDidNotIssue: input.attested, reason: "PROVIDER_CONFIRMED_NOT_ISSUED" };
      const endpoint = args.action === "link"
        ? `/api/admin/card-issuances/${args.attempt.issuanceId}/link-card`
        : `/api/admin/card-issuances/${args.attempt.issuanceId}/refund`;
      return (await apiRequest("POST", endpoint, body)).json();
    },
    onSuccess: () => {
      toast({ title: "Issuance review resolved" });
      void issuanceReviews.refetch();
    },
    onError: (error: any) => toast({ title: "Resolution failed", description: error.message, variant: "destructive" }),
  });

  const search = useQuery<{ transactions: TxRow[]; cards: CardRow[]; disputes: DisputeRow[] }>({
    queryKey: ["/api/admin/card-support/search", query, searchType],
    queryFn: async () => {
      const r = await fetch(
        `${API_BASE}/api/admin/card-support/search?q=${encodeURIComponent(query)}&type=${searchType}`,
        { credentials: "include" },
      );
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        throw new Error(e.message || "Search failed");
      }
      return r.json();
    },
    enabled: active && query.trim().length >= 3,
    retry: false,
  });

  const done = (title: string) => {
    setPending(null);
    setReason("");
    void search.refetch();
    toast({ title });
  };

  const refundToCard = useMutation({
    mutationFn: async ({ txId, reason }: { txId: number; reason: string }) => {
      const r = await apiRequest("POST", `/api/admin/card-transactions/${txId}/refund-to-card`, { reason });
      return r.json();
    },
    onSuccess: (data: any) => done(data?.message || "Refunded to the card"),
    onError: (e: any) =>
      toast({ title: "Refund failed", description: e.message, variant: "destructive" }),
  });

  const reverseToWallet = useMutation({
    mutationFn: async ({ txId, reason }: { txId: number; reason: string }) => {
      const r = await apiRequest("POST", `/api/admin/card-transactions/${txId}/reverse`, { reason });
      return r.json();
    },
    onSuccess: (data: any) => done(data?.message || "Credited to the wallet"),
    onError: (e: any) =>
      toast({ title: "Reversal failed", description: e.message, variant: "destructive" }),
  });

  const busy = refundToCard.isPending || reverseToWallet.isPending;
  const selected = SEARCH_TYPES.find((t) => t.value === searchType);

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden" data-testid="card-support-panel">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <CreditCard className="w-4 h-4 text-info" />
        <div className="min-w-0">
          <h3 className="font-bold text-sm">Card Support</h3>
          <p className="text-micro text-muted-foreground">
            Find a customer's card and act on a single charge. Never asks for a full card number, CVV, PIN or OTP.
          </p>
        </div>
      </div>

      <div className="p-4 border-b border-border/50 space-y-3" data-testid="issuance-review-queue">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold uppercase tracking-wide">Issuance review queue</p>
            <p className="text-micro text-muted-foreground">Ambiguous outcomes are never retried or refunded automatically. Verify the issuer first.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void issuanceReviews.refetch()} disabled={issuanceReviews.isFetching}>
            <RefreshCw className={`w-3 h-3 ${issuanceReviews.isFetching ? "animate-spin" : ""}`} /> Refresh
          </Button>
        </div>
        {issuanceReviews.isLoading ? (
          <Skeleton className="h-20 rounded-xl" />
        ) : issuanceReviews.isError ? (
          <p className="text-xs text-destructive">The issuance review queue could not be loaded.</p>
        ) : (issuanceReviews.data?.attempts.length ?? 0) === 0 ? (
          <p className="text-xs text-muted-foreground">No card issuances need operator review.</p>
        ) : (
          <div className="space-y-3">
            {issuanceReviews.data!.attempts.map((attempt) => {
              const values = issuanceInputs[attempt.issuanceId] ?? { providerCardId: "", attested: false };
              const update = (patch: Partial<typeof values>) => setIssuanceInputs((current) => ({ ...current, [attempt.issuanceId]: { ...values, ...patch } }));
              return (
                <div key={attempt.issuanceId} className="p-3 rounded-xl border border-warning/30 bg-warning-surface/30 space-y-2" data-testid={`issuance-review-${attempt.issuanceId}`}>
                  <div className="flex flex-wrap justify-between gap-2 text-xs">
                    <div><span className="font-bold">{attempt.status}</span> · {attempt.currency} · {attempt.provider}</div>
                    <div className="font-mono text-micro">{attempt.issuanceId}</div>
                  </div>
                  <p className="text-micro text-muted-foreground">Customer {attempt.userId} · fee {money(attempt.issuanceFeeNgn, "NGN")} · {attempt.lastErrorCode ?? "review required"}</p>
                  <input value={values.providerCardId} onChange={(event) => update({ providerCardId: event.target.value })} placeholder="Confirmed provider card ID (never enter PAN)" className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm" />
                  <p className="text-micro text-muted-foreground">Resolution reasons are controlled audit codes; free-text customer details are not collected.</p>
                  <label className="flex items-center gap-2 text-micro text-muted-foreground">
                    <input type="checkbox" checked={values.attested} onChange={(event) => update({ attested: event.target.checked })} />
                    I checked the provider and attest that no card was issued (required for refund).
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={resolveIssuance.isPending || !values.providerCardId.trim()} onClick={() => resolveIssuance.mutate({ attempt, action: "link" })}>Link confirmed card</Button>
                    <Button size="sm" variant="destructive" disabled={resolveIssuance.isPending || !values.attested} onClick={() => resolveIssuance.mutate({ attempt, action: "refund" })}>Approve attested refund</Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {}
      <div className="p-4 border-b border-border/50 space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {SEARCH_TYPES.map((t) => (
            <button
              key={t.value}
              onClick={() => setSearchType(t.value)}
              className={`text-micro px-2.5 py-1 rounded-full font-semibold transition-colors ${
                searchType === t.value
                  ? "bg-primary-fill text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-muted/70"
              }`}
              data-testid={`btn-card-search-type-${t.value}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") setQuery(input); }}
              placeholder={selected ? `${selected.label} — ${selected.hint}` : "Search"}
              className="w-full h-9 pl-8 pr-3 rounded-lg border border-input bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
              data-testid="input-card-support-search"
            />
          </div>
          <Button size="sm" onClick={() => setQuery(input)} disabled={input.trim().length < 3} className="rounded-lg text-xs px-4">
            Search
          </Button>
        </div>
        {input.trim().length > 0 && input.trim().length < 3 && (
          <p className="text-micro text-muted-foreground">Enter at least 3 characters.</p>
        )}
      </div>

      {}
      {!query ? (
        <div className="p-8 text-center">
          <Search className="w-8 h-8 mx-auto mb-2 text-muted-foreground/30" />
          <p className="text-sm text-muted-foreground">Search for a customer to begin.</p>
        </div>
      ) : search.isLoading ? (
        <div className="p-4 space-y-2">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
      ) : search.isError ? (
        <div className="p-5 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-destructive mt-0.5 shrink-0" />
          <div>
            <p className="text-sm font-semibold text-destructive">{(search.error as Error).message}</p>
            <button onClick={() => void search.refetch()} className="text-micro text-primary font-semibold hover:underline mt-1">
              Try again
            </button>
          </div>
        </div>
      ) : (search.data?.cards.length ?? 0) === 0 && (search.data?.transactions.length ?? 0) === 0 ? (
        <div className="p-8 text-center">
          <p className="text-sm text-muted-foreground">
            Nothing matched that {selected?.label.toLowerCase()}.
          </p>
          <p className="text-micro text-muted-foreground mt-1">
            Check the identifier with the customer, or try a different one.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border/40">
          {}
          <div className="p-4">
            <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-2">
              Cards ({search.data!.cards.length})
            </p>
            <div className="space-y-2">
              {search.data!.cards.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-muted/30" data-testid={`card-row-${c.id}`}>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold font-mono">{c.maskedNumber || "•••• ????"}</p>
                    <p className="text-micro text-muted-foreground">
                      {c.currency || "—"} · issuer {c.issuer || "—"} · card {c.cardId.slice(0, 10)}… · opened {when(c.createdAt)}
                    </p>
                    <button
                      onClick={() => setActivityCardId(activityCardId === c.cardId ? null : c.cardId)}
                      className="text-micro text-primary font-semibold hover:underline mt-1"
                      data-testid={`btn-card-activity-${c.id}`}
                    >
                      {activityCardId === c.cardId ? "Hide full activity" : "View full activity (payments, declines, withdrawals, freezes)"}
                    </button>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-bold tabular-nums">{money(c.balance, c.currency)}</p>
                    <p className={`text-micro font-semibold ${c.status === "active" ? "text-success" : "text-warning"}`}>
                      {c.status}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {activityCardId && search.data!.cards.some((c) => c.cardId === activityCardId) && (
            <CardActivityPanel cardId={activityCardId} onClose={() => setActivityCardId(null)} />
          )}

          {}
          {(search.data!.disputes?.length ?? 0) > 0 && (
            <div className="p-4">
              <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-2">
                Open disputes ({search.data!.disputes.length})
              </p>
              <div className="space-y-1.5">
                {search.data!.disputes.map((d) => (
                  <div key={d.id} className="text-xs flex items-center gap-2 p-2 rounded-lg bg-warning-surface">
                    <span className="font-bold text-warning">{d.status}</span>
                    <span className="text-muted-foreground truncate">{d.reason}</span>
                    {d.txId && <span className="text-micro text-muted-foreground ml-auto shrink-0">tx #{d.txId}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {}
          <div className="p-4">
            <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-2">
              Card transactions ({search.data!.transactions.length})
            </p>
            <div className="space-y-2">
              {search.data!.transactions.map((tx) => (
                <div key={tx.id} className="p-3 rounded-xl border border-border/50" data-testid={`card-tx-${tx.id}`}>
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold truncate">
                        {tx.merchantName || tx.description || tx.type}
                      </p>
                      <p className="text-micro text-muted-foreground">
                        #{tx.id} · {tx.type} · {tx.status} · {when(tx.createdAt)}
                      </p>
                      {tx.providerRef && (
                        <p className="text-micro text-muted-foreground font-mono truncate">ref {tx.providerRef}</p>
                      )}
                      {tx.reversedAt && (
                        <p className="text-micro text-warning font-semibold">
                          Already given back {when(tx.reversedAt)} — it cannot be refunded twice.
                        </p>
                      )}
                    </div>
                    <p className={`text-sm font-bold tabular-nums shrink-0 ${tx.type === "CREDIT" ? "text-success" : ""}`}>
                      {tx.type === "CREDIT" ? "+" : "−"}{money(tx.amount, tx.currency)}
                    </p>
                  </div>

                  {}
                  {isRefundable(tx) && (
                    <div className="flex flex-wrap gap-2 mt-2.5 pt-2.5 border-t border-border/40">
                      <Button
                        size="sm" variant="outline" disabled={busy}
                        onClick={() => { setPending({ kind: "refund-to-card", tx }); setReason(""); }}
                        className="text-xs rounded-lg gap-1.5"
                        data-testid={`btn-refund-to-card-${tx.id}`}
                      >
                        <CreditCard className="w-3 h-3" /> Refund to card
                      </Button>
                      <Button
                        size="sm" variant="outline" disabled={busy}
                        onClick={() => { setPending({ kind: "reverse-to-wallet", tx }); setReason(""); }}
                        className="text-xs rounded-lg gap-1.5"
                        data-testid={`btn-reverse-to-wallet-${tx.id}`}
                      >
                        <Wallet className="w-3 h-3" /> Reverse to wallet
                      </Button>
                    </div>
                  )}
                </div>
              ))}
              {search.data!.transactions.length === 0 && (
                <p className="text-sm text-muted-foreground">No card transactions for this customer.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {}
      {pending && (
        <div className="p-4 border-t border-border/60 bg-muted/30" data-testid="card-support-confirm">
          <p className="text-sm font-bold">
            {pending.kind === "refund-to-card" ? "Refund to the card" : "Reverse to the wallet"} — {money(pending.tx.amount, pending.tx.currency)}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {pending.kind === "refund-to-card" ? (
              <>
                The issuer credits the card, so the money returns where the customer spent it. Use this
                for a duplicate charge or a merchant reversal. Nothing is recorded unless the provider
                confirms it.
              </>
            ) : (
              <>
                Credits naira to the customer's wallet at the historical rate — this does NOT put money
                back on the card. Use it when the money never really reached the card, or when the card
                is terminated.
              </>
            )}
          </p>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason — recorded on the audit trail"
            className="w-full mt-2.5 h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
            data-testid="input-card-support-reason"
          />
          <div className="flex gap-2 mt-2.5">
            <Button size="sm" variant="outline" className="text-xs rounded-lg" onClick={() => { setPending(null); setReason(""); }} disabled={busy}>
              Cancel
            </Button>
            <Button
              size="sm"
              className="text-xs rounded-lg gap-1.5"
              disabled={busy || reason.trim().length === 0}
              onClick={() => {
                const args = { txId: pending.tx.id, reason: reason.trim() };
                if (pending.kind === "refund-to-card") refundToCard.mutate(args);
                else reverseToWallet.mutate(args);
              }}
              data-testid="btn-card-support-confirm"
            >
              {busy ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Undo2 className="w-3 h-3" />}
              Confirm
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
