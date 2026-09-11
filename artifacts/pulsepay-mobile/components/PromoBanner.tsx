import React from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { resolveBannerDestination } from '@/lib/bannerDestinations';
import { bannerQuerySpec } from '@/lib/dashboardQueries';
import { Image } from 'expo-image';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/**
 * Admin-posted marketing banners on the home screen.
 *
 * These are created in the admin panel and served by
 * `GET /api/marketing/active-banners`. Web has rendered them on its dashboard
 * since the feature shipped (Dashboard.tsx's `BannerCarousel`); mobile never
 * called the endpoint at all, so every banner the team posted was invisible to
 * app users — which is exactly what was reported.
 *
 * Mirrors web's banner presentation: image banners render the artwork as uploaded with a
 * text scrim over the bottom, and text-only banners render on the admin-chosen
 * background colour. Home never rotates campaigns automatically: when several
 * are active, customers move between them only through the explicit controls.
 *
 * Artwork and colours are ADMIN-OWNED: rendered exactly as configured, never
 * recoloured or substituted by the app. That is deliberate — a marketing asset
 * the app "helpfully" restyles is no longer the asset that was approved.
 */

interface AppBanner {
  id: number;
  title: string;
  message: string;
  bgColor: string;
  textColor: string;
  imageUrl?: string | null;
  ctaText?: string | null;
  ctaUrl?: string | null;
  /** `none` | `screen` | `url`. Absent on rows predating destinations, which the server defaults to `url`. */
  ctaType?: string | null;
  /** Stable destination id, set only when `ctaType === 'screen'`. */
  ctaDestination?: string | null;
}

/*
 * Memoised.
 *
 * `babel-plugin-react-compiler` is a devDependency but is NOT enabled in `babel.config.js`
 * (the preset list is just `babel-preset-expo`), so nothing memoises automatically.
 * Banner artwork still avoids reconciliation on unrelated dashboard updates.
 *
 * Its props are a single optional string, so the default shallow comparison is exactly right.
 */
export const PromoBanner = React.memo(function PromoBanner({
  /**
   * Which surface's banners to show. Defaults to `home` so every existing call
   * site — the dashboard — behaves exactly as it did before placements existed.
   *
   * The Support Centre passes `support`, which is what replaced the hardcoded
   * maintenance card there: an operator posts a notice from the admin banners
   * screen and it appears, with no app release.
   */
  placement = 'home',
}: { placement?: 'home' | 'support' } = {}) {
  /*
   * `retry: false` and a silent failure: a marketing banner is the least
   * important thing on this screen. If the endpoint is unreachable the section
   * simply does not render — it must never show an error or a spinner where a
   * promo would be, and must never block the rest of the dashboard.
   */
  /*
   * Key, path and staleness all come from the shared spec — see `bannerQuerySpec`.
   *
   * They were written out here, and the Home screen wrote its own copy so its paint gate could
   * reserve this component's slot in the skeleton. Two hand-maintained copies of one cache entry:
   * a divergence in either would give the screen and the component separate query entries, so the
   * screen would hold space based on one request while this drew from another.
   *
   * Still keyed on the PLACEMENT, so the support notice and the home carousel do not share an entry
   * and overwrite each other's payload.
   */
  const spec = bannerQuerySpec(placement);
  const { data, isPending } = useQuery({
    queryKey: [...spec.key],
    queryFn: () => api.get<AppBanner[]>(spec.path),
    staleTime: spec.staleTime,
    retry: spec.retry,
    refetchInterval: false,
  });

  const [current, setCurrent] = React.useState(0);
  const banners = data ?? [];
  // Derive a clamped index rather than changing it from an effect. This keeps
  // campaign changes passive and prevents any data refresh from looking like rotation.
  const currentIndex = banners.length > 0 ? Math.min(current, banners.length - 1) : 0;
  const banner = banners[currentIndex];

  /*
   * ── The worst layout shift on the dashboard ────────────────────────────────
   *
   * This was a bare `if (!banner) return null`, which conflated two states:
   *
   *   - "there is no campaign"  → zero height is exactly right
   *   - "we do not know yet"    → zero height, and then 150px appears
   *
   * The second case took a settled dashboard and shoved the quick actions and the whole
   * recent-activity list down by a banner's height, a second or so after the balance had
   * already landed. Reserving the slot while the answer is outstanding is what removes it.
   *
   * `isPending` and not `isLoading`: this query is `retry: false`, and after a failure
   * `isLoading` goes false while `data` stays undefined — so keying on `isLoading` would leave
   * a permanent 150px hole on any account whose banner request failed. `isPending` is false
   * once the query has settled either way.
   *
   * The placeholder is a plain reserved box, not a shimmer. A skeleton implies something is
   * coming, and most accounts have no active campaign at all — so this is space being held
   * open for a beat, then given back.
   */
  if (!banner) {
    return isPending ? <View style={styles.reserved} /> : null;
  }

  /**
   * Where this banner's destination actually resolves to, or `null` if it has no working one.
   *
   * Computed rather than decided inside the handler so the CTA can be HIDDEN when there is nowhere to
   * go. A button that does nothing is the bug this replaces: `cta_url` was the only field, it was
   * opened with `Linking.openURL`, and an operator who typed `/airtime` — the obvious thing to try —
   * shipped a banner whose button was inert, because `openURL` cannot navigate an expo-router route.
   */
  const target: { kind: 'screen'; route: string } | { kind: 'url'; url: string } | null = (() => {
    // `cta_type` defaults to `url` server-side, so a banner predating destinations behaves exactly as
    // it always did.
    if (banner.ctaType === 'screen') {
      const route = resolveBannerDestination(banner.ctaDestination);
      /*
       * An unknown id — a retired destination, or a row created by a newer admin than this build —
       * yields null, and the CTA disappears rather than crashing or guessing. The artwork and the
       * message are still true; only the link is gone. Silently sending the customer to Home instead
       * would be worse: it promises one thing and does another.
       */
      return route ? { kind: 'screen' as const, route } : null;
    }
    if (banner.ctaType === 'none') return null;
    return banner.ctaUrl ? { kind: 'url' as const, url: banner.ctaUrl } : null;
  })();

  const openCta = () => {
    if (!target) return;
    if (target.kind === 'url') {
      void Linking.openURL(target.url).catch(() => {});
      return;
    }
    /*
     * A normal in-app navigation, on purpose.
     *
     * Every guard therefore applies exactly as it does for any other button: `AppLockGate` above the
     * navigator, `SectionPinGate` on the Cards tab, and each KYC-gated screen's own tier check. The
     * banner has no special path and cannot bypass anything — it navigates, and the destination
     * protects itself.
     */
    router.push(target.route as never);
  };

  /*
   * ── THE WHOLE BANNER IS THE TAP TARGET ──────────────────────────────────────
   *
   * Reported as "I add banner and go to app and click nothing is working", and this is why: the only
   * tappable thing was the small CTA label, which renders only when the admin typed `ctaText`. A
   * banner published with a destination but no CTA text therefore had NOTHING to press — the artwork
   * looked like a button and was inert.
   *
   * Nobody hunts for a caption on a promo tile; they tap the tile. So the whole card is now the
   * target whenever a destination resolves, and the CTA label stays as a visible affordance for
   * banners that have one. `Wrapper` is a plain `View` when there is nowhere to go, so a
   * non-clickable announcement is still not falsely pressable.
   */
  const Wrapper: any = target ? TouchableOpacity : View;
  const wrapperProps = target
    ? {
        onPress: openCta,
        activeOpacity: 0.9,
        accessibilityRole: 'button' as const,
        accessibilityLabel: banner.title || banner.ctaText || 'Open',
      }
    : {};

  return (
    <View style={styles.frame}>
      <Wrapper style={styles.bannerSurface} {...wrapperProps}>
      {banner.imageUrl ? (
        <View>
          <Image
            source={{ uri: banner.imageUrl }}
            style={styles.image}
            contentFit="cover"
            accessibilityLabel={banner.title || 'Promotion'}
          />
          {(banner.title || banner.ctaText) && (
            <View style={styles.scrim}>
              {banner.title ? <Text style={styles.imageTitle}>{banner.title}</Text> : null}
              {banner.message ? <Text style={styles.imageMessage}>{banner.message}</Text> : null}
              {banner.ctaText && target ? (
                <TouchableOpacity style={styles.imageCta} onPress={openCta} accessibilityRole="button">
                  <Text style={styles.imageCtaText}>{banner.ctaText}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          )}
        </View>
      ) : (
        <View style={[styles.plain, { backgroundColor: banner.bgColor || '#D0472F' }]}>
          <Text style={[styles.plainTitle, { color: banner.textColor || '#FFFFFF' }]}>{banner.title}</Text>
          <Text style={[styles.plainMessage, { color: banner.textColor || '#FFFFFF' }]}>{banner.message}</Text>
          {banner.ctaText && target ? (
            <TouchableOpacity style={styles.plainCta} onPress={openCta} accessibilityRole="button">
              <Text style={[styles.plainCtaText, { color: banner.textColor || '#FFFFFF' }]}>{banner.ctaText}</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      )}
      </Wrapper>
      {banners.length > 1 ? (
        <View
          style={styles.navigation}
          accessibilityLabel={`Promotion ${currentIndex + 1} of ${banners.length}`}
        >
          <TouchableOpacity
            style={styles.navigationButton}
            onPress={() => setCurrent((currentIndex - 1 + banners.length) % banners.length)}
            accessibilityRole="button"
            accessibilityLabel="Previous promotion"
            hitSlop={10}
            testID="promo-banner-previous"
          >
            <Feather name="chevron-left" size={18} color="#FFFFFF" />
          </TouchableOpacity>
          <Text style={styles.navigationPosition} accessibilityLiveRegion="polite">
            {currentIndex + 1} of {banners.length}
          </Text>
          <TouchableOpacity
            style={styles.navigationButton}
            onPress={() => setCurrent((currentIndex + 1) % banners.length)}
            accessibilityRole="button"
            accessibilityLabel="Next promotion"
            hitSlop={10}
            testID="promo-banner-next"
          >
            <Feather name="chevron-right" size={18} color="#FFFFFF" />
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  frame: { borderRadius: 18, overflow: 'hidden', position: 'relative' },
  bannerSurface: { width: '100%' },
  navigation: {
    position: 'absolute',
    top: 8,
    right: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 3,
    borderRadius: 16,
    backgroundColor: 'rgba(0,0,0,0.58)',
  },
  navigationButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
  },
  navigationPosition: {
    minWidth: 34,
    textAlign: 'center',
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 10,
    color: '#FFFFFF',
  },
  image: { width: '100%', height: 150 },
  /*
   * The slot held open while we do not yet know whether there is a campaign. Exactly
   * `image.height`, so the banner arriving replaces the reserved space rather than adding to
   * it. Transparent and unstyled: it is absence of an answer, not a placeholder for one.
   *
   * `dashboardSkeletonGeometry.test.ts` asserts this stays equal to the image height and to
   * `SKELETON_BANNER_HEIGHT`, because three numbers that must agree in three files is how the
   * shift comes back.
   */
  reserved: { width: '100%', height: 150 },
  scrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    top: 0,
    justifyContent: 'flex-end',
    padding: 14,
    backgroundColor: 'rgba(0,0,0,0.28)',
  },
  imageTitle: { fontFamily: 'Outfit_700Bold', fontSize: 15, color: '#FFFFFF' },
  imageMessage: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, color: 'rgba(255,255,255,0.9)', marginTop: 2 },
  imageCta: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.24)',
  },
  imageCtaText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12, color: '#FFFFFF' },
  plain: { padding: 16, gap: 3, minHeight: 88, justifyContent: 'center' },
  plainTitle: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  plainMessage: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, opacity: 0.92 },
  plainCta: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.22)',
  },
  plainCtaText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12 },
});
