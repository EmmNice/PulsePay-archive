import { useEffect } from 'react';
import { router, useSegments } from 'expo-router';
import { useAuth } from '@/context/AuthContext';
import {
  mustLeaveForRegistration,
  registrationHref,
  registrationStop,
} from '@/lib/registrationGate';

/**
 * Keep a customer who has not finished registering on the registration screens.
 *
 * Mounted once, at the root, so it covers every way into the app — a cold start, a sign-in,
 * a notification tap, a deep link to a payment screen — not only the tabs. See
 * lib/registrationGate.ts for what counts as finished and why.
 */
export function useRegistrationGate(): void {
  const { user, isLoading } = useAuth();
  const segments = useSegments();
  const first = segments[0] as string | undefined;
  const stop = registrationStop(user);

  useEffect(() => {
    if (isLoading || !user || !stop) return;
    // The launch route decides for itself (app/index.tsx) — redirecting from here too would race it.
    if (first === undefined || first === 'index') return;
    if (!mustLeaveForRegistration(stop, first)) return;
    router.replace(registrationHref(stop, user.email));
  }, [isLoading, user, stop, first]);
}
