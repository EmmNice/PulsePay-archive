import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import type { User } from "@shared/models/auth";

async function fetchUser(): Promise<User | null> {
  const response = await apiRequest("GET", "/api/auth/user").catch(() => null);
  if (!response) return null;

  // Treat both 401 and 403 as unauthenticated (suspension or session invalid)
  if (response.status === 401 || response.status === 403) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`${response.status}: ${response.statusText}`);
  }

  return response.json();
}

async function localLogout(): Promise<void> {
  await apiRequest("POST", "/api/auth/logout");
}

export function useAuth() {
  const queryClient = useQueryClient();
  const { data: user, isLoading, error } = useQuery<User | null>({
    queryKey: ["/api/auth/user"],
    queryFn: fetchUser,
    retry: false,
    staleTime: 1000 * 60 * 5,
  });

  if (error) {
    console.error("Auth fetch error:", error);
  }

  const logoutMutation = useMutation({
    mutationFn: localLogout,
    onSuccess: () => {
      queryClient.setQueryData(["/api/auth/user"], null);
      queryClient.clear();
      window.location.href = "/login";
    },
    onError: () => {
      // Fallback: Replit OIDC logout
      window.location.href = "/api/logout";
    }
  });

  return {
    user,
    isLoading,
    isAuthenticated: !!user,
    logout: logoutMutation.mutate,
    isLoggingOut: logoutMutation.isPending,
  };
}
