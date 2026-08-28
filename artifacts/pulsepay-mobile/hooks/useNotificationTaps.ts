import { useEffect, useRef, useState } from 'react';
import { router, useSegments } from 'expo-router';
import { useAuth } from '@/context/AuthContext';
import { subscribeToNotificationTaps } from '@/lib/notifications';
import { resolveNotificationRoute } from '@/lib/notificationsLogic';

/**
 * Route groups a notification tap must never pull someone out of.
 *
 * `(auth)` is the security-critical one. The rest are flows with state that is lost
 * if the screen is replaced — a half-entered BVN cannot be recovered, which is the
 * same reasoning that makes KYC a card stack rather than a dismissable modal in
 * app/_layout.tsx.
 */
const PROTECTED_GROUPS = ['(auth)', 'kyc', 'onboarding'];

/**
 * Send a tapped notification to the screen it refers to, once that is safe.
 *
 * ## Why the tap is queued instead of followed
 *
 * The app lock is enforced by routing: app/index.tsx redirects to
 * `/(auth)/unlock` when biometrics are on, and `lib/lockPolicy.ts` re-locks after
 * the app has been in the background — by default immediately. Navigating on the tap
 * itself would therefore push a tab route straight over the lock screen, and since a
 * tap is exactly what brings the app to the foreground, that is the common path
 * rather than an edge case. It would turn every notification into a way past the
 * lock, on a screen showing someone's balance.
 *
 * So the destination is held and spent later, when there is a signed-in user and the
 * current route is not inside a protected group. Unlocking moves the route out of
 * `(auth)`, which re-runs this effect and releases the queued tap then. A cold-start
 * tap is handled the same way and survives the whole login or unlock sequence, so
 * queueing costs nothing.
 *
 * Nothing here is a security control on its own. The lock is enforced by the routes;
 * this only declines to defeat it.
 */
export function useNotificationTaps(): void {
  const { user } = useAuth();
  const segments = useSegments();
  const pending = useRef<string | null>(null);
  // A counter rather than storing the route in state: the route is held in a ref so
  // a tap arriving mid-render cannot be lost, and this only nudges the effect.
  const [taps, setTaps] = useState(0);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;

    void subscribeToNotificationTaps((data) => {
      pending.current = resolveNotificationRoute(data);
      setTaps((n) => n + 1);
    }).then((fn) => {
      if (cancelled) fn();
      else unsubscribe = fn;
    });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const target = pending.current;
    if (!target || !user) return;
    if (PROTECTED_GROUPS.includes(segments[0] as string)) return;

    pending.current = null;
    router.push(target as never);
  }, [taps, user, segments]);
}
