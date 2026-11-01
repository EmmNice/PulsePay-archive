import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, CheckCircle2, RefreshCw, Search } from "lucide-react";

interface BillerBrandRow {
  id: number;
  billerId: string;
  kind: string;
  label: string;
  domain: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  customLogoUrl: string | null;
  customLogoUrlDark: string | null;
  logoOk: boolean | null;
  isActive: boolean;
}

interface CardMerchantRow {
  id: number;
  merchantKey: string;
  label: string;
  sampleDescriptor: string | null;
  domain: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  logoOk: boolean | null;
  resolutionSource: string | null;
  resolutionScore: string | null;
  reviewNeeded: boolean;
  seenCount: number;
  isActive: boolean;
}

function LogoPreview({ url, label }: { url: string | null; label: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [url]);
  const initials = label.trim().slice(0, 2).toUpperCase() || "?";

  if (!url || failed) {
    return (
      <div
        className="h-10 w-10 shrink-0 rounded-lg bg-muted flex items-center justify-center text-xs font-bold text-muted-foreground"
        title={url ? "Logo failed to load" : "No logo resolved"}
      >
        {initials}
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={`${label} logo`}
      className="h-10 w-10 shrink-0 rounded-lg object-contain bg-muted"
      onError={() => setFailed(true)}
    />
  );
}

function SourceBadge({ source, score }: { source: string | null; score: string | null }) {
  const tone =
    source === "descriptor" || source === "operator"
      ? "bg-success/10 text-success"
      : source === "exact"
        ? "bg-info/10 text-info"
        : source === "prefix"
          ? "bg-warning/10 text-warning"
          : "bg-muted text-muted-foreground";

  const explain: Record<string, string> = {
    descriptor: "The merchant put its own domain in the descriptor. Certain.",
    operator: "Set by hand. Never overwritten by the resolver.",
    exact: "Brand search returned a name equal to the parsed label.",
    prefix: "Brand search matched only a leading prefix — the weaker case.",
    unresolved: "Searched, and nothing met the bar. Not an error.",
  };

  return (
    <span className={`px-2 py-0.5 rounded text-caption font-medium ${tone}`} title={explain[source ?? ""] ?? ""}>
      {source ?? "new"}
      {score ? ` · ${Number(score).toFixed(0)}` : ""}
    </span>
  );
}

export function BrandsPanel() {
  const { toast } = useToast();
  const [merchantFilter, setMerchantFilter] = useState("");
  const [edits, setEdits] = useState<Record<string, string>>({});

  const billersQ = useQuery<{ brands: BillerBrandRow[] }>({
    queryKey: ["/api/admin/billers/brands"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/admin/billers/brands");
      return r.json();
    },
  });

  const merchantsQ = useQuery<{
    merchants: CardMerchantRow[];
    counts: { total: number; needsReview: number; unresolved: number };
  }>({
    queryKey: ["/api/admin/cards/merchants"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/admin/cards/merchants?limit=200");
      return r.json();
    },
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/billers/brands"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/cards/merchants"] });
  };

  const fail = (e: unknown, fallback: string) =>
    toast({
      title: "Could not save",
      description: e instanceof Error && e.message ? e.message : fallback,
      variant: "destructive",
    });

  const saveBillerDomain = useMutation({
    mutationFn: async ({ billerId, domain }: { billerId: string; domain: string }) => {
      const r = await apiRequest("PATCH", `/api/admin/billers/brands/${billerId}`, { domain });
      return r.json();
    },
    onSuccess: () => {
      toast({ title: "Domain saved", description: "The logo will re-resolve on the next refresh." });
      invalidate();
    },
    onError: (e) => fail(e, "Could not update that biller."),
  });

  const saveBillerCustomLogo = useMutation({
    mutationFn: async ({ billerId, customLogoUrl }: { billerId: string; customLogoUrl: string }) => {
      const r = await apiRequest("PATCH", `/api/admin/billers/brands/${billerId}`, { customLogoUrl });
      return r.json();
    },
    onSuccess: (_d, vars) => {
      toast({
        title: vars.customLogoUrl.trim() ? "Custom logo saved" : "Custom logo cleared",
        description: vars.customLogoUrl.trim()
          ? "It now overrides Brandfetch for this biller."
          : "This biller falls back to Brandfetch again.",
      });
      invalidate();
    },
    onError: (e) => fail(e, "Could not save that logo."),
  });

  const refreshBillers = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", "/api/admin/billers/brands/refresh", {});
      return r.json();
    },
    onSuccess: (d: { composed?: number; skipped?: number }) => {
      toast({
        title: "Biller logos refreshed",
        description: `Composed ${d?.composed ?? 0}, skipped ${d?.skipped ?? 0}.`,
      });
      invalidate();
    },
    onError: (e) => fail(e, "Could not refresh biller logos."),
  });

  const saveMerchant = useMutation({
    mutationFn: async ({
      merchantKey,
      patch,
    }: {
      merchantKey: string;
      patch: { domain?: string; label?: string; isActive?: boolean };
    }) => {
      const r = await apiRequest(
        "PATCH",
        `/api/admin/cards/merchants/${encodeURIComponent(merchantKey)}`,
        patch,
      );
      return r.json();
    },
    onSuccess: () => {
      toast({ title: "Merchant saved", description: "This row is now operator-owned." });
      invalidate();
    },
    onError: (e) => fail(e, "Could not update that merchant."),
  });

  const resolveMerchants = useMutation({
    mutationFn: async () => {
      const r = await apiRequest("POST", "/api/admin/cards/merchants/resolve", { limit: 50 });
      return r.json();
    },
    onSuccess: (d: { resolved?: number; unresolved?: number; skipped?: number }) => {
      toast({
        title: "Resolution run",
        description: `Resolved ${d?.resolved ?? 0}, unresolved ${d?.unresolved ?? 0}, skipped ${d?.skipped ?? 0}.`,
      });
      invalidate();
    },
    onError: (e) => fail(e, "Could not resolve merchants."),
  });

  const merchants = (merchantsQ.data?.merchants ?? []).filter((m) => {
    const q = merchantFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      m.label.toLowerCase().includes(q) ||
      m.merchantKey.includes(q) ||
      (m.domain ?? "").toLowerCase().includes(q)
    );
  });

  const counts = merchantsQ.data?.counts;

  return (
    <div className="space-y-8">
      {}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <h2 className="text-lg font-bold text-foreground">Card Merchants</h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => resolveMerchants.mutate()}
            disabled={resolveMerchants.isPending}
            data-testid="button-resolve-merchants"
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${resolveMerchants.isPending ? "animate-spin" : ""}`} />
            Resolve now
          </Button>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          Discovered from real card spend. The resolver refuses to guess when it cannot corroborate a
          match, so an unresolved row is a correct outcome — not a failure. Rows marked{" "}
          <span className="font-medium text-warning">prefix</span> matched only
          on a leading prefix and are worth confirming.
        </p>

        {counts ? (
          <div className="flex flex-wrap gap-2 mb-4 text-xs">
            <span className="px-2 py-1 rounded bg-muted text-muted-foreground">
              {counts.total} merchant{counts.total === 1 ? "" : "s"}
            </span>
            {counts.needsReview > 0 && (
              <span className="px-2 py-1 rounded bg-warning/10 text-warning flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" />
                {counts.needsReview} to review
              </span>
            )}
            <span className="px-2 py-1 rounded bg-muted text-muted-foreground">
              {counts.unresolved} without a logo
            </span>
          </div>
        ) : null}

        <div className="relative mb-3">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Filter by name, key or domain"
            value={merchantFilter}
            onChange={(e) => setMerchantFilter(e.target.value)}
            className="pl-9"
            data-testid="input-merchant-filter"
          />
        </div>

        {merchantsQ.isLoading ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        ) : merchantsQ.isError ? (
          <p className="text-sm text-destructive">Could not load merchants.</p>
        ) : merchants.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6">
            {merchantFilter
              ? "No merchant matches that filter."
              : "No card merchants recorded yet. They appear as customers use their cards."}
          </p>
        ) : (
          <div className="rounded-lg border border-border divide-y divide-border">
            {merchants.map((m) => {
              const editKey = `m:${m.merchantKey}`;
              const value = edits[editKey] ?? m.domain ?? "";
              const dirty = value.trim() !== (m.domain ?? "").trim();
              return (
                <div key={m.id} className="p-3 flex flex-wrap items-center gap-3">
                  <LogoPreview url={m.logoUrl} label={m.label} />
                  <div className="min-w-[180px] flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-foreground text-sm">{m.label}</span>
                      <SourceBadge source={m.resolutionSource} score={m.resolutionScore} />
                      {m.reviewNeeded && (
                        <span className="px-2 py-0.5 rounded text-micro font-medium bg-warning/10 text-warning">
                          review
                        </span>
                      )}
                    </div>
                    {}
                    <p className="text-xs text-muted-foreground font-mono mt-0.5">
                      {m.sampleDescriptor ?? m.merchantKey} · seen {m.seenCount}×
                    </p>
                  </div>
                  <Input
                    value={value}
                    placeholder="brand domain, e.g. netflix.com"
                    onChange={(e) => setEdits((p) => ({ ...p, [editKey]: e.target.value }))}
                    className="w-full sm:w-56"
                    data-testid={`input-merchant-domain-${m.merchantKey}`}
                  />
                  <Button
                    size="sm"
                    variant={dirty ? "default" : "outline"}
                    disabled={!dirty || saveMerchant.isPending}
                    onClick={() => saveMerchant.mutate({ merchantKey: m.merchantKey, patch: { domain: value } })}
                    data-testid={`button-save-merchant-${m.merchantKey}`}
                  >
                    Save
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {}
      {}

      {}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <h2 className="text-lg font-bold text-foreground">Biller Logos</h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => refreshBillers.mutate()}
            disabled={refreshBillers.isPending}
            data-testid="button-refresh-biller-logos"
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${refreshBillers.isPending ? "animate-spin" : ""}`} />
            Refresh logos
          </Button>
        </div>
        <p className="text-sm text-muted-foreground mb-4">
          These domains were seeded from best-known values and never verified against each company's
          live site. A wrong domain gives a wrong logo or a letter badge rather than an error, so it
          ships quietly — this table is how it gets caught. For billers Brandfetch has nothing for
          (Glo, T2, some DISCOs), paste a <span className="font-medium text-foreground">Custom logo URL</span> to
          a hosted image — it overrides Brandfetch and is never overwritten by a refresh.
        </p>

        {billersQ.isLoading ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        ) : billersQ.isError ? (
          <p className="text-sm text-destructive">Could not load biller brands.</p>
        ) : (
          <div className="rounded-lg border border-border divide-y divide-border">
            {(billersQ.data?.brands ?? []).map((b) => {
              const editKey = `b:${b.billerId}`;
              const value = edits[editKey] ?? b.domain ?? "";
              const dirty = value.trim() !== (b.domain ?? "").trim();

              const customKey = `bc:${b.billerId}`;
              const customValue = edits[customKey] ?? b.customLogoUrl ?? "";
              const customDirty = customValue.trim() !== (b.customLogoUrl ?? "").trim();
              const hasCustom = !!(b.customLogoUrl && b.customLogoUrl.trim());
              return (
                <div key={b.id} className="p-3 space-y-3">
                  <div className="flex items-center gap-3">
                    {}
                    <LogoPreview url={b.customLogoUrl ?? b.logoUrl} label={b.label} />
                    <div className="min-w-[160px] flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-foreground text-sm">{b.label}</span>
                        <span className="px-2 py-0.5 rounded text-caption bg-muted text-muted-foreground">
                          {b.kind}
                        </span>
                        {hasCustom && (
                          <span
                            className="px-2 py-0.5 rounded text-micro font-medium bg-success/10 text-success"
                            title="A hosted logo is set. It overrides Brandfetch and the refresh job never touches it."
                          >
                            custom
                          </span>
                        )}
                        {b.logoOk === true && !hasCustom && (
                          <span
                            className="text-success flex items-center gap-1 text-caption"
                            title="A human vouched for this URL. The refresh job will not overwrite it."
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            vouched
                          </span>
                        )}
                      </div>
                      {}
                      <p className="text-xs text-muted-foreground font-mono mt-0.5">{b.billerId}</p>
                    </div>
                  </div>

                  {}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-caption text-muted-foreground w-full sm:w-32 shrink-0">
                      Brand domain
                    </label>
                    <Input
                      value={value}
                      placeholder="brand domain, e.g. mtn.ng"
                      onChange={(e) => setEdits((p) => ({ ...p, [editKey]: e.target.value }))}
                      className="flex-1 min-w-[180px]"
                      data-testid={`input-biller-domain-${b.billerId}`}
                    />
                    <Button
                      size="sm"
                      variant={dirty ? "default" : "outline"}
                      disabled={!dirty || saveBillerDomain.isPending}
                      onClick={() => saveBillerDomain.mutate({ billerId: b.billerId, domain: value })}
                      data-testid={`button-save-biller-${b.billerId}`}
                    >
                      Save
                    </Button>
                  </div>

                  {}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-caption text-muted-foreground w-full sm:w-32 shrink-0">
                      Custom logo URL
                    </label>
                    <Input
                      value={customValue}
                      placeholder="https://…/glo.png  (overrides Brandfetch)"
                      onChange={(e) => setEdits((p) => ({ ...p, [customKey]: e.target.value }))}
                      className="flex-1 min-w-[180px]"
                      data-testid={`input-biller-custom-logo-${b.billerId}`}
                    />
                    <Button
                      size="sm"
                      variant={customDirty ? "default" : "outline"}
                      disabled={!customDirty || saveBillerCustomLogo.isPending}
                      onClick={() =>
                        saveBillerCustomLogo.mutate({ billerId: b.billerId, customLogoUrl: customValue })
                      }
                      data-testid={`button-save-biller-custom-${b.billerId}`}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

interface DiscountRules {
  airtime?: Record<string, number>;
  data?: Record<string, number>;
  cable?: Record<string, number>;
  electricity?: Record<string, number>;
}

const NETWORKS = ["MTN", "AIRTEL", "GLO", "9mobile"] as const;
const NETWORK_LABEL: Record<(typeof NETWORKS)[number], string> = {
  MTN: "MTN",
  AIRTEL: "Airtel",
  GLO: "Glo",
  "9mobile": "9mobile",
};
const CASHBACK_KINDS = ["airtime", "data"] as const;
const MAX_CASHBACK_PERCENT = 20;

/** One row per network, one percentage input per kind. Declared at module scope so inputs keep focus. */
const DiscountGroup = memo(function DiscountGroup({
  keys,
  valueFor,
  setValue,
}: {
  keys: readonly string[];
  valueFor: (kind: keyof DiscountRules, key: string) => string;
  setValue: (kind: keyof DiscountRules, key: string, value: string) => void;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border">
      <div className="grid grid-cols-[1fr_7rem_7rem] items-center gap-3 border-b border-border bg-muted/50 px-4 py-2.5 sm:grid-cols-[1fr_9rem_9rem]">
        <span className="text-micro font-semibold uppercase tracking-wide text-muted-foreground">Network</span>
        <span className="text-micro font-semibold uppercase tracking-wide text-muted-foreground">Airtime</span>
        <span className="text-micro font-semibold uppercase tracking-wide text-muted-foreground">Data</span>
      </div>
      <div className="divide-y divide-border">
        {keys.map((key) => (
          <div
            key={key}
            className="grid grid-cols-[1fr_7rem_7rem] items-center gap-3 px-4 py-3 sm:grid-cols-[1fr_9rem_9rem]"
          >
            <span className="text-body-strong text-foreground">
              {NETWORK_LABEL[key as (typeof NETWORKS)[number]] ?? key}
            </span>
            {CASHBACK_KINDS.map((kind) => (
              <div key={kind} className="relative">
                <Input
                  inputMode="decimal"
                  placeholder="0"
                  aria-label={`${key} ${kind} cashback percent`}
                  value={valueFor(kind, key)}
                  onChange={(e) => setValue(kind, key, e.target.value)}
                  className="pr-8 text-right tabular-nums"
                  data-testid={`input-discount-${kind}-${key}`}
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-muted-foreground">
                  %
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
});

export function DiscountSettings() {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Record<string, string> | null>(null);

  const rulesQ = useQuery<{ rules: DiscountRules }>({
    queryKey: ["/api/admin/billers/discounts"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/admin/billers/discounts");
      return r.json();
    },
  });

  const save = useMutation({
    mutationFn: async (rules: DiscountRules) => {
      const r = await apiRequest("PUT", "/api/admin/billers/discounts", { rules });
      return r.json();
    },
    onSuccess: () => {
      toast({
        title: "Cashback rates saved",
        description: "New purchases earn the new rates. Purchases already made keep the rate they were shown.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/billers/discounts"] });
      setDraft(null);
    },
    onError: (e) =>
      toast({
        title: "Could not save cashback rates",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      }),
  });

  const rules = useMemo(() => rulesQ.data?.rules ?? {}, [rulesQ.data]);

  const valueFor = useCallback(
    (kind: keyof DiscountRules, key: string): string => {
      const id = `${kind}.${key}`;
      if (draft && id in draft) return draft[id];
      const table = rules[kind] ?? {};
      const hit = Object.entries(table).find(([k]) => k.toLowerCase() === key.toLowerCase());
      return hit ? String(hit[1]) : "";
    },
    [draft, rules],
  );

  const setValue = useCallback(
    (kind: keyof DiscountRules, key: string, value: string) =>
      setDraft((prev) => ({ ...(prev ?? {}), [`${kind}.${key}`]: value })),
    [],
  );

  const invalid = CASHBACK_KINDS.flatMap((kind) =>
    NETWORKS.filter((key) => {
      const raw = valueFor(kind, key).trim();
      if (!raw) return false;
      const n = Number(raw);
      return !Number.isFinite(n) || n < 0 || n > MAX_CASHBACK_PERCENT;
    }).map((key) => `${NETWORK_LABEL[key]} ${kind}`),
  );

  const submit = () => {
    const next: DiscountRules = {};
    const add = (kind: keyof DiscountRules, keys: readonly string[]) => {
      const table: Record<string, number> = {};
      for (const key of keys) {
        const n = parseFloat(valueFor(kind, key));
        if (Number.isFinite(n) && n > 0) table[key] = n;
      }
      if (Object.keys(table).length) next[kind] = table;
    };
    add("airtime", NETWORKS);
    add("data", NETWORKS);
    save.mutate(next);
  };

  const dirty = draft !== null && Object.keys(draft).length > 0;

  return (
    <section className="space-y-4" data-testid="cashback-settings">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-xl">
          <h2 className="text-lg font-semibold text-foreground">Cashback</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Set the percentage customers earn back on each network. They pay the full price, and the
            cashback is added to their cashback balance once the provider confirms delivery. It can only
            be spent on airtime and data. Leave a field empty for no cashback on that network.
          </p>
        </div>
        <Button
          onClick={submit}
          disabled={!dirty || save.isPending || invalid.length > 0}
          variant={dirty ? "default" : "outline"}
          data-testid="button-save-discounts"
        >
          {save.isPending ? "Saving…" : "Save changes"}
        </Button>
      </div>

      {rulesQ.isLoading ? (
        <Skeleton className="h-56 w-full rounded-xl" />
      ) : rulesQ.isError ? (
        <p className="text-sm text-destructive">Could not load cashback rates.</p>
      ) : (
        <>
          <DiscountGroup keys={NETWORKS} valueFor={valueFor} setValue={setValue} />
          {invalid.length > 0 ? (
            <p className="text-sm text-destructive" data-testid="text-cashback-invalid">
              Use a number from 0 to {MAX_CASHBACK_PERCENT}: {invalid.join(", ")}.
            </p>
          ) : (
            <p className="text-caption text-muted-foreground">
              Example: 5% on MTN airtime means a ₦1,000 top-up costs ₦1,000 and earns ₦50 cashback.
              Maximum {MAX_CASHBACK_PERCENT}%.
            </p>
          )}
        </>
      )}

      <Card className="p-card">
        <h3 className="mb-1 text-body-strong text-foreground">Cable TV and electricity</h3>
        <p className="text-sm text-muted-foreground">
          These do not earn cashback. They are charged at the package price plus any fee set in{" "}
          <span className="font-medium text-foreground">Utility fees — per biller</span> below. The master
          switch is <span className="font-medium text-foreground">Charge a utility convenience fee</span> on
          the <span className="font-medium text-foreground">Kill Switches</span> tab.
        </p>
      </Card>
    </section>
  );
}
