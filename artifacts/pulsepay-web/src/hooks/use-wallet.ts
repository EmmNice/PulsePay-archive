import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, buildUrl } from "@/lib/api-routes";
import { z } from "zod";
import { API_BASE } from "@/lib/queryClient";

// ============================================
// Wallet & User Hooks
// ============================================

export function useWallet() {
  return useQuery({
    queryKey: [api.wallet.get.path],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}${api.wallet.get.path}`, { credentials: "include" });
      if (!res.ok) {
        if (res.status === 404) return null;
        throw new Error("Failed to fetch wallet");
      }
      return api.wallet.get.responses[200].parse(await res.json());
    },
    refetchInterval: 8000,
  });
}

export function useSearchUsers(query: string) {
  return useQuery({
    queryKey: [api.wallet.searchUsers.path, query],
    queryFn: async () => {
      if (!query || query.length < 2) return [];
      const url = `${API_BASE}${api.wallet.searchUsers.path}?q=${encodeURIComponent(query)}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to search users");
      return api.wallet.searchUsers.responses[200].parse(await res.json());
    },
    enabled: query.length >= 2,
  });
}

// ============================================
// Transaction Hooks
// ============================================

export function useTransactions() {
  return useQuery({
    queryKey: [api.transactions.list.path],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}${api.transactions.list.path}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch transactions");
      return api.transactions.list.responses[200].parse(await res.json());
    },
    refetchInterval: 8000,
  });
}

type SendMoneyInput = z.infer<typeof api.transactions.send.input>;

export function useSendMoney() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: SendMoneyInput) => {
      const validated = api.transactions.send.input.parse(data);
      const res = await fetch(`${API_BASE}${api.transactions.send.path}`, {
        method: api.transactions.send.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validated),
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 400) {
          const error = api.transactions.send.responses[400].parse(await res.json());
          throw new Error(error.message);
        }
        throw new Error("Failed to send money");
      }
      return api.transactions.send.responses[201].parse(await res.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.wallet.get.path] });
      queryClient.invalidateQueries({ queryKey: [api.transactions.list.path] });
    },
  });
}

type RequestMoneyInput = z.infer<typeof api.transactions.request.input>;

export function useRequestMoney() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: RequestMoneyInput) => {
      const validated = api.transactions.request.input.parse(data);
      const res = await fetch(`${API_BASE}${api.transactions.request.path}`, {
        method: api.transactions.request.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validated),
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 400) {
          const error = api.transactions.request.responses[400].parse(await res.json());
          throw new Error(error.message);
        }
        throw new Error("Failed to request money");
      }
      return api.transactions.request.responses[201].parse(await res.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.transactions.list.path] });
    },
  });
}

// ============================================
// Subscription Hooks
// ============================================

export function useSubscriptions() {
  return useQuery({
    queryKey: [api.subscriptions.list.path],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}${api.subscriptions.list.path}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch subscriptions");
      return api.subscriptions.list.responses[200].parse(await res.json());
    },
  });
}

type CreateSubscriptionInput = z.infer<typeof api.subscriptions.create.input>;

export function useCreateSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: CreateSubscriptionInput) => {
      const validated = api.subscriptions.create.input.parse(data);
      const res = await fetch(`${API_BASE}${api.subscriptions.create.path}`, {
        method: api.subscriptions.create.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validated),
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 400) {
          const error = api.subscriptions.create.responses[400].parse(await res.json());
          throw new Error(error.message);
        }
        throw new Error("Failed to create subscription");
      }
      return api.subscriptions.create.responses[201].parse(await res.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.subscriptions.list.path] });
    },
  });
}

export function useCancelSubscription() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const url = buildUrl(api.subscriptions.cancel.path, { id });
      const res = await fetch(`${API_BASE}${url}`, {
        method: api.subscriptions.cancel.method,
        credentials: "include",
      });

      if (!res.ok) {
        if (res.status === 404) throw new Error("Subscription not found");
        throw new Error("Failed to cancel subscription");
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.subscriptions.list.path] });
    },
  });
}
