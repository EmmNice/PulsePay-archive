import React from 'react';
import {
  FlatList,
  Linking,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';

import { api } from '@/lib/api';
import { API_BASE } from '@/lib/apiBase';
import { resolveBannerDestination } from '@/lib/bannerDestinations';
import { pageDotLabel, pageIndexFromOffset } from '@/lib/carousel';
import { useColors } from '@/hooks/useColors';

/*
 * "The Latest": swipeable cards posted from the staff console (api-server/src/content/homeContent.ts).
 * Renders nothing at all when nothing is published, so an empty list never leaves a gap on Home.
 */

export interface LatestCard {
  id: number;
  title: string;
  body: string;
  imageUrl: string | null;
  bgColor: string;
  textColor: string;
  ctaType: 'none' | 'screen' | 'url';
  ctaText: string | null;
  ctaDestination: string | null;
  ctaUrl: string | null;
}

export function latestImageUri(url: string | null): string | null {
  if (!url) return null;
  return /^https:\/\//.test(url) ? url : `${API_BASE}${url}`;
}

export function latestTarget(card: Pick<LatestCard, 'ctaType' | 'ctaDestination' | 'ctaUrl'>):
  | { kind: 'screen'; route: string }
  | { kind: 'url'; url: string }
  | null {
  if (card.ctaType === 'screen') {
    const route = resolveBannerDestination(card.ctaDestination);
    return route ? { kind: 'screen', route } : null;
  }
  if (card.ctaType === 'url' && card.ctaUrl && /^https:\/\//.test(card.ctaUrl)) return { kind: 'url', url: card.ctaUrl };
  return null;
}

export const LatestCarousel = React.memo(function LatestCarousel() {
  const colors = useColors();
  const { width } = useWindowDimensions();
  const cardWidth = Math.min(340, Math.round(width * 0.78));
  const gap = 12;
  const [index, setIndex] = React.useState(0);

  const { data } = useQuery({
    queryKey: ['content-latest'],
    queryFn: () => api.get<{ items: LatestCard[] }>('/api/content/latest'),
    staleTime: 2 * 60 * 1000,
    retry: 1,
    refetchInterval: false,
  });
  const items = data?.items ?? [];
  if (items.length === 0) return null;

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    setIndex(pageIndexFromOffset(e.nativeEvent.contentOffset.x, cardWidth + gap, items.length));
  };

  return (
    <View style={styles.section} testID="latest-carousel">
      <Text style={[styles.heading, { color: colors.foreground }]}>The Latest</Text>
      <FlatList
        data={items}
        keyExtractor={(i) => String(i.id)}
        horizontal
        showsHorizontalScrollIndicator={false}
        snapToInterval={cardWidth + gap}
        decelerationRate="fast"
        contentContainerStyle={{ paddingRight: 16 }}
        ItemSeparatorComponent={() => <View style={{ width: gap }} />}
        onMomentumScrollEnd={onScroll}
        renderItem={({ item }) => {
          const target = latestTarget(item);
          const uri = latestImageUri(item.imageUrl);
          const open = () => {
            if (!target) return;
            if (target.kind === 'url') void Linking.openURL(target.url).catch(() => {});
            else router.push(target.route as never);
          };
          const Wrapper: any = target ? TouchableOpacity : View;
          return (
            <Wrapper
              {...(target ? { onPress: open, activeOpacity: 0.9, accessibilityRole: 'button', accessibilityLabel: item.title } : {})}
              style={[styles.card, { width: cardWidth, backgroundColor: item.bgColor }]}
            >
              {uri ? (
                <Image source={{ uri }} style={styles.image} contentFit="cover" transition={150} cachePolicy="memory-disk" />
              ) : null}
              <View style={styles.textBlock}>
                <Text style={[styles.title, { color: item.textColor }]} numberOfLines={2}>{item.title}</Text>
                {item.body ? (
                  <Text style={[styles.body, { color: item.textColor }]} numberOfLines={2}>{item.body}</Text>
                ) : null}
                {target && item.ctaText ? (
                  <Text style={[styles.cta, { color: item.textColor }]}>{item.ctaText}</Text>
                ) : null}
              </View>
            </Wrapper>
          );
        }}
      />
      {items.length > 1 ? (
        <View style={styles.dots} accessibilityLabel={pageDotLabel(index, items.length)}>
          {items.map((i, n) => (
            <View
              key={i.id}
              style={[styles.dot, { backgroundColor: n === index ? colors.foreground : colors.border }]}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  section: { marginTop: 20 },
  heading: { fontSize: 17, fontWeight: '700', marginBottom: 10 },
  card: { borderRadius: 18, overflow: 'hidden' },
  image: { width: '100%', height: 150 },
  textBlock: { padding: 14 },
  title: { fontSize: 15, fontWeight: '700', lineHeight: 20 },
  body: { fontSize: 13, opacity: 0.85, marginTop: 4, lineHeight: 18 },
  cta: { fontSize: 13, fontWeight: '700', marginTop: 8, textDecorationLine: 'underline' },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 6, marginTop: 10 },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
