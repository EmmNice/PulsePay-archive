/**
 * An administrator's own staffing record — readable, and almost entirely not editable.
 *
 * ## Why it is read-only
 *
 * *"So staff can't edit or change their details, enforce that."*
 *
 * Until now the opposite was true for the one field that matters most. `PATCH /api/auth/profile` read
 * `nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit`, so every control built around a name
 * governed customers and was waived for the people whose names appear in the audit trail. An audit line
 * reading "Approved by Chidi Okonkwo" is worth exactly as much as the stability of that name.
 *
 * So this screen shows an admin what is recorded about them and gives them exactly one action: ASK for
 * a name correction. Nothing here can change a department, a role, or a staff id — those are
 * assignments, and a staff member is not the authority on them the way they are on their own name. The
 * server enforces all of that; this screen simply does not offer what the server would refuse, because
 * a control that always fails is worse than no control.
 *
 * ## Why it lives on Overview
 *
 * Same reasoning as the passkey card beside it: every admin needs it, so it cannot sit on a tab only
 * super admins can reach. The approval side lives on the staff roll, where the person who decides is
 * already looking.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { IdCard, Lock, Loader2 } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";

interface MyRequest {
  id: number;
  requestedFullName: string;
  status: string;
  reviewNote: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

interface MyProfileResponse {
  nameLocked: boolean;
  currentFullName: string | null;
  requests: MyRequest[];
}

export function MyStaffProfile({ active }: { active: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [fullName, setFullName] = useState("");
  const [reason, setReason] = useState("");

  const key = ["/api/admin/me/name-change-request"];
  const { data, isLoading } = useQuery<MyProfileResponse>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", "/api/admin/me/name-change-request")).json(),
    enabled: active,
    staleTime: 60_000,
  });

  const submit = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/admin/me/name-change-request", { fullName, reason })).json(),
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: key });
      setAsking(false);
      setFullName("");
      setReason("");
      /*
       * Two outcomes, and they are genuinely different. An account that has never signed in can still
       * correct the name it typed on the acceptance form, so the server applies it directly and says
       * so. Everything else waits for a super admin.
       */
      toast(
        res?.applied
          ? { title: "Name corrected", description: "Your staff record has been updated." }
          : { title: "Request sent", description: "A super admin will review it." },
      );
    },
    onError: (e: any) =>
      toast({
        title: "Could not send the request",
        description: toUserMessage(e, "generic"),
        variant: "destructive",
      }),
  });

  if (!active) return null;

  const pending = data?.requests?.find((r) => r.status === "PENDING");
  const lastDecided = data?.requests?.find((r) => r.status === "REJECTED" && r.reviewNote);

  return (
    <div
      className="bg-card border border-border/60 rounded-2xl p-5 space-y-4"
      data-testid="admin-staff-profile-card"
    >
      <div>
        <h3 className="text-sm font-bold flex items-center gap-2">
          <IdCard className="w-4 h-4" /> Your staff record
        </h3>
        <p className="text-xs text-muted-foreground mt-1">
          This is the name every audit entry you create resolves to, which is why it is not editable
          here. Your department, role and staff ID are set by a super admin.
        </p>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-foreground" data-testid="text-my-staff-name">
              {data?.currentFullName ?? "—"}
            </span>
            {data?.nameLocked && (
              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                <Lock className="w-3 h-3" /> locked
              </span>
            )}
          </div>

          {pending ? (
            <p className="text-xs text-warning" data-testid="text-my-name-request-pending">
              A correction to <span className="font-semibold">{pending.requestedFullName}</span> is
              waiting for a super admin.
            </p>
          ) : asking ? (
            <div className="space-y-2">
              <Input
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Your correct full name"
                className="h-9 text-xs"
                data-testid="input-my-name-correction"
              />
              <Input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why — a typo at invite time, a legal change…"
                className="h-9 text-xs"
                data-testid="input-my-name-reason"
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  className="text-xs"
                  /*
                   * The server requires ten characters of reason. Mirrored here so the refusal is
                   * visible before the request rather than after it.
                   */
                  disabled={submit.isPending || !fullName.trim() || reason.trim().length < 10}
                  onClick={() => submit.mutate()}
                  data-testid="btn-submit-my-name-request"
                >
                  {submit.isPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                  Send request
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-xs"
                  onClick={() => setAsking(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="text-xs"
              onClick={() => setAsking(true)}
              data-testid="btn-ask-name-correction"
            >
              Request a name correction
            </Button>
          )}

          {/*
            A rejection with its note. Shown because a "no" the requester never sees is a request they
            will simply file again.
          */}
          {!pending && lastDecided && (
            <p className="text-xs text-muted-foreground">
              Your last request was declined: {lastDecided.reviewNote}
            </p>
          )}
        </>
      )}
    </div>
  );
}
