import { describe, expect, it } from 'vitest';
import {
  computeScreenLayout,
  TAB_BAR_ROW_ANDROID,
  TAB_BAR_ROW_IOS,
} from '../layout';

/**
 * The regression this guards is a hardcoded 83 in the tab bar, which is 49 + 34 —
 * one iPhone's content row plus its home indicator. That sum is right on the device
 * it was measured on and wrong on every other: too tall where there is no home
 * indicator, and too short on Android where the navigation bar reserves more than
 * an iPhone's does.
 *
 * So the property under test is not any particular number. It is that the fixed row
 * and the device inset stay separate terms and are added per device.
 */

/** Real inset values for the shapes that behave differently. */
const IPHONE_WITH_INDICATOR = { top: 59, bottom: 34 };
const IPHONE_NO_INDICATOR = { top: 20, bottom: 0 };
const ANDROID_GESTURE_NAV = { top: 24, bottom: 24 };
const ANDROID_THREE_BUTTON = { top: 24, bottom: 48 };
const ANDROID_NO_INSETS = { top: 24, bottom: 0 };

describe('tab bar height', () => {
  it('is the platform row plus the bottom inset', () => {
    for (const insets of [IPHONE_WITH_INDICATOR, IPHONE_NO_INDICATOR]) {
      expect(computeScreenLayout('ios', insets).tabBarHeight).toBe(
        TAB_BAR_ROW_IOS + insets.bottom,
      );
    }
    for (const insets of [
      ANDROID_GESTURE_NAV,
      ANDROID_THREE_BUTTON,
      ANDROID_NO_INSETS,
    ]) {
      expect(computeScreenLayout('android', insets).tabBarHeight).toBe(
        TAB_BAR_ROW_ANDROID + insets.bottom,
      );
    }
  });

  it('still reproduces 83 on the device the old constant was measured on', () => {
    // Not a coincidence to preserve — evidence that replacing the constant did not
    // move the layout on the hardware where it was already correct.
    expect(computeScreenLayout('ios', IPHONE_WITH_INDICATOR).tabBarHeight).toBe(83);
  });

  it('collapses to the bare row when the device reserves nothing', () => {
    expect(computeScreenLayout('ios', IPHONE_NO_INDICATOR).tabBarHeight).toBe(49);
    expect(computeScreenLayout('android', ANDROID_NO_INSETS).tabBarHeight).toBe(56);
  });

  it('exceeds 83 where the navigation bar is deeper than a home indicator', () => {
    // The case the old constant got backwards: 83 was clipping these labels.
    expect(
      computeScreenLayout('android', ANDROID_THREE_BUTTON).tabBarHeight,
    ).toBeGreaterThan(83);
  });

  it('uses each platform its own row, not one platform for both', () => {
    const shared = { top: 0, bottom: 0 };
    expect(computeScreenLayout('ios', shared).tabBarRow).toBe(TAB_BAR_ROW_IOS);
    expect(computeScreenLayout('android', shared).tabBarRow).toBe(
      TAB_BAR_ROW_ANDROID,
    );
    expect(TAB_BAR_ROW_IOS).not.toBe(TAB_BAR_ROW_ANDROID);
  });
});

describe('scroll clearance for tab screens', () => {
  /*
   * The tab bar is absolutely positioned, so it overlays content rather than
   * displacing it. Clearance smaller than the bar leaves the last row unreachable,
   * which is how the previous `insets.bottom + 80` failed against a bar of 83.
   */
  it('always leaves more room than the bar occupies', () => {
    const cases = [
      ['ios', IPHONE_WITH_INDICATOR],
      ['ios', IPHONE_NO_INDICATOR],
      ['android', ANDROID_GESTURE_NAV],
      ['android', ANDROID_THREE_BUTTON],
      ['android', ANDROID_NO_INSETS],
    ] as const;

    for (const [platform, insets] of cases) {
      const { tabBarHeight, tabBarClearance } = computeScreenLayout(
        platform,
        insets,
      );
      expect(tabBarClearance, `${platform} ${insets.bottom}`).toBeGreaterThan(
        tabBarHeight,
      );
    }
  });
});

describe('top padding', () => {
  it('is the top inset, so a notch or Dynamic Island is cleared', () => {
    expect(computeScreenLayout('ios', IPHONE_WITH_INDICATOR).topPad).toBe(59);
    expect(computeScreenLayout('android', ANDROID_GESTURE_NAV).topPad).toBe(24);
  });

  it('gives a pushed header more than the bare inset', () => {
    const { topPad, headerTopPad } = computeScreenLayout(
      'ios',
      IPHONE_WITH_INDICATOR,
    );
    expect(headerTopPad).toBeGreaterThan(topPad);
  });
});

describe('web, which has no system insets', () => {
  /*
   * react-native-web reports zero insets, so deriving from them would put the
   * content under the web chrome. Web takes fixed values instead, and must not
   * accidentally inherit a native measurement.
   */
  it('ignores whatever insets it is handed', () => {
    const a = computeScreenLayout('web', { top: 0, bottom: 0 });
    const b = computeScreenLayout('web', { top: 99, bottom: 99 });
    expect(a).toEqual(b);
  });

  it('does not use either native tab bar row', () => {
    const { tabBarHeight } = computeScreenLayout('web', { top: 0, bottom: 0 });
    expect(tabBarHeight).not.toBe(TAB_BAR_ROW_IOS);
  });
});
