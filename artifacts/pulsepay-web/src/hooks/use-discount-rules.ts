import { useQuery } from "@tanstack/react-query";
import type { DiscountRules } from "@/lib/discountLogic";

/**
 * The admin-managed instant-discount rules, for showing the checkout breakdown.
 *
 * Display only. The server quotes and applies the real discount inside each purchase
 * route from the same stored rules, so a failed fetch here degrades to "no discount
 * shown" rather than to a wrong price being charged.
 *
 * Cached for an hour and shared across the four bill pages under one key.
 */
export function useDiscountRules(): DiscountRules {
  const query = useQuery<{ rules: DiscountRules }>({
    queryKey: ["/api/billers/discounts"],
    queryFn: async () => {
      const res = await fetch("/api/billers/discounts", { credentials: "include" });
      if (!res.ok) throw new Error("Could not load discounts");
      return res.json();
    },
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
  return query.data?.rules ?? {};
}
