import { useEffect, useRef, useState } from 'react';
import { router, useSegments } from 'expo-router';
import { useAuth } from '@/context/AuthContext';
import { subscribeToNotificationTaps } from '@/lib/notifications';
import { resolveNotificationRoute } from '@/lib/notificationsLogic';

const PROTECTED_GROUPS = ['(auth)', 'kyc', 'onboarding'];

export function useNotificationTaps(): void {
  const { user } = useAuth();
  const segments = useSegments();
  const pending = useRef<string | null>(null);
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
