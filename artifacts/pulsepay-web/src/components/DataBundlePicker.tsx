import { useMemo, useState } from "react";
import { ChevronDown, X, CheckCircle2 } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";

export interface PickerPlan {
  planId: string;
  size: string;
  headline: string;
  detail: string | null;
  validity: string;
  price: number;
  payable?: number;
  discount?: number;
  discountPercent?: number | null;
  bucket: string;
}

export interface PickerBucket {
  id: string;
  label: string;
  count: number;
}

export function planPricing(p: PickerPlan): { payable: number; saved: number; badge: string | null } {
  const payable = p.payable ?? p.price;
  const saved = p.discount ?? Math.max(0, p.price - payable);
  const badge =
    saved > 0
      ? p.discountPercent
        ? `Save ${p.discountPercent}%`
        : `Save ₦${saved.toLocaleString()}`
      : null;
  return { payable, saved, badge };
}

export function describePlan(p: PickerPlan | undefined): string | null {
  if (!p) return null;
  return `${p.headline} · ${p.validity}`;
}

export function DataBundlePicker({
  plans,
  buckets,
  selectedPlanId,
  onSelect,
  disabled = false,
}: {
  plans: PickerPlan[];
  buckets: PickerBucket[];
  selectedPlanId: string;
  onSelect: (planId: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);

  const chosen = plans.find((p) => p.planId === selectedPlanId);
  const visible = useMemo(
    () => (filter ? plans.filter((p) => p.bucket === filter) : plans),
    [plans, filter],
  );

  return (
    <>
      {}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="data-bundle-dropdown"
        aria-haspopup="dialog"
        className={`w-full min-h-[58px] px-4 py-3 rounded-2xl border-2 flex items-center gap-3 text-left transition-colors ${
          disabled
            ? "border-border/40 bg-muted/30 cursor-not-allowed opacity-60"
            : chosen
              ? "border-primary bg-primary/5"
              : "border-border bg-card hover:border-primary/40"
        }`}
      >
        <span className="flex-1 min-w-0">
          {chosen ? (
            <>
              <span className="block text-body font-bold text-foreground truncate">
                {describePlan(chosen)}
              </span>
              <span className="block text-micro text-muted-foreground mt-0.5">
                ₦{(chosen.payable ?? chosen.price).toLocaleString()}
                {planPricing(chosen).badge ? ` · ${planPricing(chosen).badge}` : ""}
              </span>
            </>
          ) : (
            <span className="block text-body font-medium text-muted-foreground">
              Select data bundle
            </span>
          )}
        </span>
        <ChevronDown className="w-5 h-5 shrink-0 text-muted-foreground" />
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="max-w-md p-0 gap-0 overflow-hidden"
          data-testid="data-bundle-sheet"
        >
          <div className="px-5 pt-5 pb-3 flex items-center justify-between">
            <h2 className="text-lg font-black text-foreground">Select data bundle</h2>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {}
          {buckets.length > 0 && (
            <div className="px-5 pb-3 flex flex-wrap gap-2">
              {[{ id: null as string | null, label: "All", count: plans.length }, ...buckets].map((b) => {
                const active = filter === b.id;
                return (
                  <button
                    key={b.id ?? "all"}
                    type="button"
                    onClick={() => setFilter(b.id)}
                    aria-pressed={active}
                    data-testid={`data-bundle-filter-${b.id ?? "all"}`}
                    className={`h-9 px-4 rounded-full border text-xs font-semibold transition-colors ${
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-muted"
                    }`}
                  >
                    {b.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="px-5 pb-5 space-y-2 max-h-[60vh] overflow-y-auto">
            {visible.map((p) => {
              const selected = p.planId === selectedPlanId;
              const { payable, saved, badge } = planPricing(p);
              return (
                <button
                  key={p.planId}
                  type="button"
                  onClick={() => {
                    onSelect(p.planId);
                    setOpen(false);
                  }}
                  data-testid={`data-plan-${p.planId}`}
                  className={`w-full p-3.5 rounded-2xl border-2 text-left flex items-center gap-3 transition-all ${
                    selected ? "border-primary bg-primary/10" : "border-transparent bg-card hover:bg-muted"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-bold text-foreground truncate">
                      {p.headline}
                      <span className="ml-2 text-micro font-normal text-muted-foreground">
                        {p.validity}
                      </span>
                    </span>
                    {p.detail && (
                      <span className="block text-micro text-muted-foreground truncate">{p.detail}</span>
                    )}
                  </span>

                  <span className="shrink-0 flex flex-col items-end">
                    {saved > 0 && (
                      <span className="text-micro text-muted-foreground line-through">
                        ₦{p.price.toLocaleString()}
                      </span>
                    )}
                    <span className="text-sm font-bold text-foreground">
                      ₦{payable.toLocaleString()}
                    </span>
                    {badge && (
                      <span className="mt-0.5 text-micro font-bold text-success">{badge}</span>
                    )}
                  </span>

                  {selected && <CheckCircle2 className="w-[18px] h-[18px] shrink-0 text-primary" />}
                </button>
              );
            })}

            {visible.length === 0 && (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No bundles in this group.
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
