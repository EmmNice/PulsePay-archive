import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as Updates from 'expo-updates';

import { isUpdateReady, notifyUpdateReady } from '@/lib/updateReady';

const FOREGROUND_CHECK_COOLDOWN_MS = 60_000;

/** When this copy of the app started. */
const LAUNCHED_AT = Date.now();
/** An update downloaded this soon after opening is applied straight away. */
const APPLY_AT_LAUNCH_WINDOW_MS = 15_000;

const AWAY_BEFORE_APPLY_MS = 30_000;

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
            // Found while the app is still opening: apply it now, before the customer starts
            // anything, so nobody has to restart the app by hand.
            if (Date.now() - LAUNCHED_AT < APPLY_AT_LAUNCH_WINDOW_MS) {
              await applyPendingUpdate();
            }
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
        // Applied whenever the customer comes back to the app after more than a glance away,
        // so there is never a "restart to update" step.
        if (Date.now() - away < AWAY_BEFORE_APPLY_MS) return;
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
