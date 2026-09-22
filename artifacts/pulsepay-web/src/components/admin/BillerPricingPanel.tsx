import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { UtilityFeeSettings } from "./UtilityFeeSettings";
import { DiscountSettings } from "./BrandsPanel";

/**
 * Everything that decides what a bill purchase costs the customer and earns us.
 *
 * ## Why this tab exists
 *
 * The instant-discount editor was already built — airtime percentages per network, flat naira
 * for cable and electricity, and a live per-plan picker for data. It was mounted inside
 * `BrandsPanel`, i.e. the **Brand Logos** tab, in the **System** group. So the screen that
 * sets bill margins sat behind a menu item about logos, three groups away from Revenue,
 * Pricing & Referrals and Card Settings. Reported, reasonably, as "the admin panel doesn't
 * have the airtime and data for the % bonus" — a control nobody can find does not exist.
 *
 * ## Why the two commission controls are here too
 *
 * `airtime_commission_percent` and `data_commission_percent` are `bank_controls` keys that had
 * **no UI anywhere**. The only screen that could have edited them is the "Kill Switches" tab,
 * which is a dead shell: it has a query and a mutation and no JSX at all.
 *
 * That mattered more than a missing form, because of how the two settings interact at purchase
 * time. `routes.ts` resolves an airtime margin as:
 *
 *     perNetwork.discount > 0 ? perNetwork : global(airtime_commission_percent)
 *
 * and `airtime_commission_percent` **defaults to 5**. So every network with no explicit rule
 * has been giving away 5% — invisibly, with no screen stating it and no way to change it. An
 * operator who "cleared MTN" in the discount editor did not get 0%; they got 5%. Putting both
 * on one page, with the precedence written down, is the difference between a pricing model and
 * a surprise.
 */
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

      {/*
        Defaults first, then the overrides, because that is the order they apply in. Showing
        per-network rules above the fallback they override invites the reading that a blank
        network means "no discount", which is exactly the mistake that was being made.
      */}
      <GlobalCommissionSettings />

      <DiscountSettings />
      <UtilityFeeSettings />
    </div>
  );
}

/** The two `bank_controls` fallback rates, and an explanation of when they apply. */
function GlobalCommissionSettings() {
  const qc = useQueryClient();
  const { data: controls, isLoading } = useQuery<{ key: string; value: string }[]>({
    queryKey: ["/api/admin/controls"],
  });

  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);

  /*
   * Seed the inputs from the server exactly once per load.
   *
   * Keyed on `controls` rather than running on mount, because the query resolves after the
   * first render — seeding on mount would leave both fields blank, and a blank field on a
   * page that saves whatever it holds is how a rate gets zeroed by accident.
   */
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
      // Also refresh the customer-facing view, so the change is visible immediately.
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

/**
 * The two fallback rates, with their real server defaults stated.
 *
 * `fallback` mirrors `controls.ts` (airtime 5, data 0). It is shown when the row is absent so
 * the field never renders blank — a blank on a form that PATCHes what it holds is how a rate
 * gets set to nothing by accident.
 */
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
