/**
 * The bill catalogue — PulsePay's storefront for cable and electricity.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What an operator is actually doing here
 *
 * Deciding what customers see AND what they pay. Each row carries three separate figures, and
 * conflating them is what this screen exists to stop:
 *
 *   RETAIL  PulsePay's price, set here. What the customer is charged, whichever provider fulfils it.
 *   COST    the provider's live figure, read at the moment this screen loads. Never charged.
 *   MARGIN  the difference. Negative means every sale of that package loses money.
 *
 * This screen used to say prices "come from the provider and cannot be set here". That was true and
 * it was the defect: the customer's price followed whichever provider happened to be primary, so a
 * fallback to a cheaper provider looked like a price change, and a package could go live at somebody
 * else's margin without anybody deciding to. A package with no retail price is NOT ON SALE — it is
 * never quietly priced from a provider.
 *
 * ## Why the provider's packages sit beside ours
 *
 * The left of the product panel is what we offer; the right is what the provider is publishing right
 * now. Both, because the two interesting states are only visible as a difference:
 *
 *   a provider package we do NOT offer   → something new to adopt, and a slug to adopt it BY rather
 *                                          than retype (a mistyped slug is an unbuyable product)
 *   a product the provider no longer has → "Withdrawn", which needs a human, and which would
 *                                          otherwise present to a customer as a package that fails
 *
 * ## Why the counts are in the biller list
 *
 * "12 of 40 mapped" is the one number that says whether a biller is safe to switch on. An operator who
 * enables a half-configured biller puts 28 unbuyable rows in front of customers, and nothing on the
 * biller row itself would have told them.
 *
 * ## Colours
 *
 * Semantic tokens only — `admin-content-foreground`, `admin-muted-foreground`, `destructive`,
 * `border-border`. The console has two theme scopes and a hard-coded colour is legible in one of them
 * at best; `admin-theme-legibility.test.ts` exists because that has already happened here.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  Link2,
  Plus,
  Search,
  Star,
  Archive as ArchiveIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { EmailListState, InlineSpinner, StatBlock } from "../email/ListState";

type CategoryKey = "cable" | "electricity";

interface BillerRow {
  id: number;
  publicId: string;
  displayName: string;
  hint: string | null;
  customerIdLabel: string | null;
  amountIsUserEntered: boolean;
  sortOrder: number;
  isActive: boolean;
  isFeatured: boolean;
  productCount: number;
  activeProductCount: number;
  mappedCount: number;
}

interface MappingRow {
  id: number;
  provider: string;
  billerId: number | null;
  productId: number | null;
  providerBillerId: string | null;
  providerProductCode: string | null;
  priority: number;
  isActive: boolean;
}

interface ProductRow {
  id: number;
  publicId: string;
  displayName: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  isFeatured: boolean;
  /** PulsePay's retail price as a numeric string, or null when unpriced. What the customer pays. */
  retailAmount: string | null;
  /** The provider's live figure — our COST, not the customer's price. */
  providerAmount: number | null;
  providerLabel: string | null;
  /** retail − provider cost, when both are known. Negative means every sale loses money. */
  margin: number | null;
  /** False when no retail price is set, in which case the product cannot be sold. */
  purchasable: boolean;
  withdrawn: boolean;
  mappings: MappingRow[];
  /** What each mapped provider says the pinned code actually is. For verifying identity by hand. */
  providerIdentities: ProviderIdentity[];
  mappedProviders: string[];
}

/**
 * One provider's own account of a mapped code.
 *
 * Exists because nothing can verify automatically that our "DStv Compact" is the same bouquet at both
 * providers: they publish different names, codes and prices, and "Compact" is a prefix of "Compact
 * Plus" so a name comparison is worse than none. The operator compares these instead.
 */
interface ProviderIdentity {
  provider: string;
  providerProductCode: string | null;
  /** The provider's OWN label for that code, or null when they do not publish it. */
  providerName: string | null;
  /** The provider's price — our cost at that provider. */
  providerCost: number | null;
  /** False when the code is not in the provider's catalogue: it cannot be vended or costed. */
  found: boolean;
}

interface ProviderPackage {
  publicId: string;
  label: string;
  displayName: string | null;
  amount: number;
  providerProductCode: string | null;
  configured: boolean;
}

const naira = (n: number | null) =>
  n === null ? "—" : `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * What to call each provider on screen.
 *
 * `psb` is the internal key; nobody outside the codebase calls them that. Naming them properly is
 * the difference between a row an operator can read and one they have to decode.
 */
const PROVIDER_NAMES: Record<string, string> = {
  psb: "9PSB",
  vtpass: "VTpass",
  flutterwave: "Flutterwave",
};

/** The price as a number, or null when unpriced. The column is `numeric`, so it arrives a string. */
const retailOf = (p: ProductRow): number | null => {
  if (p.retailAmount === null) return null;
  const n = Number.parseFloat(p.retailAmount);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function BillCatalogue() {
  const qc = useQueryClient();
  const [category, setCategory] = useState<CategoryKey>("cable");
  const [selectedBiller, setSelectedBiller] = useState<number | null>(null);
  const [panel, setPanel] = useState<"products" | "preview" | "legacy">("products");
  const [search, setSearch] = useState("");
  const [banner, setBanner] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  /**
   * The categories, from the catalogue itself.
   *
   * Hardcoding `["cable", "electricity"]` here would have made this screen the fourth place that
   * list is written down, and the table it is read from is the one place that can actually add a
   * third. It also left `/api/admin/bill-catalogue/categories` with no caller, which the console's
   * own wiring audit correctly flagged as an endpoint nobody could reach.
   */
  const categoriesQ = useQuery<{ categories: Array<{ id: number; key: string; label: string; isActive: boolean }> }>({
    queryKey: ["/api/admin/bill-catalogue/categories"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/bill-catalogue/categories")).json(),
  });

  const billersQ = useQuery<{ billers: BillerRow[] }>({
    queryKey: ["/api/admin/bill-catalogue/billers", category],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/bill-catalogue/billers?category=${category}`)).json(),
  });

  const productsQ = useQuery<{
    products: ProductRow[];
    billerMappings: MappingRow[];
    providerPackages: ProviderPackage[];
    providerAvailable: boolean;
  }>({
    queryKey: ["/api/admin/bill-catalogue/billers/products", selectedBiller],
    enabled: selectedBiller !== null && panel === "products",
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/bill-catalogue/billers/${selectedBiller}/products`)).json(),
  });

  const previewQ = useQuery<any>({
    queryKey: ["/api/admin/bill-catalogue/preview", category],
    enabled: panel === "preview",
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/bill-catalogue/preview?category=${category}`)).json(),
  });

  const legacyQ = useQuery<{ mappings: Array<{ provider: string; kind: string; key: string; value: string }> }>({
    queryKey: ["/api/admin/bill-catalogue/legacy-mappings"],
    enabled: panel === "legacy",
    queryFn: async () => (await apiRequest("GET", "/api/admin/bill-catalogue/legacy-mappings")).json(),
  });

  const searchQ = useQuery<{ products: any[] }>({
    queryKey: ["/api/admin/bill-catalogue/search", search],
    enabled: search.trim().length >= 2,
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/bill-catalogue/search?q=${encodeURIComponent(search.trim())}`)).json(),
  });

  /**
   * Every mutation reports its own failure.
   *
   * A toggle that silently does nothing is the specific defect worth avoiding on a screen like this:
   * an operator flips "Active", the request 403s, the switch springs back, and the only available
   * conclusion is that the app is broken. `toUserMessage` already strips anything unsafe, and an
   * operator who can read "403" knows to check their role rather than retry forever.
   */
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["/api/admin/bill-catalogue/billers", category] });
    void qc.invalidateQueries({ queryKey: ["/api/admin/bill-catalogue/billers/products", selectedBiller] });
    void qc.invalidateQueries({ queryKey: ["/api/admin/bill-catalogue/preview", category] });
  };

  function mutation<T>(fn: (input: T) => Promise<Response>, okText: (input: T) => string) {
    return useMutation({
      mutationFn: async (input: T) => {
        const res = await fn(input);
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.message || `Request failed (${res.status})`);
        }
        return res.json().catch(() => ({}));
      },
      onSuccess: (_d, input) => {
        setBanner({ tone: "ok", text: okText(input as T) });
        refresh();
      },
      onError: (err) => setBanner({ tone: "bad", text: toUserMessage(err) }),
    });
  }

  const patchBiller = mutation<{ id: number; patch: Record<string, unknown>; label: string }>(
    ({ id, patch }) => apiRequest("PATCH", `/api/admin/bill-catalogue/billers/${id}`, patch),
    ({ label }) => label,
  );
  const archiveBiller = mutation<{ id: number; name: string }>(
    ({ id }) => apiRequest("POST", `/api/admin/bill-catalogue/billers/${id}/archive`),
    ({ name }) => `${name} archived.`,
  );
  const patchProduct = mutation<{ id: number; patch: Record<string, unknown>; label: string }>(
    ({ id, patch }) => apiRequest("PATCH", `/api/admin/bill-catalogue/products/${id}`, patch),
    ({ label }) => label,
  );
  const archiveProduct = mutation<{ id: number; name: string }>(
    ({ id }) => apiRequest("POST", `/api/admin/bill-catalogue/products/${id}/archive`),
    ({ name }) => `${name} archived.`,
  );
  const createProduct = mutation<{ billerId: number; publicId: string; displayName: string }>(
    (input) => apiRequest("POST", "/api/admin/bill-catalogue/products", input),
    ({ displayName }) => `${displayName} added.`,
  );
  const reorderProducts = mutation<{ billerId: number; ids: number[] }>(
    ({ billerId, ids }) => apiRequest("POST", `/api/admin/bill-catalogue/billers/${billerId}/reorder`, { ids }),
    () => "Order saved.",
  );
  const upsertMapping = mutation<Record<string, unknown> & { label: string }>(
    ({ label: _l, ...body }) => apiRequest("PUT", "/api/admin/bill-catalogue/mappings", body),
    ({ label }) => label,
  );
  const removeMapping = mutation<{ id: number }>(
    ({ id }) => apiRequest("DELETE", `/api/admin/bill-catalogue/mappings/${id}`),
    () => "Mapping removed.",
  );

  const billers = billersQ.data?.billers ?? [];
  const biller = billers.find((b) => b.id === selectedBiller) ?? null;
  const products = productsQ.data?.products ?? [];

  /** Move a product one place and persist the whole order. */
  const move = (index: number, delta: number) => {
    const next = [...products];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    reorderProducts.mutate({ billerId: biller!.id, ids: next.map((p) => p.id) });
  };

  /*
   * Only active categories are offered. An inactive one is a category an operator has switched off,
   * and putting a tab on screen for it would invite them to curate a storefront customers cannot see.
   * Falls back to the two we know while the request is in flight, so the screen has tabs immediately
   * rather than shifting when they arrive.
   */
  const categories: CategoryKey[] = useMemo(() => {
    const fromApi = (categoriesQ.data?.categories ?? [])
      .filter((c) => c.isActive)
      .map((c) => c.key)
      .filter((k): k is CategoryKey => k === "cable" || k === "electricity");
    return fromApi.length > 0 ? fromApi : ["cable", "electricity"];
  }, [categoriesQ.data]);

  const categoryLabel = (key: CategoryKey): string =>
    categoriesQ.data?.categories.find((c) => c.key === key)?.label ??
    (key === "cable" ? "Cable TV" : "Electricity");

  return (
    <div className="space-y-4" data-testid="bill-catalogue">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-admin-content-foreground">Bill catalogue</h2>
          <p className="text-xs text-admin-muted-foreground">
            What customers see, and what they pay. You set the price; each provider's own price is
            shown beside it so you can see what you keep. No price means not on sale.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {categories.map((c) => (
            <Button
              key={c}
              size="sm"
              variant={category === c ? "default" : "outline"}
              onClick={() => {
                setCategory(c);
                setSelectedBiller(null);
              }}
              data-testid={`bill-catalogue-category-${c}`}
            >
              {categoryLabel(c)}
            </Button>
          ))}
        </div>
      </header>

      {banner && (
        <div
          className={`flex items-start gap-2 rounded-xl border p-3 text-xs ${
            banner.tone === "ok"
              ? "border-success/40 bg-success/5 text-admin-content-foreground"
              : "border-destructive/40 bg-destructive/5 text-admin-content-foreground"
          }`}
          role={banner.tone === "bad" ? "alert" : "status"}
        >
          {banner.tone === "ok" ? (
            <Check className="mt-0.5 h-3.5 w-3.5 text-success" aria-hidden />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 text-destructive" aria-hidden />
          )}
          <span className="flex-1">{banner.text}</span>
          <button onClick={() => setBanner(null)} className="text-admin-muted-foreground">
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[240px] flex-1">
          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-admin-muted-foreground" aria-hidden />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search billers and packages…"
            className="pl-8"
            data-testid="bill-catalogue-search"
          />
        </div>
        <Button size="sm" variant={panel === "preview" ? "default" : "outline"} onClick={() => setPanel("preview")}>
          <Eye className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Customer preview
        </Button>
        <Button size="sm" variant={panel === "legacy" ? "default" : "outline"} onClick={() => setPanel("legacy")}>
          <Link2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Existing mappings
        </Button>
      </div>

      {search.trim().length >= 2 && (
        <section className="rounded-2xl border border-border/60 bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold text-admin-content-foreground">Search results</h3>
          <EmailListState
            isLoading={searchQ.isPending}
            error={searchQ.error}
            isEmpty={(searchQ.data?.products?.length ?? 0) === 0}
            noun="matches"
            emptyHint="Nothing matches that name or id."
            onRetry={() => void searchQ.refetch()}
          >
            <ul className="space-y-1">
              {(searchQ.data?.products ?? []).map((p: any) => (
                <li key={p.productId} className="flex items-center justify-between rounded-lg bg-admin-muted/40 px-3 py-2 text-xs">
                  <span className="text-admin-content-foreground">
                    {p.billerDisplayName} · {p.productDisplayName}
                  </span>
                  <span className="text-admin-muted-foreground">
                    {p.categoryKey} · {p.productPublicId} {p.productIsActive ? "" : "· disabled"}
                  </span>
                </li>
              ))}
            </ul>
          </EmailListState>
        </section>
      )}

      {panel === "preview" && (
        <section className="rounded-2xl border border-border/60 bg-card p-4" data-testid="bill-catalogue-preview">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-admin-content-foreground">Customer preview</h3>
              <p className="text-xs text-admin-muted-foreground">
                The same resolver the app calls — not a re-render of these rows.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => setPanel("products")}>
              Back to catalogue
            </Button>
          </div>
          <EmailListState
            isLoading={previewQ.isPending}
            error={previewQ.error}
            isEmpty={(previewQ.data?.billers?.length ?? 0) === 0}
            noun="billers"
            onRetry={() => void previewQ.refetch()}
          >
            <>
              <div className="mb-3 grid gap-3 sm:grid-cols-3">
                <StatBlock label="Display" value={previewQ.data?.display ?? "—"} tone={previewQ.data?.display === "ok" ? "good" : "bad"} />
                <StatBlock
                  label="Prices"
                  value={previewQ.data?.price ?? "—"}
                  tone={previewQ.data?.price === "ok" ? "good" : "warn"}
                  hint={`from ${previewQ.data?.priceSource ?? "—"}`}
                />
                <StatBlock label="Billers shown" value={previewQ.data?.billers?.length ?? 0} />
              </div>
              <ul className="space-y-2">
                {(previewQ.data?.billers ?? []).map((b: any) => (
                  <li key={b.publicId} className="rounded-lg border border-border/60 p-3">
                    <p className="text-sm font-medium text-admin-content-foreground">
                      {b.displayName}{" "}
                      {!b.managed && <span className="text-xs text-admin-muted-foreground">(unmanaged — passed through)</span>}
                    </p>
                    <ul className="mt-1 space-y-0.5">
                      {b.products.map((p: any) => (
                        <li key={p.publicId} className="flex justify-between text-xs text-admin-muted-foreground">
                          <span>
                            {p.isFeatured && <Star className="mr-1 inline h-3 w-3 text-warning" aria-hidden />}
                            {p.displayName}
                          </span>
                          <span>{p.purchasable ? naira(p.amount) : p.unavailableReason}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </>
          </EmailListState>
        </section>
      )}

      {panel === "legacy" && (
        <section className="rounded-2xl border border-border/60 bg-card p-4" data-testid="bill-catalogue-legacy">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-admin-content-foreground">Existing provider mappings</h3>
              <p className="text-xs text-admin-muted-foreground">
                Still authoritative for anything this catalogue has not mapped. Read-only here.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => setPanel("products")}>
              Back to catalogue
            </Button>
          </div>
          <EmailListState
            isLoading={legacyQ.isPending}
            error={legacyQ.error}
            isEmpty={(legacyQ.data?.mappings?.length ?? 0) === 0}
            noun="legacy mappings"
            emptyHint="Nothing is mapped through the older bills mapping endpoint."
            onRetry={() => void legacyQ.refetch()}
          >
            <ul className="space-y-1">
              {(legacyQ.data?.mappings ?? []).map((m, i) => (
                <li key={i} className="flex items-center justify-between rounded-lg bg-admin-muted/40 px-3 py-2 text-xs">
                  <span className="text-admin-content-foreground">
                    {m.provider} · {m.kind} · {m.key}
                  </span>
                  <span className="font-mono text-admin-muted-foreground">{m.value}</span>
                </li>
              ))}
            </ul>
          </EmailListState>
        </section>
      )}

      {panel === "products" && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
          {/* ── Billers ─────────────────────────────────────────────────── */}
          <section className="rounded-2xl border border-border/60 bg-card p-4">
            <h3 className="mb-3 text-sm font-semibold text-admin-content-foreground">Billers</h3>
            <EmailListState
              isLoading={billersQ.isPending}
              error={billersQ.error}
              isEmpty={billers.length === 0}
              noun="billers"
              emptyHint="Nothing is configured for this category yet, so the provider's own list is passed through unchanged."
              onRetry={() => void billersQ.refetch()}
            >
              <ul className="space-y-2">
                {billers.map((b) => (
                  <li
                    key={b.id}
                    className={`rounded-xl border p-3 ${
                      selectedBiller === b.id ? "border-primary bg-admin-muted/60" : "border-border/60"
                    }`}
                    data-testid={`bill-catalogue-biller-${b.publicId}`}
                  >
                    <button className="w-full text-left" onClick={() => setSelectedBiller(b.id)}>
                      <p className="text-sm font-medium text-admin-content-foreground">
                        {b.isFeatured && <Star className="mr-1 inline h-3 w-3 text-warning" aria-hidden />}
                        {b.displayName}
                      </p>
                      <p className="text-caption text-admin-muted-foreground">
                        {b.publicId}
                        {b.amountIsUserEntered
                          ? " · customer enters the amount"
                          : ` · ${b.activeProductCount}/${b.productCount} live, ${b.mappedCount} mapped`}
                      </p>
                      {/*
                        The one number that says whether this is safe to switch on. A biller enabled
                        with a third of its packages mapped puts unbuyable rows in front of customers.
                      */}
                      {!b.amountIsUserEntered && b.productCount > 0 && b.mappedCount < b.activeProductCount && (
                        <p className="mt-1 text-caption text-warning">
                          {b.activeProductCount - b.mappedCount} live package(s) have no provider mapping
                        </p>
                      )}
                    </button>
                    <div className="mt-2 flex items-center gap-3">
                      <label className="flex items-center gap-1.5 text-caption text-admin-muted-foreground">
                        <Switch
                          checked={b.isActive}
                          onCheckedChange={(v) =>
                            patchBiller.mutate({
                              id: b.id,
                              patch: { isActive: v },
                              label: `${b.displayName} ${v ? "shown" : "hidden"}.`,
                            })
                          }
                          data-testid={`bill-catalogue-biller-active-${b.publicId}`}
                        />
                        Active
                      </label>
                      <label className="flex items-center gap-1.5 text-caption text-admin-muted-foreground">
                        <Switch
                          checked={b.isFeatured}
                          onCheckedChange={(v) =>
                            patchBiller.mutate({
                              id: b.id,
                              patch: { isFeatured: v },
                              label: `${b.displayName} ${v ? "featured" : "unfeatured"}.`,
                            })
                          }
                        />
                        Featured
                      </label>
                      {b.productCount === 0 && (
                        <button
                          className="ml-auto text-caption text-destructive"
                          onClick={() => archiveBiller.mutate({ id: b.id, name: b.displayName })}
                        >
                          <ArchiveIcon className="mr-1 inline h-3 w-3" aria-hidden />
                          Archive
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </EmailListState>
          </section>

          {/* ── Packages ────────────────────────────────────────────────── */}
          <section className="rounded-2xl border border-border/60 bg-card p-4">
            {!biller ? (
              <p className="py-8 text-center text-sm text-admin-muted-foreground">
                Pick a biller to manage its packages and provider mapping.
              </p>
            ) : biller.amountIsUserEntered ? (
              <BillerLevelMapping
                biller={biller}
                mappings={productsQ.data?.billerMappings ?? []}
                onSave={(body, label) => upsertMapping.mutate({ ...body, label })}
                onRemove={(id) => removeMapping.mutate({ id })}
                pending={upsertMapping.isPending}
              />
            ) : (
              <ProductPanel
                biller={biller}
                query={productsQ}
                products={products}
                billerMappings={productsQ.data?.billerMappings ?? []}
                onMove={move}
                onPatch={(id, patch, label) => patchProduct.mutate({ id, patch, label })}
                onArchive={(id, name) => archiveProduct.mutate({ id, name })}
                onCreate={(publicId, displayName) =>
                  createProduct.mutate({ billerId: biller.id, publicId, displayName })
                }
                onMap={(body, label) => upsertMapping.mutate({ ...body, label })}
                onUnmap={(id) => removeMapping.mutate({ id })}
                creating={createProduct.isPending}
                mapping={upsertMapping.isPending}
              />
            )}
          </section>
        </div>
      )}
    </div>
  );
}

/**
 * Electricity: one mapping per provider, no packages.
 *
 * A separate component rather than an empty package list, because the two are genuinely different
 * jobs and a screen that showed "no packages" for a disco would read as a configuration gap rather
 * than as how electricity works.
 */
function BillerLevelMapping({
  biller,
  mappings,
  onSave,
  onRemove,
  pending,
}: {
  biller: BillerRow;
  mappings: MappingRow[];
  onSave: (body: Record<string, unknown>, label: string) => void;
  onRemove: (id: number) => void;
  pending: boolean;
}) {
  const [provider, setProvider] = useState("psb");
  const [providerBillerId, setProviderBillerId] = useState("");

  return (
    <div>
      <h3 className="text-sm font-semibold text-admin-content-foreground">{biller.displayName}</h3>
      <p className="mb-4 text-xs text-admin-muted-foreground">
        The customer enters the amount, so there are no packages — only which provider vends it and
        under what biller id.
      </p>

      <ul className="mb-4 space-y-1">
        {mappings.filter((m) => m.isActive).map((m) => (
          <li key={m.id} className="flex items-center justify-between rounded-lg bg-admin-muted/40 px-3 py-2 text-xs">
            <span className="text-admin-content-foreground">
              {m.provider} → <span className="font-mono">{m.providerBillerId}</span>
            </span>
            <button className="text-destructive" onClick={() => onRemove(m.id)}>
              Remove
            </button>
          </li>
        ))}
        {mappings.filter((m) => m.isActive).length === 0 && (
          <li className="rounded-lg border border-dashed border-border/60 px-3 py-3 text-xs text-admin-muted-foreground">
            Not mapped here — resolved through the existing bills mapping instead.
          </li>
        )}
      </ul>

      <div className="flex flex-wrap items-end gap-2">
        <label className="text-caption text-admin-muted-foreground">
          Provider
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            className="ml-2 rounded-md border border-border bg-background px-2 py-1 text-xs text-admin-content-foreground"
          >
            {/* The active bill chain: 9PSB primary, Flutterwave fallback. VTpass was decommissioned
                (its float retired), so it is no longer offered for new mappings — existing VTpass
                mappings still display, and reconciliation of past VTpass vends is unaffected. */}
            <option value="psb">psb</option>
            <option value="flutterwave">flutterwave</option>
          </select>
        </label>
        <Input
          value={providerBillerId}
          onChange={(e) => setProviderBillerId(e.target.value)}
          placeholder="Provider biller id, e.g. ikeja-electric"
          className="max-w-xs"
        />
        <Button
          size="sm"
          disabled={pending || !providerBillerId.trim()}
          onClick={() =>
            onSave(
              { provider, billerId: biller.id, providerBillerId: providerBillerId.trim() },
              `${biller.displayName} mapped to ${provider}.`,
            )
          }
        >
          {pending ? <InlineSpinner label="Saving…" /> : "Save mapping"}
        </Button>
      </div>
    </div>
  );
}

/**
 * Set PulsePay's own retail price for one package.
 *
 * The field this screen used to refuse to have. Its absence was the reason the customer's price came
 * from whichever provider happened to be primary, and the reason a product could go live at somebody
 * else's margin without anybody deciding to.
 *
 * Clearing it is deliberately possible — that is how a product is taken off sale without archiving
 * it — and the empty state is spelled out rather than looking like a blank field nobody filled in.
 */
function RetailPriceEditor({
  productId,
  current,
  publicId,
  onSave,
}: {
  productId: number;
  current: number | null;
  publicId: string;
  onSave: (id: number, patch: Record<string, unknown>, label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(current === null ? "" : String(current));

  if (!open) {
    return (
      <button
        className="text-caption font-medium text-primary underline"
        onClick={() => { setValue(current === null ? "" : String(current)); setOpen(true); }}
        data-testid={`set-retail-${publicId}`}
      >
        {current === null ? "Set price" : "Change"}
      </button>
    );
  }

  const parsed = Number.parseFloat(value);
  const valid = value.trim() === "" || (Number.isFinite(parsed) && parsed > 0);

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="text"
        inputMode="decimal"
        value={value}
        onChange={(e) => setValue(e.target.value.replace(/[^\d.]/g, ""))}
        placeholder="What the customer pays, in naira"
        className="w-52 rounded-md border border-border bg-background px-2 py-1 text-xs"
        data-testid={`retail-input-${publicId}`}
      />
      <button
        className="rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground disabled:opacity-50"
        disabled={!valid}
        onClick={() => {
          // Empty clears the price, which takes the product off sale. Explicit null, not 0.
          const next = value.trim() === "" ? null : Number(parsed.toFixed(2));
          onSave(
            productId,
            { retailAmount: next },
            next === null ? "Price removed — this package is no longer on sale." : "Price saved.",
          );
          setOpen(false);
        }}
        data-testid={`retail-save-${publicId}`}
      >
        Save
      </button>
      <button className="text-xs text-admin-muted-foreground" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {!valid && <span className="text-caption text-destructive">Must be greater than zero.</span>}
    </div>
  );
}

/** Cable: the package list, the provider's list, and the mapping for each. */
function ProductPanel({
  biller,
  query,
  products,
  billerMappings,
  onMove,
  onPatch,
  onArchive,
  onCreate,
  onMap,
  onUnmap,
  creating,
  mapping,
}: {
  biller: BillerRow;
  query: { isPending: boolean; error: unknown; refetch: () => unknown; data?: { providerPackages: ProviderPackage[]; providerAvailable: boolean; providerEnvironment?: "sandbox" | "live" } };
  products: ProductRow[];
  billerMappings: MappingRow[];
  onMove: (index: number, delta: number) => void;
  onPatch: (id: number, patch: Record<string, unknown>, label: string) => void;
  onArchive: (id: number, name: string) => void;
  onCreate: (publicId: string, displayName: string) => void;
  onMap: (body: Record<string, unknown>, label: string) => void;
  onUnmap: (id: number) => void;
  creating: boolean;
  mapping: boolean;
}) {
  const [mapFor, setMapFor] = useState<number | null>(null);
  const [code, setCode] = useState("");
  const [provider, setProvider] = useState("psb");
  const providerPackages = query.data?.providerPackages ?? [];
  const providerAvailable = query.data?.providerAvailable ?? false;
  const providerEnvironment = query.data?.providerEnvironment ?? null;

  return (
    <div>
      <h3 className="text-sm font-semibold text-admin-content-foreground">{biller.displayName} packages</h3>
      <p className="mb-3 text-xs text-admin-muted-foreground">
        {products.length === 0
          ? "Nothing here yet. Add a package below, give it a price, and link it to 9PSB and Flutterwave — then customers can buy it."
          : "These are the packages you sell. You set what the customer pays; each provider's own price is shown beneath it. A package with no price is not on sale."}
      </p>

      {/*
        WHERE these provider prices came from.
        Sandbox catalogues can be years stale — a provider's sandbox can price DStv Compact at a
        figure nothing like production — so an operator setting a customer price against them has to
        know the figures are not today's. Saying nothing is how a sandbox number becomes a live price.
      */}
      {providerEnvironment === "sandbox" && (
        <p className="mb-3 rounded-lg border border-warning/40 bg-warning/5 p-2 text-xs text-admin-content-foreground">
          <strong>These are SANDBOX prices.</strong> Each provider's price below is read from their
          test system right now, and test prices are often out of date. Treat them as a shape to
          check, not as what the package really costs today.
        </p>
      )}

      {!providerAvailable && (
        <p className="mb-3 rounded-lg border border-warning/40 bg-warning/5 p-2 text-xs text-admin-content-foreground">
          The provider catalogue could not be read, so prices and the adoptable list are unavailable
          right now. Your configuration is unaffected.
        </p>
      )}

      <EmailListState
        isLoading={query.isPending}
        error={query.error}
        isEmpty={false}
        noun="packages"
        onRetry={() => void query.refetch()}
      >
        <>
          <ul className="mb-5 space-y-2">
            {products.map((p, i) => {
              const active = p.mappings.filter((m) => m.isActive);
              return (
                <li key={p.id} className="rounded-xl border border-border/60 p-3" data-testid={`bill-catalogue-product-${p.publicId}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-admin-content-foreground">
                        {p.isFeatured && <Star className="mr-1 inline h-3 w-3 text-warning" aria-hidden />}
                        {p.displayName}
                      </p>
                      <p className="text-caption text-admin-muted-foreground">
                        <span className="font-mono">{p.publicId}</span>
                        {p.withdrawn && <span className="ml-1 text-destructive">· withdrawn by the provider</span>}
                      </p>
                      {/*
                        ── ONE PRICE BLOCK, IN PLAIN WORDS ────────────────────
                        This was three competing vocabularies — "retail", "cost", "margin" — plus a
                        separate provider-identity panel underneath, and it read as jargon. Reported
                        as "it really looks confusing".
                        Now: what the CUSTOMER pays, then one line per provider saying what THEY
                        charge us and what is left over. Same facts, named the way somebody pricing a
                        product would say them out loud.
                      */}
                      <div className="mt-2 space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-caption text-admin-muted-foreground">Customer pays</span>
                          <span className={retailOf(p) === null ? "text-sm font-semibold text-destructive" : "text-sm font-semibold text-admin-content-foreground"}>
                            {retailOf(p) === null ? "no price yet" : naira(retailOf(p))}
                          </span>
                          <RetailPriceEditor
                            productId={p.id}
                            current={retailOf(p)}
                            publicId={p.publicId}
                            onSave={onPatch}
                          />
                        </div>

                        {!p.purchasable && (
                          <p className="text-caption font-medium text-destructive" data-testid={`product-unpriced-${p.publicId}`}>
                            Not on sale. Give it a price and customers can buy it.
                          </p>
                        )}

                        {/*
                          Every mapped provider, with ITS price. The question "how do I see 9PSB's
                          price and VTpass's price" had no answer before: the row showed only the
                          primary's figure, and the other lived in a separate panel below.
                        */}
                        {p.providerIdentities.length > 0 ? (
                          <ul className="space-y-0.5" data-testid={`provider-prices-${p.publicId}`}>
                            {p.providerIdentities.map((id) => {
                              const keep = retailOf(p) !== null && id.providerCost !== null
                                ? retailOf(p)! - id.providerCost
                                : null;
                              return (
                                <li key={`${id.provider}-${id.providerProductCode}`} className="text-caption">
                                  <span className="font-semibold uppercase text-admin-content-foreground">
                                    {PROVIDER_NAMES[id.provider] ?? id.provider}
                                  </span>
                                  {!id.found ? (
                                    <span className="ml-1 font-medium text-destructive">
                                      does not sell this code — it cannot vend or be priced
                                    </span>
                                  ) : (
                                    <>
                                      <span className="text-admin-muted-foreground"> charges us </span>
                                      <span className="text-admin-content-foreground">{naira(id.providerCost)}</span>
                                      {keep !== null && (
                                        <span className={keep < 0 ? "font-medium text-destructive" : "text-success"}>
                                          {keep < 0
                                            ? `  ·  ₦${Math.abs(keep).toLocaleString("en-NG", { minimumFractionDigits: 2 })} LOSS — it will refuse to sell`
                                            : `  ·  you keep ${naira(keep)}`}
                                        </span>
                                      )}
                                      <span className="ml-1 font-mono text-admin-muted-foreground">{id.providerProductCode}</span>
                                      {id.providerName && (
                                        <span className="text-admin-muted-foreground"> · “{id.providerName}”</span>
                                      )}
                                    </>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <p className="text-caption font-medium text-warning">
                            No provider linked yet — nobody can fulfil this. Link it below.
                          </p>
                        )}

                        {/* Both providers are needed: one to sell it, one to cover the first. */}
                        {p.providerIdentities.length > 0 && !p.mappedProviders.includes("flutterwave") && (
                          <p className="text-caption text-warning">
                            No Flutterwave backup — if 9PSB cannot sell it, the purchase fails.
                          </p>
                        )}
                        {p.providerIdentities.length > 0 && !p.mappedProviders.includes("psb") && (
                          <p className="text-caption text-warning">
                            No 9PSB link — your main provider cannot sell this.
                          </p>
                        )}
                      </div>

                      {/*
                        The separate "verify each provider" panel that used to sit here is gone: its
                        contents — each provider's own name, code and price — are now part of the one
                        price block above, where an operator is already looking. Two panels saying
                        overlapping things about the same product is what made this screen confusing.
                      */}
                      {active.length === 0 ? (
                        <p className="mt-1 text-caption text-warning">No provider mapping</p>
                      ) : (
                        <p className="mt-1 text-caption text-admin-muted-foreground">
                          {active.map((m) => `${m.provider}:${m.providerProductCode ?? "—"}`).join(", ")}{" "}
                          <button className="text-destructive" onClick={() => onUnmap(active[0]!.id)}>
                            remove
                          </button>
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button aria-label="Move up" onClick={() => onMove(i, -1)} disabled={i === 0}>
                        <ArrowUp className="h-3.5 w-3.5 text-admin-muted-foreground" aria-hidden />
                      </button>
                      <button aria-label="Move down" onClick={() => onMove(i, 1)} disabled={i === products.length - 1}>
                        <ArrowDown className="h-3.5 w-3.5 text-admin-muted-foreground" aria-hidden />
                      </button>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-1.5 text-caption text-admin-muted-foreground">
                      <Switch
                        checked={p.isActive}
                        onCheckedChange={(v) =>
                          onPatch(p.id, { isActive: v }, `${p.displayName} ${v ? "shown" : "hidden"}.`)
                        }
                        data-testid={`bill-catalogue-product-active-${p.publicId}`}
                      />
                      Active
                    </label>
                    <label className="flex items-center gap-1.5 text-caption text-admin-muted-foreground">
                      <Switch
                        checked={p.isFeatured}
                        onCheckedChange={(v) =>
                          onPatch(p.id, { isFeatured: v }, `${p.displayName} ${v ? "featured" : "unfeatured"}.`)
                        }
                      />
                      Featured
                    </label>
                    <button className="text-caption text-admin-content-foreground underline" onClick={() => setMapFor(mapFor === p.id ? null : p.id)}>
                      Map to provider
                    </button>
                    <button className="text-caption text-destructive" onClick={() => onArchive(p.id, p.displayName)}>
                      Archive
                    </button>
                  </div>

                  {mapFor === p.id && (
                    <div className="mt-3 flex flex-wrap items-end gap-2 rounded-lg bg-admin-muted/40 p-2">
                      <select
                        value={provider}
                        onChange={(e) => setProvider(e.target.value)}
                        className="rounded-md border border-border bg-background px-2 py-1 text-xs text-admin-content-foreground"
                      >
                        {/* 9PSB + Flutterwave: the live chain. VTpass was decommissioned. */}
                        <option value="psb">psb</option>
                        <option value="flutterwave">flutterwave</option>
                      </select>
                      <Input
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        placeholder="Provider vend code"
                        className="max-w-[220px]"
                      />
                      <Button
                        size="sm"
                        disabled={mapping || !code.trim()}
                        onClick={() => {
                          onMap(
                            { provider, productId: p.id, providerProductCode: code.trim() },
                            `${p.displayName} mapped to ${provider}.`,
                          );
                          setCode("");
                          setMapFor(null);
                        }}
                      >
                        {mapping ? <InlineSpinner label="Saving…" /> : "Save"}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/*
            The biller-level mapping. Set once, inherited by every package, so an operator does not
            repeat the provider's biller id on forty bouquets.
          */}
          <div className="mb-5 rounded-xl border border-border/60 p-3">
            <p className="text-xs font-medium text-admin-content-foreground">Provider biller id</p>
            <p className="mb-2 text-caption text-admin-muted-foreground">
              Set once for this biller. Every package inherits it.
            </p>
            <BillerIdRow biller={biller} mappings={billerMappings} onSave={onMap} onRemove={onUnmap} pending={mapping} />
          </div>

          <h4 className="mb-2 text-xs font-semibold text-admin-content-foreground">
            What the provider is publishing
          </h4>
          {providerPackages.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border/60 p-3 text-xs text-admin-muted-foreground">
              {providerAvailable
                ? "The provider publishes no packages for this biller."
                : "Unavailable while the provider catalogue cannot be read."}
            </p>
          ) : (
            <ul className="space-y-1">
              {providerPackages.map((pkg) => (
                <li
                  key={pkg.publicId}
                  className="flex items-center justify-between gap-2 rounded-lg bg-admin-muted/40 px-3 py-2 text-xs"
                >
                  <span className="min-w-0 truncate text-admin-content-foreground">
                    {pkg.displayName || pkg.label}{" "}
                    <span className="font-mono text-admin-muted-foreground">{pkg.publicId}</span>
                  </span>
                  <span className="shrink-0 text-admin-muted-foreground">{naira(pkg.amount)}</span>
                  {pkg.configured ? (
                    <span className="shrink-0 text-success">
                      <Check className="inline h-3 w-3" aria-hidden /> offered
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      disabled={creating}
                      onClick={() => onCreate(pkg.publicId, pkg.displayName || pkg.label)}
                      data-testid={`bill-catalogue-adopt-${pkg.publicId}`}
                    >
                      <Plus className="mr-1 h-3 w-3" aria-hidden />
                      Offer
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      </EmailListState>
    </div>
  );
}

function BillerIdRow({
  biller,
  mappings,
  onSave,
  onRemove,
  pending,
}: {
  biller: BillerRow;
  mappings: MappingRow[];
  onSave: (body: Record<string, unknown>, label: string) => void;
  onRemove: (id: number) => void;
  pending: boolean;
}) {
  const [provider, setProvider] = useState("psb");
  const [value, setValue] = useState("");
  const active = mappings.filter((m) => m.isActive);

  return (
    <div>
      {active.length > 0 && (
        <ul className="mb-2 space-y-1">
          {active.map((m) => (
            <li key={m.id} className="flex items-center justify-between text-caption">
              <span className="text-admin-content-foreground">
                {m.provider} → <span className="font-mono">{m.providerBillerId ?? "—"}</span>
              </span>
              <button className="text-destructive" onClick={() => onRemove(m.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <select
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          className="rounded-md border border-border bg-background px-2 py-1 text-xs text-admin-content-foreground"
        >
          {/* 9PSB + Flutterwave: the live chain. VTpass was decommissioned. */}
          <option value="psb">psb</option>
          <option value="flutterwave">flutterwave</option>
        </select>
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="e.g. CW-DSTV"
          className="max-w-[220px]"
        />
        <Button
          size="sm"
          disabled={pending || !value.trim()}
          onClick={() => {
            onSave(
              { provider, billerId: biller.id, providerBillerId: value.trim() },
              `${biller.displayName} biller id saved for ${provider}.`,
            );
            setValue("");
          }}
        >
          Save
        </Button>
      </div>
    </div>
  );
}
