import { useQuery } from "@tanstack/react-query";
import { Activity, AlertTriangle, CheckCircle2 } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Skeleton } from "@/components/ui/skeleton";

/*
 * Is the automation actually running? Read from scheduled_job_runs (api-server/src/cron-utils.ts):
 * every background job records its last success, outcome, error and run count there, and the claim
 * is a database lease, so this is the real schedule rather than a log line.
 */

interface Job {
  jobName: string;
  intervalMs: number;
  lastSuccessAt: string | null;
  lastOutcome: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  consecutiveFailures: number;
  totalRuns: number;
  runningSince: string | null;
  overdueMs: number;
}

const every = (ms: number) => {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} day`;
};

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

export function jobState(j: Job): "ok" | "late" | "failing" | "never" {
  if (!j.lastSuccessAt) return "never";
  if (j.consecutiveFailures > 0) return "failing";
  if (j.overdueMs > j.intervalMs) return "late";
  return "ok";
}

export function AutomationStatus({ active }: { active: boolean }) {
  const q = useQuery<{ jobs: Job[]; overdue: string[]; failing: string[] }>({
    queryKey: ["/api/admin/diag/jobs"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/diag/jobs")).json(),
    enabled: active,
    refetchInterval: active ? 60_000 : false,
  });

  const jobs = q.data?.jobs ?? [];
  const bad = jobs.filter((j) => jobState(j) !== "ok");

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden" data-testid="automation-status">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <Activity className="w-4 h-4 text-info" />
        <div className="min-w-0 flex-1">
          <h3 className="font-bold text-sm">Automation</h3>
          <p className="text-micro text-muted-foreground">
            Every background job, from the schedule table it records each run in. Refreshes every minute.
          </p>
        </div>
        {q.data && (
          bad.length === 0 ? (
            <span className="text-xs font-semibold text-success flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" /> All {jobs.length} running on schedule
            </span>
          ) : (
            <span className="text-xs font-semibold text-destructive flex items-center gap-1">
              <AlertTriangle className="w-3.5 h-3.5" /> {bad.length} of {jobs.length} need attention
            </span>
          )
        )}
      </div>
      {q.isLoading ? (
        <div className="p-4"><Skeleton className="h-24 rounded-xl" /></div>
      ) : q.isError ? (
        <p className="p-4 text-xs text-destructive">The job schedule could not be read: {(q.error as Error).message}</p>
      ) : (
        <div className="max-h-[420px] overflow-y-auto divide-y divide-border/40">
          {[...jobs]
            .sort((a, b) => Number(jobState(a) === "ok") - Number(jobState(b) === "ok") || a.jobName.localeCompare(b.jobName))
            .map((j) => {
              const st = jobState(j);
              return (
                <div key={j.jobName} className="px-5 py-2 flex items-center gap-3 text-xs" data-testid={`job-${j.jobName}`}>
                  <span className={`w-2 h-2 rounded-full shrink-0 ${st === "ok" ? "bg-success" : st === "late" ? "bg-warning" : "bg-destructive"}`} />
                  <span className="font-mono flex-1 truncate">{j.jobName}</span>
                  <span className="text-muted-foreground w-20 text-right">every {every(j.intervalMs)}</span>
                  <span className="text-muted-foreground w-28 text-right">{ago(j.lastSuccessAt)}</span>
                  <span className="text-muted-foreground w-20 text-right tabular-nums">{j.totalRuns.toLocaleString()} runs</span>
                  <span className={`w-40 truncate text-right ${st === "ok" ? "text-success" : "text-destructive"}`} title={j.lastError ?? ""}>
                    {st === "ok" ? "on schedule" : st === "late" ? "late" : st === "never" ? "never succeeded" : `failing ×${j.consecutiveFailures}: ${j.lastError ?? ""}`}
                  </span>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}
