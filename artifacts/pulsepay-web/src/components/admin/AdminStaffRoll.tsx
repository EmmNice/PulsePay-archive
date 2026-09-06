/**
 * The staffing roll behind the audit trail.
 * ─────────────────────────────────────────────────────────────────────────────
 * Every action in this console is written to `admin_audit_logs` under the acting officer's staff ID,
 * and a compliance review resolves that id back to a person here. So this screen is not an
 * administrative nicety — it is the half of the audit trail that makes the other half legible.
 *
 * ## Why it has to exist rather than being an API-only feature
 *
 * The migration backfills every admin who predates staff IDs, and it gives them `UNASSIGNED` as a
 * department — honestly, because nobody has said what it should be and guessing "COMPLIANCE" from a
 * privilege flag would put a fabricated fact into a compliance record. Without a screen, those records
 * stay incomplete for ever and the requirement that every admin carry a department is satisfied only
 * on paper.
 *
 * ## What it deliberately cannot do
 *
 * Change a staff ID, or move one to a different person. An immutable audit row already carries the id;
 * reassigning it would silently re-attribute every historical action taken under it — the exact
 * tampering the audit table's UPDATE trigger prevents, achieved by editing a different table. The
 * server refuses it too; this just does not offer it.
 *
 * Suspension here revokes the CONSOLE and nothing else. It is deliberately not `users.isSuspended`,
 * because an admin is also a customer in this data model and that flag would freeze the person's own
 * wallet as a side effect of an HR decision.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, ShieldOff, ShieldCheck, X } from "lucide-react";

import { API_BASE, apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/formatDate";
import { toUserMessage } from "@/lib/errors";

interface StaffRow {
  staff_id: string;
  user_id: string;
  full_name: string;
  corporate_email: string;
  login_email: string | null;
  department: string;
  status: "ACTIVE" | "SUSPENDED";
  role_id: string;
  has_admin_access: boolean;
  created_by_staff_id: string | null;
  created_at: string;
}

interface StaffResponse {
  staff: StaffRow[];
  departments: string[];
  incomplete: number;
}

const QUERY_KEY = ["/api/admin/staff"] as const;

/** Readable department, without inventing one for the backfill value. */
function departmentLabel(value: string): string {
  if (value === "UNASSIGNED") return "Not set";
  return value.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

export function AdminStaffRoll({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ fullName: string; department: string }>({
    fullName: "",
    department: "",
  });

  const { data, isLoading, isError, error } = useQuery<StaffResponse>({
    queryKey: QUERY_KEY,
    queryFn: async () =>
      (await apiRequest("GET", `${API_BASE}/api/admin/staff`)).json(),
    // Only when the tab is open: this is a super-admin screen, not something to poll in the background.
    enabled: active,
  });

  const save = useMutation({
    mutationFn: async (input: { userId: string; fullName: string; department: string }) =>
      (
        await apiRequest("PATCH", `${API_BASE}/api/admin/staff/${input.userId}`, {
          fullName: input.fullName,
          department: input.department,
        })
      ).json(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      setEditing(null);
      toast({ title: "Staff record updated" });
    },
    onError: (err) =>
      toast({ title: "Could not save", description: toUserMessage(err), variant: "destructive" }),
  });

  const setStatus = useMutation({
    mutationFn: async (input: { userId: string; status: "ACTIVE" | "SUSPENDED" }) =>
      (
        await apiRequest("PATCH", `${API_BASE}/api/admin/staff/${input.userId}/status`, {
          status: input.status,
        })
      ).json(),
    onSuccess: (_res, input) => {
      queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      toast({
        title: input.status === "SUSPENDED" ? "Console access suspended" : "Console access restored",
      });
    },
    onError: (err) =>
      toast({ title: "Could not change status", description: toUserMessage(err), variant: "destructive" }),
  });

  const rows = useMemo(() => data?.staff ?? [], [data]);
  const departments = data?.departments ?? [];

  if (!active) return null;

  if (isLoading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-16 rounded-xl" />
        ))}
      </div>
    );
  }

  /*
   * The error state comes BEFORE the empty state.
   *
   * A roll that failed to load renders identically to a platform with no admins otherwise — which is
   * the mistake the security queue made, where a failing panel read as an empty one and an operator
   * spent an hour on it. See security-queue-cannot-fail-silently.test.ts.
   */
  if (isError) {
    return (
      <div
        className="rounded-2xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-5 space-y-1"
        data-testid="admin-staff-error"
      >
        <p className="text-sm font-semibold text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4" /> Could not load the staff roll.
        </p>
        <p className="text-xs text-red-600 dark:text-red-400">{toUserMessage(error)}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="admin-staff-roll">
      <div className="space-y-1">
        <h3 className="text-sm font-bold">Admin staff records</h3>
        <p className="text-xs text-muted-foreground">
          Every action in this console is recorded against the acting officer&apos;s staff ID. These are
          the records those IDs resolve to.
        </p>
      </div>

      {/*
        The gap the backfill leaves, stated as a prompt rather than left to be discovered.
        Admins created before staff records existed have no department, and nobody can guess it for them.
      */}
      {(data?.incomplete ?? 0) > 0 && (
        <div
          className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2"
          data-testid="admin-staff-incomplete"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {data!.incomplete} active {data!.incomplete === 1 ? "record has" : "records have"} no
            department set. These were created before staff records existed — set one so compliance
            reporting can group by it.
          </span>
        </div>
      )}

      <div className="space-y-2">
        {rows.map((row) => {
          const isEditing = editing === row.user_id;
          return (
            <div
              key={row.staff_id}
              className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
              data-testid={`staff-row-${row.staff_id}`}
            >
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-bold" data-testid="staff-id">
                      {row.staff_id}
                    </span>
                    <span className="text-sm font-semibold truncate">{row.full_name}</span>
                    {row.status === "SUSPENDED" && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300">
                        SUSPENDED
                      </span>
                    )}
                    {/*
                      Live privilege, shown next to the staffing status because the two legitimately
                      disagree: a record is KEPT after a demotion so historical audit lines still
                      resolve. Showing only `status` would present a demoted admin as active.
                    */}
                    {!row.has_admin_access && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                        NO ADMIN ACCESS
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5 truncate">
                    {row.corporate_email}
                    {row.login_email && row.login_email !== row.corporate_email
                      ? ` · signs in as ${row.login_email}`
                      : ""}
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {row.role_id} · {departmentLabel(row.department)} · issued{" "}
                    {formatDate(row.created_at, "d MMM yyyy")}
                    {row.created_by_staff_id ? ` by ${row.created_by_staff_id}` : ""}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {!isEditing && (
                    <button
                      onClick={() => {
                        setEditing(row.user_id);
                        setDraft({
                          fullName: row.full_name,
                          department: row.department === "UNASSIGNED" ? "" : row.department,
                        });
                      }}
                      className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold hover:bg-muted transition-colors"
                      data-testid={`staff-edit-${row.staff_id}`}
                    >
                      Edit
                    </button>
                  )}
                  {row.status === "ACTIVE" ? (
                    <button
                      onClick={() => setStatus.mutate({ userId: row.user_id, status: "SUSPENDED" })}
                      disabled={setStatus.isPending}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 text-xs font-semibold hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                      data-testid={`staff-suspend-${row.staff_id}`}
                      title="Revokes the admin console only. It does not touch this person's wallet."
                    >
                      <ShieldOff className="w-3.5 h-3.5" /> Suspend
                    </button>
                  ) : (
                    <button
                      onClick={() => setStatus.mutate({ userId: row.user_id, status: "ACTIVE" })}
                      disabled={setStatus.isPending}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-semibold hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors disabled:opacity-50"
                      data-testid={`staff-restore-${row.staff_id}`}
                    >
                      <ShieldCheck className="w-3.5 h-3.5" /> Restore
                    </button>
                  )}
                </div>
              </div>

              {isEditing && (
                <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-border/60">
                  <input
                    value={draft.fullName}
                    onChange={(e) => setDraft((d) => ({ ...d, fullName: e.target.value }))}
                    placeholder="Full name"
                    className="flex-1 px-3 py-2 rounded-lg border border-border bg-background text-sm"
                    data-testid="staff-draft-name"
                  />
                  {/*
                    A closed list, served by the endpoint rather than duplicated here — a client list
                    that drifted from the server's would offer a department the save then refuses.
                  */}
                  <select
                    value={draft.department}
                    onChange={(e) => setDraft((d) => ({ ...d, department: e.target.value }))}
                    className="px-3 py-2 rounded-lg border border-border bg-background text-sm"
                    data-testid="staff-draft-department"
                  >
                    <option value="">Department…</option>
                    {departments.map((d) => (
                      <option key={d} value={d}>
                        {departmentLabel(d)}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() =>
                      save.mutate({
                        userId: row.user_id,
                        fullName: draft.fullName,
                        department: draft.department,
                      })
                    }
                    disabled={save.isPending || !draft.fullName.trim() || !draft.department}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-50"
                    data-testid="staff-draft-save"
                  >
                    {save.isPending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5" />
                    )}
                    Save
                  </button>
                  <button
                    onClick={() => setEditing(null)}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-semibold"
                  >
                    <X className="w-3.5 h-3.5" /> Cancel
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {rows.length === 0 && (
          <p className="text-xs text-muted-foreground py-6 text-center" data-testid="admin-staff-empty">
            No staff records yet. They are created when an admin accepts an invitation.
          </p>
        )}
      </div>
    </div>
  );
}
