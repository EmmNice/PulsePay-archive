import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Hand, Inbox, MessageSquare, UserSearch } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { SupportCenter } from "./SupportCenter";
import { SupportLiveChat } from "./SupportLiveChat";
import { AccountLookup, HandoffQueue, KbDocuments, KbTraining } from "./SupportAiCentre";

export type DeskTab = "cases" | "live" | "knowledge" | "lookup" | "handoffs";

/*
 * The support desk: one place for everything an agent does, laid out like a helpdesk.
 *
 *   Cases            the ticket queue: take a case, work it, resolve it
 *   Live chat        customers waiting to talk to a person now
 *   Knowledge base   what the assistant knows, and testing its answers
 *   Customer lookup  find an account before or during a conversation
 *
 * Older assistant handoffs only show while some are still waiting, so a retired queue does not
 * sit beside the live one looking like a second place to work.
 */
export function SupportDesk({
  adminUserId,
  onOpenTrace,
  initialTab = "cases",
}: {
  adminUserId: string;
  onOpenTrace?: (txId: number) => void;
  initialTab?: DeskTab;
}) {
  const [tab, setTab] = useState<DeskTab>(initialTab);

  const { data: cases } = useQuery<{ counts: { open?: number; unassigned?: number } }>({
    queryKey: ["/api/admin/support/tickets", "desk-counts"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/tickets?filter=unassigned&limit=1")).json(),
    refetchInterval: 20_000,
  });
  const { data: liveQueue } = useQuery<{ counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/live", "counts"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/live")).json(),
    refetchInterval: 15_000,
  });
  const { data: handoffs } = useQuery<{ counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", "all"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/handoffs")).json(),
    refetchInterval: 30_000,
  });

  const unassigned = cases?.counts?.unassigned ?? 0;
  const liveWaiting = liveQueue?.counts?.ESCALATION_PENDING ?? 0;
  const handoffsWaiting = handoffs?.counts?.WAITING ?? 0;

  const TABS: { key: DeskTab; label: string; icon: typeof Inbox; count?: number; urgent?: boolean }[] = [
    { key: "cases", label: "Cases", icon: Inbox, count: unassigned || undefined },
    { key: "live", label: "Live chat", icon: MessageSquare, count: liveWaiting || undefined, urgent: liveWaiting > 0 },
    { key: "knowledge", label: "Knowledge base", icon: BookOpen },
    { key: "lookup", label: "Customer lookup", icon: UserSearch },
    ...(handoffsWaiting > 0 || tab === "handoffs"
      ? [{ key: "handoffs" as const, label: "Older handoffs", icon: Hand, count: handoffsWaiting || undefined }]
      : []),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-foreground">Support</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Cases from the app, email and the website, live chat, and the assistant's knowledge.
          </p>
        </div>
        {liveWaiting > 0 && tab !== "live" && (
          <button
            type="button"
            onClick={() => setTab("live")}
            className="rounded-lg border border-warning/40 bg-warning-surface px-3 py-2 text-sm font-medium text-warning"
            data-testid="desk-live-waiting"
          >
            {liveWaiting} {liveWaiting === 1 ? "customer is" : "customers are"} waiting in live chat
          </button>
        )}
      </div>

      <div className="flex gap-1 overflow-x-auto rounded-xl bg-muted p-1" role="tablist" aria-label="Support desk">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.key)}
              className={`flex shrink-0 items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                active ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
              data-testid={`desk-tab-${t.key}`}
            >
              <Icon className="h-4 w-4" />
              {t.label}
              {t.count !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-micro tabular-nums ${
                    t.urgent ? "bg-warning text-warning-foreground" : "bg-primary-fill text-primary-foreground"
                  }`}
                >
                  {t.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {tab === "cases" && <SupportCenter adminUserId={adminUserId} onOpenTrace={onOpenTrace} />}
      {tab === "live" && <SupportLiveChat adminUserId={adminUserId} />}
      {tab === "knowledge" && (
        <div className="space-y-4">
          <KbDocuments />
          <KbTraining />
        </div>
      )}
      {tab === "lookup" && <AccountLookup />}
      {tab === "handoffs" && <HandoffQueue adminUserId={adminUserId} />}
    </div>
  );
}
