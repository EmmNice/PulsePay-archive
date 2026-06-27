import { useState, useEffect, useCallback, useRef } from "react";
import { apiRequest } from "@/lib/queryClient";

const LOCK_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const LOCK_FLAG_KEY = "adminSessionLocked";
const ACTIVITY_EVENTS = ["mousemove", "keydown", "click", "scroll"] as const;

export function useAdminLock() {
  const [isLocked, setIsLocked] = useState(false);
  const [lockError, setLockError] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // On mount: if the page was refreshed while locked, force a full logout
  useEffect(() => {
    if (sessionStorage.getItem(LOCK_FLAG_KEY) === "true") {
      try { localStorage.clear(); } catch (_) {}
      try { sessionStorage.clear(); } catch (_) {}
      window.location.replace("/admin-login");
    }
  }, []);

  const lock = useCallback(() => {
    sessionStorage.setItem(LOCK_FLAG_KEY, "true");
    setIsLocked(true);
    setLockError("");
  }, []);

  const unlock = useCallback(() => {
    sessionStorage.removeItem(LOCK_FLAG_KEY);
    setIsLocked(false);
    setLockError("");
  }, []);

  const verifyPassword = useCallback(async (password: string) => {
    if (!password.trim()) { setLockError("Password is required."); return; }
    setIsVerifying(true);
    setLockError("");
    try {
      const res = await apiRequest("POST", "/api/admin/verify-lock", { password });
      if (res.ok) {
        unlock();
      } else {
        const data = await res.json().catch(() => ({}));
        setLockError(data.message || "Incorrect password. Please try again.");
      }
    } catch {
      setLockError("Network error. Please check your connection.");
    } finally {
      setIsVerifying(false);
    }
  }, [unlock]);

  // Inactivity timer — resets on any activity, triggers lock after 10 min idle
  useEffect(() => {
    if (isLocked) return; // No tracking while locked

    const reset = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(lock, LOCK_TIMEOUT_MS);
    };

    ACTIVITY_EVENTS.forEach(e => window.addEventListener(e, reset, { passive: true }));
    reset(); // arm the timer immediately

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      ACTIVITY_EVENTS.forEach(e => window.removeEventListener(e, reset));
    };
  }, [isLocked, lock]);

  return { isLocked, verifyPassword, lockError, isVerifying, lock };
}
