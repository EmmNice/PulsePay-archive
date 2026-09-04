/**
 * Screen edge arithmetic, in one place.
 *
 * ## Why this exists
 *
 * The tab group previously described the same distance three different ways. The
 * tab bar was `height: 83`. Four tab screens cleared it with a spacer of
 * `insets.bottom + 80`. `cards.tsx` used `paddingBottom: 100` on its list *and* a
 * `height: insets.bottom` view that was a sibling of the FlatList rather than part
 * of its content, so it shrank the list instead of padding it and the last card
 * stayed under the bar. None of 83, 80 and 100 was derived from either of the
 * others, so no change to one could be correct for the others.
 *
 * 83 is not an arbitrary number: it is 49 + 34, the content row plus the home
 * indicator on an iPhone that has one. Hardcoding the sum means the bar is right
 * on exactly those devices and wrong everywhere else — 34pt too tall on an iPhone
 * SE, where `insets.bottom` is 0, and it also imposed an iOS measurement on
 * Android, whose convention is a 56dp row. The fix is to keep the content row and
 * the inset as separate terms and add them per device, which is what
 * `computeScreenLayout` does.
 *
 * This module is deliberately free of React and of react-native: it takes a
 * platform name and an inset pair and returns numbers. `hooks/useScreenLayout.ts`
 * supplies those from `Platform.OS` and `useSafeAreaInsets()`. Keeping the
 * arithmetic separable is what makes it reviewable, and it is the same split the
 * rest of `lib/` already uses.
 */

/** The tab bar's own row, above any bottom inset. iOS uses 49pt by convention. */
export const TAB_BAR_ROW_IOS = 49;

/** Android's Material bottom navigation row is 56dp. */
export const TAB_BAR_ROW_ANDROID = 56;

/** react-native-web has no system insets; the web chrome supplies its own. */
export const WEB_TAB_BAR_HEIGHT = 56;
export const WEB_HEADER_HEIGHT = 67;
export const WEB_BOTTOM_PAD = 34;
export const WEB_MODAL_HEADER_PAD = 20;

/** Gap between the last item of a scroll view and the tab bar above it. */
export const TAB_CONTENT_BREATHING_ROOM = 16;

/*
 * ── The floating dock ────────────────────────────────────────────────────────
 *
 * The tab bar is a rounded pill inset from all three edges rather than a full-width band
 * welded to the bottom of the screen. That changes the arithmetic in a way worth stating
 * explicitly, because the old numbers are still right and still needed:
 *
 * `tabBarHeight` remains the platform row plus the inset. It is what the NAVIGATOR reserves,
 * and it is unchanged — a floating dock still lives in that band, it simply does not paint all
 * of it. Keeping it means every existing measurement derived from it stays correct.
 *
 * What the dock DOES change is how much vertical space it occupies, because it is lifted off
 * the bottom. A 60pt pill floating 46pt up occupies 106pt, which is more than the 83pt band a
 * conventional bar took on the same device. So `tabBarClearance` is derived from the dock's own
 * geometry rather than from `tabBarHeight` — otherwise the last row of every scrolling screen
 * would sit under the pill, which is exactly the failure mode `insets.bottom + 80` had against
 * a bar of 83.
 */

/** The dock pill's own height. Taller than a flat 49pt row because it is a card, not a strip. */
export const DOCK_ROW = 60;

/** Horizontal inset from each screen edge, so the pill reads as floating rather than clipped. */
export const DOCK_SIDE_MARGIN = 16;

/** Gap between the bottom of the pill and the top of the safe-area inset. */
export const DOCK_LIFT = 12;

/**
 * Floor for the pill's distance from the physical bottom edge.
 *
 * On a device that reserves nothing — iPhone SE, Android with the navigation bar hidden —
 * `insets.bottom + DOCK_LIFT` is 12pt, which puts a floating card almost flush with the edge
 * and undoes the whole effect. This is the minimum that still looks lifted.
 */
export const DOCK_MIN_BOTTOM_OFFSET = 16;

/** Corner radius of the pill. Half the row would be a stadium; this is a soft rectangle. */
export const DOCK_RADIUS = 24;

/**
 * How far the dock travels when it hides on scroll.
 *
 * Its own height plus its offset plus a margin, so it is fully off-screen rather than
 * peeking — a half-hidden dock reads as a rendering fault.
 */
export function dockHiddenTranslation(dockOccupied: number): number {
  return dockOccupied + 24;
}

/** Gap between a modal header's title row and the status bar above it. */
export const MODAL_HEADER_BREATHING_ROOM = 8;

export type LayoutPlatform = 'ios' | 'android' | 'web';

export interface EdgeInsets {
  top: number;
  bottom: number;
}

export interface ScreenLayout {
  /** Top padding for a tab screen, which draws under the status bar. */
  topPad: number;
  /** Top padding for a pushed or modal screen's header row. */
  headerTopPad: number;
  /** Bottom padding for a screen with no tab bar. */
  bottomPad: number;
  /** Total height of the tab bar, inset included. */
  tabBarHeight: number;
  /** The tab bar's content row, excluding the inset. */
  tabBarRow: number;
  /**
   * Bottom padding for scrollable content on a tab screen. The tab bar is
   * absolutely positioned, so it overlays content and the scroll view has to
   * reserve the space itself or the last row is unreachable.
   */
  tabBarClearance: number;
  /** The floating dock pill's own height. */
  dockRow: number;
  /** Horizontal inset from each screen edge. */
  dockSideMargin: number;
  /** Distance from the pill's bottom edge to the bottom of the screen. */
  dockBottomOffset: number;
  /** Total vertical space the dock occupies: its offset plus its height. */
  dockOccupied: number;
}

export function computeScreenLayout(
  platform: LayoutPlatform,
  insets: EdgeInsets,
): ScreenLayout {
  if (platform === 'web') {
    /*
     * Web keeps the flat bar it already had. The dock's whole point is a card lifted off a
     * phone's bottom edge inside a safe-area inset, and react-native-web reports no insets and
     * renders inside browser chrome that supplies its own bottom margin — so a floating pill
     * there would be a rounded rectangle hovering over nothing, and the numbers below are
     * deliberately the flat-bar ones.
     */
    return {
      topPad: WEB_HEADER_HEIGHT,
      headerTopPad: WEB_MODAL_HEADER_PAD,
      bottomPad: WEB_BOTTOM_PAD,
      tabBarHeight: WEB_TAB_BAR_HEIGHT,
      tabBarRow: WEB_TAB_BAR_HEIGHT,
      tabBarClearance: WEB_BOTTOM_PAD,
      dockRow: WEB_TAB_BAR_HEIGHT,
      dockSideMargin: 0,
      dockBottomOffset: 0,
      dockOccupied: WEB_TAB_BAR_HEIGHT,
    };
  }

  const tabBarRow =
    platform === 'ios' ? TAB_BAR_ROW_IOS : TAB_BAR_ROW_ANDROID;
  const tabBarHeight = tabBarRow + insets.bottom;

  /*
   * Floored, so a device that reserves no bottom inset still lifts the pill clear of the
   * physical edge. `insets.bottom + DOCK_LIFT` alone is 12pt on an iPhone SE.
   */
  const dockBottomOffset = Math.max(
    insets.bottom + DOCK_LIFT,
    DOCK_MIN_BOTTOM_OFFSET,
  );
  const dockOccupied = dockBottomOffset + DOCK_ROW;

  return {
    topPad: insets.top,
    headerTopPad: insets.top + MODAL_HEADER_BREATHING_ROOM,
    bottomPad: insets.bottom,
    tabBarHeight,
    tabBarRow,
    /*
     * Derived from the DOCK, not from `tabBarHeight`.
     *
     * A lifted 60pt pill occupies more than the flat band it replaced (106pt vs 83pt on an
     * iPhone with a home indicator), so clearing `tabBarHeight` would leave the last row of
     * every scrolling screen underneath the pill — the same unreachable-last-row bug that
     * `insets.bottom + 80` had against a bar of 83, reintroduced by a different route.
     */
    tabBarClearance: dockOccupied + TAB_CONTENT_BREATHING_ROOM,
    dockRow: DOCK_ROW,
    dockSideMargin: DOCK_SIDE_MARGIN,
    dockBottomOffset,
    dockOccupied,
  };
}
