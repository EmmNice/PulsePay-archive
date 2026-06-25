import { useEffect, useRef, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";

const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const WARNING_BEFORE_MS = 60 * 1000;    // warn 1 minute before logout
const ACTIVITY_EVENTS = ["mousemove", "mousedown", "keydown", "touchstart", "scroll", "click"];

interface Options {
  onWarning?: () => void;
  onLogout?: () => void;
  disabled?: boolean;
}

export function useInactivityLogout({ onWarning, onLogout, disabled = false }: Options = {}) {
  const queryClient = useQueryClient();
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warnTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetTimers = useCallback(() => {
    if (disabled) return;

    if (idleTimer.current) clearTimeout(idleTimer.current);
    if (warnTimer.current) clearTimeout(warnTimer.current);

    warnTimer.current = setTimeout(() => {
      onWarning?.();
    }, IDLE_TIMEOUT_MS - WARNING_BEFORE_MS);

    idleTimer.current = setTimeout(async () => {
      try {
        await apiRequest("POST", "/api/auth/logout");
      } catch (_) {}
      queryClient.clear();
      onLogout?.();
      window.location.href = "/login?reason=idle";
    }, IDLE_TIMEOUT_MS);
  }, [disabled, onWarning, onLogout, queryClient]);

  useEffect(() => {
    if (disabled) return;

    resetTimers();

    ACTIVITY_EVENTS.forEach(event => {
      window.addEventListener(event, resetTimers, { passive: true });
    });

    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
      if (warnTimer.current) clearTimeout(warnTimer.current);
      ACTIVITY_EVENTS.forEach(event => {
        window.removeEventListener(event, resetTimers);
      });
    };
  }, [resetTimers, disabled]);
}
