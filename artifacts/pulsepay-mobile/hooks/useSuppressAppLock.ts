import { useEffect } from 'react';
import { suppressAppLock } from '@/lib/lockSuppression';

/**
 * Hold an app-lock suspension for as long as this component is mounted.
 *
 * For screens that legitimately require the customer to leave the app and come
 * back — chiefly the OTP/device-verification screens, where the code is in their
 * email. See `lib/lockSuppression.ts` for why suspending is the right call there
 * and why it does not weaken any authorisation boundary.
 *
 * @param active pass false to hold nothing, so a caller can make the suspension
 *   conditional without violating the rules of hooks.
 */
export function useSuppressAppLock(active: boolean = true): void {
  useEffect(() => {
    if (!active) return;
    const release = suppressAppLock();
    return release;
  }, [active]);
}
