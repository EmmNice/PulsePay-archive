import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { CardCarousel } from '@/components/CardCarousel';
import { SectionPinGate } from '@/components/SectionPinGate';
import { Banner } from '@/components/StateViews';
import { formatCardAmount } from '@/lib/cardFx';
import type { Card, CardRecovery } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { CARD_SECTION_ROUTES } from '@/context/CardSessionContext';

/**
 * The Cards tab.
 *
 * Mirrors web's Cards page (`pages/VirtualCards.tsx`): hero, portfolio totals,
 * quick actions, and — as of this revision — a swipeable card carousel rather than
 * a vertical stack.
 *
 * The hero is the SLATE-NAVY colourway, not coral, for the same reason web's is:
 * the coral hero used to sit directly above a coral NGN card and the card
 * disappeared into it. Navy is distinct from both card colourways.
 *
 * ── FIVE THINGS CHANGED HERE, AND WHY ────────────────────────────────────────
 *
 * 1. TOP CLEARANCE. Was `topPad + 18`. The inset was never wrong — see the note on
 *    `HERO_HEADER_BREATHING_ROOM` in `lib/layout.ts` — but 18pt of air below a
 *    status bar that shares this screen's dark background reads as a collision.
 *    The fixed term is now named and derived, so it is one value for every hero.
 *
 * 2. ONE CREATE BUTTON. There were two: a floating "+ New Card" pill in the hero
 *    and "Create" in the quick-action row, four inches apart, doing exactly the
 *    same thing. The pill is gone and the row's action is now labelled "New Card",
 *    so the words the customer was shown still exist — just once.
 *
 * 3. THE ACTIONS OPERATE ON THE CARD YOU ARE LOOKING AT. Fund, Freeze and Manage
 *    used to call one shared handler that opened `cards.find(c => c.status !==
 *    'terminated')` — the FIRST live card, regardless of which one was on screen.
 *    That was survivable while cards were stacked vertically and merely ambiguous.
 *    Under a carousel it is wrong: the buttons sit beneath a specific card, so
 *    they have to mean that card. `CardCarousel` reports the active card and these
 *    follow it.
 *
 * 4. FUND IS A SHORTCUT AGAIN. All three of Fund / Freeze / Manage navigated to
 *    the same screen in the same state, which is three buttons for one action.
 *    Fund now passes `intent: 'fund'` and `card-detail` opens on the funding form
 *    — but only once it has loaded the card and confirmed it can be funded, so the
 *    shortcut can never present a form the server would refuse.
 *
 * 5. PORTFOLIO VALUE. Rebuilt — see the styles.
 */

interface QuickAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  tint: string;
  onPress: () => void;
}

function CardsScreen() {
  const colors = useColors();
  const { heroTopPad, tabBarClearance } = useScreenLayout();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
    retry: 1,
  });

  /* The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`. */
  const manual = useManualRefresh(refetch);

  const cards = data ?? [];

  /*
   * Which card the carousel is showing. Held here, not in the carousel, because
   * the quick-action row below is what needs it.
   *
   * `useCallback` is not cosmetic: `onActiveChange` is a dependency of the effect
   * inside the carousel that publishes the active card, so an inline arrow would
   * make that effect run on every render of this screen.
   */
  const [activeCard, setActiveCard] = useState<Card | undefined>(undefined);
  const onActiveChange = useCallback((card: Card | undefined) => setActiveCard(card), []);

  /*
   * What the customer owes on a reversed card withdrawal, if anything.
   *
   * Surfaced HERE, at the top of the Cards tab, because the restriction it describes blocks
   * transfers, card funding and further withdrawals — and without this the only signal was a
   * 403 on an action that worked yesterday, which reads as a bug or an accusation rather
   * than a balance to settle. The endpoint stays available while restricted, deliberately:
   * seeing the debt is the one thing the restriction must never block.
   */
  const recoveryQ = useQuery({
    queryKey: ['card-recovery'],
    queryFn: () => api.get<CardRecovery>('/api/cards/recovery'),
    retry: 1,
    // Cheap, and it must not be stale: it disappears the moment the debt is settled.
    staleTime: 15_000,
  });
  const recovery = recoveryQ.data;

  /*
   * Portfolio totals, per currency. Terminated cards are excluded: money on a
   * terminated card is not spendable, so counting it would overstate what the
   * customer actually has.
   */
  const totals = useMemo(() => {
    const live = cards.filter((c) => c.status !== 'terminated');
    const sum = (code: string) =>
      live
        .filter((c) => (c.currency ?? '').toUpperCase() === code)
        .reduce((acc, c) => acc + (typeof c.balance === 'string' ? parseFloat(c.balance) || 0 : c.balance ?? 0), 0);
    return {
      ngn: sum('NGN'),
      usd: sum('USD'),
      liveCount: live.length,
      activeCount: live.filter((c) => c.status === 'active').length,
      frozenCount: live.filter((c) => c.status === 'frozen').length,
    };
  }, [cards]);

  /*
   * The card the action row acts on.
   *
   * `activeCard` for all but the first frame — the carousel reports it from an
   * effect, so there is one render where it is still undefined and the fallback is
   * the card the carousel is already showing at index 0.
   */
  const target = activeCard ?? cards[0];

  /*
   * The row these belong to only renders when there is at least one card, so
   * `target` is always present by the time any of them can be pressed. The guard
   * is for the type, and it does NOTHING rather than falling through to
   * /create-card: the old handler did fall through, which meant a mistimed tap on
   * "Freeze" could open a card-creation flow.
   */
  const openTarget = (params?: Record<string, string>) => {
    if (!target) return;
    router.push({ pathname: '/card-detail', params: { cardId: target.cardId, ...params } });
  };

  /*
   * The freeze action names the state it will produce, from the server's derived
   * `state` rather than from raw `status`.
   *
   * `status === 'frozen'` covers both a freeze the customer applied and one
   * PulsePay imposed for unpaid fees, and only the first of those is theirs to
   * lift — so reading it here would offer "Unfreeze" for a freeze that the detail
   * screen then correctly refuses to lift.
   */
  const frozenByCustomer = target?.state === 'FROZEN_BY_CUSTOMER';

  const quickActions: QuickAction[] = [
    // The hero's floating pill said "New Card". It lives here now, and only here.
    { icon: 'plus', label: 'New Card', tint: colors.primary, onPress: () => router.push('/create-card') },
    { icon: 'arrow-down-left', label: 'Fund', tint: colors.credit, onPress: () => openTarget({ intent: 'fund' }) },
    /*
      Withdraw sits beside Fund because the detail screen no longer carries either.
      
      That screen exists to be READ — the number, the CVV, the billing address for a foreign
      checkout — and money movement does not belong directly under a revealed PAN. Moving Fund out
      without moving Withdraw with it would have left money on a card and no way to take it off, so
      both are here and both arrive at the same forms through `intent`.
    */
    { icon: 'arrow-up-right', label: 'Withdraw', tint: colors.warning, onPress: () => openTarget({ intent: 'withdraw' }) },
    {
      icon: frozenByCustomer ? 'play-circle' : 'pause-circle',
      label: frozenByCustomer ? 'Unfreeze' : 'Freeze',
      tint: '#3B82F6',
      onPress: () => openTarget(),
    },
    { icon: 'settings', label: 'Manage', tint: colors.warning, onPress: () => openTarget() },
  ];

  const hasCards = !isLoading && cards.length > 0;

  return (
    /*
      ── THE CARD SECTION IS HELD SHUT UNTIL THE TRANSACTION PIN IS ENTERED ──────────
      
      Requested directly: entering the card section must ask for the transaction PIN, for
      customers who have one. Wrapping the tab covers the whole section, not just this
      screen — `card-detail`, which is where the card number, the CVV and the spend controls
      live, is reachable ONLY from here (the two `router.push('/card-detail')` call sites
      above), so nothing behind the gate has an unguarded way in.
      
      PIN only, with no biometric option offered. `PinStepUp` supports one and it is
      deliberately not passed: the instruction was that the transaction PIN is what opens
      this, and Face ID is the app-lock convenience the PIN is meant to sit above.
      
      See `SectionPinGate` for why this is a privacy screen rather than a security boundary,
      and why the server gates on `/reveal`, `/fund`, `/withdraw` and terminate remain the
      things actually protecting the data.
    */
    <SectionPinGate
      title="Your cards are protected"
      /*
        One short line. It was "…your card numbers, balances and spending controls.", which wrapped to
        three lines on a normal handset and, stacked under both the ENTER PIN header and the title, was
        what squeezed the copy block until it clipped. It still names what the PIN protects — the
        anti-phishing requirement `cardSectionPinGate.test.ts` pins — just without the third clause.
      */
      summary="Enter your transaction PIN to see your card numbers and balances."
    >
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        A ScrollView, where this was a vertical FlatList whose entire chrome lived
        in `ListHeaderComponent`. The cards are now paged sideways by
        `CardCarousel`, which owns its own horizontal list — so the outer container
        has a handful of fixed children and nothing left to virtualise.

        The tab bar clearance stays on `contentContainerStyle`. It belongs to the
        content, not to a sibling view: as a sibling it shortened the scroll area
        instead of padding it, and the last row stayed under the absolutely
        positioned bar.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={{ paddingBottom: tabBarClearance }}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={manual.refreshing}
            onRefresh={manual.onRefresh}
            tintColor={colors.primary}
          />
        }
      >
        {/* ── Hero ── */}
        <LinearGradient
          colors={['#232E42', '#161D2B', '#0E121C']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[styles.hero, { paddingTop: heroTopPad }]}
        >
          <View>
            <Text style={styles.heroTitle}>Your Cards</Text>
            <Text style={styles.heroSub}>Premium virtual cards</Text>
          </View>

          {hasCards && (
            <>
              {/*
                ── PORTFOLIO VALUE ────────────────────────────────────────────
                Was two figures side by side, separated by a hairline, with both
                captions at 9.5pt in white at 35% alpha and the section label at
                40%. On a dark gradient in daylight those captions are not low
                contrast, they are absent — about 2.1:1 against the mid stop,
                where AA for small text is 4.5:1. So the largest number on the
                screen sat above a caption that could not be read to tell you
                what currency it was in.

                Rebuilt as a panel with its own fill and border, which is what
                "elevated" means when a drop shadow is invisible against a dark
                background: the surface is lighter than what it sits on and has an
                edge. Inside it, NGN is the primary figure and USD is a labelled
                secondary row beneath a full-width rule, rather than a second
                figure competing with the first across a 20pt gap. Every caption
                is now at 62% or above.
              */}
              <View style={styles.portfolioPanel}>
                <Text style={styles.portfolioLabel}>PORTFOLIO VALUE</Text>

                <Text style={styles.portfolioNgn} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
                  {formatCardAmount(totals.ngn, 'NGN')}
                </Text>
                <Text style={styles.portfolioCaption}>Nigerian Naira</Text>

                <View style={styles.portfolioRule} />

                <View style={styles.portfolioSecondary}>
                  <Text style={styles.portfolioCaption}>US Dollar</Text>
                  <Text style={styles.portfolioUsd}>{formatCardAmount(totals.usd, 'USD')}</Text>
                </View>
              </View>

              <View style={styles.pillRow}>
                <View style={styles.pill}>
                  <Feather name="credit-card" size={11} color="rgba(255,255,255,0.72)" />
                  <Text style={styles.pillText}>
                    {totals.liveCount} card{totals.liveCount === 1 ? '' : 's'}
                  </Text>
                </View>
                {totals.activeCount > 0 && (
                  <View style={[styles.pill, { backgroundColor: `${colors.success}22`, borderColor: `${colors.success}44` }]}>
                    <Feather name="check-circle" size={11} color={colors.success} />
                    <Text style={[styles.pillText, { color: colors.success }]}>{totals.activeCount} active</Text>
                  </View>
                )}
                {totals.frozenCount > 0 && (
                  <View style={[styles.pill, { backgroundColor: 'rgba(59,130,246,0.18)', borderColor: 'rgba(59,130,246,0.35)' }]}>
                    <Feather name="pause-circle" size={11} color="#60A5FA" />
                    <Text style={[styles.pillText, { color: '#93C5FD' }]}>{totals.frozenCount} frozen</Text>
                  </View>
                )}
              </View>
            </>
          )}
        </LinearGradient>

        {/*
          An outstanding reversed withdrawal. Above the cards and the actions,
          because two of those actions are the things it blocks.
        */}
        {recovery?.restricted ? (
          <View style={styles.recoveryWrap}>
            <Banner
              tone="warning"
              title={`${formatCardAmount(recovery.outstandingNgn, 'NGN')} to settle`}
              message={
                'A card withdrawal was reversed after it had been paid to your wallet. ' +
                'Outgoing payments are paused until it is settled — add money and we will recover it ' +
                'automatically, then everything returns to normal.'
              }
            />
          </View>
        ) : null}

        {/*
          ── Cards, then the actions that act on them ──
          The carousel comes BEFORE the quick actions, where the previous stack
          came after. That ordering is the whole reason the actions can be trusted
          to mean the active card: "Fund" sitting directly under one card face
          reads as funding that card, and it now does.
        */}
        {hasCards && (
          <>
            <CardCarousel
              cards={cards}
              onActiveChange={onActiveChange}
              onPressCard={(card) =>
                // cardId (external UUID) — used for API subroutes
                router.push({ pathname: '/card-detail', params: { cardId: card.cardId } })
              }
            />

            <View style={styles.actionsRow}>
              {quickActions.map((a) => (
                <TouchableOpacity
                  key={a.label}
                  style={[styles.actionItem, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}
                  onPress={a.onPress}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel={a.label}
                >
                  <View style={[styles.actionIcon, { backgroundColor: `${a.tint}1A` }]}>
                    <Feather name={a.icon} size={16} color={a.tint} />
                  </View>
                  <Text style={[styles.actionLabel, { color: colors.mutedForeground }]} numberOfLines={1}>
                    {a.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </>
        )}

        {isLoading ? <ActivityIndicator style={styles.loader} color={colors.primary} /> : null}

        {!isLoading && cards.length === 0 ? (
          <View style={styles.empty}>
            <Feather name="credit-card" size={48} color={colors.mutedForeground} />
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No cards yet</Text>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              Create a virtual card to shop online
            </Text>
            <TouchableOpacity
              style={[styles.createBtn, { backgroundColor: colors.primaryFill, borderRadius: colors.radius }]}
              onPress={() => router.push('/create-card')}
            >
              <Text style={styles.createBtnText}>Create Card</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </ScrollView>
    </View>
    </SectionPinGate>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  hero: {
    paddingHorizontal: 20,
    paddingBottom: 22,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    gap: 16,
  },
  heroTitle: { fontFamily: 'Outfit_700Bold', fontSize: 21, color: '#FFFFFF', letterSpacing: -0.3 },
  // 0.55 → 0.68. Still clearly secondary to the title, but readable in daylight.
  heroSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, color: 'rgba(255,255,255,0.68)', marginTop: 2 },

  /*
   * The elevated surface. A shadow does nothing against a near-black gradient, so
   * elevation is carried by a lighter fill plus a defined edge — the same way the
   * pills below it read as sitting on the hero rather than in it.
   */
  portfolioPanel: {
    backgroundColor: 'rgba(255,255,255,0.07)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
    borderRadius: 20,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 14,
    gap: 4,
  },
  portfolioLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 10,
    letterSpacing: 1.4,
    // 0.4 → 0.7. This is the label that says what the number underneath means.
    color: 'rgba(255,255,255,0.7)',
    marginBottom: 2,
  },
  /*
   * 30pt, and it shrinks rather than wrapping. A portfolio in the tens of millions
   * of naira is thirteen glyphs plus separators and a currency sign; at a fixed
   * size that wraps onto a second line and pushes the rule and the USD row down
   * out of the panel.
   */
  portfolioNgn: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, color: '#FFFFFF', letterSpacing: -0.6 },
  portfolioCaption: {
    fontFamily: 'PlusJakartaSans_500Medium',
    // 9.5 → 11, and sentence case rather than letter-spaced caps. At 9.5pt with
    // 0.8 tracking these were decorative; they carry the currency, so they are
    // not decorative.
    fontSize: 11,
    color: 'rgba(255,255,255,0.62)',
  },
  // Full width, so the two currencies are separated rather than adjacent.
  portfolioRule: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(255,255,255,0.16)',
    marginTop: 12,
    marginBottom: 10,
  },
  portfolioSecondary: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  portfolioUsd: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 18, color: 'rgba(255,255,255,0.95)' },

  pillRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  pillText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11, color: 'rgba(255,255,255,0.88)' },

  recoveryWrap: { paddingHorizontal: 16, paddingTop: 14 },
  actionsRow: { flexDirection: 'row', gap: 10, paddingHorizontal: 20, paddingTop: 20, paddingBottom: 4 },
  actionItem: {
    flex: 1,
    alignItems: 'center',
    gap: 6,
    paddingVertical: 12,
    // 6pt of horizontal padding rather than none: "Unfreeze" is the longest label
    // and needs the row to give it room instead of squeezing it into the icon.
    paddingHorizontal: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionIcon: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  actionLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11 },
  loader: { marginTop: 40 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 50, paddingHorizontal: 32 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  createBtn: { marginTop: 8, paddingHorizontal: 24, paddingVertical: 12 },
  createBtnText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, color: '#fff' },
});

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function CardsScreenRoute() {
  return <CardsScreen key={useScreenInstance(CARD_SECTION_ROUTES)} />;
}
