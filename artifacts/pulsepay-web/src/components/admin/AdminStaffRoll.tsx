/**
 * Staff management — the console screen for the standalone staff identity.
 * ─────────────────────────────────────────────────────────────────────────────
 * Backed entirely by /api/staff/accounts (the staff identity), NOT the customer users table. A row
 * here is a `staff_accounts` record: its own login, its own roles, its own audit identity. This
 * screen lists them and lets a super administrator:
 *
 *   - correct the staffing name and department (PATCH /api/staff/accounts/:id),
 *   - change the roles that grant every permission (PATCH /api/staff/accounts/:id/roles),
 *   - suspend or restore console access (PATCH /api/staff/accounts/:id/status).
 *
 * It deliberately cannot change a staff ID (an immutable audit handle) or a password (recovery is a
 * fresh super-admin invitation). Suspension revokes the CONSOLE and touches nothing else — a staff
 * account owns no wallet or customer record to freeze.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, ShieldOff, ShieldCheck, X } from "lucide-react";

import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/formatDate";
import { toUserMessage } from "@/lib/errors";

interface StaffAccount {
  id: string;
  staffId: string;
  email: string;
  fullName: string;
  department: string;
  status: "ACTIVE" | "SUSPENDED" | "INVITED";
  roles: string[];
  lastLoginAt: string | null;
  createdAt: string | null;
}

interface AccountsResponse {
  accounts: StaffAccount[];
  departments: string[];
  roles: string[];
}

const QUERY_KEY = ["/api/staff/accounts"] as const;

function titleCase(value: string): string {
  return value.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function departmentLabel(value: string): string {
  return value === "UNASSIGNED" ? "Not set" : titleCase(value);
}

export function AdminStaffRoll({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ fullName: string; department: string; roles: string[] }>({
    fullName: "",
    department: "",
    roles: [],
  });

  const { data, isLoading, isError, error } = useQuery<AccountsResponse>({
    queryKey: QUERY_KEY,
    queryFn: async () => (await apiRequest("GET", "/api/staff/accounts")).json(),
    enabled: active,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: QUERY_KEY });

  const saveProfile = useMutation({
    mutationFn: async (input: { id: string; fullName: string; department: string }) =>
      (await apiRequest("PATCH", `/api/staff/accounts/${input.id}`, {
        fullName: input.fullName,
        department: input.department,
      })).json(),
    onSuccess: () => { invalidate(); setEditing(null); toast({ title: "Staff record updated" }); },
    onError: (err) => toast({ title: "Could not save", description: toUserMessage(err), variant: "destructive" }),
  });

  const saveRoles = useMutation({
    mutationFn: async (input: { id: string; roles: string[] }) =>
      (await apiRequest("PATCH", `/api/staff/accounts/${input.id}/roles`, { roles: input.roles })).json(),
    onSuccess: () => { invalidate(); toast({ title: "Roles updated" }); },
    onError: (err) => toast({ title: "Could not change roles", description: toUserMessage(err), variant: "destructive" }),
  });

  const setStatus = useMutation({
    mutationFn: async (input: { id: string; status: "ACTIVE" | "SUSPENDED" }) =>
      (await apiRequest("PATCH", `/api/staff/accounts/${input.id}/status`, { status: input.status })).json(),
    onSuccess: (_res, input) => {
      invalidate();
      toast({ title: input.status === "SUSPENDED" ? "Console access suspended" : "Console access restored" });
    },
    onError: (err) => toast({ title: "Could not change status", description: toUserMessage(err), variant: "destructive" }),
  });

  const rows = useMemo(() => data?.accounts ?? [], [data]);
  const departments = data?.departments ?? [];
  const allRoles = data?.roles ?? [];

  if (!active) return null;

  if (isLoading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => <Skeleton key={i} className="h-16 rounded-xl" />)}
      </div>
    );
  }

  // The error state comes BEFORE the empty state: a roll that failed to load must not read as a
  // platform with no staff.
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
        <h3 className="text-sm font-bold">Staff accounts</h3>
        <p className="text-xs text-muted-foreground">
          Standalone staff identities — their own login, roles and audit id. Not customer accounts.
          Every console action is recorded against the acting officer&apos;s staff id.
        </p>
      </div>

      <div className="space-y-2">
        {rows.map((row) => {
          const isEditing = editing === row.id;
          return (
            <div
              key={row.id}
              className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
              data-testid={`staff-row-${row.staffId}`}
            >
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-bold" data-testid="staff-id">{row.staffId}</span>
                    <span className="text-sm font-semibold truncate">{row.fullName}</span>
                    {row.status === "SUSPENDED" && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300">
                        SUSPENDED
                      </span>
                    )}
                    {row.status === "INVITED" && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                        INVITED
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5 truncate">{row.email}</p>
                  <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                    {row.roles.length === 0 ? (
                      <span className="text-[11px] text-muted-foreground">No roles</span>
                    ) : (
                      row.roles.map((r) => (
                        <span key={r} className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                          {titleCase(r)}
                        </span>
                      ))
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-1">
                    {departmentLabel(row.department)}
                    {row.createdAt ? ` · joined ${formatDate(row.createdAt, "d MMM yyyy")}` : ""}
                    {row.lastLoginAt ? ` · last in ${formatDate(row.lastLoginAt, "d MMM yyyy")}` : ""}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {!isEditing && (
                    <button
                      onClick={() => {
                        setEditing(row.id);
                        setDraft({
                          fullName: row.fullName,
                          department: row.department === "UNASSIGNED" ? "" : row.department,
                          roles: [...row.roles],
                        });
                      }}
                      className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold hover:bg-muted transition-colors"
                      data-testid={`staff-edit-${row.staffId}`}
                    >
                      Edit
                    </button>
                  )}
                  {row.status === "ACTIVE" ? (
                    <button
                      onClick={() => setStatus.mutate({ id: row.id, status: "SUSPENDED" })}
                      disabled={setStatus.isPending}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 text-xs font-semibold hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                      data-testid={`staff-suspend-${row.staffId}`}
                      title="Revokes the console only. A staff account owns no wallet."
                    >
                      <ShieldOff className="w-3.5 h-3.5" /> Suspend
                    </button>
                  ) : row.status === "SUSPENDED" ? (
                    <button
                      onClick={() => setStatus.mutate({ id: row.id, status: "ACTIVE" })}
                      disabled={setStatus.isPending}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-semibold hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors disabled:opacity-50"
                      data-testid={`staff-restore-${row.staffId}`}
                    >
                      <ShieldCheck className="w-3.5 h-3.5" /> Restore
                    </button>
                  ) : null}
                </div>
              </div>

              {isEditing && (
                <div className="space-y-3 pt-2 border-t border-border/60">
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      value={draft.fullName}
                      onChange={(e) => setDraft((d) => ({ ...d, fullName: e.target.value }))}
                      placeholder="Full name"
                      className="flex-1 px-3 py-2 rounded-lg border border-border bg-background text-sm"
                      data-testid="staff-draft-name"
                    />
                    <select
                      value={draft.department}
                      onChange={(e) => setDraft((d) => ({ ...d, department: e.target.value }))}
                      className="px-3 py-2 rounded-lg border border-border bg-background text-sm"
                      data-testid="staff-draft-department"
                    >
                      <option value="">Department…</option>
                      {departments.map((d) => <option key={d} value={d}>{departmentLabel(d)}</option>)}
                    </select>
                    <button
                      onClick={() => saveProfile.mutate({ id: row.id, fullName: draft.fullName, department: draft.department })}
                      disabled={saveProfile.isPending || !draft.fullName.trim() || !draft.department}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-50"
                      data-testid="staff-draft-save"
                    >
                      {saveProfile.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                      Save details
                    </button>
                    <button
                      onClick={() => setEditing(null)}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs font-semibold"
                    >
                      <X className="w-3.5 h-3.5" /> Cancel
                    </button>
                  </div>

                  {/* Roles — the whole of this account's authority. Saved separately so a name fix
                      and a privilege change are two deliberate, separately-audited actions. */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5">Roles</p>
                    <div className="flex flex-wrap gap-1.5">
                      {allRoles.map((r) => {
                        const on = draft.roles.includes(r);
                        return (
                          <button
                            key={r}
                            onClick={() =>
                              setDraft((d) => ({
                                ...d,
                                roles: on ? d.roles.filter((x) => x !== r) : [...d.roles, r],
                              }))
                            }
                            className={`text-[11px] font-semibold px-2 py-1 rounded-lg border transition-colors ${
                              on
                                ? "bg-primary/10 text-primary border-primary/40"
                                : "bg-background text-muted-foreground border-border hover:bg-muted"
                            }`}
                            data-testid={`staff-role-${row.staffId}-${r}`}
                          >
                            {titleCase(r)}
                          </button>
                        );
                      })}
                    </div>
                    <button
                      onClick={() => saveRoles.mutate({ id: row.id, roles: draft.roles })}
                      disabled={saveRoles.isPending}
                      className="mt-2 flex items-center gap-1.5 px-3 py-2 rounded-lg bg-primary-fill text-primary-foreground text-xs font-semibold disabled:opacity-50"
                      data-testid="staff-roles-save"
                    >
                      {saveRoles.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                      Save roles
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {rows.length === 0 && (
          <p className="text-xs text-muted-foreground py-6 text-center" data-testid="admin-staff-empty">
            No staff accounts yet. Invite one below — they set their own password from the emailed link.
          </p>
        )}
      </div>
    </div>
  );
}
