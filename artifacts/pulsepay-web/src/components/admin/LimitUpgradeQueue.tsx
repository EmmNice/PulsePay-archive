/**
 * The review queue for Premium VIP limit upgrades.
 *
 * A Tier 3 customer has asked to move up to ₦5,000,000 a day with no maximum balance. This is
 * the screen where a human decides, so it is built around the one judgement that matters: does
 * the declared volume look like this account?
 *
 * ## Why the account figures sit next to the declaration
 *
 * The request itself is entirely self-reported — a dropdown saying "₦20M+" is a claim, not
 * evidence. What makes it reviewable is the context beside it: how old the account is, what tier
 * it holds, its risk rating, and whether it is under any restriction. A three-week-old account
 * declaring ₦20M+ is a different proposition from a two-year-old one, and the reviewer should not
 * have to open another tab to see which they are looking at.
 *
 * ## Why approving takes two clicks
 *
 * The server answers 428 unless `confirm: true` is sent. Rows in a queue look alike, and this is
 * the largest single-admin financial action in the product — the guard is against a misclick,
 * which is the failure a queue actually invites, rather than against a rogue administrator, who
 * is what the audit trail is for.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import {
  TrendingUp,
  CheckCircle2,
  XCircle,
  Loader2,
  Inbox,
  FileText,
  AlertTriangle,
  ShieldCheck,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

export interface LimitUpgradeRequest {
  id: number;
  userId: string;
  status: string;
  documentKey: string;
  incomeSource: string;
  expectedMonthlyVolume: string;
  address: string;
  submittedAt: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  kycTier: number | null;
  riskRating: string | null;
  accountType: string | null;
  createdAt: string | null;
  isSuspended: boolean | null;
  pndRestrictedAt: string | null;
  isManuallyLocked: boolean | null;
  premiumVipGrantedAt: string | null;
}

/** The wire ids, mapped to what a reviewer reads. Mirrors `limitUpgrade.ts` on the server. */
const INCOME_LABELS: Record<string, string> = {
  HIGH_VOLUME_TRADING: "High-Volume Trading",
  SALARY_EXECUTIVE: "Salary/Executive",
  INVESTMENTS: "Investments",
  PERSONAL_BUSINESS: "Personal Business",
};

const VOLUME_LABELS: Record<string, string> = {
  NGN_5M_10M: "₦5M – ₦10M",
  NGN_10M_20M: "₦10M – ₦20M",
  NGN_20M_PLUS: "₦20M+",
};

/** How old the account is, in days. The single most useful number against a volume claim. */
export function accountAgeDays(createdAt: string | null, now: Date = new Date()): number | null {
  if (!createdAt) return null;
  const then = new Date(createdAt).getTime();
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((now.getTime() - then) / 86_400_000));
}

/**
 * Reasons to look harder before approving.
 *
 * Not a score and not a block — a reviewer's checklist, surfaced so it cannot be missed by
 * somebody working quickly through a list. Every one of these is a legitimate reason to approve
 * anyway with a note; none of them is a reason to approve without noticing.
 */
export function reviewConcerns(
  r: Pick<
    LimitUpgradeRequest,
    | "createdAt"
    | "riskRating"
    | "isSuspended"
    | "pndRestrictedAt"
    | "isManuallyLocked"
    | "expectedMonthlyVolume"
    | "kycTier"
  >,
  now: Date = new Date(),
): string[] {
  const out: string[] = [];
  const age = accountAgeDays(r.createdAt, now);
  if (age !== null && age < 30) out.push(`Account is only ${age} day${age === 1 ? "" : "s"} old`);
  if ((r.riskRating ?? "LOW").toUpperCase() !== "LOW") out.push(`Risk rating is ${r.riskRating}`);
  if (r.isSuspended) out.push("Account is suspended");
  if (r.pndRestrictedAt) out.push("Account is under Post No Debit");
  if (r.isManuallyLocked) out.push("Account is manually locked");
  /*
   * Tier 3 is the gate, and the server re-checks it inside the approval transaction — so this
   * can only appear if the account was demoted after applying. Surfaced rather than hidden
   * because the reviewer would otherwise get a puzzling refusal from a button that looked fine.
   */
  if ((r.kycTier ?? 0) < 3) out.push("No longer Tier 3 verified — approval will be refused");
  if (r.expectedMonthlyVolume === "NGN_20M_PLUS") out.push("Declared the highest volume band");
  return out;
}

export function LimitUpgradeQueue({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [docUrl, setDocUrl] = useState<string | null>(null);
  const [docFor, setDocFor] = useState<number | null>(null);

  const { data, isLoading } = useQuery<LimitUpgradeRequest[]>({
    queryKey: ["/api/admin/limit-upgrade-requests"],
    queryFn: async () =>
      (await apiRequest("GET", `${API_BASE}/api/admin/limit-upgrade-requests`)).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 60_000 : false,
  });

  const requests = data ?? [];

  /**
   * Fetch a fresh 60-second view token.
   *
   * Minted per view rather than returned with the list: a token that arrived with the queue
   * would already be expiring while the reviewer read the rows, and a durable link to somebody's
   * utility bill is exactly what should not exist.
   */
  const openDoc = async (id: number) => {
    try {
      setDocFor(id);
      const res = await apiRequest("GET", `${API_BASE}/api/admin/limit-upgrade-requests/${id}/document`);
      const body = await res.json();
      setDocUrl(`${API_BASE}${body.url}`);
    } catch {
      setDocUrl(null);
      toast({
        title: "Could not open the document",
        description: "The link may have expired. Try again.",
        variant: "destructive",
      });
    }
  };

  const review = useMutation({
    mutationFn: async (vars: { id: number; action: "APPROVE" | "REJECT"; reason?: string }) => {
      const res = await apiRequest(
        "POST",
        `${API_BASE}/api/admin/limit-upgrade-requests/${vars.id}/review`,
        {
          action: vars.action,
          reason: vars.reason,
          // Sent explicitly for an approval. See the 428 gate on the server.
          ...(vars.action === "APPROVE" ? { confirm: true } : {}),
        },
      );
      return res.json();
    },
    onSuccess: (_d, vars) => {
      toast({
        title: vars.action === "APPROVE" ? "Premium VIP granted" : "Request refused",
        description:
          vars.action === "APPROVE"
            ? "Their daily limit is now ₦5,000,000 with no maximum balance. They have been emailed."
            : "The customer has been emailed the reason.",
      });
      setDocUrl(null);
      setDocFor(null);
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/limit-upgrade-requests"] });
    },
    onError: (e: unknown) => {
      toast({
        title: "Could not record the decision",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => setBusyId(null),
  });

  const decide = (r: LimitUpgradeRequest, action: "APPROVE" | "REJECT") => {
    const reason = (reasons[r.id] ?? "").trim();
    if (action === "REJECT" && !reason) {
      toast({
        title: "A reason is required",
        description: "The customer is sent this, so it has to say what to fix.",
        variant: "destructive",
      });
      return;
    }
    setBusyId(r.id);
    review.mutate({ id: r.id, action, reason: reason || undefined });
  };

  if (isLoading) {
    return (
      <div className="space-y-3">
        {[0, 1].map((i) => (
          <Skeleton key={i} className="h-40 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  if (requests.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card py-16 text-center">
        <Inbox className="h-8 w-8 text-muted-foreground" />
        <p className="text-sm font-medium">No limit upgrade requests</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          Tier 3 customers who apply for high-volume limits appear here for review.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {requests.map((r) => {
        const concerns = reviewConcerns(r);
        const age = accountAgeDays(r.createdAt);
        const busy = busyId === r.id;
        return (
          <div key={r.id} className="rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <TrendingUp className="h-4 w-4 text-primary" />
                  <p className="truncate text-sm font-semibold">
                    {[r.firstName, r.lastName].filter(Boolean).join(" ") || r.userId}
                  </p>
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
                    Tier {r.kycTier ?? 0}
                  </span>
                </div>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {r.email ?? "no email"} · {r.phone ?? "no phone"}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                Submitted {formatDate(r.submittedAt, "d MMM yyyy, HH:mm")}
              </p>
            </div>

            {/* The declaration, and the account it is being claimed for, side by side. */}
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div className="rounded-lg bg-muted/40 p-3">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Declared</p>
                <dl className="mt-2 space-y-1.5 text-xs">
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Income source</dt>
                    <dd className="font-medium">{INCOME_LABELS[r.incomeSource] ?? r.incomeSource}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Monthly volume</dt>
                    <dd className="font-medium">
                      {VOLUME_LABELS[r.expectedMonthlyVolume] ?? r.expectedMonthlyVolume}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Address</dt>
                    <dd className="mt-0.5 font-medium leading-snug">{r.address}</dd>
                  </div>
                </dl>
              </div>

              <div className="rounded-lg bg-muted/40 p-3">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
                  Account health
                </p>
                <dl className="mt-2 space-y-1.5 text-xs">
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Account age</dt>
                    <dd className="font-medium">{age === null ? "unknown" : `${age} days`}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Risk rating</dt>
                    <dd className="font-medium">{r.riskRating ?? "LOW"}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Account type</dt>
                    <dd className="font-medium">{r.accountType ?? "INDIVIDUAL"}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Restrictions</dt>
                    <dd className="font-medium">
                      {r.isSuspended || r.pndRestrictedAt || r.isManuallyLocked ? "Yes" : "None"}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            {concerns.length > 0 && (
              <div className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                  <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">
                    Worth checking before approving
                  </p>
                </div>
                <ul className="mt-1.5 list-inside list-disc space-y-0.5 text-xs text-muted-foreground">
                  {concerns.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void openDoc(r.id)}>
                <FileText className="mr-1.5 h-3.5 w-3.5" />
                {docFor === r.id && docUrl ? "Reload proof of address" : "View proof of address"}
              </Button>
              <span className="text-xs text-muted-foreground">
                Utility bill, issued within 3 months
              </span>
            </div>

            {docFor === r.id && docUrl && (
              <div className="mt-3 overflow-hidden rounded-lg border border-border">
                {/*
                  An <img> for a photo and an <iframe> for a PDF. The storage key's extension is
                  the only signal available — the stream is served with its stored content type
                  but the browser needs the right element chosen up front.
                */}
                {r.documentKey.toLowerCase().endsWith(".pdf") ? (
                  <iframe src={docUrl} title="Proof of address" className="h-[480px] w-full" />
                ) : (
                  <img src={docUrl} alt="Proof of address" className="max-h-[480px] w-full object-contain" />
                )}
              </div>
            )}

            <div className="mt-4 space-y-2">
              <textarea
                value={reasons[r.id] ?? ""}
                onChange={(e) => setReasons((p) => ({ ...p, [r.id]: e.target.value }))}
                placeholder="Reason — required to refuse, optional context on an approval"
                rows={2}
                className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-xs outline-none focus:border-primary"
              />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => decide(r, "APPROVE")}>
                  {busy ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  Grant Premium VIP
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(r, "REJECT")}>
                  <XCircle className="mr-1.5 h-3.5 w-3.5" />
                  Refuse
                </Button>
              </div>
              <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldCheck className="h-3 w-3" />
                Approving sets this customer's daily limit to ₦5,000,000 and removes their maximum
                balance. Recorded against you in the audit trail.
              </p>
            </div>
          </div>
        );
      })}
    </div>
  );
}
