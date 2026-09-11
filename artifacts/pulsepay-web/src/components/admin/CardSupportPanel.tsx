/**
 * Card support: find the customer, read the charge, act on it.
 *
 * ## Why this screen had to exist
 *
 * Every endpoint below was already built, gated and audited — and NOTHING rendered them. The queries
 * and the reversal mutation sat in `Admin.tsx` as declared-but-never-used code, so the Cards tab
 * showed only `CardReconciliationPanel` (drift and funding mismatches, i.e. the machine's view). A
 * support agent with a customer on the phone about one card charge had no screen at all: they could
 * see that the ledger disagreed with the issuer in aggregate, and nothing about the transaction the
 * customer was actually asking about.
 *
 * `refund-to-card` made that worse rather than better. It is the one action that puts money back on
 * the CARD via the issuer instead of converting it to naira in the wallet, it is finance-gated and
 * idempotent and tested — and it had no button, so the capability existed and nobody could use it.
 *
 * ## What an agent is given, and what they are never given
 *
 * The lookup takes the identifiers a customer can actually read out on a call: their email or phone,
 * the last four digits of the card, a reference from their statement. It does NOT take — and there is
 * nowhere to type — a full card number, a CVV, a card PIN or an OTP. The card objects arrive already
 * masked by `sanitizeCard` on the server, so this component never holds a PAN to leak. Four digits
 * are not unique and that is accepted: several cards come back and the agent confirms which, rather
 * than asking the customer to read out more of their number.
 *
 * ## Why the two money actions are presented as a choice, not a button
 *
 * A card charge can be given back two ways and they are not interchangeable:
 *
 *   • **Refund to the card** — the issuer credits the card, so the money returns where it was spent.
 *     Right for a duplicate charge or a merchant reversal.
 *   • **Reverse to the wallet** — credits naira to the wallet at the historical rate. Right when the
 *     money never really reached the card (a failed funding, an unbacked balance), and the only
 *     option at all once a card is terminated.
 *
 * Picking the wrong one is not a formatting error: it converts a customer's dollars to naira, or
 * tries to fund a dead card. So both are offered with the distinction stated, each requires a typed
 * reason, and each is confirmed. Neither is reachable without the finance role — the server enforces
 * that and will refuse regardless of what this screen renders.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CreditCard, RefreshCw, Search, Undo2, Wallet } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { API_BASE } from "@/lib/queryClient";

/** How the agent is searching. Mirrors the `type` the server accepts. */
const SEARCH_TYPES = [
  { value: "contact", label: "Email or phone", hint: "what the customer reads out" },
  { value: "last4", label: "Card last 4", hint: "never the full number" },
  { value: "rrn", label: "Provider reference / RRN", hint: "from a statement or provider ticket" },
  { value: "txId", label: "Transaction ID", hint: "PulsePay's own id" },
  { value: "cardId", label: "Issuer card ID", hint: "from a webhook or provider ticket" },
  { value: "userId", label: "Customer ID", hint: "internal id" },
] as const;

/** The identifiers the server's `type` parameter accepts. Derived so the two cannot drift. */
type SearchType = (typeof SEARCH_TYPES)[number]["value"];

interface CardRow {
  id: number;
  cardId: string;
  maskedNumber: string | null;
  currency: string | null;
  balance: string;
  status: string;
  provider: string | null;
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

const money = (amount: string | number, currency?: string | null) => {
  const n = Number(amount ?? 0);
  const symbol = currency === "USD" ? "$" : "₦";
  return `${symbol}${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "—";

/** A charge that can still be given back. A CREDIT or an already-reversed row cannot. */
const isRefundable = (tx: TxRow) =>
  (tx.type === "DEBIT" || tx.type === "FEE") && !tx.reversedAt;

export function CardSupportPanel({ active }: { active: boolean }) {
  const { toast } = useToast();

  const [searchType, setSearchType] = useState<SearchType>("contact");
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");

  /** Which action is being confirmed, and the reason being typed for it. */
  const [pending, setPending] = useState<
    { kind: "refund-to-card" | "reverse-to-wallet"; tx: TxRow } | null
  >(null);
  const [reason, setReason] = useState("");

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
    // Only once the agent has actually submitted, and only on this tab.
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
        <CreditCard className="w-4 h-4 text-indigo-500" />
        <div className="min-w-0">
          <h3 className="font-bold text-sm">Card Support</h3>
          <p className="text-micro text-muted-foreground">
            Find a customer's card and act on a single charge. Never asks for a full card number, CVV, PIN or OTP.
          </p>
        </div>
      </div>

      {/* ── Lookup ─────────────────────────────────────────────────────────── */}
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

      {/* ── Results ────────────────────────────────────────────────────────── */}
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
          {/* Cards */}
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
                      {c.currency || "—"} · {c.provider || "—"} · card {c.cardId.slice(0, 10)}… · opened {when(c.createdAt)}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-bold tabular-nums">{money(c.balance, c.currency)}</p>
                    <p className={`text-micro font-semibold ${c.status === "active" ? "text-emerald-600" : "text-amber-600"}`}>
                      {c.status}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Disputes, when there are any — an open dispute changes what an agent should do next. */}
          {(search.data!.disputes?.length ?? 0) > 0 && (
            <div className="p-4">
              <p className="text-micro font-bold text-muted-foreground uppercase tracking-wide mb-2">
                Open disputes ({search.data!.disputes.length})
              </p>
              <div className="space-y-1.5">
                {search.data!.disputes.map((d) => (
                  <div key={d.id} className="text-xs flex items-center gap-2 p-2 rounded-lg bg-amber-50 dark:bg-amber-900/10">
                    <span className="font-bold text-amber-700 dark:text-amber-400">{d.status}</span>
                    <span className="text-muted-foreground truncate">{d.reason}</span>
                    {d.txId && <span className="text-micro text-muted-foreground ml-auto shrink-0">tx #{d.txId}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Transactions */}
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
                        <p className="text-micro text-amber-600 font-semibold">
                          Already given back {when(tx.reversedAt)} — it cannot be refunded twice.
                        </p>
                      )}
                    </div>
                    <p className={`text-sm font-bold tabular-nums shrink-0 ${tx.type === "CREDIT" ? "text-emerald-600" : ""}`}>
                      {tx.type === "CREDIT" ? "+" : "−"}{money(tx.amount, tx.currency)}
                    </p>
                  </div>

                  {/*
                    The two ways back, offered together with the distinction stated — see the module
                    docblock. Absent entirely once the charge has been given back, so the same money
                    cannot be returned twice from this screen (the server refuses it too).
                  */}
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

      {/* ── Confirm, with a reason ─────────────────────────────────────────── */}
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
              // A reason is mandatory: it is what an auditor reads months later, and the server
              // rejects the request without one anyway.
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
