import React, { useEffect, useRef, useState } from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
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
 * Mirrors web's behaviour: image banners render the artwork as uploaded with a
 * text scrim over the bottom, text-only banners render on the admin-chosen
 * background colour, several banners auto-rotate every 4 seconds, and dots
 * appear only when there is more than one.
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
}

const ROTATE_MS = 4000;

export function PromoBanner({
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
  const [current, setCurrent] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  /*
   * `retry: false` and a silent failure: a marketing banner is the least
   * important thing on this screen. If the endpoint is unreachable the section
   * simply does not render — it must never show an error or a spinner where a
   * promo would be, and must never block the rest of the dashboard.
   */
  const { data } = useQuery({
    // Keyed on the placement, so the support notice and the home carousel do not
    // share a cache entry and overwrite each other's payload.
    queryKey: ['active-banners', placement],
    queryFn: () =>
      api.get<AppBanner[]>(`/api/marketing/active-banners?placement=${placement}`),
    staleTime: 60_000,
    retry: false,
  });

  const banners = data ?? [];
  const count = banners.length;

  useEffect(() => {
    if (timer.current) clearInterval(timer.current);
    if (count > 1) {
      timer.current = setInterval(() => setCurrent((c) => (c + 1) % count), ROTATE_MS);
    }
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [count]);

  // Guard the index as well as the count: a banner being deactivated in admin
  // shrinks the list under us, and `current` could otherwise point past the end.
  const banner = count > 0 ? banners[current % count] : undefined;
  if (!banner) return null;

  const openCta = () => {
    if (banner.ctaUrl) void Linking.openURL(banner.ctaUrl).catch(() => {});
  };

  return (
    <View style={styles.frame}>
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
              {banner.ctaText && banner.ctaUrl ? (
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
          {banner.ctaText && banner.ctaUrl ? (
            <TouchableOpacity style={styles.plainCta} onPress={openCta} accessibilityRole="button">
              <Text style={[styles.plainCtaText, { color: banner.textColor || '#FFFFFF' }]}>{banner.ctaText}</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      )}

      {count > 1 && (
        <View style={styles.dots} pointerEvents="none">
          {banners.map((b, i) => (
            /* Fixed white rather than a theme token: these sit on top of
               arbitrary admin artwork, and a themed colour disappears against
               darker images. Same reasoning as web's note on its own dots. */
            <View key={b.id} style={[styles.dot, i === current % count ? styles.dotActive : styles.dotIdle]} />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { borderRadius: 18, overflow: 'hidden', position: 'relative' },
  image: { width: '100%', height: 150 },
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
  dots: {
    position: 'absolute',
    bottom: 8,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
  },
  dot: { height: 6, borderRadius: 3 },
  dotActive: { width: 16, backgroundColor: '#FFFFFF' },
  dotIdle: { width: 6, backgroundColor: 'rgba(255,255,255,0.55)' },
});
