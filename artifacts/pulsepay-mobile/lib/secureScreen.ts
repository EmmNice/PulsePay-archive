import { useCallback, useEffect, useId, useState } from 'react';
import { allowScreenCaptureAsync, preventScreenCaptureAsync } from 'expo-screen-capture';

import { PREFERENCE_KEYS, preferenceStore } from '@/lib/secureStorage';
import { parseBlockScreenshots } from '@/lib/secureScreenPreference';

/**
 * Block screenshots and screen recording while a sensitive view is on screen: PIN entry, full card
 * details, receipts. Android sets FLAG_SECURE (screenshots and recordings come out black, and the
 * app's preview in Recents is blank); iOS hides the content from screen recording and mirroring.
 *
 * On by default. The customer can turn it off (and on again) in Settings → Security → Block
 * screenshots; every mounted protected screen follows the switch at once.
 *
 * Each mounted view holds its own key, so closing one sheet does not unprotect a screen that is
 * still showing a PIN pad underneath. Sharing a receipt still works: it is rendered in the app
 * (react-native-view-shot), not captured from the screen.
 *
 * Needs expo-screen-capture in the native binary (build 25 onwards).
 */

let cached: boolean | null = null;
const listeners = new Set<(on: boolean) => void>();

async function loadPreference(): Promise<boolean> {
  if (cached !== null) return cached;
  try {
    cached = parseBlockScreenshots(await preferenceStore.get(PREFERENCE_KEYS.blockScreenshots));
  } catch {
    cached = true;
  }
  return cached;
}

/** The Security screen's switch. */
export function useScreenshotBlocking(): { enabled: boolean; toggle: () => void } {
  const [enabled, setEnabled] = useState<boolean>(cached ?? true);

  useEffect(() => {
    listeners.add(setEnabled);
    let alive = true;
    void loadPreference().then((on) => { if (alive) setEnabled(on); });
    return () => {
      alive = false;
      listeners.delete(setEnabled);
    };
  }, []);

  const toggle = useCallback(() => {
    const next = !(cached ?? true);
    cached = next;
    for (const listen of listeners) listen(next);
    void preferenceStore.set(PREFERENCE_KEYS.blockScreenshots, next ? '1' : '0').catch(() => {});
  }, []);

  return { enabled, toggle };
}

export function useSecureScreen(label: string): void {
  const id = useId();
  const { enabled } = useScreenshotBlocking();
  const key = `pulsepay:${label}:${id}`;

  useEffect(() => {
    if (!enabled) return;
    void preventScreenCaptureAsync(key).catch(() => {});
    return () => {
      void allowScreenCaptureAsync(key).catch(() => {});
    };
  }, [enabled, key]);
}
