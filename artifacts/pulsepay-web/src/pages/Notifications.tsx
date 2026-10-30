import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  CheckCircle2,
  Info,
  Trash2,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState } from "@/components/ds";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { formatRelative } from "@/lib/format";
import { toUserMessage } from "@/lib/errors";

type Notification = {
  id: number;
  title: string;
  body: string | null;
  type: string | null;
  isRead: boolean | null;
  createdAt: string | null;
  actionType?: string | null;
  actionTarget?: string | null;
  actionLabel?: string | null;
};

type Category = "financial" | "security" | "account" | "product";

const CATEGORY_LABELS: Record<Category, string> = {
  financial: "Money",
  security: "Security",
  account: "Account",
  product: "Product news",
};

const CATEGORY_ORDER: Category[] = ["financial", "security", "account", "product"];

const TYPE_CATEGORY: Record<string, Category> = {
  credit: "financial",
  debit: "financial",
  transfer: "financial",
  topup: "financial",
  card_funding: "financial",
  airtime: "financial",
  data: "financial",
  electricity: "financial",
  cable: "financial",
  bill: "financial",
  security: "security",
  pin: "security",
  login: "security",
  alert: "security",
  kyc: "account",
  info: "account",
  success: "account",
  warning: "account",
  product: "product",
  promo: "product",
};

function categoryOf(type: string | null): Category {
  return TYPE_CATEGORY[String(type ?? "").toLowerCase()] ?? "account";
}

const TONE: Record<string, { icon: typeof Info; cls: string }> = {
  success: { icon: CheckCircle2, cls: "bg-success-surface text-success" },
  warning: { icon: AlertTriangle, cls: "bg-warning-surface text-warning" },
  alert: { icon: AlertCircle, cls: "bg-destructive-surface text-destructive" },
  info: { icon: Info, cls: "bg-info-surface text-info" },
};

function toneOf(type: string | null) {
  const key = String(type ?? "").toLowerCase();
  if (TONE[key]) return TONE[key]!;
  if (key === "security" || key === "pin" || key === "login") return TONE.alert!;
  return TONE.info!;
}

const CASE_REFERENCE = /\bPP-\d{6}\b/;

/**
 * Where a notification leads, and the label for it. The sender's call to action wins; a support
 * notice opens its case; otherwise the type decides.
 */
function actionFor(n: Notification): { label: string; path?: string; url?: string } | null {
  const target = n.actionTarget?.trim();
  const label = n.actionLabel?.trim();
  if (n.actionType === "EXTERNAL_URL" && target?.startsWith("https://") && label) return { label, url: target };
  if (n.actionType === "INTERNAL_ROUTE" && target && label) {
    const caseRef = target.match(/^\/support\/(PP-\d{6})$/)?.[1];
    if (caseRef) return { label, path: `/support/tickets/${caseRef}` };
    if (target.startsWith("/") && !target.startsWith("//")) return { label, path: target };
  }
  if (String(n.type ?? "").toLowerCase() === "support") {
    const ref = `${n.title} ${n.body ?? ""}`.match(CASE_REFERENCE)?.[0];
    return { label: ref ? "View case" : "Open support", path: ref ? `/support/tickets/${ref}` : "/support" };
  }
  const dest = destinationFor(n.type);
  return dest ? { label: "Open", path: dest } : null;
}

function destinationFor(type: string | null): string | null {
  const key = String(type ?? "").toLowerCase();
  if (["credit", "debit", "transfer", "topup"].includes(key)) return "/transactions";
  if (["airtime", "data", "electricity", "cable", "bill"].includes(key)) return "/transactions";
  if (key === "card_funding") return "/cards";
  if (["security", "pin", "login"].includes(key)) return "/security-center";
  if (key === "kyc") return "/kyc";
  return null;
}

export default function Notifications() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [filter, setFilter] = useState<Category | "all">("all");

  const {
    data: notifs,
    isLoading,
    isError,
    refetch,
  } = useQuery<Notification[]>({
    queryKey: ["/api/notifications"],
    enabled: !!user,
  });

  const refreshNotifications = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/notifications"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/notifications/unread-count"] });
  };

  const markRead = useMutation({
    mutationFn: (id: number) => apiRequest("PATCH", `/api/notifications/${id}/read`),
    onSuccess: refreshNotifications,
  });

  const markAllRead = useMutation({
    mutationFn: () => apiRequest("PATCH", "/api/notifications/read-all"),
    onSuccess: refreshNotifications,
  });

  const remove = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/notifications/${id}`),
    onSuccess: refreshNotifications,
    onError: (e: any) =>
      toast({ title: "Could not dismiss", description: toUserMessage(e, "load"), variant: "destructive" }),
  });

  const rows = notifs ?? [];
  const unreadCount = rows.filter((n) => !n.isRead).length;

  const visible = useMemo(
    () => (filter === "all" ? rows : rows.filter((n) => categoryOf(n.type) === filter)),
    [rows, filter],
  );

  const grouped = useMemo(() => {
    const map = new Map<Category, Notification[]>();
    for (const n of visible) {
      const c = categoryOf(n.type);
      const list = map.get(c);
      if (list) list.push(n);
      else map.set(c, [n]);
    }
    return CATEGORY_ORDER.filter((c) => (map.get(c)?.length ?? 0) > 0).map((c) => ({
      category: c,
      rows: map.get(c)!,
    }));
  }, [visible]);

  const presentCategories = useMemo(
    () => CATEGORY_ORDER.filter((c) => rows.some((n) => categoryOf(n.type) === c)),
    [rows],
  );

  function open(n: Notification) {
    if (!n.isRead) markRead.mutate(n.id);
    const action = actionFor(n);
    if (action?.url) window.open(action.url, "_blank", "noopener,noreferrer");
    else if (action?.path) navigate(action.path);
  }

  return (
    <Layout title="Notifications">
      <div className="mx-auto w-full max-w-lg space-y-4">
        {rows.length > 0 && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-label text-muted-foreground" data-testid="text-unread-count">
              {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
            </p>
            {unreadCount > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
                data-testid="button-mark-all-read"
              >
                Mark all as read
              </Button>
            )}
          </div>
        )}

        {presentCategories.length > 1 && (
          <div className="flex gap-2 overflow-x-auto scrollbar-hide" role="tablist" aria-label="Filter notifications">
            {(["all", ...presentCategories] as const).map((c) => (
              <button
                key={c}
                role="tab"
                aria-selected={filter === c}
                onClick={() => setFilter(c as Category | "all")}
                className={`min-h-9 shrink-0 rounded-full px-3.5 text-label font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  filter === c
                    ? "bg-primary-fill text-primary-foreground"
                    : "bg-muted text-muted-foreground hover:text-foreground"
                }`}
                data-testid={`notif-filter-${c}`}
              >
                {c === "all" ? "All" : CATEGORY_LABELS[c as Category]}
              </button>
            ))}
          </div>
        )}

        {isError ? (
          <Card>
            <ErrorState
              title="We could not load your notifications"
              onRetry={() => refetch()}
            />
          </Card>
        ) : isLoading ? (
          <Card className="space-y-3 px-card py-card">
            <Skeleton className="h-14 rounded-md" />
            <Skeleton className="h-14 rounded-md" />
            <Skeleton className="h-14 rounded-md" />
          </Card>
        ) : rows.length === 0 ? (
          <Card>
            <EmptyState
              icon={Bell}
              title="You're all caught up"
              description="Payment confirmations, security alerts and account updates will appear here."
            />
          </Card>
        ) : (
          grouped.map((group) => (
            <section key={group.category} aria-labelledby={`notif-${group.category}`}>
              <h2
                id={`notif-${group.category}`}
                className="mb-2 px-1 text-overline text-muted-foreground"
              >
                {CATEGORY_LABELS[group.category]}
              </h2>
              <Card className="overflow-hidden p-0">
                <ul className="divide-y divide-border">
                  {group.rows.map((n) => {
                    const tone = toneOf(n.type);
                    const Icon = tone.icon;
                    const action = actionFor(n);
                    const clickable = action !== null || !n.isRead;
                    return (
                      <li
                        key={n.id}
                        className={`flex items-start gap-3 px-card py-3.5 ${!n.isRead ? "bg-primary-surface/50" : ""}`}
                        data-testid={`notif-item-${n.id}`}
                      >
                        <span
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md ${tone.cls}`}
                          aria-hidden="true"
                        >
                          <Icon className="h-4 w-4" />
                        </span>
                        <button
                          onClick={() => open(n)}
                          disabled={!clickable}
                          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                        >
                          <span className="flex items-start gap-2">
                            <span className="min-w-0 flex-1 text-body-strong text-foreground">
                              {n.title}
                            </span>
                            {!n.isRead && (
                              <>
                                <span
                                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary"
                                  aria-hidden="true"
                                />
                                <span className="sr-only">Unread</span>
                              </>
                            )}
                          </span>
                          {n.body && (
                            <span className="mt-0.5 block whitespace-pre-wrap text-label text-muted-foreground">
                              {n.body}
                            </span>
                          )}
                          <span className="mt-1.5 flex items-center gap-2 text-caption text-muted-foreground">
                            {formatRelative(n.createdAt)}
                            {action && (
                              <span className="font-semibold text-primary" data-testid={`notif-action-${n.id}`}>
                                · {action.label}
                              </span>
                            )}
                          </span>
                        </button>
                        <button
                          onClick={() => remove.mutate(n.id)}
                          className="-mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive-surface hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          aria-label={`Dismiss notification: ${n.title}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            </section>
          ))
        )}
      </div>
    </Layout>
  );
}
