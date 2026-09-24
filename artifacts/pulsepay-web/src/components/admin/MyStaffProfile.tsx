import { useQuery } from "@tanstack/react-query";
import { IdCard } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";

interface StaffMe {
  staff: {
    id: string;
    staffId: string;
    email: string;
    fullName: string;
    department: string;
    status: string;
    roles: string[];
  } | null;
  authority: { roles: string[]; permissions: string[] };
}

function titleCase(v: string): string {
  return v.replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

export function MyStaffProfile({ active }: { active: boolean }) {
  const { data, isLoading } = useQuery<StaffMe>({
    queryKey: ["/api/staff/me"],
    queryFn: async () => (await apiRequest("GET", "/api/staff/me")).json(),
    enabled: active,
    staleTime: 60_000,
  });

  if (!active) return null;

  const staff = data?.staff;
  const roles = staff?.roles ?? data?.authority?.roles ?? [];

  return (
    <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4" data-testid="admin-staff-profile-card">
      <div>
        <h3 className="text-sm font-bold flex items-center gap-2">
          <IdCard className="w-4 h-4" /> Profile / Account
        </h3>
        <p className="text-xs text-muted-foreground mt-1">
          Your staff identity. Name, department and roles are set by a super administrator (on Admin
          Members) — this is where every audit entry you create resolves to.
        </p>
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : !staff ? (
        <p className="text-sm text-muted-foreground" data-testid="text-my-staff-none">
          Your staff profile could not be loaded.
        </p>
      ) : (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">Name</dt>
            <dd className="font-semibold" data-testid="text-my-staff-name">{staff.fullName}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Staff ID</dt>
            <dd className="font-mono font-semibold" data-testid="text-my-staff-id">{staff.staffId}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Corporate email</dt>
            <dd className="font-medium break-all" data-testid="text-my-staff-email">{staff.email}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Department</dt>
            <dd className="font-medium">
              {staff.department && staff.department !== "UNASSIGNED" ? titleCase(staff.department) : "Not set"}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-xs text-muted-foreground mb-1">Roles</dt>
            <dd className="flex flex-wrap gap-1.5" data-testid="text-my-staff-roles">
              {roles.length === 0 ? (
                <span className="text-muted-foreground text-xs">No roles</span>
              ) : (
                roles.map((r) => (
                  <span key={r} className="text-micro font-semibold px-2 py-0.5 rounded bg-primary/10 text-primary">
                    {titleCase(r)}
                  </span>
                ))
              )}
            </dd>
          </div>
        </dl>
      )}
    </div>
  );
}
