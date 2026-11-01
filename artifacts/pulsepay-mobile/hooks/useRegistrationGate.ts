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
 * Mounted once at the root so it covers every entry point (cold start, sign-in, notification
 * tap, deep link). See lib/registrationGate.ts for what counts as finished.
 */
export function useRegistrationGate(): void {
  const { user, isLoading } = useAuth();
  const segments = useSegments();
  const first = segments[0] as string | undefined;
  const stop = registrationStop(user);

  useEffect(() => {
    if (isLoading || !user || !stop) return;
    // The launch route (app/index.tsx) redirects itself; redirecting here too would race it.
    if (first === undefined || first === 'index') return;
    if (!mustLeaveForRegistration(stop, first)) return;
    router.replace(registrationHref(stop, user.email));
  }, [isLoading, user, stop, first]);
}
