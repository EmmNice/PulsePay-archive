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

/**
 * The card wallet: one card at a time, swiped sideways, with position dots.
 *
 * ## What this replaces
 *
 * A vertical `FlatList` of full-width cards. Each card is 1.586 aspect ratio, so at
 * a typical 375pt screen width each one is ~211pt tall plus 16pt of gap — meaning a
 * customer with three cards had roughly 680pt of card below a 260pt hero, and the
 * third card was two screens down. Worse, nothing anywhere said how many cards
 * there were: the only way to find out was to keep scrolling until it stopped.
 *
 * Sideways paging fixes both. One card occupies the space one card should occupy,
 * the dots state the count without being asked, and the gesture matches every other
 * wallet the customer already owns.
 *
 * ## Why the page is the full screen width
 *
 * `pagingEnabled` snaps in units of the scroll view's own width, so it is only
 * correct when one item is exactly that wide. The card itself must be inset from
 * the screen edge by the same 20pt gutter as the rest of the tab, so the inset
 * lives on a full-width page wrapper and NOT on the card — a narrower item with
 * `pagingEnabled` snaps to the wrong place and drifts further out of alignment with
 * every page.
 *
 * That is also why there is no `snapToInterval` here. It is the alternative to
 * `pagingEnabled`, for the peek-carousel arrangement where items are narrower than
 * the viewport; setting both makes two snap mechanisms fight over the same gesture.
 *
 * ## The active card is published upward
 *
 * The Cards tab's Fund / Freeze / Manage actions used to operate on
 * `cards.find(c => c.status !== 'terminated')` — the first live card, whichever card
 * you happened to be looking at. With a carousel that is indefensible: the buttons
 * sit directly beneath the card, so they have to mean that card. `onActiveChange`
 * is how they find out which one it is.
 */

interface CardCarouselProps {
  cards: Card[];
  /** Opens a card. Receives the card that was actually tapped. */
  onPressCard: (card: Card) => void;
  /**
   * Fires with the card now in view, and again whenever it changes — including
   * when the list shrinks under a stable scroll position.
   */
  onActiveChange?: (card: Card | undefined) => void;
}

/** Inset from the screen edge to the card face. Matches the tab's other rows. */
export const CARD_PAGE_GUTTER = 20;

export function CardCarousel({ cards, onPressCard, onActiveChange }: CardCarouselProps) {
  const colors = useColors();
  const { width: pageWidth } = useWindowDimensions();
  const listRef = useRef<FlatList<Card>>(null);
  const [active, setActive] = useState(0);

  /*
   * Clamp on every change to the list, not only on scroll.
   *
   * Terminating the third of three cards is not a scroll event, so without this the
   * index stays at 2 against a list of length 2 and the action row below operates
   * on `undefined`. `pageIndexFromOffset` cannot help here because the offset has
   * not changed — only what it points at has.
   */
  useEffect(() => {
    const next = clampPageIndex(active, cards.length);
    if (next === active) return;
    setActive(next);
    // Bring the view back with the index, or the dots and the card disagree.
    listRef.current?.scrollToOffset({
      offset: pageOffset(next, pageWidth, cards.length),
      animated: false,
    });
  }, [active, cards.length, pageWidth]);

  /*
   * Publish the active card from an effect rather than from inside the scroll
   * handler. Calling a parent's setState during a scroll callback also works, but
   * it would miss the clamp above — which changes the active card without any
   * scroll happening.
   */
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
        /*
         * Every page is exactly `pageWidth` wide, so the layout is known without
         * measuring. Supplying it is what makes `scrollToOffset` from a dot tap
         * land precisely, and it stops the list re-measuring mid-gesture.
         */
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
        /*
         * Cards are few — a customer has one to five — and each one is an
         * expensive gradient stack. Rendering them all up front means a swipe
         * never lands on a blank page, which windowing would otherwise allow.
         */
        initialNumToRender={cards.length || 1}
        windowSize={cards.length || 1}
      />

      {/*
        Dots only when there is somewhere to go. A single dot under a single card
        is a control that cannot do anything, and it implies there are other cards
        the customer has not found.
      */}
      {cards.length > 1 && (
        <View style={styles.dots}>
          {cards.map((card, i) => (
            <TouchableOpacity
              key={card.id}
              onPress={() => goTo(i)}
              // Bigger than it looks: the dot is 7pt tall and a fingertip is not.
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
  /*
   * The gutter is on the page, not the card. See the note above about why
   * `pagingEnabled` requires the item to be the full viewport width.
   */
  page: { paddingHorizontal: CARD_PAGE_GUTTER, paddingTop: 18 },
  dots: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 6, paddingTop: 14 },
  /*
   * The active dot stretches into a pill rather than only changing colour.
   * Colour alone is the whole signal on most carousels, and it is the one signal a
   * customer with a colour-vision deficiency does not receive; the shape change
   * carries it independently.
   */
  dot: { height: 7, borderRadius: 4 },
});
