import { useQuery } from "@tanstack/react-query";
import type { DiscountRules } from "@workspace/money-rules";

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
