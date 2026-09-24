import { useEffect } from 'react';
import { suppressAppLock } from '@/lib/lockSuppression';

export function useSuppressAppLock(active: boolean = true): void {
  useEffect(() => {
    if (!active) return;
    const release = suppressAppLock();
    return release;
  }, [active]);
}
