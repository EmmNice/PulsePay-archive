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
    /*
     * 30 s, up from 8 s.
     *
     * The balance is not a live feed. Every inbound credit already arrives through a
     * webhook and every outbound movement is initiated by the customer, so the only thing
     * an 8-second poll bought was noticing someone else's transfer up to 22 seconds
     * sooner — at the cost of 7-8 requests per minute per open tab, each costing three
     * database round trips because of the duplicated user lookups in the middleware chain.
     *
     * Anything the customer does themselves invalidates this key and refetches
     * immediately, so their OWN actions are still reflected at once. This interval only
     * governs how quickly a change made elsewhere appears.
     */
    refetchInterval: 30000,
    /*
     * With no `staleTime` this query was stale the instant it resolved, so the global
     * `refetchOnWindowFocus` fired a fresh request on every tab focus IN ADDITION to the
     * interval. On a phone, switching apps and back was enough to trigger it repeatedly.
     */
    staleTime: 15000,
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
    /*
     * 60 s, up from 8 s — and this one mattered far more than the balance poll.
     *
     * `GET /api/transactions` returns the customer's ENTIRE lifetime ledger: no LIMIT, no
     * pagination, every column. Polling that every 8 seconds meant re-fetching and
     * re-serialising the whole history seven times a minute, over an uncompressed
     * connection, against a table that had no index to serve it. On a mid-range Android on
     * 3G the response frequently had not arrived before the next interval fired, so the
     * requests queued and the phone spent its bandwidth re-downloading data it already had.
     *
     * A ledger only changes when a transaction happens, and every path that creates one
     * invalidates this key — so the customer's own activity still appears instantly. The
     * interval is purely a safety net for credits that arrive while the app is open.
     *
     * The mobile app already does it this way (`staleTime`, no interval), which is why it
     * feels quicker than the web app on the same connection.
     */
    refetchInterval: 60000,
    staleTime: 30000,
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
