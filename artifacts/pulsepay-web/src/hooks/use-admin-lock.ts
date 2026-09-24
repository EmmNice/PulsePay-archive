import { useEffect, useCallback, useRef } from "react";
import { apiRequest } from "@/lib/queryClient";
import { PERSISTENT_STORAGE_KEYS } from "@/lib/storageKeys";

const LOGOUT_TIMEOUT_MS = 10 * 60 * 1000;
const LAST_ACTIVITY_KEY = "admin_last_activity";
const ACTIVITY_EVENTS = ["mousemove", "keydown", "click", "scroll"] as const;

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
    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, reset, { passive: true }));

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;

      let lastActivity = LOGOUT_TIMEOUT_MS;
      try {
        const stored = sessionStorage.getItem(LAST_ACTIVITY_KEY);
        if (stored) lastActivity = Date.now() - parseInt(stored, 10);
      } catch (_) {}

      if (lastActivity >= LOGOUT_TIMEOUT_MS) {
        forceLogout();
      } else {
        armTimer(LOGOUT_TIMEOUT_MS - lastActivity);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    reset();

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, reset));
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [reset, forceLogout, armTimer]);
}
