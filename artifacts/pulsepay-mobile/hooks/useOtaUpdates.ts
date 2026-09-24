import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as Updates from 'expo-updates';

import { isUpdateReady, notifyUpdateReady } from '@/lib/updateReady';
import { readLockMode } from '@/lib/appLock';
import { shouldLockAfterBackground } from '@/lib/lockPolicy';

const FOREGROUND_CHECK_COOLDOWN_MS = 60_000;

const LONG_ABSENCE_MS = 15 * 60_000;

export interface OtaUpdateState {
  updateReady: boolean;
  applyUpdate: () => Promise<void>;
}

export function useOtaUpdates({ enabled = true }: { enabled?: boolean } = {}): OtaUpdateState {
  const checking = useRef(false);
  const lastCheck = useRef(0);
  const leftAt = useRef<number | null>(null);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    if (!Updates.isEnabled) return;

    const run = async () => {
      if (checking.current) return;
      const now = Date.now();
      if (now - lastCheck.current < FOREGROUND_CHECK_COOLDOWN_MS) return;
      checking.current = true;
      lastCheck.current = now;
      try {
        const result = await Updates.checkForUpdateAsync();
        if (result.isAvailable) {
          const fetched = await Updates.fetchUpdateAsync();
          if (fetched.isNew) {
            setUpdateReady(true);
            notifyUpdateReady();
          }
        }
      } catch {
      } finally {
        checking.current = false;
      }
    };

    const onForeground = async () => {
      const away = leftAt.current;
      leftAt.current = null;

      void run();

      if (away === null) return;
      if (!isUpdateReady()) return;

      try {
        const mode = await readLockMode();
        const lockIsDue = shouldLockAfterBackground({ mode, backgroundedAt: away, now: Date.now() });
        const lockIsOff = mode === 'never';
        if (!lockIsDue && !(lockIsOff && Date.now() - away >= LONG_ABSENCE_MS)) return;
        await applyPendingUpdate();
      } catch {
      }
    };

    void run();

    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state !== 'active') {
        leftAt.current = Date.now();
        return;
      }
      void onForeground();
    });
    return () => sub.remove();
  }, [enabled]);

  return { updateReady, applyUpdate: applyPendingUpdate };
}

export async function applyPendingUpdate(): Promise<void> {
  try {
    await Updates.reloadAsync();
  } catch {
  }
}
