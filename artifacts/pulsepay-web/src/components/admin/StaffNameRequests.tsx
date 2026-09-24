import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UserCog, Check, X, Loader2 } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";

interface NameRequest {
  id: number;
  userId: string;
  staffId: string | null;
  requestedFullName: string;
  previousFullName: string;
  reason: string;
  createdAt: string;
}

export function StaffNameRequests({ active }: { active: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState<Record<number, string>>({});

  const key = ["/api/admin/name-change-requests"];
  const { data: requests = [], isLoading } = useQuery<NameRequest[]>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", "/api/admin/name-change-requests")).json(),
    enabled: active,
    staleTime: 60_000,
  });

  const review = useMutation({
    mutationFn: async ({ id, action, note }: { id: number; action: "APPROVE" | "REJECT"; note?: string }) =>
      (await apiRequest("POST", `/api/admin/name-change-requests/${id}/review`, { action, note })).json(),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/staff"] });
      toast({
        title: vars.action === "APPROVE" ? "Name updated" : "Request rejected",
        description:
          vars.action === "APPROVE"
            ? "The staff record and the account name have both been changed."
            : "The staff member will see your note.",
      });
    },
    onError: (e: any) => {
      queryClient.invalidateQueries({ queryKey: key });
      toast({
        title: "Could not complete the review",
        description: toUserMessage(e, "generic"),
        variant: "destructive",
      });
    },
  });

  if (!active) return null;

  return (
    <div className="space-y-4" data-testid="panel-staff-name-requests">
      <div className="flex items-center gap-2">
        <UserCog className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-base font-bold text-foreground">Staff name corrections</h2>
      </div>
      <p className="text-xs text-muted-foreground max-w-2xl leading-relaxed">
        A staff name is fixed at first sign-in, because the audit trail resolves to it. A correction —
        a misspelling at invite time, or a legal change — is requested here and approved by a super
        admin. Approving changes both the staff record and the account name, so the two cannot disagree.
      </p>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : requests.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="text-no-name-requests">
          No name corrections are waiting.
        </p>
      ) : (
        <div className="space-y-3">
          {requests.map((r) => (
            <div key={r.id} className="rounded-xl border border-border/60 bg-card p-4 space-y-3">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-mono text-xs text-muted-foreground">{r.staffId ?? r.userId}</span>
                <span className="text-sm text-muted-foreground line-through">{r.previousFullName}</span>
                <span className="text-muted-foreground">→</span>
                <span className="text-sm font-semibold text-foreground">{r.requestedFullName}</span>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                <span className="font-medium text-foreground">Reason: </span>
                {r.reason}
              </p>
              <Input
                value={notes[r.id] ?? ""}
                onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value }))}
                placeholder="Note (required to reject)"
                className="h-9 text-xs"
                data-testid={`input-name-review-note-${r.id}`}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  className="text-xs"
                  disabled={review.isPending}
                  onClick={() => review.mutate({ id: r.id, action: "APPROVE", note: notes[r.id] })}
                  data-testid={`btn-approve-name-${r.id}`}
                >
                  {review.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Check className="mr-1.5 h-3.5 w-3.5" />}
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="text-xs"
                  disabled={review.isPending || !(notes[r.id] ?? "").trim()}
                  onClick={() => review.mutate({ id: r.id, action: "REJECT", note: notes[r.id] })}
                  data-testid={`btn-reject-name-${r.id}`}
                >
                  <X className="mr-1.5 h-3.5 w-3.5" />
                  Reject
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
