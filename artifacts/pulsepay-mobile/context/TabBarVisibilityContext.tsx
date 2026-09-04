import React, { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import type { NativeSyntheticEvent, NativeScrollEvent } from 'react-native';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';

import {
  INITIAL_DOCK_SCROLL_STATE,
  nextDockScrollState,
  type DockScrollState,
} from '@/lib/tabBarLogic';

/**
 * Whether the floating dock is currently hidden, and the one place that decides.
 *
 * ## Why a context rather than per-screen state
 *
 * The dock is rendered by the tab navigator and the scrolling happens inside the screens, which
 * are siblings of it. There is no prop path between them.
 *
 * ## Why a Reanimated shared value and not React state
 *
 * A scroll handler firing at 60Hz into `setState` re-renders the whole tab screen on every frame.
 * The shared value is read by the dock's `useAnimatedStyle` on the UI thread, so the dock moves
 * without React participating at all — which is the difference between a smooth dock and a
 * janky list.
 *
 * ## Why the decision is made in JS and not in a worklet
 *
 * `nextDockScrollState` is imported from another module, and a worklet may not call one: the
 * worklets plugin cannot workletize an import, the stub that reaches the UI runtime is not
 * callable, and invoking it aborts the UI thread. This app has already shipped one Android build
 * that would not open for exactly that reason, and `lib/__tests__/workletSafety.test.ts` exists
 * to stop it happening again. So the rule runs on the JS thread — where its state also lives, in
 * a ref, so evaluating it costs no renders either — and only the RESULT is written across.
 */
interface TabBarVisibility {
  /** 1 when the dock should be off-screen, 0 when it should be shown. */
  hidden: SharedValue<number>;
  /** Wire this to a scrolling view's `onScroll` to enable auto-hide on that screen. */
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  /**
   * Force the dock back into view.
   *
   * Called when a screen gains focus and when a modal-ish flow finishes, so a customer can never
   * arrive somewhere with no navigation. Also the escape hatch for anything that scrolls
   * programmatically.
   */
  reveal: () => void;
}

const TabBarVisibilityContext = createContext<TabBarVisibility | null>(null);

export function TabBarVisibilityProvider({ children }: { children: React.ReactNode }) {
  const hidden = useSharedValue(0);
  const state = useRef<DockScrollState>(INITIAL_DOCK_SCROLL_STATE);

  const reveal = useCallback(() => {
    state.current = INITIAL_DOCK_SCROLL_STATE;
    hidden.value = 0;
  }, [hidden]);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const next = nextDockScrollState(state.current, contentOffset.y, {
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      });
      if (next === state.current) return;
      state.current = next;
      // Only written when the decision actually changed, so the UI thread is not handed the same
      // value sixty times a second.
      const target = next.hidden ? 1 : 0;
      if (hidden.value !== target) hidden.value = target;
    },
    [hidden],
  );

  const value = useMemo<TabBarVisibility>(
    () => ({ hidden, onScroll, reveal }),
    [hidden, onScroll, reveal],
  );

  return (
    <TabBarVisibilityContext.Provider value={value}>{children}</TabBarVisibilityContext.Provider>
  );
}

/**
 * The dock's own consumer. Throws when unmounted outside the provider, because a dock that
 * silently never hides is a bug that looks like a design decision.
 */
export function useTabBarVisibility(): TabBarVisibility {
  const ctx = useContext(TabBarVisibilityContext);
  if (!ctx) throw new Error('useTabBarVisibility must be used inside TabBarVisibilityProvider');
  return ctx;
}

/**
 * A screen's consumer, safe to call anywhere.
 *
 * Returns a no-op handler outside the provider rather than throwing: these props are attached to
 * scroll views on screens that are ALSO reachable outside the tab group in some flows, and a
 * screen must never crash because its navigation container has no dock. Auto-hide is an
 * enhancement; not having it is not a failure.
 */
export function useTabBarScroll(): {
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  scrollEventThrottle: number;
} {
  const ctx = useContext(TabBarVisibilityContext);
  const noop = useCallback(() => {}, []);
  return {
    onScroll: ctx?.onScroll ?? noop,
    // 16ms ≈ one frame. The default (0 on iOS) fires once per drag, which is far too coarse to
    // notice a direction change.
    scrollEventThrottle: 16,
  };
}
