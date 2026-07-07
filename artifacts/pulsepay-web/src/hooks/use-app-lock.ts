import { useEffect, useRef, useCallback, useState } from "react";

const LOCK_AFTER_MS = 5 * 60 * 1000; // lock after 5 min in background

export type LockReason = "background" | "manual";

export function useAppLock() {
  const [isLocked, setIsLocked] = useState(false);
  const [lockReason, setLockReason] = useState<LockReason>("background");
  const bgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hiddenAt = useRef<number | null>(null);

  const lock = useCallback((reason: LockReason = "background") => {
    setLockReason(reason);
    setIsLocked(true);
  }, []);

  const unlock = useCallback(() => {
    setIsLocked(false);
    hiddenAt.current = null;
  }, []);

  useEffect(() => {
    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        hiddenAt.current = Date.now();
        bgTimer.current = setTimeout(() => {
          lock("background");
        }, LOCK_AFTER_MS);
      } else {
        // App came back to foreground
        if (bgTimer.current) clearTimeout(bgTimer.current);
        // If user was gone more than LOCK_AFTER_MS, lock immediately
        if (hiddenAt.current && Date.now() - hiddenAt.current >= LOCK_AFTER_MS) {
          lock("background");
        }
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (bgTimer.current) clearTimeout(bgTimer.current);
    };
  }, [lock]);

  return { isLocked, lockReason, lock, unlock };
}
