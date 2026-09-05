/**
 * Brand review: biller logos, and the merchants a customer's card was used at.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY BOTH CATALOGUES LIVE ON ONE SCREEN
 * ─────────────────────────────────────────────────────────────────────────────
 * They are different data with the same operator task: look at a logo, decide
 * whether it is the right one, fix the domain if it is not. Splitting that across
 * two pages would mean two places to learn and two places to forget.
 *
 * They are NOT the same problem underneath, and the screen says so:
 *
 *   Billers   — a closed set of fifteen. Their domains were seeded from
 *               best-known values that nobody verified against each company's
 *               live site, so a wrong one yields a wrong logo rather than an
 *               error. This table is the review that was owed.
 *
 *   Merchants — an open set, discovered from real card spend. Their domains come
 *               from an automated lookup that REFUSES to guess when it cannot
 *               corroborate a match, and flags its weaker matches for a human.
 *               This table is where that flag is finally actionable.
 *
 * Until this existed, `review_needed` was set by the resolver and read by nobody —
 * a safety net with no floor under it, which is worse than not claiming to have
 * one. Same category of defect as a retry loop with no consumer.
 */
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
  /** Operator-hosted logo that overrides Brandfetch. Null = use the composed URL. */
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

/**
 * A logo exactly as a customer's device will request it.
 *
 * Rendered from the stored URL rather than recomposed here, so what an operator
 * approves is the same string the apps are handed. A failure falls back to the
 * initials tile — the same contract the apps use, so this screen cannot show a
 * working logo for something that renders blank on a handset.
 */
function LogoPreview({ url, label }: { url: string | null; label: string }) {
  const [failed, setFailed] = useState(false);
  /*
   * Retry when the URL changes.
   *
   * Without this, `failed` was sticky per row: once a biller's preview failed to
   * load a bad URL (e.g. an ImgBB *page* link pasted by mistake), it flipped to the
   * initials tile and STAYED there — so after the operator pasted a correct link and
   * saved, the same row kept showing letters and looked broken, while a row that had
   * never failed rendered the very same URL fine. React keeps the component instance
   * (keyed by biller id) across refetches, so the stale `failed` survived the fix.
   * Resetting on every URL change makes a corrected link render immediately.
   */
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

/** How a merchant's domain was arrived at, said plainly. */
function SourceBadge({ source, score }: { source: string | null; score: string | null }) {
  const tone =
    source === "descriptor" || source === "operator"
      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
      : source === "exact"
        ? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
        : source === "prefix"
          ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
          : "bg-muted text-muted-foreground";

  const explain: Record<string, string> = {
    descriptor: "The merchant put its own domain in the descriptor. Certain.",
    operator: "Set by hand. Never overwritten by the resolver.",
    exact: "Brand search returned a name equal to the parsed label.",
    prefix: "Brand search matched only a leading prefix — the weaker case.",
    unresolved: "Searched, and nothing met the bar. Not an error.",
  };

  return (
    <span className={`px-2 py-0.5 rounded text-[11px] font-medium ${tone}`} title={explain[source ?? ""] ?? ""}>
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

  /** Surface the server's own message: a rejected http:// URL is the operator's to see. */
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
      // Empty string clears it (hands the biller back to Brandfetch); the server maps "" → null.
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
      // Saving marks the row operator-owned, so the resolver leaves it alone from
      // now on. Worth saying, because it is the reason a fix does not get undone.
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
      {/* ── Card merchants ─────────────────────────────────────────────────── */}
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
          <span className="font-medium text-amber-600 dark:text-amber-400">prefix</span> matched only
          on a leading prefix and are worth confirming.
        </p>

        {counts ? (
          <div className="flex flex-wrap gap-2 mb-4 text-xs">
            <span className="px-2 py-1 rounded bg-muted text-muted-foreground">
              {counts.total} merchant{counts.total === 1 ? "" : "s"}
            </span>
            {counts.needsReview > 0 && (
              <span className="px-2 py-1 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center gap-1">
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
                        <span className="px-2 py-0.5 rounded text-[11px] font-medium bg-amber-500/10 text-amber-600 dark:text-amber-400">
                          review
                        </span>
                      )}
                    </div>
                    {/*
                      The raw descriptor is shown, not hidden. It is the evidence the
                      label was derived from, and an operator judging whether "Netflix"
                      is right needs to see that it came from "POS-NETFLIX-US".
                    */}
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

      {/* ── Instant discounts ─────────────────────────────────────────────── */}
      {/*
        The instant-discount editor is NOT rendered here any more. It lives on the
        "Biller Pricing" tab in the Financial group, next to Revenue and Pricing &
        Referrals, which is where an operator looking for bill margins actually goes.
        Two copies of an editor that writes one whole-object `bank_controls` row would
        also mean two places to leave a stale draft.
      */}

      {/* ── Biller brands ──────────────────────────────────────────────────── */}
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
                    {/* Preview the logo the CUSTOMER sees: custom wins over the composed URL. */}
                    <LogoPreview url={b.customLogoUrl ?? b.logoUrl} label={b.label} />
                    <div className="min-w-[160px] flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-foreground text-sm">{b.label}</span>
                        <span className="px-2 py-0.5 rounded text-[11px] bg-muted text-muted-foreground">
                          {b.kind}
                        </span>
                        {hasCustom && (
                          <span
                            className="px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            title="A hosted logo is set. It overrides Brandfetch and the refresh job never touches it."
                          >
                            custom
                          </span>
                        )}
                        {b.logoOk === true && !hasCustom && (
                          <span
                            className="text-emerald-600 dark:text-emerald-400 flex items-center gap-1 text-[11px]"
                            title="A human vouched for this URL. The refresh job will not overwrite it."
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            vouched
                          </span>
                        )}
                      </div>
                      {/*
                        The provider-facing id, shown because it is NOT editable and an
                        operator must not confuse it with the label. Renaming it would be a
                        silent vending failure — it is what gets sent on a real purchase.
                      */}
                      <p className="text-xs text-muted-foreground font-mono mt-0.5">{b.billerId}</p>
                    </div>
                  </div>

                  {/* Brandfetch path: the brand domain the composed logo is built from. */}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-[11px] text-muted-foreground w-full sm:w-32 shrink-0">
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

                  {/*
                    Custom logo: an operator-hosted asset that OVERRIDES Brandfetch. This is
                    the escape hatch for billers Brandfetch has nothing for — Glo, T2, and
                    several DISCOs. Paste an https URL to a hosted PNG/SVG; leave empty to
                    fall back to Brandfetch. https-only is enforced server-side.
                  */}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-[11px] text-muted-foreground w-full sm:w-32 shrink-0">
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


/* -------------------------------------------------------------------------- */
/* Biller Settings — instant checkout discounts                               */
/* -------------------------------------------------------------------------- */

interface DiscountRules {
  airtime?: Record<string, number>;
  data?: Record<string, number>;
  cable?: Record<string, number>;
  electricity?: Record<string, number>;
}

/** The networks and billers an operator sets a rate against. */
const AIRTIME_NETWORKS = ["MTN", "AIRTEL", "GLO", "9mobile"] as const;
/*
 * The cable biller and disco lists that used to feed discount inputs are gone with them.
 * Neither is discountable — see the note in the panel body — and leaving the constants
 * behind would invite the inputs back.
 */

/**
 * Instant discounts, per biller.
 *
 * ## What these values do
 *
 * They are an INSTANT DISCOUNT at checkout, not a cashback credit. A ₦1,000 airtime
 * top-up at 2% debits the customer ₦980 and still delivers ₦1,000 of airtime — the
 * difference is our commission, handed over as a saving. There is no second ledger
 * entry and nothing to reconcile.
 *
 * Airtime is a PERCENTAGE because the customer picks an arbitrary amount. Data, cable
 * and electricity are FLAT NAIRA because they are fixed-price products, which is also
 * how the commission on them is actually negotiated.
 *
 * ## Why a whole-object save
 *
 * The editor renders the entire table, so it saves the entire table. A per-field patch
 * could not distinguish "I cleared MTN" from "I did not mention MTN". The server drops
 * zero, negative and unparseable values on the way in, so clearing a field is how a
 * rule is removed.
 */
/**
 * Exported so the **Biller Pricing** tab can mount it.
 *
 * It used to be rendered only from `BrandsPanel`, which is the "Brand Logos" tab under
 * System — so the one screen that sets airtime, data, cable and electricity margins lived
 * behind a menu item about LOGOS, three groups away from Revenue and Pricing. It was
 * reported as "the admin panel doesn't have the airtime and data for the % bonus", and that
 * is a fair description of a control nobody can find.
 */
/**
 * One grid of discount inputs.
 *
 * ## Why this is at module level, and why that is the bug fix
 *
 * This was declared INSIDE `DiscountSettings`, as `const Group = (...) => ...`, and
 * rendered as `<Group kind="airtime" … />`. That is the whole focus bug.
 *
 * A component defined in a render body gets a new function identity on every render. React
 * compares element types by identity, so a new identity is a DIFFERENT COMPONENT TYPE —
 * it cannot reconcile the old tree with the new one, so it unmounts the entire subtree and
 * mounts a fresh one. Every keystroke called `setValue` → `setDraft` → re-render → new
 * `Group` type → every `<Input>` in the grid destroyed and recreated. The focused DOM node
 * was one of them, so focus was lost and the on-screen keyboard closed, on every single
 * character.
 *
 * The inputs were always correctly controlled; nothing was wrong with the state flow. The
 * defect was purely that the element type was unstable, which is why it looked like a
 * mysterious re-render problem rather than a typo. Hoisting the declaration out of the
 * component body makes the type constant for the life of the module, so React updates the
 * existing DOM nodes in place and the caret never moves.
 *
 * `memo` on top of that is a smaller, separate win: the grid re-renders only when its own
 * values change rather than on every keystroke anywhere in the panel. It is only effective
 * because the callbacks below are wrapped in `useCallback` — a fresh `onChange` identity
 * every render would defeat the comparison.
 */
const DiscountGroup = memo(function DiscountGroup({
  kind,
  keys,
  unit,
  valueFor,
  setValue,
}: {
  kind: keyof DiscountRules;
  keys: readonly string[];
  unit: "%" | "₦";
  valueFor: (kind: keyof DiscountRules, key: string) => string;
  setValue: (kind: keyof DiscountRules, key: string, value: string) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {keys.map((key) => (
        <label key={key} className="space-y-1">
          <span className="block text-micro font-semibold uppercase tracking-wide text-muted-foreground">
            {key}
          </span>
          <div className="relative">
            <Input
              inputMode="decimal"
              placeholder="0"
              value={valueFor(kind, key)}
              onChange={(e) => setValue(kind, key, e.target.value)}
              className="pr-7"
              data-testid={`input-discount-${kind}-${key}`}
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-muted-foreground">
              {unit}
            </span>
          </div>
        </label>
      ))}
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
        title: "Discounts saved",
        description: "Applied at checkout immediately — customers see the new total on their next purchase.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/billers/discounts"] });
      setDraft(null);
    },
    onError: (e) =>
      toast({
        title: "Could not save discounts",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      }),
  });

  /*
   * Memoised because `valueFor` depends on it. `?? {}` allocates a new empty object on
   * every render, so without this the callback identity would change on every render even
   * when nothing had loaded or changed.
   */
  const rules = useMemo(() => rulesQ.data?.rules ?? {}, [rulesQ.data]);

  /*
   * Flatten to `kind.key` so one state object drives every input.
   *
   * Both callbacks are `useCallback`-wrapped so the memoised `DiscountGroup` above can
   * actually skip work — a fresh function identity each render would make its props
   * compare unequal every time and defeat the memo entirely.
   *
   * `setValue` uses the updater form and therefore depends on nothing, so its identity is
   * stable for the life of the component. `valueFor` has to depend on `draft` and `rules`
   * because it reads them; that is correct and cheap — it changes when the values change,
   * which is exactly when the grid does need to re-render.
   */
  const valueFor = useCallback(
    (kind: keyof DiscountRules, key: string): string => {
      const id = `${kind}.${key}`;
      if (draft && id in draft) return draft[id];
      const stored = rules[kind]?.[key];
      return stored === undefined ? "" : String(stored);
    },
    [draft, rules],
  );

  const setValue = useCallback(
    (kind: keyof DiscountRules, key: string, value: string) =>
      setDraft((prev) => ({ ...(prev ?? {}), [`${kind}.${key}`]: value })),
    [],
  );

  const submit = () => {
    // Rebuild the whole object from what is on screen, so a cleared field removes a rule.
    const next: DiscountRules = {};
    const add = (kind: keyof DiscountRules, keys: readonly string[]) => {
      const table: Record<string, number> = {};
      for (const key of keys) {
        const n = parseFloat(valueFor(kind, key));
        if (Number.isFinite(n) && n > 0) table[key] = n;
      }
      if (Object.keys(table).length) next[kind] = table;
    };
    add("airtime", AIRTIME_NETWORKS);
    /*
     * Cable and electricity are deliberately not built. The server drops them anyway, and
     * sending them would make the save response report a rejection for values the panel
     * no longer offers a way to enter.
     */
    /*
     * Data keys are the provider's plan ids, so the set is whatever is already stored
     * PLUS whatever the picker has touched this session. Rebuilding from only the plans
     * currently on screen would delete every rule for the other networks, since the
     * picker shows one network at a time.
     */
    add("data", [
      ...new Set([
        ...Object.keys(rules.data ?? {}),
        ...Object.keys(draft ?? {})
          .filter((id) => id.startsWith("data."))
          .map((id) => id.slice("data.".length)),
      ]),
    ]);
    save.mutate(next);
  };

  const dirty = draft !== null && Object.keys(draft).length > 0;

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-foreground">Biller Settings — instant discounts</h2>
        <Button
          size="sm"
          onClick={submit}
          disabled={!dirty || save.isPending}
          variant={dirty ? "default" : "outline"}
          data-testid="button-save-discounts"
        >
          {save.isPending ? "Saving…" : "Save discounts"}
        </Button>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        An <span className="font-medium text-foreground">instant discount</span> at checkout, not a
        cashback credit. Airtime and data only — ₦1,000 of airtime at 2% debits the customer ₦980 and still delivers ₦1,000 —
        the difference is our commission. Leave a field empty for no discount.
      </p>

      {rulesQ.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : rulesQ.isError ? (
        <p className="text-sm text-destructive">Could not load discount rules.</p>
      ) : (
        <Card className="space-y-6 p-card">
          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Airtime — percentage per network</h3>
            <DiscountGroup kind="airtime" keys={AIRTIME_NETWORKS} unit="%" valueFor={valueFor} setValue={setValue} />
          </section>

          {/*
            Cable and electricity are NOT here, and their absence is the fix.

            Those inputs existed, saved without complaint, and changed nothing. Neither
            `POST /api/cable/pay` nor `POST /api/electricity/pay` consults the discount
            table — they debit `amount + utility_convenience_fee`. So a value typed here
            never altered a single charge, while `GET /api/billers/discounts` served it to
            the apps, which rendered it as a green "Save ₦200" pill on a package the
            customer was then charged full price for, plus the fee.

            It is easy to see how it happened: an operator wanting a ₦200 convenience fee
            found a box labelled with the biller's name and a naira amount and used it.
            Nothing pushed back, because this table cannot express a markup at all — the
            parser drops zero and negatives and the quote only ever subtracts.

            The server now refuses to save cable and electricity rules, so leaving the
            inputs here would show an operator a value that silently vanishes. The pointer
            below sends them to the control that actually does what they want.
          */}
          <section className="rounded-md border border-border bg-muted/40 p-3">
            <h3 className="mb-1 text-body-strong text-foreground">
              Cable TV & electricity — use the convenience fee instead
            </h3>
            <p className="text-sm text-muted-foreground">
              These are not discountable: the cable and electricity checkout routes charge the
              package price <span className="font-medium text-foreground">plus</span> a fee, and never
              subtract. Set the amounts in{" "}
              <span className="font-medium text-foreground">Utility fees — per biller</span> below —
              each biller can carry its own fee, or none, so DSTV can charge ₦200 while electricity
              charges nothing. The master on/off switch is{" "}
              <span className="font-medium text-foreground">Charge a utility convenience fee</span> on
              the <span className="font-medium text-foreground">Kill Switches</span> tab.
            </p>
          </section>

          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Data — flat naira per plan</h3>
            <DataPlanDiscountPicker
              rules={rules.data ?? {}}
              onChange={(planId, value) => setValue('data', planId, value)}
              draftValue={(planId) => valueFor('data', planId)}
            />
          </section>
        </Card>
      )}
    </div>
  );
}

/**
 * Setting a flat discount against a REAL data plan.
 *
 * ## Why this needs a live lookup rather than a form
 *
 * Data discounts are keyed on the provider's own plan ids (`mtn-1.5gb-30` and the
 * like). Those come from 9PSB, differ per network, and change without notice — so there
 * is no fixed list to render inputs from, and inventing one would let an operator price
 * a plan that does not exist while the plan customers actually buy stays undiscounted.
 *
 * So the operator supplies a number on the network they are pricing, this fetches the
 * same catalogue the customer app sees, and every discount is set against a plan the
 * provider has just confirmed it sells.
 *
 * Existing rules are listed separately below, because a rule set against a plan that
 * has since left the catalogue would otherwise become invisible and unremovable.
 */
function DataPlanDiscountPicker({
  rules,
  onChange,
  draftValue,
}: {
  rules: Record<string, number>;
  onChange: (planId: string, value: string) => void;
  draftValue: (planId: string) => string;
}) {
  const [phone, setPhone] = useState("");
  const digits = phone.replace(/\D/g, "");
  const ready = digits.length >= 10;

  const plansQ = useQuery<{
    available: boolean;
    reason?: string;
    network?: string | null;
    plans: { planId: string; size: string; validity: string; price: number }[];
  }>({
    queryKey: ["/api/admin/billers/data-plans", digits],
    enabled: ready,
    queryFn: async () => {
      const r = await apiRequest("GET", `/api/admin/billers/data-plans?phone=${digits}`);
      return r.json();
    },
  });

  const plans = plansQ.data?.available ? plansQ.data.plans : [];
  const listed = new Set(plans.map((p) => p.planId));
  // Rules whose plan is not in the catalogue currently on screen — shown so they can
  // still be edited or cleared.
  const orphans = Object.keys(rules).filter((id) => !listed.has(id));

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Input
          inputMode="numeric"
          placeholder="Phone number on the network you're pricing, e.g. 0803…"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          data-testid="input-discount-plan-phone"
        />
        <p className="text-micro text-muted-foreground">
          The provider derives the network from the number, so this returns exactly the plans that
          line can buy. Nothing is charged.
        </p>
      </div>

      {!ready ? null : plansQ.isLoading ? (
        <Skeleton className="h-24 w-full" />
      ) : plansQ.isError ? (
        <p className="text-sm text-destructive">Could not reach the plan catalogue.</p>
      ) : !plansQ.data?.available ? (
        <p className="text-sm text-muted-foreground">
          {plansQ.data?.reason ?? "No plans returned for that number."}
        </p>
      ) : (
        <div className="rounded-lg border border-border">
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-caption font-semibold text-foreground">
              {plansQ.data.network ?? "Network"} · {plans.length} plan{plans.length === 1 ? "" : "s"}
            </span>
            <span className="text-micro text-muted-foreground">₦ off</span>
          </div>
          <div className="max-h-72 divide-y divide-border overflow-y-auto">
            {plans.map((p) => (
              <div key={p.planId} className="flex items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {p.size} · {p.validity}
                  </p>
                  <p className="truncate font-mono text-micro text-muted-foreground">
                    {p.planId} · ₦{p.price.toLocaleString()}
                  </p>
                </div>
                <Input
                  inputMode="decimal"
                  placeholder="0"
                  value={draftValue(p.planId)}
                  onChange={(e) => onChange(p.planId, e.target.value)}
                  className="w-24"
                  data-testid={`input-discount-data-${p.planId}`}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {orphans.length > 0 && (
        <div className="rounded-lg border border-border p-3">
          <p className="mb-2 text-caption font-semibold text-foreground">
            Set on other plans
          </p>
          <div className="space-y-2">
            {orphans.map((planId) => (
              <div key={planId} className="flex items-center gap-3">
                <span className="min-w-0 flex-1 truncate font-mono text-micro text-muted-foreground">
                  {planId}
                </span>
                <Input
                  inputMode="decimal"
                  value={draftValue(planId)}
                  onChange={(e) => onChange(planId, e.target.value)}
                  className="w-24"
                  data-testid={`input-discount-data-${planId}`}
                />
              </div>
            ))}
          </div>
          <p className="mt-2 text-micro text-muted-foreground">
            These belong to another network, or to a plan the provider no longer lists. Clear a field
            to remove its rule.
          </p>
        </div>
      )}
    </div>
  );
}
