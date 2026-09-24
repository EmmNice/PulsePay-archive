import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  StyleSheet,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { CardItem } from '@/components/CardItem';
import { useColors } from '@/hooks/useColors';
import { clampPageIndex, pageDotLabel, pageIndexFromOffset, pageOffset } from '@/lib/carousel';
import type { Card } from '@/lib/types';

interface CardCarouselProps {
  cards: Card[];
  onPressCard: (card: Card) => void;
  onActiveChange?: (card: Card | undefined) => void;
}

export const CARD_PAGE_GUTTER = 20;

export function CardCarousel({ cards, onPressCard, onActiveChange }: CardCarouselProps) {
  const colors = useColors();
  const { width: pageWidth } = useWindowDimensions();
  const listRef = useRef<FlatList<Card>>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const next = clampPageIndex(active, cards.length);
    if (next === active) return;
    setActive(next);
    listRef.current?.scrollToOffset({
      offset: pageOffset(next, pageWidth, cards.length),
      animated: false,
    });
  }, [active, cards.length, pageWidth]);

  useEffect(() => {
    onActiveChange?.(cards[active]);
  }, [active, cards, onActiveChange]);

  const onMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      setActive(pageIndexFromOffset(e.nativeEvent.contentOffset.x, pageWidth, cards.length));
    },
    [pageWidth, cards.length],
  );

  const goTo = useCallback(
    (index: number) => {
      setActive(index);
      listRef.current?.scrollToOffset({
        offset: pageOffset(index, pageWidth, cards.length),
        animated: true,
      });
    },
    [pageWidth, cards.length],
  );

  return (
    <View>
      <FlatList
        ref={listRef}
        data={cards}
        keyExtractor={(c) => String(c.id)}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onMomentumScrollEnd}
        getItemLayout={(_, index) => ({
          length: pageWidth,
          offset: pageWidth * index,
          index,
        })}
        renderItem={({ item }) => (
          <View style={[styles.page, { width: pageWidth }]}>
            <CardItem card={item} onPress={() => onPressCard(item)} />
          </View>
        )}
        initialNumToRender={cards.length || 1}
        windowSize={cards.length || 1}
      />

      {}
      {cards.length > 1 && (
        <View style={styles.dots}>
          {cards.map((card, i) => (
            <TouchableOpacity
              key={card.id}
              onPress={() => goTo(i)}
              hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={pageDotLabel(i, cards.length)}
              accessibilityState={{ selected: i === active }}
            >
              <View
                style={[
                  styles.dot,
                  i === active
                    ? { width: 22, backgroundColor: colors.primary }
                    : { width: 7, backgroundColor: `${colors.mutedForeground}55` },
                ]}
              />
            </TouchableOpacity>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: CARD_PAGE_GUTTER, paddingTop: 18 },
  dots: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 6, paddingTop: 14 },
  dot: { height: 7, borderRadius: 4 },
});
