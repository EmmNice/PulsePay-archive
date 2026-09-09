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

/**
 * Gap between a bottom sheet's last line of content and the system navigation below it.
 *
 * ## Why this is a constant and not 34
 *
 * The "Automate a bill" sheet had `paddingBottom: 34` — the iPhone home-indicator height, which is
 * exactly the mistake the docblock at the top of this file describes. It is correct on the phones
 * that have a 34pt indicator and wrong everywhere else, and on Android's three-button navigation the
 * inset is around 48dp, so the sheet's closing paragraph rendered UNDERNEATH the back/home/recents
 * buttons. Reported as the sheet colliding with the phone's buttons.
 *
 * A sheet is drawn by a full-screen `Modal`, so it sits above the tab bar and the only thing it has
 * to clear is the system inset. Hence `bottomPad + this`, never a hardcoded sum.
 */
export const SHEET_BOTTOM_BREATHING_ROOM = 20;

/** Gap between a modal header's title row and the status bar above it. */
export const MODAL_HEADER_BREATHING_ROOM = 8;

/**
 * Gap between a coloured hero's first line of type and the status bar above it.
 *
 * ## Why this is larger than it looks like it needs to be
 *
 * The Cards tab reported "Your Cards" colliding with the status bar. The inset
 * itself was not the problem and adding `SafeAreaView` would not have helped:
 * `topPad` is already `insets.top`, and on Android 11 and above
 * react-native-safe-area-context asks for
 * `statusBars() | displayCutout() | navigationBars() | captionBar()`, so a camera
 * cutout is genuinely inside the number. The screen was clearing the notch. It just
 * had 18pt of air after it.
 *
 * Two things make 18pt read as a collision on this screen specifically and not on
 * the other five tab screens, which use 20pt and look fine:
 *
 *   1. Those screens are white beneath a white status bar, so where the system
 *      furniture ends and the page begins is invisible and there is nothing to
 *      crowd. The Cards hero is a dark gradient starting at y=0, so the eye reads
 *      the status bar and the hero as one block and the clock sits directly above a
 *      21pt bold title.
 *   2. Below API 30 the inset comes from `systemWindowInsetTop`, which is the status
 *      bar height and can UNDER-report a display cutout. There is no inset to fix
 *      there, so the fixed term has to be generous enough to absorb the difference.
 *
 * Hence a named constant rather than a number at the call site: the value is a
 * judgement about a real device behaviour, and it needs somewhere to be argued.
 */
export const HERO_HEADER_BREATHING_ROOM = 26;

export type LayoutPlatform = 'ios' | 'android' | 'web';

export interface EdgeInsets {
  top: number;
  bottom: number;
}

export interface ScreenLayout {
  /** Top padding for a tab screen, which draws under the status bar. */
  topPad: number;
  /**
   * Top padding for a tab screen whose first element is a coloured hero drawing
   * from y=0. Always greater than `topPad`.
   */
  heroTopPad: number;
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
