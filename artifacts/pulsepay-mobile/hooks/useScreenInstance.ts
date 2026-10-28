import { useEffect, useRef, useState } from 'react';
import { useNavigation, usePathname } from 'expo-router';
import { hasLeftScreen, isInsideScreen } from '@/lib/screenInstanceLogic';

export { hasLeftScreen, isInsideScreen };

type Nav = {
  getState?: () => { type?: string; index?: number } | undefined;
  getParent?: () => Nav | undefined;
} | undefined;

/** Where this screen sits in each navigator above it, from itself up to the root. */
function positionOf(navigation: Nav): Array<{ nav: Nav; index: number | undefined }> {
  const chain: Array<{ nav: Nav; index: number | undefined }> = [];
  let nav = navigation;
  while (nav) {
    chain.push({ nav, index: nav.getState?.()?.index });
    nav = nav.getParent?.();
  }
  return chain;
}

/**
 * True when the route change was a screen pushed on top of this one (More → Security). This
 * screen is still underneath, and Back should return to it as it was, scrolled where it was.
 * A tab switch or a replace is not a push, so the screen starts fresh next time.
 */
function pushedOver(start: Array<{ nav: Nav; index: number | undefined }>): boolean {
  for (const { nav, index } of start) {
    const state = nav?.getState?.();
    if (!state || index === undefined || state.index === undefined) return false;
    if (state.index === index) continue;
    return state.type === 'stack' && state.index > index;
  }
  return false;
}

/**
 * A number that changes when the customer leaves this screen, used as a React `key` so the screen
 * opens fresh next time (no leftover error, half-filled form or open sheet). Opening a screen on
 * top of it is not leaving: Back returns to it unchanged.
 */
export function useScreenInstance(prefixes: string | readonly string[]): number {
  const pathname = usePathname();
  const navigation = useNavigation() as unknown as Nav;
  const list = typeof prefixes === 'string' ? [prefixes] : prefixes;

  const [instance, setInstance] = useState(0);
  const previous = useRef<string | null>(null);
  const position = useRef<Array<{ nav: Nav; index: number | undefined }> | null>(null);

  useEffect(() => {
    // Remember where this screen sits while it is the one on screen.
    if (isInsideScreen(list, pathname)) position.current = positionOf(navigation);
    if (hasLeftScreen(list, previous.current, pathname)) {
      if (!pushedOver(position.current ?? [])) setInstance((n) => n + 1);
    }
    previous.current = pathname;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, list.join('|')]);

  return instance;
}
