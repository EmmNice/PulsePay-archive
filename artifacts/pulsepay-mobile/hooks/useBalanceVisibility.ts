import { useCallback, useEffect, useState } from 'react';

import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
import {
  type HideBalancePreference,
  parseHideBalance,
  serialiseHideBalance,
  shouldMask,
} from '@/lib/balanceVisibility';

let cached: HideBalancePreference = null;

export interface BalanceVisibility {
  masked: boolean;
  preference: HideBalancePreference;
  toggle: () => void;
}

export function useBalanceVisibility(): BalanceVisibility {
  const [preference, setPreference] = useState<HideBalancePreference>(cached);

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
    setPreference(next);
    void preferenceStore.set(PREFERENCE_KEYS.hideBalance, serialiseHideBalance(next)).catch(() => {});
  }, [preference]);

  return { masked: shouldMask(preference), preference, toggle };
}
