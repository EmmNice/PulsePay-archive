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
import { formatNaira, humanise, initials } from "@/lib/format";
import { classifyTransaction } from "@/lib/transactions";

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
 * ## No machine tokens on screen
 *
 * Every value a customer or transaction carries is a database token — `bank_transfer`,
 * `card_funding`, `completed`, `ESCALATED`. None of those belong in front of a person.
 * Transaction rows are labelled through the same `classifyTransaction` the customer app
 * uses ("Bank transfer", "Card funded", "Reversal"); statuses and internal case states
 * are title-cased through `humanise`. If it looks like code, it is a bug.
 */

type Tone = "info" | "warning" | "success" | "muted" | "destructive";

const MATCH_LABEL: Record<string, string> = {
  customer_id: "Customer ID",
  account_number: "Account no.",
  phone: "Phone",
  email: "Email",
  name: "Name",
  transaction_reference: "Transaction ref",
  case_reference: "Case ref",
};

/** The tone for a transaction's settlement status. */
function txStatusTone(status: unknown): Tone {
  const s = String(status ?? "").toLowerCase();
  if (["completed", "success", "successful", "delivered"].includes(s)) return "success";
  if (["failed", "reversed", "declined", "cancelled"].includes(s)) return "destructive";
  if (["pending", "processing", "queued"].includes(s)) return "warning";
  return "muted";
}

/** The tone for a card's lifecycle status. */
function cardStatusTone(status: unknown): Tone {
  const s = String(status ?? "").toLowerCase();
  if (s === "active") return "success";
  if (s === "terminated") return "destructive";
  return "warning";
}

/** The tone for a case, keyed on what the customer is shown. */
function caseTone(customerStatus: unknown): Tone {
  const s = String(customerStatus ?? "");
  if (s === "Resolved") return "success";
  if (s === "Declined" || s === "Waiting for You") return "warning";
  return "info";
}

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
    <div className="space-y-5">
      {/* ── Search ─────────────────────────────────────────────────────── */}
      <Card className="p-5">
        <p className="text-base font-semibold text-foreground">Find a customer</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Search by customer ID, account number, phone, email, name, or a transaction or case
          reference. No card number needed.
        </p>
        <form
          className="mt-4 flex gap-2"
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
          <ul className="mt-4 divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60">
            {search.data.matches.map((m) => (
              <li key={m.userId}>
                <button
                  onClick={() => setSelected(m.userId)}
                  className={`flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left transition-colors hover:bg-muted/50 ${
                    selected === m.userId ? "bg-muted/60" : ""
                  }`}
                  data-testid={`customer-match-${m.userId}`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                      {initials(m.name ?? m.email ?? "?")}
                    </span>
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 truncate text-sm font-medium text-foreground">
                        {m.name ?? "Unnamed customer"}
                        {m.suspended && <Badge variant="destructive">Suspended</Badge>}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {[m.email, m.phone, m.accountNumber].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    {m.matchedOn.map((r) => (
                      <Badge key={r} variant="muted" className="text-micro">
                        {MATCH_LABEL[r] ?? humanise(r)}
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
      {selected && profile.data && (
        <Profile360 data={profile.data} onOpenCase={onOpenCase} onOpenTrace={onOpenTrace} />
      )}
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
    <div className="space-y-5">
      {/* ── Identity header ─────────────────────────────────────────────── */}
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-4">
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-primary/10 text-lg font-semibold text-primary">
              {initials(name)}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-bold text-foreground">{name}</h2>
                {c.isSuspended && <Badge variant="destructive">Suspended</Badge>}
                {c.pndRestrictedAt && <Badge variant="warning">Post-No-Debit</Badge>}
              </div>
              <p className="mt-1 font-mono text-xs text-muted-foreground">{c.id}</p>
              <p className="mt-1.5 text-sm text-muted-foreground">
                {[c.email, c.phone, data.accountNumber].filter(Boolean).join("  ·  ")}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="info">KYC Tier {c.kycTier ?? 0}</Badge>
            {c.riskRating && (
              <Badge
                variant={c.riskRating === "BLOCKED" || c.riskRating === "HIGH" ? "destructive" : "muted"}
              >
                Risk: {humanise(c.riskRating)}
              </Badge>
            )}
            {c.bvnOnFile && <Badge variant="muted">BVN verified</Badge>}
            {c.ninOnFile && <Badge variant="muted">NIN verified</Badge>}
          </div>
        </div>

        {/* At-a-glance tiles */}
        <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat
            icon={WalletIcon}
            label="Wallet balance"
            value={data.wallet ? formatNaira(Number(data.wallet.balance ?? 0)) : "—"}
          />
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

      {/* ── Cards ───────────────────────────────────────────────────────── */}
      <Section title="Cards" icon={CreditCard} count={data.cards?.length} empty={!data.cards?.length}>
        {data.cards?.map((card: any) => (
          <Row key={card.cardId}>
            <span className="font-mono text-sm text-foreground">{card.maskedNumber ?? "•••• ••••"}</span>
            <span className="flex items-center gap-2.5">
              <span className="text-xs text-muted-foreground">
                {humanise(card.cardType)} · {String(card.currency ?? "").toUpperCase()}
              </span>
              <Badge variant={cardStatusTone(card.status)}>{humanise(card.status)}</Badge>
            </span>
          </Row>
        ))}
      </Section>

      {/* ── Reported cases ──────────────────────────────────────────────── */}
      <Section title="Reported cases" icon={Ticket} count={data.cases?.length} empty={!data.cases?.length}>
        {data.cases?.map((k: any) => (
          <button
            key={k.reference}
            onClick={() => onOpenCase?.(k.reference)}
            className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition-opacity hover:opacity-80"
            data-testid={`profile-case-${k.reference}`}
          >
            <span className="min-w-0 truncate">
              <span className="font-mono text-xs text-muted-foreground">{k.reference}</span>{" "}
              <span className="text-sm text-foreground">{k.subject}</span>
            </span>
            <span className="flex shrink-0 items-center gap-2">
              <Badge variant={caseTone(k.customerStatus)}>{k.customerStatus}</Badge>
              {/* The internal state the operator works from — title-cased, never a raw token. */}
              <span className="hidden text-micro text-muted-foreground sm:inline">
                {humanise(k.internalStatus)}
              </span>
            </span>
          </button>
        ))}
      </Section>

      {/* ── Recent transactions ─────────────────────────────────────────── */}
      <Section
        title="Recent transactions"
        icon={WalletIcon}
        count={data.recentTransactions?.length}
        empty={!data.recentTransactions?.length}
      >
        {data.recentTransactions?.map((t: any, i: number) => (
          <Row key={t.reference ?? i}>
            <span className="min-w-0 truncate">
              <span className="text-sm text-foreground">
                {classifyTransaction({ type: t.type, direction: t.direction }).label}
              </span>{" "}
              <span className="text-micro text-muted-foreground">
                {formatDate(t.createdAt, "d MMM, h:mm a")}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2.5">
              <span className="tabular-nums text-sm font-medium text-foreground">
                {formatNaira(Number(t.amount ?? 0))}
              </span>
              <Badge variant={txStatusTone(t.status)}>{humanise(t.status)}</Badge>
            </span>
          </Row>
        ))}
      </Section>

      {/* ── Fraud & security ────────────────────────────────────────────── */}
      <Section
        title="Fraud & security"
        icon={ShieldAlert}
        empty={!data.fraudAlerts?.length && !data.securityEvents?.length}
      >
        {data.fraudAlerts?.map((a: any) => (
          <Row key={`f-${a.id}`}>
            <span className="text-sm text-foreground">
              Fraud review · score {a.score}
            </span>
            <span className="flex items-center gap-2.5">
              {a.review ? (
                <Badge variant="muted">{humanise(a.review.outcome)}</Badge>
              ) : (
                <Badge variant="warning">Awaiting review</Badge>
              )}
              <span className="text-micro text-muted-foreground">{formatDate(a.createdAt, "d MMM")}</span>
            </span>
          </Row>
        ))}
        {data.securityEvents?.slice(0, 10).map((s: any) => (
          <Row key={`s-${s.id}`}>
            <span className="min-w-0 truncate text-sm text-foreground">{humanise(s.type)}</span>
            <span className="flex items-center gap-2">
              <Badge variant={s.severity === "critical" || s.severity === "high" ? "destructive" : "muted"}>
                {humanise(s.severity)}
              </Badge>
              {!s.acknowledgedAt && <ShieldCheck className="h-3.5 w-3.5 text-warning" />}
            </span>
          </Row>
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
    <div
      className={`rounded-xl border p-3.5 ${
        alert ? "border-destructive/40 bg-destructive/5" : "border-border/60 bg-muted/20"
      }`}
    >
      <div className="flex items-center gap-1.5 text-micro uppercase tracking-wide text-muted-foreground">
        <Icon className="h-3.5 w-3.5" /> {label}
      </div>
      <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

/** A single left/right row within a section, with a hairline divider between rows. */
function Row({ children }: { children: ReactNode }) {
  return <div className="flex items-center justify-between gap-3 py-2.5">{children}</div>;
}

function Section({
  title,
  icon: Icon,
  count,
  empty,
  children,
}: {
  title: string;
  icon: any;
  count?: number;
  empty?: boolean;
  children: ReactNode;
}) {
  return (
    <Card className="p-5">
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-muted-foreground" />
        <p className="text-base font-semibold text-foreground">{title}</p>
        {typeof count === "number" && count > 0 && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-micro font-medium text-muted-foreground">
            {count}
          </span>
        )}
      </div>
      {empty ? (
        <p className="mt-2 text-sm text-muted-foreground">None on file.</p>
      ) : (
        <div className="mt-2 divide-y divide-border/50">{children}</div>
      )}
    </Card>
  );
}
