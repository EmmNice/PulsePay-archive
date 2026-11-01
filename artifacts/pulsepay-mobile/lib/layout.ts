/**
 * The tab bar is a floating pill. These are the heights of the pill itself on each platform; the
 * pill then sits above the system inset, or above TAB_BAR_FLOAT_GAP when the device reserves less.
 */
export const TAB_BAR_ROW_IOS = 62;

export const TAB_BAR_ROW_ANDROID = 64;

/** Smallest gap between the pill and the bottom edge, so it never sits flush on the screen edge. */
export const TAB_BAR_FLOAT_GAP = 10;

/** Horizontal inset of the pill from the screen edges. */
export const TAB_BAR_SIDE_INSET = 16;

export const WEB_TAB_BAR_HEIGHT = 56;
export const WEB_HEADER_HEIGHT = 67;
export const WEB_BOTTOM_PAD = 34;
export const WEB_MODAL_HEADER_PAD = 20;

export const TAB_CONTENT_BREATHING_ROOM = 16;

export const SHEET_BOTTOM_BREATHING_ROOM = 20;

export const MODAL_HEADER_BREATHING_ROOM = 8;

export const HERO_HEADER_BREATHING_ROOM = 26;

export type LayoutPlatform = 'ios' | 'android' | 'web';

export interface EdgeInsets {
  top: number;
  bottom: number;
}

export interface ScreenLayout {
  topPad: number;
  heroTopPad: number;
  headerTopPad: number;
  bottomPad: number;
  tabBarHeight: number;
  tabBarRow: number;
  /** Distance from the bottom edge of the screen to the bottom of the floating pill. */
  tabBarFloat: number;
  tabBarClearance: number;
}

export function computeScreenLayout(
  platform: LayoutPlatform,
  insets: EdgeInsets,
): ScreenLayout {
  if (platform === 'web') {
    return {
      topPad: WEB_HEADER_HEIGHT,
      heroTopPad: WEB_HEADER_HEIGHT + HERO_HEADER_BREATHING_ROOM,
      headerTopPad: WEB_MODAL_HEADER_PAD,
      bottomPad: WEB_BOTTOM_PAD,
      tabBarHeight: WEB_TAB_BAR_HEIGHT,
      tabBarRow: WEB_TAB_BAR_HEIGHT,
      tabBarFloat: 0,
      tabBarClearance: WEB_BOTTOM_PAD,
    };
  }

  const tabBarRow =
    platform === 'ios' ? TAB_BAR_ROW_IOS : TAB_BAR_ROW_ANDROID;
  const tabBarFloat = Math.max(insets.bottom, TAB_BAR_FLOAT_GAP);
  const tabBarHeight = tabBarRow + tabBarFloat;

  return {
    topPad: insets.top,
    heroTopPad: insets.top + HERO_HEADER_BREATHING_ROOM,
    headerTopPad: insets.top + MODAL_HEADER_BREATHING_ROOM,
    bottomPad: insets.bottom,
    tabBarHeight,
    tabBarRow,
    tabBarFloat,
    tabBarClearance: tabBarHeight + TAB_CONTENT_BREATHING_ROOM,
  };
}
