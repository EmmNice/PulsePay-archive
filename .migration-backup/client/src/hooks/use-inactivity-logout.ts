import { useEffect, useRef, useCallback } from "react";

// Keep session alive — app-lock (useAppLock) handles security after background.
// This hook now only clears the session if user is actively idle for a very long time (24h).
const IDLE_HARD_LOGOUT_MS = 24 * 60 * 60 * 1000; // 24 hours — full logout
const WARNING_BEFORE_MS = 60 * 1000;

interface Options {
  onWarning?: () => void;
  onLogout?: () => void;
  disabled?: boolean;
}

export function useInactivityLogout({ onWarning, onLogout, disabled = false }: Options = {}) {
  // No-op — app-lock hook handles the lock screen after background.
  // Hard logout after 24h of zero activity is handled server-side.
}
