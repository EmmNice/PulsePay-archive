/**
 * The persisted eye-toggle state.
 *
 * Storage only — every rule lives in lib/balanceVisibility.ts, which is pure and tested.
 * This is the AsyncStorage door and the in-memory cache in front of it.
 *
 * ## No network, ever
 *
 * This is a local display preference. It does not belong on the server: it is per-device
 * by nature (a customer hiding their balance on a shared phone has said nothing about
 * their tablet), and routing it through an API would make a toggle that must feel
 * instantaneous depend on a round trip. The toggle updates state synchronously and writes
 * in the background.
 */
import { useCallback, useEffect, useState } from 'react';

import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
import {
  type HideBalancePreference,
  parseHideBalance,
  serialiseHideBalance,
  shouldMask,
} from '@/lib/balanceVisibility';

/**
 * Module-level cache of the resolved preference.
 *
 * The balance card mounts on the dashboard, and on every remount an unresolved preference
 * would mask the balance again for a frame — so a customer navigating home would watch
 * their balance blink. Read once per app run; `setHidden` keeps it authoritative.
 */
let cached: HideBalancePreference = null;

export interface BalanceVisibility {
  /** True when the amount must be masked — including before the preference is known. */
  masked: boolean;
  /** The raw preference. `null` until read. Exposed for the accessibility label. */
  preference: HideBalancePreference;
  /** Flip it. Updates the UI immediately and persists in the background. */
  toggle: () => void;
}

export function useBalanceVisibility(): BalanceVisibility {
  const [preference, setPreference] = useState<HideBalancePreference>(cached);

  useEffect(() => {
    // Already known for this app run — no read, no flicker.
    if (cached !== null) return;
    let alive = true;
    void (async () => {
      try {
        const raw = await preferenceStore.get(PREFERENCE_KEYS.hideBalance);
        const value = parseHideBalance(raw);
        cached = value;
        if (alive) setPreference(value);
      } catch {
        /*
         * Storage failed. Fall back to VISIBLE rather than leaving it masked forever —
         * a customer who never hid their balance and cannot see it would reasonably
         * conclude the app is broken, and the read failing says nothing about their
         * preference. The write path below will repair the stored value on the next tap.
         */
        cached = false;
        if (alive) setPreference(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const toggle = useCallback(() => {
    /*
     * Derived from `masked`, not from `preference`.
     *
     * While the preference is unknown the balance is masked, so the button says "Show
     * balance" — and it must therefore SHOW. Toggling the raw `null` preference would
     * flip to `true`, i.e. hide, and the customer would tap "Show balance" and watch
     * nothing change.
     */
    const next = !shouldMask(preference);
    cached = next;
    setPreference(next);
    // Fire and forget: the UI has already moved, and a failed write must not undo it.
    void preferenceStore.set(PREFERENCE_KEYS.hideBalance, serialiseHideBalance(next)).catch(() => {});
  }, [preference]);

  return { masked: shouldMask(preference), preference, toggle };
}
