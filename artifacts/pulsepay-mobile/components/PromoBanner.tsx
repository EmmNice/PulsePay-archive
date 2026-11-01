import React from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { resolveBannerDestination } from '@/lib/bannerDestinations';
import { bannerQuerySpec } from '@/lib/dashboardQueries';
import { Image } from 'expo-image';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

interface AppBanner {
  id: number;
  title: string;
  message: string;
  bgColor: string;
  textColor: string;
  imageUrl?: string | null;
  ctaText?: string | null;
  ctaUrl?: string | null;
  ctaType?: string | null;
  ctaDestination?: string | null;
}

export const PromoBanner = React.memo(function PromoBanner({
  placement = 'home',
}: { placement?: 'home' | 'support' } = {}) {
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
  const currentIndex = banners.length > 0 ? Math.min(current, banners.length - 1) : 0;
  const banner = banners[currentIndex];

  if (!banner) {
    return isPending ? <View style={styles.reserved} /> : null;
  }

  const target: { kind: 'screen'; route: string } | { kind: 'url'; url: string } | null = (() => {
    if (banner.ctaType === 'screen') {
      const route = resolveBannerDestination(banner.ctaDestination);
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
    router.push(target.route as never);
  };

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
  frame: { height: 150, borderRadius: 18, overflow: 'hidden', position: 'relative' },
  bannerSurface: { width: '100%', height: 150 },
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
  imageTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, color: '#FFFFFF' },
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
  plain: { height: 150, padding: 16, gap: 3, justifyContent: 'center' },
  plainTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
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
