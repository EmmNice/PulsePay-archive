import { useEffect, useCallback, useRef } from "react";
import { apiRequest } from "@/lib/queryClient";

const LOGOUT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const ACTIVITY_EVENTS = ["mousemove", "keydown", "click", "scroll"] as const;

/**
 * Auto-logs the admin out after 10 minutes of inactivity.
 * No lock screen — the session is fully destroyed and the admin is
 * redirected to /admin-login. Tracks the four standard activity events
 * and resets the timer on every interaction.
 */
export function useAdminInactivityLogout() {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const forceLogout = useCallback(async () => {
    try { await apiRequest("POST", "/api/auth/logout"); } catch (_) {}
    try { localStorage.clear(); } catch (_) {}
    try { sessionStorage.clear(); } catch (_) {}
    window.location.replace("/admin-login");
  }, []);

  useEffect(() => {
    const reset = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(forceLogout, LOGOUT_TIMEOUT_MS);
    };

    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, reset, { passive: true }));
    reset(); // arm timer immediately on mount

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, reset));
    };
  }, [forceLogout]);
}
