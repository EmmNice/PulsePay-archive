import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Award, ChevronRight, Search, ShoppingBag, X } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatNaira } from "@/lib/format";
import {
  PULSEGIFTS_NAME,
  filterVoucherProducts,
  voucherStatusLabel,
  type VoucherOrderSummary,
  type VoucherProduct,
} from "@/lib/giftCards";

export default function GiftCards() {
  const [query, setQuery] = useState("");

  const catalogueQ = useQuery<{ products: VoucherProduct[] }>({
    queryKey: ["/api/vouchers/catalogue"],
    staleTime: 10 * 60 * 1000,
    refetchInterval: false,
    retry: 1,
  });

  const mineQ = useQuery<{ vouchers: VoucherOrderSummary[] }>({
    queryKey: ["/api/vouchers"],
    retry: 1,
  });

  const products = useMemo(
    () => filterVoucherProducts(catalogueQ.data?.products ?? [], query),
    [catalogueQ.data, query],
  );

  const active = useMemo(
    () => (mineQ.data?.vouchers ?? []).filter((v) => v.status === "issued" || v.status === "pending"),
    [mineQ.data],
  );

  const catalogueUnavailable = catalogueQ.isError;

  return (
    <Layout title={PULSEGIFTS_NAME}>
      <div className="mx-auto w-full max-w-lg space-y-6">
        {active.length > 0 && (
          <section aria-labelledby="gift-cards-mine">
            <h2 id="gift-cards-mine" className="mb-2 px-1 text-overline text-muted-foreground">
              Your gift cards
            </h2>
            <Card className="overflow-hidden p-0">
              <div className="divide-y divide-border">
                {active.map((v) => (
                  <OwnedRow key={v.id} voucher={v} />
                ))}
              </div>
            </Card>
          </section>
        )}

        <section aria-labelledby={catalogueUnavailable ? undefined : "gift-cards-shop"}>
          {}
          {!catalogueUnavailable && (
            <h2 id="gift-cards-shop" className="mb-2 px-1 text-overline text-muted-foreground">
              {active.length > 0 ? "Buy another" : "Choose a gift card"}
            </h2>
          )}

          {!catalogueUnavailable && (catalogueQ.data?.products?.length ?? 0) > 8 && (
            <div className="relative mb-3">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search shops and categories"
                className="pl-9 pr-9"
                aria-label="Search gift cards"
                data-testid="input-gift-card-search"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}

          {catalogueQ.isLoading && (
            <Card className="space-y-3 p-card">
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-5 w-3/5" />
            </Card>
          )}

          {}
          {catalogueUnavailable && active.length === 0 && (
            <Card
              className="flex flex-col items-center gap-3 px-card py-12 text-center"
              data-testid="text-gift-cards-unavailable"
            >
              <span
                className="flex h-16 w-16 items-center justify-center rounded-full bg-muted text-muted-foreground"
                aria-hidden="true"
              >
                <Award className="h-7 w-7" />
              </span>
              <p className="text-heading text-foreground">Gift cards are unavailable right now</p>
              <p className="max-w-sm text-body text-muted-foreground">
                Nothing has been charged. {PULSEGIFTS_NAME} lets you buy a gift card straight from your
                PulsePay wallet and spend it in store or online. Please check back shortly.
              </p>
              <Button
                variant="outline"
                className="mt-2"
                disabled={catalogueQ.isFetching}
                onClick={() => void catalogueQ.refetch()}
                data-testid="button-retry-catalogue"
              >
                {catalogueQ.isFetching ? "Checking…" : "Try again"}
              </Button>
            </Card>
          )}

          {}
          {catalogueUnavailable && active.length > 0 && (
            <Card className="space-y-1 px-card py-4" data-testid="text-gift-cards-buying-unavailable">
              <p className="text-body-strong text-foreground">Buying is unavailable right now</p>
              <p className="text-label text-muted-foreground">
                Nothing has been charged. Your gift cards above are unaffected and their codes still work.
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                disabled={catalogueQ.isFetching}
                onClick={() => void catalogueQ.refetch()}
                data-testid="button-retry-catalogue"
              >
                {catalogueQ.isFetching ? "Checking…" : "Try again"}
              </Button>
            </Card>
          )}

          {!catalogueQ.isLoading && !catalogueUnavailable && products.length === 0 && (
            <Card className="p-card">
              <p className="text-label text-muted-foreground">
                {query ? `No gift cards match “${query}”.` : "No gift cards are available right now."}
              </p>
            </Card>
          )}

          {products.length > 0 && (
            <Card className="overflow-hidden p-0">
              <div className="divide-y divide-border">
                {products.map((p) => (
                  <ProductRow key={p.code} product={p} />
                ))}
              </div>
            </Card>
          )}
        </section>
      </div>
    </Layout>
  );
}

function OwnedRow({ voucher }: { voucher: VoucherOrderSummary }) {
  const state = voucherStatusLabel(voucher.status);
  const tone =
    state.tone === "positive"
      ? "text-foreground"
      : state.tone === "negative"
        ? "text-destructive"
        : "text-muted-foreground";

  return (
    <Link href={`/gift-cards/${voucher.id}`}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`link-voucher-${voucher.id}`}
      >
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
          aria-hidden="true"
        >
          <Award className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-strong text-foreground">
            {voucher.productName ?? "Gift card"}
          </span>
          <span className={`mt-0.5 block text-label ${tone}`}>{state.label}</span>
        </span>
        <span className="shrink-0 text-body-strong text-foreground">{formatNaira(voucher.faceValue)}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </Link>
  );
}

function ProductRow({ product }: { product: VoucherProduct }) {
  const subtitle = product.categories?.[0] ?? product.description ?? null;

  return (
    <Link href={`/gift-cards/buy/${encodeURIComponent(product.code)}`}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`link-buy-${product.code}`}
      >
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
          aria-hidden="true"
        >
          <ShoppingBag className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-strong text-foreground">{product.name}</span>
          {subtitle && <span className="mt-0.5 block truncate text-label text-muted-foreground">{subtitle}</span>}
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </Link>
  );
}
