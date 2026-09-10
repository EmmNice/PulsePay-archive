import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CreditCard,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  Ticket,
  User,
  Wallet as WalletIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { apiRequest } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { formatNaira } from "@/lib/format";

/**
 * Customer 360 — the operational customer record.
 *
 * An operator finds a customer by ANY identifier they were given (customer ID, account
 * number, phone, email, name, or a transaction/case reference) — never a card number —
 * and sees identity + KYC + wallet + cards + recent transactions + cases + fraud +
 * security in one place. Everything is masked server-side; this component only renders
 * what `/api/admin/customers/:id/profile` returns, and that endpoint never sends a PAN,
 * a secret, or an unmasked contact detail.
 *
 * It can be opened cold (operator searches) or deep-linked with an `initialUserId`
 * (e.g. from the Account Controls desk), so the two surfaces share one record.
 */

const MATCH_LABEL: Record<string, string> = {
  customer_id: "Customer ID",
  account_number: "Account no.",
  phone: "Phone",
  email: "Email",
  name: "Name",
  transaction_reference: "Transaction ref",
  case_reference: "Case ref",
};

interface CustomerMatch {
  userId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  accountNumber: string | null;
  kycTier: number | null;
  riskRating: string | null;
  suspended: boolean;
  matchedOn: string[];
}

export function CustomerProfile({
  initialUserId,
  onOpenCase,
  onOpenTrace,
}: {
  initialUserId?: string | null;
  /** Optional cross-navigation hooks so a case or transaction opens in its own surface. */
  onOpenCase?: (reference: string) => void;
  onOpenTrace?: (txId: number) => void;
}) {
  const [term, setTerm] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [selected, setSelected] = useState<string | null>(initialUserId ?? null);

  const search = useQuery<{ matches: CustomerMatch[] }>({
    queryKey: ["/api/admin/customers/search", submitted],
    enabled: submitted.trim().length > 0,
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/admin/customers/search?q=${encodeURIComponent(submitted.trim())}`,
      );
      return res.json();
    },
  });

  const profile = useQuery<any>({
    // Cache key only — not an endpoint path (the real call is built with the userId below).
    queryKey: ["admin-customer-profile", selected],
    enabled: !!selected,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/admin/customers/${selected}/profile`);
      return res.json();
    },
  });

  return (
    <div className="space-y-4">
      {/* ── Search ─────────────────────────────────────────────────────── */}
      <Card className="p-4">
        <p className="text-sm font-semibold text-foreground">Find a customer</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Search by customer ID, account number, phone, email, name, or a transaction or case
          reference. No card number needed.
        </p>
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setSelected(null);
            setSubmitted(term);
          }}
        >
          <Input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="e.g. 0123456789, ada@example.com, PP-102394…"
            data-testid="input-customer-search"
          />
          <Button type="submit" disabled={!term.trim()} data-testid="btn-customer-search">
            <Search className="mr-1.5 h-4 w-4" /> Search
          </Button>
        </form>

        {search.isFetching && (
          <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Searching…
          </div>
        )}
        {search.data && search.data.matches.length === 0 && !search.isFetching && (
          <p className="mt-3 text-sm text-muted-foreground">No customer matched that.</p>
        )}
        {search.data && search.data.matches.length > 0 && (
          <ul className="mt-3 divide-y divide-border/60 rounded-lg border border-border/60">
            {search.data.matches.map((m) => (
              <li key={m.userId}>
                <button
                  onClick={() => setSelected(m.userId)}
                  className={`flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-muted/50 ${
                    selected === m.userId ? "bg-muted/60" : ""
                  }`}
                  data-testid={`customer-match-${m.userId}`}
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {m.name ?? "Unnamed customer"}
                      {m.suspended && (
                        <Badge variant="destructive" className="ml-2 align-middle">
                          Suspended
                        </Badge>
                      )}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {[m.email, m.phone, m.accountNumber].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    {m.matchedOn.map((r) => (
                      <Badge key={r} variant="muted" className="text-micro">
                        {MATCH_LABEL[r] ?? r}
                      </Badge>
                    ))}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* ── Profile ────────────────────────────────────────────────────── */}
      {selected && profile.isLoading && (
        <div className="flex justify-center py-16">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      )}
      {selected && profile.data && <Profile360 data={profile.data} onOpenCase={onOpenCase} onOpenTrace={onOpenTrace} />}
    </div>
  );
}

function Profile360({
  data,
  onOpenCase,
  onOpenTrace,
}: {
  data: any;
  onOpenCase?: (reference: string) => void;
  onOpenTrace?: (txId: number) => void;
}) {
  const c = data.customer ?? {};
  const name = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.email || c.id;
  return (
    <div className="space-y-4">
      {/* Header */}
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <User className="h-4 w-4 text-muted-foreground" />
              <h3 className="text-base font-bold text-foreground">{name}</h3>
              {c.isSuspended && <Badge variant="destructive">Suspended</Badge>}
              {c.pndRestrictedAt && <Badge variant="warning">PND</Badge>}
            </div>
            <p className="mt-1 font-mono text-xs text-muted-foreground">{c.id}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {[c.email, c.phone, data.accountNumber].filter(Boolean).join(" · ")}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="info">KYC Tier {c.kycTier ?? 0}</Badge>
            {c.riskRating && (
              <Badge variant={c.riskRating === "BLOCKED" || c.riskRating === "HIGH" ? "destructive" : "muted"}>
                Risk: {c.riskRating}
              </Badge>
            )}
            {c.bvnOnFile && <Badge variant="muted">BVN</Badge>}
            {c.ninOnFile && <Badge variant="muted">NIN</Badge>}
          </div>
        </div>
        {/* Counts */}
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat icon={WalletIcon} label="Wallet" value={data.wallet ? formatNaira(Number(data.wallet.balance ?? 0)) : "—"} />
          <Stat icon={CreditCard} label="Cards" value={String(data.counts?.cards ?? 0)} />
          <Stat icon={Ticket} label="Open cases" value={String(data.counts?.openCases ?? 0)} />
          <Stat
            icon={ShieldAlert}
            label="Fraud alerts"
            value={String(data.counts?.fraudAlerts ?? 0)}
            alert={(data.counts?.fraudAlerts ?? 0) > 0}
          />
        </div>
      </Card>

      {/* Cards */}
      <Section title="Cards" icon={CreditCard} empty={!data.cards?.length}>
        {data.cards?.map((card: any) => (
          <div key={card.cardId} className="flex items-center justify-between py-1.5 text-sm">
            <span className="font-mono text-foreground">{card.maskedNumber ?? "••••"}</span>
            <span className="text-muted-foreground">
              {card.cardType} · {card.currency}
            </span>
            <Badge variant={card.status === "active" ? "success" : card.status === "terminated" ? "destructive" : "warning"}>
              {card.status}
            </Badge>
          </div>
        ))}
      </Section>

      {/* Cases */}
      <Section title="Reported cases" icon={Ticket} empty={!data.cases?.length}>
        {data.cases?.map((k: any) => (
          <button
            key={k.reference}
            onClick={() => onOpenCase?.(k.reference)}
            className="flex w-full items-center justify-between gap-3 py-1.5 text-left text-sm hover:opacity-80"
            data-testid={`profile-case-${k.reference}`}
          >
            <span className="min-w-0 truncate">
              <span className="font-mono text-xs text-muted-foreground">{k.reference}</span>{" "}
              <span className="text-foreground">{k.subject}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <Badge variant="muted" className="text-micro">
                {k.customerStatus}
              </Badge>
              <span className="text-micro text-muted-foreground">{k.internalStatus}</span>
            </span>
          </button>
        ))}
      </Section>

      {/* Recent transactions */}
      <Section title="Recent transactions" icon={WalletIcon} empty={!data.recentTransactions?.length}>
        {data.recentTransactions?.map((t: any, i: number) => (
          <div key={t.reference ?? i} className="flex items-center justify-between gap-3 py-1.5 text-sm">
            <span className="min-w-0 truncate">
              <span className="text-foreground">{t.type}</span>{" "}
              <span className="text-micro text-muted-foreground">{formatDate(t.createdAt, "d MMM, h:mm a")}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <span className="text-foreground">{formatNaira(Number(t.amount ?? 0))}</span>
              <Badge variant={t.status === "completed" ? "success" : t.status === "failed" ? "destructive" : "muted"}>
                {t.status}
              </Badge>
            </span>
          </div>
        ))}
      </Section>

      {/* Fraud & security */}
      <Section title="Fraud & security" icon={ShieldAlert} empty={!data.fraudAlerts?.length && !data.securityEvents?.length}>
        {data.fraudAlerts?.map((a: any) => (
          <div key={`f-${a.id}`} className="flex items-center justify-between gap-3 py-1.5 text-sm">
            <span className="text-foreground">
              Fraud {a.decision} · score {a.score}
            </span>
            <span className="flex items-center gap-2">
              {a.review ? (
                <Badge variant="muted">{a.review.outcome}</Badge>
              ) : (
                <Badge variant="warning">Awaiting review</Badge>
              )}
              <span className="text-micro text-muted-foreground">{formatDate(a.createdAt, "d MMM")}</span>
            </span>
          </div>
        ))}
        {data.securityEvents?.slice(0, 10).map((s: any) => (
          <div key={`s-${s.id}`} className="flex items-center justify-between gap-3 py-1.5 text-sm">
            <span className="min-w-0 truncate text-foreground">{s.type.replace(/_/g, " ")}</span>
            <span className="flex items-center gap-2">
              <Badge variant={s.severity === "critical" || s.severity === "high" ? "destructive" : "muted"}>
                {s.severity}
              </Badge>
              {!s.acknowledgedAt && <ShieldCheck className="h-3.5 w-3.5 text-warning" />}
            </span>
          </div>
        ))}
      </Section>
    </div>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
  alert,
}: {
  icon: any;
  label: string;
  value: string;
  alert?: boolean;
}) {
  return (
    <div className={`rounded-lg border p-2.5 ${alert ? "border-destructive/40 bg-destructive/5" : "border-border/60"}`}>
      <div className="flex items-center gap-1.5 text-micro text-muted-foreground">
        <Icon className="h-3.5 w-3.5" /> {label}
      </div>
      <p className="mt-0.5 text-sm font-semibold text-foreground">{value}</p>
    </div>
  );
}

function Section({
  title,
  icon: Icon,
  empty,
  children,
}: {
  title: string;
  icon: any;
  empty?: boolean;
  children: ReactNode;
}) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-muted-foreground" />
        <p className="text-sm font-semibold text-foreground">{title}</p>
      </div>
      {empty ? (
        <p className="mt-2 text-sm text-muted-foreground">None on file.</p>
      ) : (
        <div className="mt-2 divide-y divide-border/50">{children}</div>
      )}
    </Card>
  );
}
