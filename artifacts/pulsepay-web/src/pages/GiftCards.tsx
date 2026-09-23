/**
 * PulseGifts — the hub.
 * ─────────────────────────────────────────────────────────────────────────────
 * Services → PulseGifts → pick a card → choose an amount. Cards already bought sit at the top.
 *
 * ## Why owned cards come first
 *
 * The catalogue is why a customer opens this page the first time; the card they own is why every time
 * after. A gift card is also the only purchase in this product that is not finished when the payment
 * succeeds — the code still has to be fetched and used — so somebody returning to spend one must not
 * scroll past a shop to find it.
 *
 * ## The kill switch
 *
 * `vouchers_enabled` gates buying and browsing, so the catalogue can answer 503 while the owned list
 * keeps working. That asymmetry is deliberate on the server and this page has to respect it: a disabled
 * product must never look like a lost gift card.
 */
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

  /*
   * The catalogue is already cached server-side and carries `refreshedAt`, so the global 15-second poll
   * would be a provider round trip every quarter minute for a list of shop names that changes monthly.
   */
  const catalogueQ = useQuery<{ products: VoucherProduct[] }>({
    queryKey: ["/api/vouchers/catalogue"],
    staleTime: 10 * 60 * 1000,
    refetchInterval: false,
    retry: 1,
  });

  /*
   * The owned list keeps the default poll, and that is the point: a `pending` card becomes `issued` when
   * the sweep or the provider finishes, and the customer is sitting here waiting for exactly that.
   */
  const mineQ = useQuery<{ vouchers: VoucherOrderSummary[] }>({
    queryKey: ["/api/vouchers"],
    retry: 1,
  });

  const products = useMemo(
    () => filterVoucherProducts(catalogueQ.data?.products ?? [], query),
    [catalogueQ.data, query],
  );

  /** Only live cards. A refunded one belongs in Transactions, not in a wallet of gift cards. */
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
          {/*
            * The heading is suppressed when there is nothing to choose from. "Choose a gift card" directly
            * above "Gift cards are unavailable right now" promises an action and withdraws it in the next
            * line — a heading that contradicts the only thing under it is worse than no heading.
            */}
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

          {/*
            * ── UNAVAILABLE, AND THE CUSTOMER OWNS NOTHING ─────────────────────
            *
            * The full state, because in this one case the page genuinely IS empty. Two things the first
            * version got wrong, both obvious once it was on a real screen:
            *
            *   · It said "try again in a few minutes" and offered no way to try, so the instruction
            *     described work the customer had to do by hand — leave the page and come back.
            *   · It left the rest of the view blank, which reads as a broken app rather than a supplier
            *     being briefly unavailable. It now says what PulseGifts is, so the page keeps a purpose
            *     while it cannot sell anything.
            *
            * The copy names no supplier: the customer's relationship is with PulsePay, and naming a vendor
            * explains nothing they can act on.
            */}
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

          {/*
            * ── UNAVAILABLE, BUT THE CUSTOMER OWNS CARDS ───────────────────────
            *
            * A compact note rather than the block above. Their cards are why they opened the page and those
            * still work; a full-height "unavailable" panel would push somebody's own property down the view
            * to announce that BUYING is off, which is not what they came for.
            */}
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

/** A card the customer already owns. Shows state; never a code. */
function OwnedRow({ voucher }: { voucher: VoucherOrderSummary }) {
  const state = voucherStatusLabel(voucher.status);
  /*
   * `waiting` is muted rather than amber: waiting for a gift card is the normal course of events, and a
   * warning-coloured row teaches customers to worry. Nothing here is emerald either — green means money
   * arrived, and a gift card is money leaving.
   */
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

/** A catalogue entry. Goes to the amount picker, never straight to a charge. */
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
