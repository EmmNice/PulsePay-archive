import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { UtilityFeeSettings } from "./UtilityFeeSettings";
import { DiscountSettings } from "./BrandsPanel";

export function BillerPricingPanel() {
  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-semibold">Biller pricing</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          What customers are charged for airtime, data, cable and electricity — and the margin
          we keep. Discounts are applied by the server at checkout; the app only displays them.
        </p>
      </div>

      {}
      <GlobalCommissionSettings />

      <DiscountSettings />
      <UtilityFeeSettings />
    </div>
  );
}

function GlobalCommissionSettings() {
  const qc = useQueryClient();
  const { data: controls, isLoading } = useQuery<{ key: string; value: string }[]>({
    queryKey: ["/api/admin/controls"],
  });

  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (!controls) return;
    const next: Record<string, string> = {};
    for (const key of COMMISSION_KEYS) {
      const row = controls.find((c) => c.key === key.key);
      next[key.key] = row?.value != null ? String(row.value) : String(key.fallback);
    }
    setDraft(next);
  }, [controls]);

  const save = useMutation({
    mutationFn: async (entry: { key: string; value: string }) => {
      const r = await apiRequest("PATCH", `/api/admin/controls/${entry.key}`, {
        value: entry.value,
      });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    onSuccess: (_d, entry) => {
      setSaved(entry.key);
      void qc.invalidateQueries({ queryKey: ["/api/admin/controls"] });
      void qc.invalidateQueries({ queryKey: ["/api/billers/discounts"] });
      setTimeout(() => setSaved(null), 2500);
    },
  });

  return (
    <section className="rounded-xl border border-border bg-card p-5">
      <h3 className="text-sm font-semibold">Fallback rates</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Applied only when a biller has <strong>no</strong> specific rule below. A per-network or
        per-plan rule always wins. These were previously invisible — airtime defaulted to 5%
        with no screen showing it, so clearing a network gave 5%, not 0%.
      </p>

      {isLoading ? (
        <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : (
        <div className="mt-4 space-y-4">
          {COMMISSION_KEYS.map((k) => (
            <div key={k.key} className="flex flex-wrap items-end gap-3">
              <div className="min-w-[220px] flex-1">
                <label
                  className="block text-xs font-medium text-muted-foreground"
                  htmlFor={`control-${k.key}`}
                >
                  {k.label}
                </label>
                <p className="mt-0.5 text-caption text-muted-foreground">{k.hint}</p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  id={`control-${k.key}`}
                  data-testid={`input-${k.key}`}
                  type="number"
                  min={0}
                  max={100}
                  step="0.1"
                  className="w-24 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
                  value={draft[k.key] ?? ""}
                  onChange={(e) => setDraft((d) => ({ ...d, [k.key]: e.target.value }))}
                />
                <span className="text-sm text-muted-foreground">%</span>
                <button
                  type="button"
                  data-testid={`button-save-${k.key}`}
                  className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  disabled={save.isPending || draft[k.key] === undefined}
                  onClick={() => save.mutate({ key: k.key, value: String(draft[k.key] ?? "") })}
                >
                  {saved === k.key ? "Saved" : "Save"}
                </button>
              </div>
            </div>
          ))}
          {save.isError && (
            <p className="text-xs text-destructive">
              Could not save. These are super-admin controls — check your role.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

const COMMISSION_KEYS = [
  {
    key: "airtime_commission_percent",
    label: "Airtime — default discount",
    hint: "Used for any network with no rule below. Server default is 5%.",
    fallback: 5,
  },
  {
    key: "data_commission_percent",
    label: "Data — default discount",
    hint: "Used for any plan with no flat rule below. Server default is 0%.",
    fallback: 0,
  },
] as const;
