import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'expo-router';
import { hasLeftScreen, isInsideScreen } from '@/lib/screenInstanceLogic';

export { hasLeftScreen, isInsideScreen };

export function useScreenInstance(prefixes: string | readonly string[]): number {
  const pathname = usePathname();
  const list = typeof prefixes === 'string' ? [prefixes] : prefixes;

  const [instance, setInstance] = useState(0);
  const previous = useRef<string | null>(null);

  useEffect(() => {
    if (hasLeftScreen(list, previous.current, pathname)) {
      setInstance((n) => n + 1);
    }
    previous.current = pathname;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, list.join('|')]);

  return instance;
}
