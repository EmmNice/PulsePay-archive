export const TAB_BAR_ROW_IOS = 49;

export const TAB_BAR_ROW_ANDROID = 56;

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
      tabBarClearance: WEB_BOTTOM_PAD,
    };
  }

  const tabBarRow =
    platform === 'ios' ? TAB_BAR_ROW_IOS : TAB_BAR_ROW_ANDROID;
  const tabBarHeight = tabBarRow + insets.bottom;

  return {
    topPad: insets.top,
    heroTopPad: insets.top + HERO_HEADER_BREATHING_ROOM,
    headerTopPad: insets.top + MODAL_HEADER_BREATHING_ROOM,
    bottomPad: insets.bottom,
    tabBarHeight,
    tabBarRow,
    tabBarClearance: tabBarHeight + TAB_CONTENT_BREATHING_ROOM,
  };
}
