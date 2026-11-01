import { useCallback, useEffect, useState } from 'react';

import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
import {
  type HideBalancePreference,
  parseHideBalance,
  serialiseHideBalance,
  shouldMask,
} from '@/lib/balanceVisibility';

let cached: HideBalancePreference = null;
/** Every mounted screen hears a change, so Private Mode set in Security hides Home's balance at once. */
const listeners = new Set<(value: HideBalancePreference) => void>();

export interface BalanceVisibility {
  masked: boolean;
  preference: HideBalancePreference;
  toggle: () => void;
}

export function useBalanceVisibility(): BalanceVisibility {
  const [preference, setPreference] = useState<HideBalancePreference>(cached);

  useEffect(() => {
    listeners.add(setPreference);
    return () => {
      listeners.delete(setPreference);
    };
  }, []);

  useEffect(() => {
    if (cached !== null) return;
    let alive = true;
    void (async () => {
      try {
        const raw = await preferenceStore.get(PREFERENCE_KEYS.hideBalance);
        const value = parseHideBalance(raw);
        cached = value;
        if (alive) setPreference(value);
      } catch {
        cached = false;
        if (alive) setPreference(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const toggle = useCallback(() => {
    const next = !shouldMask(preference);
    cached = next;
    for (const listen of listeners) listen(next);
    void preferenceStore.set(PREFERENCE_KEYS.hideBalance, serialiseHideBalance(next)).catch(() => {});
  }, [preference]);

  return { masked: shouldMask(preference), preference, toggle };
}
