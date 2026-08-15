/**
 * Conversation history.
 *
 * A bottom sheet rather than a separate route: history is a way of getting back into
 * a conversation, not a destination. A route would put a page between the customer
 * and their thread, add a back-stack entry, and lose the chat's scroll position on
 * return.
 *
 * Grouped by Today / Yesterday / Earlier because a bare list of timestamps is
 * unreadable once there are more than a few — the customer thinks "the one from this
 * morning", not "the one at 11:04".
 */
import { Loader2, MessageSquarePlus } from "lucide-react";

import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

export interface FinConversationSummary {
  id: number;
  title: string | null;
  preview: string | null;
  updatedAt: string;
  createdAt: string;
  messageCount: number;
  active: boolean;
  ticketReference: string | null;
}

/** Start-of-day in the browser's own timezone, which is what "today" means here. */
function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function groupFor(iso: string): "Today" | "Yesterday" | "Earlier" {
  const then = new Date(iso);
  const today = startOfDay(new Date());
  const thatDay = startOfDay(then);
  if (thatDay === today) return "Today";
  if (thatDay === today - 86_400_000) return "Yesterday";
  return "Earlier";
}

function stamp(iso: string, group: string): string {
  const d = new Date(iso);
  return group === "Earlier"
    ? d.toLocaleDateString("en-NG", { day: "numeric", month: "short" })
    : d.toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit" });
}

const GROUP_ORDER = ["Today", "Yesterday", "Earlier"] as const;

export function FinHistorySheet({
  open,
  onOpenChange,
  conversations,
  loading,
  activeId,
  onSelect,
  onNewChat,
  busy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversations: FinConversationSummary[];
  loading: boolean;
  activeId: number | null;
  onSelect: (id: number) => void;
  onNewChat: () => void;
  busy: boolean;
}) {
  const grouped = GROUP_ORDER.map((group) => ({
    group,
    items: conversations.filter((c) => groupFor(c.updatedAt) === group),
  })).filter((g) => g.items.length > 0);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        className="flex max-h-[80vh] flex-col rounded-t-3xl border-t border-border/60 px-0 pb-[max(1rem,env(safe-area-inset-bottom))]"
        aria-describedby={undefined}
      >
        <SheetHeader className="px-4 pb-2 text-left">
          <SheetTitle className="text-base">Your conversations</SheetTitle>
        </SheetHeader>

        <div className="px-4 pb-3">
          <button
            type="button"
            onClick={onNewChat}
            disabled={busy}
            className="flex min-h-tap w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-border px-4 text-sm font-semibold text-foreground transition-colors hover:border-primary/50 hover:bg-primary-surface/40 disabled:opacity-50"
            data-testid="button-new-chat"
          >
            <MessageSquarePlus className="h-4 w-4" />
            New chat
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-2">
          {loading && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading your conversations…
            </div>
          )}

          {/*
            * Empty state that explains rather than just saying "nothing here".
            * A first-time customer has no history by definition, and telling them
            * their conversations WILL be kept is the useful information.
            */}
          {!loading && conversations.length === 0 && (
            <div className="py-10 text-center">
              <p className="text-sm font-semibold text-foreground">No conversations yet</p>
              <p className="mx-auto mt-1 max-w-[36ch] text-sm text-muted-foreground">
                Ask Fin about your money and the conversation will be saved here, so you can pick it
                up again later.
              </p>
            </div>
          )}

          {!loading &&
            grouped.map(({ group, items }) => (
              <div key={group} className="mb-4">
                <p className="mb-1.5 px-1 text-micro font-bold uppercase tracking-wider text-muted-foreground">
                  {group}
                </p>
                <div className="space-y-1.5">
                  {items.map((c) => {
                    const isActive = c.id === activeId;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => onSelect(c.id)}
                        disabled={busy}
                        className={cn(
                          "flex min-h-tap w-full items-start gap-3 rounded-2xl border px-3.5 py-3 text-left transition-colors disabled:opacity-60",
                          isActive
                            ? "border-primary/40 bg-primary-surface/50"
                            : "border-border/60 bg-card hover:border-primary/30",
                        )}
                        data-testid={`history-conversation-${c.id}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-2">
                            <p className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                              {/*
                                * Titles come from the customer's own first question,
                                * set server-side. "Chat 1" would tell them nothing
                                * about which thread they are looking at.
                                */}
                              {c.title ?? "Untitled conversation"}
                            </p>
                            <span className="shrink-0 text-micro tabular-nums text-muted-foreground">
                              {stamp(c.updatedAt, group)}
                            </span>
                          </div>
                          {c.preview && (
                            <p className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">
                              {c.preview}
                            </p>
                          )}
                          <div className="mt-1 flex items-center gap-2">
                            {isActive && (
                              <span className="text-micro font-semibold text-primary">Current</span>
                            )}
                            {c.ticketReference && (
                              <span className="text-micro text-muted-foreground">
                                case {c.ticketReference}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}
