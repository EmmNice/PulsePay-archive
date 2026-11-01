import React, { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, Fingerprint, Loader2, Search, ShieldCheck } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";

/**
 * Identity console. Everything shown here is masked by the server — there is no unmask, because
 * the vault holds no full BVN/NIN and no image. Opening a record asks for a reason, which the
 * server stores in the identity access log alongside the staff member's name.
 */

interface MaskedNumber {
  status: string;
  maskedNumber: string | null;
  verifiedAt: string | null;
  provider: string | null;
  providerRef: string | null;
}

export interface MaskedIdentityRecord {
  userId: string;
  name: string | null;
  email: string | null;
  kycTier: number;
  kycStatus: string;
  bvn: MaskedNumber;
  nin: MaskedNumber;
  bvnConfirmationSource: string | null;
  ninConfirmationSource: string | null;
  verifiedProfile: { name: string | null; gender: string | null; birthYear: string | null; phone: string | null; hasAddress: boolean } | null;
  facialStatus: string;
  duplicate: { flaggedAt: string; otherUserId: string | null } | null;
  erasedAt: string | null;
  lastSyncedAt: string | null;
}

interface IdentityEvent {
  id: string;
  userId: string;
  kind: string;
  provider: string;
  providerRef: string | null;
  outcome: string;
  reasonCode: string | null;
  environment: string;
  createdAt: string;
}

interface AccessEntry {
  id: string;
  actorType: string;
  actorId: string;
  actorEmail: string | null;
  action: string;
  targetUserId: string | null;
  reason: string | null;
  createdAt: string;
}

type View = "search" | "failures" | "audit" | "corrections" | "deletions";

const DATE_FMT = "d MMM yyyy, HH:mm";

const VIEW_LABELS: Record<View, string> = {
  search: "Records",
  failures: "Verification failures",
  corrections: "Correction requests",
  deletions: "Provider deletions",
  audit: "Access audit",
};

const OUTCOME_STYLE: Record<string, string> = {
  PASSED: "bg-success-surface text-success",
  FAILED: "bg-destructive-surface text-destructive",
  FLAGGED: "bg-warning-surface text-warning",
  REVIEW: "bg-pending-surface text-pending",
  ERROR: "bg-muted text-muted-foreground",
};

/** How 9PSB's approval reached PulsePay — shown so nobody mistakes a backfill for a live confirmation. */
export function confirmationLabel(source: string | null | undefined): string {
  switch (source) {
    case "PROVIDER_RESPONSE":
      return "9PSB response";
    case "WEBHOOK":
      return "9PSB webhook";
    case "PROVIDER_REQUERY":
      return "9PSB status query";
    case "LEGACY_BACKFILL":
      return "Backfilled (verified before the vault)";
    default:
      return "—";
  }
}

/** Simulated and sandbox results are labelled so nobody mistakes them for a live verification. */
export function environmentLabel(env: string): string {
  if (env === "LIVE") return "Live";
  if (env === "SIMULATED") return "Simulated — not a real verification";
  return "Sandbox";
}

export function isValidAccessReason(reason: string): boolean {
  const r = reason.trim();
  return r.length >= 10 && r.length <= 300;
}

/** Decide which search field the staff member typed, without ever echoing a BVN back. */
export function classifySearchTerm(term: string): Record<string, string> | null {
  const t = term.trim();
  if (!t) return null;
  const digits = t.replace(/\s/g, "");
  if (/^\d{11}$/.test(digits)) return { identityNumber: digits };
  if (t.includes("@")) return { email: t };
  if (/^[A-Za-z0-9_-]{1,64}$/.test(t)) return { userId: t };
  return null;
}

function Badge({ value, styles = OUTCOME_STYLE }: { value: string; styles?: Record<string, string> }) {
  return (
    <span className={`inline-flex rounded px-2 py-0.5 text-xs font-medium ${styles[value] ?? "bg-muted text-muted-foreground"}`}>
      {value}
    </span>
  );
}

function RecordDetail({ userId, reason, onClose, isSuperAdmin }: { userId: string; reason: string; onClose: () => void; isSuperAdmin: boolean }) {
  const { toast } = useToast();
  const [revokeReason, setRevokeReason] = useState("");
  const detail = useQuery<{ record: MaskedIdentityRecord; events: IdentityEvent[]; enrollments: any[] }>({
    queryKey: [`/api/admin/identity/records/${encodeURIComponent(userId)}`, reason],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/identity/records/${encodeURIComponent(userId)}?reason=${encodeURIComponent(reason)}`)).json(),
    staleTime: 0,
    gcTime: 0,
  });
  const [dupReason, setDupReason] = useState("");
  const [eraseReason, setEraseReason] = useState("");
  // Four-eyes: the first press drafts an approval; once a second super admin approves it in
  // Approvals, pressing Erase again executes it with the same reason.
  const [eraseApprovalId, setEraseApprovalId] = useState<number | null>(null);
  const erase = useMutation({
    mutationFn: async () =>
      (
        await apiRequest("POST", `/api/admin/identity/records/${encodeURIComponent(userId)}/erase`, {
          reason: eraseReason,
          ...(eraseApprovalId ? { approvalId: eraseApprovalId } : {}),
        })
      ).json(),
    onSuccess: (out: any) => {
      if (out?.code === "DUAL_CONTROL_REQUIRED") {
        setEraseApprovalId(Number(out.approvalId));
        toast({ title: "Sent for approval", description: "A second super admin must approve this in Approvals, then press Erase again." });
        return;
      }
      toast({ title: "Identity data erased" });
      setEraseReason("");
      setEraseApprovalId(null);
      detail.refetch();
    },
    onError: (e: any) => toast({ title: "Could not erase", description: String(e?.message ?? e), variant: "destructive" }),
  });
  const clearDuplicate = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/identity/records/${encodeURIComponent(userId)}/duplicate/clear`, { reason: dupReason })).json(),
    onSuccess: () => {
      toast({ title: "Duplicate flag cleared" });
      setDupReason("");
      detail.refetch();
    },
    onError: (e: any) => toast({ title: "Could not clear the flag", description: String(e?.message ?? e), variant: "destructive" }),
  });
  const revoke = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/identity/records/${encodeURIComponent(userId)}/facial/revoke`, { reason: revokeReason })).json(),
    onSuccess: () => {
      toast({ title: "Facial enrollment revoked" });
      setRevokeReason("");
      detail.refetch();
    },
    onError: (e: any) => toast({ title: "Could not revoke", description: String(e?.message ?? e), variant: "destructive" }),
  });

  if (detail.isLoading) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (detail.isError || !detail.data) return <p className="text-sm text-destructive">Could not load this record.</p>;
  const { record, events, enrollments } = detail.data;

  return (
    <div className="space-y-4 rounded-lg border p-4" data-testid="identity-record-detail">
      <div className="flex items-start justify-between">
        <div>
          <h3 className="font-semibold">{record.name ?? record.userId}</h3>
          <p className="text-xs text-muted-foreground">
            {record.userId} · {record.email ?? "no email"} · masked
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      {record.duplicate && (
        <div className="flex items-center gap-2 rounded bg-warning-surface p-2 text-sm text-warning">
          <AlertTriangle className="h-4 w-4" /> Same BVN/NIN as account {record.duplicate.otherUserId} (flagged{" "}
          {formatDate(record.duplicate.flaggedAt, DATE_FMT)}). Facial enrollment is blocked until reviewed.
        </div>
      )}
      {record.duplicate && (
        <div className="flex gap-2">
          <input
            className="flex-1 rounded border px-2 py-1 text-sm"
            placeholder="Review outcome — why this is not a duplicate (min 10 characters)"
            value={dupReason}
            onChange={(e) => setDupReason(e.target.value)}
          />
          <Button size="sm" variant="outline" disabled={!isValidAccessReason(dupReason) || clearDuplicate.isPending} onClick={() => clearDuplicate.mutate()}>
            Clear flag
          </Button>
        </div>
      )}
      <dl className="grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
        <div><dt className="text-muted-foreground">KYC</dt><dd>Tier {record.kycTier} · {record.kycStatus}</dd></div>
        <div><dt className="text-muted-foreground">BVN</dt><dd>{record.bvn.status} {record.bvn.maskedNumber ?? ""}</dd></div>
        <div><dt className="text-muted-foreground">NIN</dt><dd>{record.nin.status} {record.nin.maskedNumber ?? ""}</dd></div>
        <div><dt className="text-muted-foreground">Face</dt><dd>{record.facialStatus}</dd></div>
        <div><dt className="text-muted-foreground">BVN verified by</dt><dd>{record.bvn.provider ?? "—"} {record.bvn.providerRef ?? ""} · {confirmationLabel(record.bvnConfirmationSource)}</dd></div>
        <div><dt className="text-muted-foreground">NIN verified by</dt><dd>{record.nin.provider ?? "—"} {record.nin.providerRef ?? ""} · {confirmationLabel(record.ninConfirmationSource)}</dd></div>
        <div><dt className="text-muted-foreground">Name (9PSB)</dt><dd>{record.verifiedProfile?.name ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">Born / phone</dt><dd>{record.verifiedProfile?.birthYear ?? "—"} · {record.verifiedProfile?.phone ?? "—"}</dd></div>
      </dl>
      {record.erasedAt && <p className="text-xs text-muted-foreground">Identity data erased {formatDate(record.erasedAt, DATE_FMT)}.</p>}

      <section>
        <h4 className="mb-1 text-sm font-medium">Facial enrollments</h4>
        {enrollments.length === 0 ? (
          <p className="text-xs text-muted-foreground">None.</p>
        ) : (
          <ul className="space-y-1 text-xs">
            {enrollments.map((e) => (
              <li key={e.id}>
                <Badge value={e.status} styles={{ ENROLLED: OUTCOME_STYLE.PASSED, REVOKED: OUTCOME_STYLE.ERROR }} /> {e.provider} ·{" "}
                {environmentLabel(e.environment)} · {e.enrollmentJobRef ?? "no job"} · provider deletion {e.providerDeletionStatus}
              </li>
            ))}
          </ul>
        )}
        {enrollments.some((e) => e.status === "ENROLLED" || e.status === "PENDING") && (
          <div className="mt-2 flex gap-2">
            <input
              className="flex-1 rounded border px-2 py-1 text-sm"
              placeholder="Reason for revoking (min 10 characters)"
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={!isValidAccessReason(revokeReason) || revoke.isPending}
              onClick={() => revoke.mutate()}
            >
              Revoke
            </Button>
          </div>
        )}
      </section>

      <section>
        <h4 className="mb-1 text-sm font-medium">Verification history</h4>
        <EventTable events={events} />
      </section>

      {isSuperAdmin && !record.erasedAt && (
        <section className="rounded border border-destructive-border p-2">
          <h4 className="text-sm font-medium">Erase identity data</h4>
          <p className="text-xs text-muted-foreground">
            Only for a closed account whose retention period has expired. Irreversible; logged with your reason.
          </p>
          <div className="mt-2 flex gap-2">
            <input
              className="flex-1 rounded border px-2 py-1 text-sm"
              placeholder="Erasure authority / ticket (min 10 characters)"
              value={eraseReason}
              onChange={(e) => setEraseReason(e.target.value)}
            />
            <Button size="sm" variant="destructive" disabled={!isValidAccessReason(eraseReason) || erase.isPending} onClick={() => erase.mutate()}>
              {eraseApprovalId ? "Erase (approved?)" : "Erase"}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}

function EventTable({ events, showUser = false }: { events: IdentityEvent[]; showUser?: boolean }) {
  if (events.length === 0) return <p className="text-xs text-muted-foreground">No events.</p>;
  return (
    <table className="w-full text-xs">
      <thead className="text-left text-muted-foreground">
        <tr>
          <th className="py-1">When</th>
          {showUser && <th>Customer</th>}
          <th>Check</th>
          <th>Outcome</th>
          <th>Reason</th>
          <th>Provider ref</th>
          <th>Environment</th>
        </tr>
      </thead>
      <tbody>
        {events.map((e) => (
          <tr key={e.id} className="border-t">
            <td className="py-1">{formatDate(e.createdAt, DATE_FMT)}</td>
            {showUser && <td>{e.userId}</td>}
            <td>{e.kind}</td>
            <td><Badge value={e.outcome} /></td>
            <td>{e.reasonCode ?? "—"}</td>
            <td>{e.provider} {e.providerRef ?? ""}</td>
            <td>{environmentLabel(e.environment)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface CorrectionRequest {
  id: string;
  userId: string;
  field: string;
  description: string;
  status: string;
  createdAt: string;
}

/**
 * Rectification requests. A verified attribute came from 9PSB, so staff cannot overwrite it: the
 * outcomes are "customer re-verifies" or "rejected", each with a note the customer sees.
 */
function CorrectionsQueue() {
  const { toast } = useToast();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const list = useQuery<{ requests: CorrectionRequest[] }>({
    queryKey: ["/api/admin/identity/corrections"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/identity/corrections")).json(),
  });
  const resolve = useMutation({
    mutationFn: async (v: { id: string; outcome: "REVERIFY" | "REJECTED" }) =>
      (await apiRequest("POST", `/api/admin/identity/corrections/${v.id}/resolve`, { outcome: v.outcome, note: notes[v.id] ?? "" })).json(),
    onSuccess: () => {
      toast({ title: "Request resolved" });
      list.refetch();
    },
    onError: (e: any) => toast({ title: "Could not resolve", description: String(e?.message ?? e), variant: "destructive" }),
  });

  if (list.isLoading) return <Loader2 className="h-5 w-5 animate-spin" />;
  const rows = list.data?.requests ?? [];
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">No open correction requests.</p>;
  return (
    <ul className="space-y-3">
      {rows.map((r) => (
        <li key={r.id} className="rounded border p-3 text-sm">
          <div className="text-xs text-muted-foreground">
            {formatDate(r.createdAt, DATE_FMT)} · {r.userId} · {r.field}
          </div>
          <p className="my-1">{r.description}</p>
          <div className="flex flex-wrap gap-2">
            <input
              className="flex-1 rounded border px-2 py-1 text-sm"
              placeholder="Note to the customer (min 10 characters)"
              value={notes[r.id] ?? ""}
              onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })}
            />
            <Button size="sm" disabled={!isValidAccessReason(notes[r.id] ?? "") || resolve.isPending} onClick={() => resolve.mutate({ id: r.id, outcome: "REVERIFY" })}>
              Ask to re-verify
            </Button>
            <Button size="sm" variant="outline" disabled={!isValidAccessReason(notes[r.id] ?? "") || resolve.isPending} onClick={() => resolve.mutate({ id: r.id, outcome: "REJECTED" })}>
              Reject
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

interface PendingDeletion {
  enrollmentId: string;
  userId: string;
  provider: string;
  providerSubjectId: string;
  environment: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

/** Face references that must still be deleted at the provider (Smile ID portal), then confirmed here. */
function ProviderDeletions() {
  const { toast } = useToast();
  const [refs, setRefs] = useState<Record<string, string>>({});
  const list = useQuery<{ pending: PendingDeletion[] }>({
    queryKey: ["/api/admin/identity/provider-deletions"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/identity/provider-deletions")).json(),
  });
  const done = useMutation({
    mutationFn: async (id: string) =>
      (await apiRequest("POST", `/api/admin/identity/enrollments/${id}/provider-deleted`, { reason: refs[id] ?? "" })).json(),
    onSuccess: () => {
      toast({ title: "Provider deletion recorded" });
      list.refetch();
    },
    onError: (e: any) => toast({ title: "Could not record", description: String(e?.message ?? e), variant: "destructive" }),
  });
  if (list.isLoading) return <Loader2 className="h-5 w-5 animate-spin" />;
  const rows = list.data?.pending ?? [];
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">Nothing awaiting deletion at the provider.</p>;
  return (
    <ul className="space-y-3">
      {rows.map((r) => (
        <li key={r.enrollmentId} className="rounded border p-3 text-sm">
          <div className="text-xs text-muted-foreground">
            {r.provider} · {environmentLabel(r.environment)} · subject <code>{r.providerSubjectId}</code> · {r.revokedReason ?? ""}{" "}
            {r.revokedAt ? formatDate(r.revokedAt, DATE_FMT) : ""}
          </div>
          <div className="mt-2 flex gap-2">
            <input
              className="flex-1 rounded border px-2 py-1 text-sm"
              placeholder="Provider deletion reference (min 10 characters)"
              value={refs[r.enrollmentId] ?? ""}
              onChange={(e) => setRefs({ ...refs, [r.enrollmentId]: e.target.value })}
            />
            <Button size="sm" disabled={!isValidAccessReason(refs[r.enrollmentId] ?? "") || done.isPending} onClick={() => done.mutate(r.enrollmentId)}>
              Mark deleted
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function IdentityVaultPanel({ isSuperAdmin = false }: { isSuperAdmin?: boolean }) {
  const [view, setView] = useState<View>("search");
  const [term, setTerm] = useState("");
  const [duplicatesOnly, setDuplicatesOnly] = useState(false);
  const [reason, setReason] = useState("");
  const [opened, setOpened] = useState<{ userId: string; reason: string } | null>(null);

  const search = useMutation<{ results: MaskedIdentityRecord[] }, Error, Record<string, unknown>>({
    mutationFn: async (body) => (await apiRequest("POST", "/api/admin/identity/records/search", body)).json(),
  });
  const failures = useQuery<{ failures: IdentityEvent[] }>({
    queryKey: ["/api/admin/identity/failures"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/identity/failures")).json(),
    enabled: view === "failures",
  });
  const audit = useQuery<{ entries: AccessEntry[] }>({
    queryKey: ["/api/admin/identity/audit"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/identity/audit")).json(),
    enabled: view === "audit",
  });

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const classified = classifySearchTerm(term);
    if (!classified && !duplicatesOnly) return;
    search.mutate({ ...(classified ?? {}), duplicatesOnly });
  };

  return (
    <div className="space-y-4" data-testid="identity-vault-panel">
      <div className="flex items-center gap-2">
        <Fingerprint className="h-5 w-5" />
        <h2 className="text-lg font-semibold">Identity</h2>
        <span className="text-xs text-muted-foreground">Masked by default · every access is logged</span>
      </div>
      <div className="flex gap-2">
        {(["search", "failures", "corrections", "deletions", "audit"] as View[]).map((v) => (
          <Button key={v} size="sm" variant={view === v ? "default" : "outline"} onClick={() => setView(v)}>
            {VIEW_LABELS[v]}
          </Button>
        ))}
      </div>

      {view === "search" && (
        <div className="space-y-3">
          <form onSubmit={submitSearch} className="flex flex-wrap items-center gap-2">
            <input
              className="min-w-[280px] flex-1 rounded border px-2 py-1 text-sm"
              placeholder="Customer ID, exact email, or full BVN/NIN"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              autoComplete="off"
            />
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={duplicatesOnly} onChange={(e) => setDuplicatesOnly(e.target.checked)} />
              Duplicates only
            </label>
            <Button size="sm" type="submit" disabled={search.isPending}>
              <Search className="mr-1 h-4 w-4" /> Search
            </Button>
          </form>
          {search.isError && <p className="text-sm text-destructive">{search.error.message}</p>}
          {search.data && search.data.results.length > 0 && (
            <input
              className="w-full rounded border px-2 py-1 text-sm"
              placeholder="Reason for opening a record (required, logged) e.g. Support ticket #1234"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          )}
          {search.data && (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1">Customer</th>
                  <th>KYC</th>
                  <th>BVN</th>
                  <th>NIN</th>
                  <th>Face</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {search.data.results.map((r) => (
                  <tr key={r.userId} className="border-t">
                    <td className="py-1">
                      {r.name ?? "—"}
                      <div className="text-xs text-muted-foreground">{r.userId} · {r.email}</div>
                    </td>
                    <td>T{r.kycTier} · {r.kycStatus}</td>
                    <td>{r.bvn.maskedNumber ?? "—"}</td>
                    <td>{r.nin.maskedNumber ?? "—"}</td>
                    <td>
                      {r.facialStatus}
                      {r.duplicate && <AlertTriangle className="ml-1 inline h-4 w-4 text-warning" />}
                    </td>
                    <td className="text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!isValidAccessReason(reason)}
                        onClick={() => setOpened({ userId: r.userId, reason: reason.trim() })}
                      >
                        Open
                      </Button>
                    </td>
                  </tr>
                ))}
                {search.data.results.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-2 text-xs text-muted-foreground">No matching record.</td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          {opened && <RecordDetail userId={opened.userId} reason={opened.reason} onClose={() => setOpened(null)} isSuperAdmin={isSuperAdmin} />}
        </div>
      )}

      {view === "failures" && (
        <div>
          {failures.isLoading ? <Loader2 className="h-5 w-5 animate-spin" /> : <EventTable events={failures.data?.failures ?? []} showUser />}
        </div>
      )}

      {view === "corrections" && <CorrectionsQueue />}

      {view === "deletions" && <ProviderDeletions />}

      {view === "audit" && (
        <div>
          {audit.isLoading ? (
            <Loader2 className="h-5 w-5 animate-spin" />
          ) : (
            <table className="w-full text-xs">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-1">When</th>
                  <th>Who</th>
                  <th>Action</th>
                  <th>Customer</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {(audit.data?.entries ?? []).map((a) => (
                  <tr key={a.id} className="border-t">
                    <td className="py-1">{formatDate(a.createdAt, DATE_FMT)}</td>
                    <td>{a.actorEmail ?? a.actorId} <span className="text-muted-foreground">({a.actorType})</span></td>
                    <td>{a.action}</td>
                    <td>{a.targetUserId ?? "—"}</td>
                    <td>{a.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-2 flex items-center gap-1 text-xs text-muted-foreground">
            <ShieldCheck className="h-3 w-3" /> This log is append-only.
          </p>
        </div>
      )}
    </div>
  );
}
