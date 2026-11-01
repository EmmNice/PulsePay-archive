import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronRight, X } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Skeleton } from "@/components/ui/skeleton";

/*
 * Full activity of one card for support: payments, credits, fees and reversals with every
 * merchant/provider field; declines with the issuer's reason; withdrawals; freezes and who did
 * them; issuance; disputes and reversals. One timeline, newest first, each row expandable to
 * show every field the server holds (never PAN, CVV or PIN, which the server strips).
 */

type Kind = "transaction" | "decline" | "withdrawal" | "lifecycle" | "dispute" | "reversal" | "issuance";

interface Activity {
  card: Record<string, any>;
  owner: { id: string; firstName: string | null; lastName: string | null } | null;
  summary: { spent: number | null; credited: number | null; fees: number | null; declines: number | null; withdrawals: number | null };
  transactions: any[] | { error: string };
  declines: any[] | { error: string };
  withdrawals: any[] | { error: string };
  lifecycle: any[] | { error: string };
  disputes: any[] | { error: string };
  reversals: any[] | { error: string };
  issuance: any[] | { error: string };
}

interface Entry {
  kind: Kind;
  key: string;
  at: string | null;
  title: string;
  subtitle: string;
  amount: string | null;
  tone: "neutral" | "good" | "bad" | "warn";
  raw: Record<string, any>;
}

const KIND_LABEL: Record<Kind, string> = {
  transaction: "Payments & credits",
  decline: "Declines",
  withdrawal: "Withdrawals",
  lifecycle: "Freeze / unfreeze",
  dispute: "Disputes",
  reversal: "Reversals",
  issuance: "Issuance",
};

const money = (amount: unknown, currency?: string | null) => {
  if (amount === null || amount === undefined || amount === "") return "—";
  const n = Number(amount);
  const symbol = currency === "USD" ? "$" : currency === "NGN" || !currency ? "₦" : `${currency} `;
  return `${symbol}${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "medium" }) : "—";

const rowsOf = (v: any[] | { error: string } | undefined): any[] => (Array.isArray(v) ? v : []);
const errorOf = (v: any[] | { error: string } | undefined): string | null => (v && !Array.isArray(v) ? v.error : null);

export function buildCardTimeline(a: Activity): Entry[] {
  const out: Entry[] = [];
  for (const t of rowsOf(a.transactions)) {
    const sign = t.type === "CREDIT" || t.type === "REVERSAL" ? "+" : "−";
    out.push({
      kind: "transaction",
      key: `tx-${t.id}`,
      at: t.createdAt,
      title: t.merchantName || t.description || t.type,
      subtitle: [
        `#${t.id}`,
        t.type,
        t.status,
        t.merchantCity || t.merchantCountry ? [t.merchantCity, t.merchantCountry].filter(Boolean).join(", ") : null,
        t.isRecurring ? "recurring" : null,
        t.reversedAt ? `given back ${when(t.reversedAt)}` : null,
      ].filter(Boolean).join(" · "),
      // Fees are stored as negative numbers; the sign is shown once, from the type.
      amount: `${sign}${money(Math.abs(Number(t.amount)), t.currency)}`,
      tone: t.status === "FAILED" ? "bad" : t.type === "CREDIT" || t.type === "REVERSAL" ? "good" : "neutral",
      raw: t,
    });
  }
  for (const d of rowsOf(a.declines)) {
    out.push({
      kind: "decline",
      key: `decline-${d.id}`,
      at: d.createdAt,
      title: `Declined${d.merchantName ? ` at ${d.merchantName}` : ""}`,
      subtitle: [d.providerReason || d.category || "no reason given by the issuer", d.billability ? `fee: ${d.billability}` : null]
        .filter(Boolean).join(" · "),
      amount: d.amount !== null && d.amount !== undefined ? money(d.amount, d.currency) : null,
      tone: "bad",
      raw: d,
    });
  }
  for (const w of rowsOf(a.withdrawals)) {
    out.push({
      kind: "withdrawal",
      key: `wd-${w.id}`,
      at: w.createdAt,
      title: "Withdrawal to wallet",
      subtitle: [w.status, w.netNgn ? `wallet got ${money(w.netNgn, "NGN")}` : null, w.failureReason].filter(Boolean).join(" · "),
      amount: `−${money(w.amount, w.currency)}`,
      tone: w.status === "CONFIRMED" ? "neutral" : w.status === "FAILED" || w.status === "REVERSED" ? "bad" : "warn",
      raw: w,
    });
  }
  for (const l of rowsOf(a.lifecycle)) {
    out.push({
      kind: "lifecycle",
      key: `lc-${l.id}`,
      at: l.createdAt,
      title: `${l.action}: ${l.previousStatus} → ${l.newStatus}`,
      subtitle: [l.actorLabel || l.actorType, l.reason, l.note, l.providerOutcome ? `issuer: ${l.providerOutcome}` : null].filter(Boolean).join(" · "),
      amount: null,
      tone: l.providerOutcome === "FAILED" ? "bad" : "warn",
      raw: l,
    });
  }
  for (const d of rowsOf(a.disputes)) {
    out.push({
      kind: "dispute",
      key: `dsp-${d.id}`,
      at: d.createdAt,
      title: `Dispute ${d.status}`,
      subtitle: [d.reason, d.txId ? `tx #${d.txId}` : null].filter(Boolean).join(" · "),
      amount: null,
      tone: "warn",
      raw: d,
    });
  }
  for (const r of rowsOf(a.reversals)) {
    out.push({
      kind: "reversal",
      key: `rev-${r.id}`,
      at: r.executedAt || r.proposedAt,
      title: `Ledger reversal ${r.status}`,
      subtitle: [r.reason, r.blockedReason].filter(Boolean).join(" · "),
      amount: money(r.amount, r.currency),
      tone: "warn",
      raw: r,
    });
  }
  for (const i of rowsOf(a.issuance)) {
    out.push({
      kind: "issuance",
      key: `iss-${i.id}`,
      at: i.createdAt,
      title: `Card issuance ${i.status}`,
      subtitle: [i.network, i.currency, i.lastErrorCode, i.resolutionAction].filter(Boolean).join(" · "),
      amount: i.issuanceFeeNgn ? `fee ${money(i.issuanceFeeNgn, "NGN")}` : null,
      tone: "neutral",
      raw: i,
    });
  }
  return out.sort((x, y) => new Date(y.at ?? 0).getTime() - new Date(x.at ?? 0).getTime());
}

function Field({ k, v }: { k: string; v: unknown }) {
  if (v === null || v === undefined || v === "") return null;
  const text = typeof v === "object" ? JSON.stringify(v) : String(v);
  return (
    <div className="flex gap-2 text-micro">
      <span className="text-muted-foreground w-44 shrink-0">{k}</span>
      <span className="font-mono break-all">{text}</span>
    </div>
  );
}

export function CardActivityPanel({ cardId, onClose }: { cardId: string; onClose: () => void }) {
  const [filter, setFilter] = useState<Kind | "all">("all");
  const [open, setOpen] = useState<string | null>(null);

  const q = useQuery<Activity>({
    queryKey: [`/api/admin/card-support/cards/${encodeURIComponent(cardId)}/activity`],
    queryFn: async () => (await apiRequest("GET", `/api/admin/card-support/cards/${encodeURIComponent(cardId)}/activity`)).json(),
    refetchInterval: false,
  });

  const timeline = useMemo(() => (q.data ? buildCardTimeline(q.data) : []), [q.data]);
  const shown = filter === "all" ? timeline : timeline.filter((e) => e.kind === filter);
  const errors = q.data
    ? (["transactions", "declines", "withdrawals", "lifecycle", "disputes", "reversals", "issuance"] as const)
        .map((k) => errorOf(q.data![k]))
        .filter(Boolean)
    : [];

  return (
    <div className="p-4 border-t border-border/60 bg-muted/20 space-y-3" data-testid="card-activity-panel">
      <div className="flex items-center gap-2">
        <p className="text-sm font-bold">Full card activity</p>
        {q.data?.card && (
          <span className="text-micro text-muted-foreground">
            {q.data.card.maskedNumber} · {q.data.card.currency} · issuer {q.data.card.issuer} · {q.data.card.status}
            {q.data.owner ? ` · ${[q.data.owner.firstName, q.data.owner.lastName].filter(Boolean).join(" ")}` : ""}
          </span>
        )}
        <button onClick={onClose} className="ml-auto text-muted-foreground hover:text-foreground" aria-label="Close activity">
          <X className="w-4 h-4" />
        </button>
      </div>

      {q.isLoading ? (
        <Skeleton className="h-32 rounded-xl" />
      ) : q.isError ? (
        <p className="text-xs text-destructive flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5" /> {(q.error as Error).message}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {[
              ["Balance", money(q.data!.card.balance, q.data!.card.currency)],
              ["Spent", money(q.data!.summary.spent, q.data!.card.currency)],
              ["Credited", money(q.data!.summary.credited, q.data!.card.currency)],
              ["Fees", money(q.data!.summary.fees, q.data!.card.currency)],
              ["Declines", String(q.data!.summary.declines ?? "—")],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl bg-card border border-border/50 p-2.5">
                <p className="text-sm font-bold tabular-nums">{value}</p>
                <p className="text-micro text-muted-foreground">{label}</p>
              </div>
            ))}
          </div>
          {q.data!.card.freezeReason && (
            <p className="text-micro text-warning">Frozen: {q.data!.card.freezeReason} {q.data!.card.frozenAt ? `since ${when(q.data!.card.frozenAt)}` : ""}</p>
          )}
          {errors.length > 0 && <p className="text-micro text-destructive">Some sections could not be loaded: {errors.join("; ")}.</p>}

          <div className="flex flex-wrap gap-1.5">
            {(["all", ...Object.keys(KIND_LABEL)] as Array<Kind | "all">).map((k) => {
              const n = k === "all" ? timeline.length : timeline.filter((e) => e.kind === k).length;
              return (
                <button
                  key={k}
                  onClick={() => setFilter(k)}
                  className={`text-micro px-2.5 py-1 rounded-full font-semibold ${filter === k ? "bg-primary-fill text-primary-foreground" : "bg-muted text-muted-foreground"}`}
                >
                  {k === "all" ? "Everything" : KIND_LABEL[k]} ({n})
                </button>
              );
            })}
          </div>

          <div className="space-y-1.5 max-h-[560px] overflow-y-auto">
            {shown.length === 0 && <p className="text-xs text-muted-foreground">Nothing recorded.</p>}
            {shown.map((e) => (
              <div key={e.key} className="rounded-xl border border-border/50 bg-card">
                <button className="w-full flex items-start gap-2 p-2.5 text-left" onClick={() => setOpen(open === e.key ? null : e.key)}>
                  {open === e.key ? <ChevronDown className="w-3.5 h-3.5 mt-0.5" /> : <ChevronRight className="w-3.5 h-3.5 mt-0.5" />}
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-semibold truncate ${e.tone === "bad" ? "text-destructive" : e.tone === "warn" ? "text-warning" : ""}`}>{e.title}</p>
                    <p className="text-micro text-muted-foreground truncate">{KIND_LABEL[e.kind]} · {when(e.at)} · {e.subtitle}</p>
                  </div>
                  {e.amount && <span className={`text-xs font-bold tabular-nums ${e.tone === "good" ? "text-success" : ""}`}>{e.amount}</span>}
                </button>
                {open === e.key && (
                  <div className="px-3 pb-3 space-y-0.5 border-t border-border/40 pt-2">
                    {Object.entries(e.raw).map(([k, v]) => <Field key={k} k={k} v={v} />)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
