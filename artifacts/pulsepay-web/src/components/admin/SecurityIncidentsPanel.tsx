import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Lock, ShieldAlert, Loader2, ChevronDown, ChevronUp } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";

/*
 * Duress PIN and Emergency Lock incidents (api-server/src/security/).
 *
 * The review queue and the recovery desk. A DURESS incident means the customer typed their duress
 * PIN: they may be in danger and their app shows nothing. Do not contact them through the app or
 * by email first; wait for them to reach support, or follow the incident procedure.
 *
 * Lifting a restriction always takes the customer's own email, password and face proofs (or a super
 * admin's recorded identity procedure in place of the face check), then two different staff.
 */

export interface SecurityIncident {
  id: number;
  userId: string;
  customerName: string | null;
  customerEmail: string | null;
  kind: "DURESS" | "EMERGENCY_LOCK";
  status: "ACTIVE" | "RECOVERED";
  activatedVia: string;
  activatedIp: string | null;
  activatedDeviceId: string | null;
  cardsFrozen: number;
  cardsFreezeUnconfirmed: number;
  sessionsRevoked: boolean;
  activatedAt: string | null;
  recoveredAt: string | null;
  currentRestriction: "DURESS" | "EMERGENCY_LOCK" | null;
  openRecoveryId: string | null;
  openRecoveryStatus: string | null;
}

interface RecoveryRow {
  id: string;
  method: string;
  status: string;
  email_verified_at: string | null;
  password_verified_at: string | null;
  face_verified_at: string | null;
  face_method: string | null;
  override_procedure: string | null;
  override_by: string | null;
  opened_by_staff: string | null;
  opened_reason: string | null;
  first_approver: string | null;
  first_approver_note: string | null;
  second_approver: string | null;
  created_at: string;
  expires_at: string;
}

interface SecurityDetail {
  user: { id: string; name: string | null; email: string | null; restriction: string | null; restrictedAt: string | null; duressPinSet: boolean; accountState: string | null };
  activeDuressIncident: boolean;
  faceCheckAvailable: boolean;
  recoveries: RecoveryRow[];
  events: Array<{ id: number; event: string; actor_type: string; actor_name: string | null; actor_id: string | null; ip: string | null; details: unknown; created_at: string }>;
  overrideProcedures: string[];
}

const KIND_LABEL = { DURESS: "Duress PIN", EMERGENCY_LOCK: "Emergency lock" } as const;

export function recoveryProofsLabel(r: Pick<RecoveryRow, "email_verified_at" | "password_verified_at" | "face_verified_at" | "override_procedure"> & { face_method?: string | null }): string {
  const parts = [
    r.email_verified_at ? "email ✓" : "email ✗",
    r.password_verified_at ? "password ✓" : "password ✗",
    r.face_verified_at ? (r.face_method === "identity:LIVENESS" ? "live selfie ✓ (liveness, enrolled face)" : "face ✓ (identity photo)") : r.override_procedure ? `face overridden (${r.override_procedure})` : "face ✗",
  ];
  return parts.join(" · ");
}

async function post(url: string, body: unknown) {
  return (await apiRequest("POST", url, body)).json();
}

export function SecurityIncidentsPanel({ active, canOverride }: { active: boolean; canOverride: boolean }) {
  const { toast } = useToast();
  const [status, setStatus] = useState<"ACTIVE" | "RECOVERED" | "ALL">("ACTIVE");
  const [open, setOpen] = useState<string | null>(null);

  const list = useQuery<SecurityIncident[]>({
    queryKey: ["/api/admin/security/incidents", status],
    queryFn: async () => (await apiRequest("GET", `/api/admin/security/incidents?status=${status}`)).json(),
    enabled: active,
    refetchInterval: active ? 60_000 : false,
  });

  const rows = list.data ?? [];

  // A customer who phones in (lost phone, coercion) can be locked by staff on their behalf.
  const [lockUserId, setLockUserId] = useState("");
  const [lockReason, setLockReason] = useState("");
  const lockForCustomer = useMutation({
    mutationFn: async () => post(`/api/admin/security/users/${encodeURIComponent(lockUserId.trim())}/emergency-lock`, { reason: lockReason }),
    onSuccess: () => {
      setLockUserId("");
      setLockReason("");
      list.refetch();
      toast({ title: "Account locked", description: "Every session was ended and the cards were frozen." });
    },
    onError: (e: any) => toast({ title: "Not locked", description: e?.message, variant: "destructive" }),
  });

  return (
    <div className="space-y-4" data-testid="security-incidents">
      <div className="bg-card border border-border/60 rounded-2xl p-4 text-sm text-muted-foreground">
        <p className="font-semibold text-foreground flex items-center gap-2"><ShieldAlert className="w-4 h-4" /> Duress PIN and emergency lock</p>
        <p className="mt-1">
          A <b>Duress PIN</b> incident means the customer may have been forced to pay. Their app shows nothing.
          Do not contact them through the app or by email first. Wait for them to reach support from a safe place.
          Money can still be paid in; nothing can leave until recovery is approved by two different staff members.
        </p>
      </div>
      <div className="bg-card border border-border/60 rounded-2xl p-4 space-y-2">
        <p className="font-semibold text-sm">Lock a customer's account for them</p>
        <p className="text-xs text-muted-foreground">For a customer who calls in about a lost phone or account takeover, after you have confirmed it is them.</p>
        <div className="flex flex-col md:flex-row gap-2">
          <Input value={lockUserId} onChange={(e) => setLockUserId(e.target.value)} placeholder="Customer ID" data-testid="security-lock-user" />
          <Input value={lockReason} onChange={(e) => setLockReason(e.target.value)} placeholder="Reason (at least 10 characters)" data-testid="security-lock-reason" />
          <Button size="sm" variant="destructive" disabled={lockForCustomer.isPending || !lockUserId.trim() || lockReason.trim().length < 10} onClick={() => lockForCustomer.mutate()} data-testid="security-lock-submit">
            Lock account
          </Button>
        </div>
      </div>
      <div className="flex gap-2">
        {(["ACTIVE", "RECOVERED", "ALL"] as const).map((s) => (
          <Button key={s} size="sm" variant={status === s ? "default" : "outline"} onClick={() => setStatus(s)}>
            {s === "ACTIVE" ? "Active" : s === "RECOVERED" ? "Recovered" : "All"}
          </Button>
        ))}
      </div>
      {list.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="security-incidents-empty">No incidents.</p>
      ) : (
        <div className="space-y-2">
          {rows.map((r) => (
            <div key={r.id} className="bg-card border border-border/60 rounded-2xl">
              <button
                className="w-full flex items-center gap-3 p-4 text-left"
                onClick={() => setOpen(open === r.userId ? null : r.userId)}
                data-testid={`security-incident-${r.id}`}
              >
                <Lock className={`w-4 h-4 ${r.kind === "DURESS" ? "text-destructive" : "text-warning"}`} />
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm">{r.customerName ?? r.userId} · {KIND_LABEL[r.kind]} #{r.id}</p>
                  <p className="text-xs text-muted-foreground">
                    {r.activatedAt ? formatDate(r.activatedAt, "d MMM yyyy, HH:mm") : "—"} · via {r.activatedVia} · {r.activatedIp ?? "no IP"} ·
                    {" "}{r.cardsFrozen} card(s) frozen{r.cardsFreezeUnconfirmed ? `, ${r.cardsFreezeUnconfirmed} unconfirmed` : ""}
                    {r.sessionsRevoked ? " · sessions ended" : ""}
                  </p>
                </div>
                <span className="text-xs font-medium">{r.status === "ACTIVE" ? (r.openRecoveryStatus ?? "Locked") : "Recovered"}</span>
                {open === r.userId ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
              {open === r.userId ? <IncidentDetail userId={r.userId} canOverride={canOverride} onChanged={() => list.refetch()} toast={toast} /> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function IncidentDetail({ userId, canOverride, onChanged, toast }: { userId: string; canOverride: boolean; onChanged: () => void; toast: ReturnType<typeof useToast>["toast"] }) {
  const detail = useQuery<SecurityDetail>({
    queryKey: [`/api/admin/security/users/${userId}`],
    queryFn: async () => (await apiRequest("GET", `/api/admin/security/users/${userId}`)).json(),
  });
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [procedure, setProcedure] = useState("IN_PERSON_ID_CHECK");
  const [evidence, setEvidence] = useState("");

  const act = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/admin/security/users/${userId}`] });
      onChanged();
      setNote("");
      toast({ title: "Recorded" });
    },
    onError: (e: any) => toast({ title: "Not done", description: e?.message, variant: "destructive" }),
  });

  if (detail.isLoading || !detail.data) return <div className="p-4"><Loader2 className="w-4 h-4 animate-spin" /></div>;
  const d = detail.data;
  const openReq = d.recoveries.find((r) => r.status === "OPEN" || r.status === "AWAITING_SECOND_APPROVAL") ?? null;

  return (
    <div className="border-t border-border/60 p-4 space-y-4 text-sm">
      <p>
        <b>{d.user.name ?? "Customer"}</b> · {d.user.email ?? "—"} · restriction: <b>{d.user.restriction ?? "none"}</b>
        {d.activeDuressIncident ? " · active duress incident (assisted recovery only)" : ""} · face check {d.faceCheckAvailable ? "available" : "NOT available"}
      </p>

      {d.user.restriction && !openReq ? (
        <div className="space-y-2">
          <p className="font-medium">Open an assisted recovery</p>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="How did the customer contact you, and how did you confirm it was them?" data-testid="security-open-reason" />
          <Button size="sm" disabled={act.isPending || reason.trim().length < 10} onClick={() => act.mutate(() => post(`/api/admin/security/users/${userId}/recovery`, { reason }))} data-testid="security-open-recovery">
            Open recovery
          </Button>
        </div>
      ) : null}

      {openReq ? (
        <div className="space-y-2 bg-muted/30 rounded-xl p-3">
          <p className="font-medium">Recovery {openReq.method === "SUPPORT_ASSISTED" ? "(support-assisted)" : "(self-service)"} · {openReq.status}</p>
          <p className="text-xs text-muted-foreground">{recoveryProofsLabel(openReq)} · expires {formatDate(openReq.expires_at, "d MMM yyyy, HH:mm")}</p>
          {openReq.first_approver ? <p className="text-xs">First approval: {openReq.first_approver} — {openReq.first_approver_note}</p> : null}
          {openReq.method === "SUPPORT_ASSISTED" ? (
            <>
              {openReq.status === "OPEN" ? (
                <>
                  <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Review note (at least 10 characters)" data-testid="security-review-note" />
                  <div className="flex gap-2">
                    <Button size="sm" disabled={act.isPending || note.trim().length < 10} onClick={() => act.mutate(() => post(`/api/admin/security/recovery/${openReq.id}/review`, { decision: "approve", note }))} data-testid="security-first-approve">
                      First approval
                    </Button>
                    <Button size="sm" variant="outline" disabled={act.isPending || note.trim().length < 10} onClick={() => act.mutate(() => post(`/api/admin/security/recovery/${openReq.id}/review`, { decision: "reject", note }))}>
                      Reject
                    </Button>
                  </div>
                </>
              ) : null}
              {openReq.status === "AWAITING_SECOND_APPROVAL" ? (
                <Button size="sm" disabled={act.isPending} onClick={() => act.mutate(() => post(`/api/admin/security/recovery/${openReq.id}/approve-second`, {}))} data-testid="security-second-approve">
                  Second approval: unlock account
                </Button>
              ) : null}
              {canOverride && openReq.status === "OPEN" && !openReq.face_verified_at && !openReq.override_procedure ? (
                <div className="space-y-2 border-t border-border/60 pt-2">
                  <p className="font-medium">Identity override (super admin)</p>
                  <p className="text-xs text-muted-foreground">Only after the customer's identity has been confirmed by one of these procedures. You will not be able to approve this recovery yourself.</p>
                  <select className="border rounded-md px-2 py-1 bg-background" value={procedure} onChange={(e) => setProcedure(e.target.value)}>
                    {d.overrideProcedures.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                  <Textarea value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="What was checked, by whom, when (at least 40 characters)" />
                  <Button size="sm" variant="destructive" disabled={act.isPending || evidence.trim().length < 40} onClick={() => act.mutate(() => post(`/api/admin/security/recovery/${openReq.id}/override`, { procedure, evidence }))}>
                    Record override
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      <div>
        <p className="font-medium mb-1">Trail</p>
        <div className="max-h-64 overflow-auto text-xs space-y-1">
          {d.events.map((e) => (
            <p key={e.id}>
              <span className="text-muted-foreground">{formatDate(e.created_at, "d MMM, HH:mm:ss")}</span> · <b>{e.event}</b> · {e.actor_type}
              {e.actor_name ? ` ${e.actor_name}` : ""}{e.ip ? ` · ${e.ip}` : ""}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}
