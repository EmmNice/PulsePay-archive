import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { format } from "date-fns";
import { ChevronRight, CircleHelp, Loader2, Mail, Plus } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PulseAssistMark } from "@/components/brand/AssistMark";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import { CreateTicket } from "@/features/support/CreateTicket";
import type { SupportTicket } from "@/features/support/types";

/**
 * PulsePay Support — the authenticated support home.
 *
 * The case is the primary object. This page exists to get a customer into one of
 * three places: reporting something new, following something they already
 * reported, or reading the answer themselves. It is deliberately not a chat
 * window: support that opens with a blinking cursor asks the customer to
 * summarise their own problem before anything is recorded, and produces no record
 * either of them can refer back to.
 *
 * Unauthenticated visitors are sent to the public contact form instead — see
 * pages/Contact.tsx. There is no in-app assistant on the public side, because it
 * cannot see an account and its answers would be guesses.
 */

const OPEN_STEPS = new Set(["submitted", "received", "under_review", "action_required"]);

function statusVariant(step: SupportTicket["status"]) {
  if (step === "resolved" || step === "closed") return "success" as const;
  if (step === "action_required") return "warning" as const;
  return "info" as const;
}

function TicketRow({ ticket }: { ticket: SupportTicket }) {
  return (
    <Link href={`/support/tickets/${ticket.reference}`}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`ticket-row-${ticket.reference}`}
      >
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-micro text-muted-foreground">{ticket.reference}</span>
            <Badge variant={statusVariant(ticket.status)}>{ticket.statusLabel}</Badge>
          </span>
          <span className="mt-1 block truncate text-body-strong text-foreground">{ticket.subject}</span>
          <span className="mt-0.5 block text-label text-muted-foreground">
            {ticket.categoryLabel} · updated {format(new Date(ticket.updatedAt), "d MMM")}
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </Link>
  );
}

export default function Support() {
  const { user, isLoading: authLoading } = useAuth();
  const [, navigate] = useLocation();
  const [view, setView] = useState<"hub" | "create">("hub");
  const [tab, setTab] = useState<"open" | "closed">("open");

  const { data, isLoading } = useQuery<{ tickets: SupportTicket[] }>({
    queryKey: ["/api/support/tickets"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/support/tickets");
      return await res.json();
    },
    enabled: !!user,
  });

  /*
   * The public site has its own contact form, so an unauthenticated visitor who
   * lands here is redirected rather than shown a second, subtly different form.
   */
  if (!authLoading && !user) {
    navigate("/contact");
    return null;
  }

  if (view === "create") {
    return (
      <Layout title="Report an issue">
        <CreateTicket onCreated={() => setView("hub")} onCancel={() => setView("hub")} />
      </Layout>
    );
  }

  const tickets = data?.tickets ?? [];
  const open = tickets.filter((t) => OPEN_STEPS.has(t.status));
  const past = tickets.filter((t) => !OPEN_STEPS.has(t.status));
  const shown = tab === "open" ? open : past;

  return (
    <Layout title="PulsePay Support">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {/* ── Identity ─────────────────────────────────────────────────────── */}
        <div className="flex items-start gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary-surface text-primary">
            <PulseAssistMark size={22} />
          </span>
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-foreground">PulsePay Support</h1>
            <p className="mt-0.5 text-label text-muted-foreground">Powered by Pulse Assist</p>
          </div>
        </div>

        {/* ── Primary action ───────────────────────────────────────────────── */}
        <Card className="px-card py-card">
          <p className="text-body-strong text-foreground">Something gone wrong?</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Report it and we'll open a case with a reference you can track. If it's about a specific
            payment, open that transaction and choose <span className="font-medium">Report a problem</span> —
            we'll attach the details for you.
          </p>
          <Button
            className="mt-4 h-11 w-full font-semibold"
            onClick={() => setView("create")}
            data-testid="btn-create-ticket"
          >
            <Plus className="mr-2 h-4 w-4" />
            Report an issue
          </Button>
        </Card>

        {/* ── Cases ────────────────────────────────────────────────────────── */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-body-strong text-foreground">My cases</h2>
            {tickets.length > 0 && (
              <div className="flex gap-1 rounded-lg bg-muted p-0.5">
                <button
                  onClick={() => setTab("open")}
                  className={`rounded-md px-3 py-1 text-label transition-colors ${
                    tab === "open" ? "bg-card font-semibold text-foreground shadow-e1" : "text-muted-foreground"
                  }`}
                  data-testid="btn-tickets-open"
                >
                  Open ({open.length})
                </button>
                <button
                  onClick={() => setTab("closed")}
                  className={`rounded-md px-3 py-1 text-label transition-colors ${
                    tab === "closed" ? "bg-card font-semibold text-foreground shadow-e1" : "text-muted-foreground"
                  }`}
                  data-testid="btn-tickets-closed"
                >
                  Past ({past.length})
                </button>
              </div>
            )}
          </div>

          <Card className="overflow-hidden">
            {isLoading ? (
              <div className="flex justify-center py-10">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              </div>
            ) : shown.length === 0 ? (
              <div className="px-card py-10 text-center">
                <p className="text-sm text-muted-foreground">
                  {tab === "open"
                    ? "You have no open cases."
                    : "Nothing here yet — resolved cases will appear in this tab."}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {shown.map((t) => (
                  <TicketRow key={t.reference} ticket={t} />
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* ── Self-service ─────────────────────────────────────────────────── */}
        <Card className="overflow-hidden">
          <Link href="/faq">
            <button
              className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted"
              data-testid="btn-support-faq"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <CircleHelp className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body-strong text-foreground">Common questions</span>
                <span className="mt-0.5 block text-label text-muted-foreground">
                  Fees, limits, KYC and card answers
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </Link>
          <a href="mailto:support@pulsepay.com.ng" className="block">
            <button
              className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted"
              data-testid="btn-support-email"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <Mail className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body-strong text-foreground">Email us</span>
                <span className="mt-0.5 block text-label text-muted-foreground">
                  support@pulsepay.com.ng
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </a>
        </Card>
      </div>
    </Layout>
  );
}
