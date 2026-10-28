import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useFocusEffect } from 'expo-router';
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

/**
 * A primary action, as a filled pill directly beneath the carousel.
 *
 * There are exactly three, and they are the three things somebody opens this tab to DO: put money
 * on the card, take money off it, stop it being used. Everything else is management and belongs in
 * the list below.
 *
 * `emphasis` drives contrast rather than a colour prop. The previous row rendered every label in
 * `mutedForeground` on a card background — five identical low-contrast tiles, so nothing read as the
 * main action and the labels themselves were hard to read.
 */
interface PillAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  emphasis: 'primary' | 'standard';
  onPress: () => void;
}

/**
 * A management row. Full-width, labelled in words, with a chevron.
 *
 * This replaces a five-icon grid whose labels were truncated to fit — "Card Transaction History"
 * cannot be rendered under a 16px icon in a fifth of the screen width, and abbreviating it to
 * "History" or clipping it to "Card Transact…" is how an app stops looking like a bank. A list has
 * as much room as the label needs.
 */
interface ManageAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  hint: string;
  onPress: () => void;
}

function CardsScreen() {
  const colors = useColors();
  // The hero is dark in both themes, so the status bar is light while this tab is in front.
  useFocusEffect(
    useCallback(() => {
      const entry = StatusBar.pushStackEntry({ barStyle: 'light-content', animated: true });
      const restore = () => StatusBar.popStackEntry(entry);
      return restore;
    }, []),
  );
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
  const targetPending = target?.status === 'pending';
  const hasPendingCard = cards.some((card) => card.status === 'pending');

  /*
   * The row these belong to only renders when there is at least one card, so
   * `target` is always present by the time any of them can be pressed. The guard
   * is for the type, and it does NOTHING rather than falling through to
   * /create-card: the old handler did fall through, which meant a mistimed tap on
   * "Freeze" could open a card-creation flow.
   */
  const openTarget = (params?: Record<string, string>) => {
    if (!target || target.status === 'pending') return;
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

  /*
    ── The three primary actions ──────────────────────────────────────────────
    
    Money on, money off, and stop the card. Directly beneath the carousel, so each one reads as
    acting on the card face above it — which it does.
    
    "Add Money" rather than "Fund": funding is what the ledger does, adding money is what the
    customer does. Both money actions arrive at the detail screen's forms through `intent`, because
    that screen exists to be READ — the number, the CVV, the billing address for a foreign checkout —
    and money movement does not belong directly under a revealed PAN.
  */
  const pillActions: PillAction[] = [
    { icon: 'plus', label: 'Add Money', emphasis: 'primary', onPress: () => openTarget({ intent: 'fund' }) },
    { icon: 'arrow-up-right', label: 'Withdraw', emphasis: 'standard', onPress: () => openTarget({ intent: 'withdraw' }) },
    {
      /*
        Named for the direction it will produce, from the server's derived `state`. Reading raw
        `status` here would offer "Unfreeze" for a freeze PulsePay imposed, which the detail screen
        then correctly refuses to lift.
      */
      icon: frozenByCustomer ? 'play-circle' : 'pause-circle',
      label: frozenByCustomer ? 'Unfreeze' : 'Freeze',
      emphasis: 'standard',
      onPress: () => openTarget(),
    },
  ];

  /*
    ── Management ─────────────────────────────────────────────────────────────
    
    Three rows, each to a DIFFERENT place. The grid this replaces had "Freeze" and "Manage" both
    landing on the detail screen in the identical state — two controls for one outcome, which is the
    duplication the tab was rebuilt to remove, and it had crept back.
  */
  const manageActions: ManageAction[] = [
    {
      /*
        Straight into the PIN or biometric gate, then the revealed number, CVV, expiry and — for a
        dollar card — the billing address. Unchanged behaviour: the same reveal the detail screen has
        always had, reachable in one tap instead of two.
      */
      icon: 'eye',
      label: 'Card Details',
      hint: 'Number, CVV and expiry — asks for your PIN',
      onPress: () => openTarget({ intent: 'reveal' }),
    },
    {
      icon: 'list',
      label: 'Transactions',
      hint: 'Everything this card was spent on',
      onPress: () => openTarget({ intent: 'transactions' }),
    },
    {
      icon: 'settings',
      label: 'Settings',
      hint: 'Card PIN, limits, online payments, merchants',
      onPress: () => openTarget({ intent: 'settings' }),
    },
    {
      // The hero's floating pill said "New Card". It lives here now, and only here.
      icon: 'plus-circle',
      label: 'Request New Card',
      hint: 'Naira or dollar',
      onPress: () => router.push('/create-card'),
    },
  ];

  const visibleManageActions = hasPendingCard
    ? manageActions.filter((action) => action.label !== 'Request New Card')
    : manageActions;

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
              {/*
                ── The portfolio dashboard is gone ────────────────────────────
                
                It summed every card into a naira total and a dollar total, above a carousel of
                individual cards. Two problems with that on this screen.
                
                It answered a question nobody was asking here: the balance that matters when you are
                looking at one card face is THAT card's, and the total across all of them told you
                nothing you could act on. And it was the largest number on the screen, so it read as
                the balance of the card underneath it — which it was not.
                
                Replaced by an available-balance strip directly beneath the carousel, which moves
                with the card and always describes the one you are looking at.
              */}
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

            {/*
              ── The balance of the card you are looking at ───────────────────
              
              Directly beneath the carousel and above the actions, so it reads as belonging to the
              card face above it — and it does, because it moves with the active card. The portfolio
              total it replaces was a sum across every card, sitting where it looked like the balance
              of whichever card happened to be on screen.
            */}
            {targetPending && (
              <View style={[styles.balanceStrip, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {target?.issuanceOperatorActionRequired
                  ? <Feather name="alert-triangle" size={18} color={colors.primary} />
                  : <ActivityIndicator size="small" color={colors.primary} />}
                <Text style={[styles.balanceStripLabel, { color: colors.foreground, flex: 1 }]}>
                  {target?.issuanceMessage ?? 'This card is still being issued. Actions stay unavailable while the server finishes; creating another card will not speed it up.'}
                </Text>
              </View>
            )}

            {!!target && (
              <View
                style={[styles.balanceStrip, { backgroundColor: colors.card, borderColor: colors.border }]}
                testID="card-available-balance"
              >
                <Text style={[styles.balanceStripLabel, { color: colors.mutedForeground }]}>
                  Available balance
                </Text>
                <Text
                  style={[styles.balanceStripValue, { color: colors.foreground }]}
                  /*
                   * Shrinks a long amount rather than clipping it — the same treatment the portfolio
                   * figure had, and the only place on this tab where that is the right behaviour,
                   * because a truncated balance is worse than a small one.
                   */
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                >
                  {formatCardAmount(
                    typeof target.balance === 'string' ? parseFloat(target.balance) || 0 : target.balance ?? 0,
                    target.currency,
                  )}
                </Text>
              </View>
            )}

            {/*
              ── Primary actions, as pills ────────────────────────────────────
              
              Filled, so they read as things to press. The row they replace used five tiles with
              `mutedForeground` labels on a card background — every action identical in weight, so
              nothing looked primary, and the labels were the lowest-contrast text on the screen.
              
              No `numberOfLines` anywhere in here. A label that has to be clipped to fit is a label
              that was never going to be read, and "Add Money" clipped to "Add Mo…" is how an app
              stops looking like a bank. The pills flex to their content instead.
            */}
            <View style={styles.primaryActionRow}>
              {pillActions.map((a) => {
                const filled = a.emphasis === 'primary';
                return (
                  <TouchableOpacity
                    key={a.label}
                    disabled={targetPending}
                    style={[
                      styles.primaryAction,
                      targetPending ? { opacity: 0.45 } : null,
                      filled
                        ? { backgroundColor: colors.primary, borderColor: colors.primary }
                        : { backgroundColor: colors.card, borderColor: colors.border },
                    ]}
                    onPress={a.onPress}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityLabel={a.label}
                    testID={`card-action-${a.label.toLowerCase().replace(/\s+/g, '-')}`}
                  >
                    <Feather
                      name={a.icon}
                      size={15}
                      color={filled ? colors.primaryForeground : colors.foreground}
                    />
                    <Text
                      style={[
                        styles.primaryActionLabel,
                        { color: filled ? colors.primaryForeground : colors.foreground },
                      ]}
                    >
                      {a.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {/*
              ── Management, as a list ────────────────────────────────────────
              
              Full-width rows with the label written out in words. "Card Transaction History" cannot
              be rendered under a 16px icon in a fifth of the screen width; a list has as much room
              as the label needs, and each row can say what it leads to.
            */}
            <View
              style={[styles.manageList, { backgroundColor: colors.card, borderColor: colors.border }]}
            >
              {visibleManageActions.map((a, i) => (
                <TouchableOpacity
                  key={a.label}
                  disabled={targetPending}
                  style={[
                    styles.manageRow,
                    targetPending ? { opacity: 0.45 } : null,
                    i > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border } : null,
                  ]}
                  onPress={a.onPress}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={a.label}
                  testID={`card-manage-${a.label.toLowerCase().replace(/[^a-z]+/g, '-')}`}
                >
                  <View style={[styles.manageIcon, { backgroundColor: `${colors.primary}14` }]}>
                    <Feather name={a.icon} size={16} color={colors.primary} />
                  </View>
                  <View style={styles.manageText}>
                    <Text style={[styles.manageLabel, { color: colors.foreground }]}>{a.label}</Text>
                    <Text style={[styles.manageHint, { color: colors.mutedForeground }]}>{a.hint}</Text>
                  </View>
                  <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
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
  heroTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 21, color: '#FFFFFF', letterSpacing: 0 },
  // 0.55 → 0.68. Still clearly secondary to the title, but readable in daylight.
  heroSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, color: 'rgba(255,255,255,0.68)', marginTop: 2 },

  /*
   * The elevated surface. A shadow does nothing against a near-black gradient, so
   * elevation is carried by a lighter fill plus a defined edge — the same way the
   * pills below it read as sitting on the hero rather than in it.
   */
  /*
   * 30pt, and it shrinks rather than wrapping. A portfolio in the tens of millions
   * of naira is thirteen glyphs plus separators and a currency sign; at a fixed
   * size that wraps onto a second line and pushes the rule and the USD row down
   * out of the panel.
   */
  // Full width, so the two currencies are separated rather than adjacent.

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
  /*
   * ── The primary pills ──────────────────────────────────────────────────────
   *
   * `flex: 1` with `flexShrink` left alone and NO `numberOfLines` on the label: the row divides the
   * width evenly and each pill is tall enough for its text. The grid this replaces had to add
   * horizontal padding to stop "Unfreeze" being squeezed into its icon — a sign the layout was
   * fighting the labels rather than fitting them.
   *
   * `pillRow` keeps `flexWrap`, so a longer label set (or a large accessibility font) moves a pill
   * onto a second line instead of clipping it.
   */
  /*
   * ── The available-balance strip ────────────────────────────────────────────
   *
   * A row, not a panel. It carries one figure and one label, and the card face directly above it is
   * already the visual anchor — a second bordered panel competing with it is what the portfolio
   * dashboard was doing wrong.
   */
  balanceStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginHorizontal: 20,
    marginTop: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  balanceStripLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  // `flexShrink` so a long amount shrinks inside the row rather than pushing the label out of it.
  balanceStripValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 22, flexShrink: 1 },
  primaryActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 4,
  },
  primaryAction: {
    flexGrow: 1,
    flexBasis: 0,
    minWidth: 104,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 13,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  primaryActionLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  /* ── The management list ─────────────────────────────────────────────────── */
  manageList: {
    marginHorizontal: 20,
    marginTop: 16,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  manageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  manageIcon: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  // `flex: 1` so the label and hint take the room the chevron does not, and wrap rather than clip.
  manageText: { flex: 1, gap: 2 },
  manageLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  manageHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
  loader: { marginTop: 40 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 50, paddingHorizontal: 32 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  createBtn: { marginTop: 8, paddingHorizontal: 24, paddingVertical: 12 },
  createBtnText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, color: '#fff' },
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
