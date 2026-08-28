import { useEffect, useCallback, useRef } from "react";
import { apiRequest } from "@/lib/queryClient";
import { PERSISTENT_STORAGE_KEYS } from "@/lib/storageKeys";

const LOGOUT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const LAST_ACTIVITY_KEY = "admin_last_activity";
const ACTIVITY_EVENTS = ["mousemove", "keydown", "click", "scroll"] as const;

/**
 * Auto-logs the admin out after 10 minutes of inactivity.
 *
 * Two complementary mechanisms work in tandem:
 *  1. setTimeout — fires precisely when the tab is in the foreground.
 *  2. visibilitychange — when the tab returns from background (where browsers
 *     throttle/freeze setTimeout), we compare the current time against the
 *     persisted last-activity timestamp written to sessionStorage.  If more
 *     than 10 minutes have elapsed we destroy the session immediately; if not,
 *     we re-arm the timer for the remaining window.
 *
 * This prevents the "returning from background shows wiped/zero dashboard"
 * bug caused by React Query firing a refetch against an already-expired session.
 */
export function useAdminInactivityLogout() {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const forceLogout = useCallback(async () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    try { await apiRequest("POST", "/api/auth/logout"); } catch (_) {}
    try {
      const keep = PERSISTENT_STORAGE_KEYS;
      Object.keys(localStorage).filter(k => !keep.includes(k)).forEach(k => localStorage.removeItem(k));
    } catch (_) {}
    try { sessionStorage.clear(); } catch (_) {}
    window.location.replace("/admin-login");
  }, []);

  const stampNow = useCallback(() => {
    try { sessionStorage.setItem(LAST_ACTIVITY_KEY, String(Date.now())); } catch (_) {}
  }, []);

  const armTimer = useCallback((remainingMs: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(forceLogout, remainingMs);
  }, [forceLogout]);

  const reset = useCallback(() => {
    stampNow();
    armTimer(LOGOUT_TIMEOUT_MS);
  }, [stampNow, armTimer]);

  useEffect(() => {
    // ── Activity events reset the timer ───────────────────────────────────
    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, reset, { passive: true }));

    // ── visibilitychange: handle returning from background tabs ───────────
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;

      // Check how long the tab has been away
      let lastActivity = LOGOUT_TIMEOUT_MS; // default: assume expired
      try {
        const stored = sessionStorage.getItem(LAST_ACTIVITY_KEY);
        if (stored) lastActivity = Date.now() - parseInt(stored, 10);
      } catch (_) {}

      if (lastActivity >= LOGOUT_TIMEOUT_MS) {
        // Time is up — destroy session immediately
        forceLogout();
      } else {
        // Still within the window — re-arm timer for the remaining duration
        armTimer(LOGOUT_TIMEOUT_MS - lastActivity);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    // Arm immediately on mount
    reset();

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, reset));
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [reset, forceLogout, armTimer]);
}
