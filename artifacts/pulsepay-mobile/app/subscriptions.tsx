import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { Button } from '@/components/Button';
import { api, formatDate, formatNaira } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { SUBSCRIPTIONS_SECTION_ROUTES } from '@/lib/screenInstanceLogic';
import {
  frequencyLabel,
  subscriptionChargeDisplay,
  subscriptionStatusPresentation,
  subscriptionTitle,
  SUBSCRIPTION_SETUP_ROUTES,
  type Subscription,
  type SubscriptionTone,
} from '@/lib/subscriptionsLogic';

function toneColor(tone: SubscriptionTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'success') return colors.success;
  if (tone === 'warning') return colors.warning;
  if (tone === 'destructive') return colors.destructive;
  return colors.mutedForeground;
}

const SUBS_KEY = ['subscriptions'] as const;

function SubscriptionsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const [showCreate, setShowCreate] = useState(false);

  /*
   * A recurring charge a merchant makes against one of the customer's virtual cards.
   *
   * Shaped by `GET /api/subscriptions/card-merchants`. `lastAmount` is a STRING because the
   * server keeps the stored numeric precision rather than passing it through a float —
   * card amounts are numeric(10,4) and a USD charge of 9.9900 must not become 9.99 on the
   * way here and then round differently on the way back.
   */
  type CardMerchantSubscription = {
    merchantKey: string;
    label: string;
    logoUrl: string | null;
    cardId: string | null;
    currency: string;
    lastAmount: string;
    lastChargedAt: string | null;
    chargeCount: number;
    reason: string | null;
  };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: SUBS_KEY,
    queryFn: () => api.get<Subscription[]>('/api/subscriptions'),
    retry: 1,
  });

  /* The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`. */
  const manual = useManualRefresh(refetch);

  const subs = useMemo(() => data ?? [], [data]);

  /*
   * Recurring charges on the customer's virtual cards — Netflix, Spotify and the like.
   *
   * A SEPARATE query and a separate section, deliberately, because these are not the same
   * kind of thing as the list above. Those are commitments PulsePay bills: we hold the
   * schedule, we debit the wallet, and the customer can cancel them because we are the one
   * charging. These are charges a third party makes against a card — Netflix owns the
   * mandate, we were never told a next-payment date, and we cannot stop it.
   *
   * Merging them into one list would produce a screen where some rows can be cancelled and
   * others cannot, distinguishable only by inspecting their fields, and the obvious UI for
   * that is a cancel button that silently does nothing on half of them.
   *
   * Failure is silent: a customer with no virtual card gets an empty list, and the section
   * simply does not render. It must never take the wallet subscriptions down with it.
   */
  const cardSubsQ = useQuery({
    queryKey: ['subscriptions', 'card-merchants'],
    queryFn: () =>
      api.get<{ merchants: CardMerchantSubscription[] }>('/api/subscriptions/card-merchants'),
    retry: 1,
    staleTime: 5 * 60 * 1000,
  });
  const cardSubs = useMemo(() => cardSubsQ.data?.merchants ?? [], [cardSubsQ.data]);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Subscriptions"
        subtitle="Manage your recurring payments"
        right={
          <TouchableOpacity
            onPress={() => setShowCreate(true)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Automate a bill"
            style={[styles.addBtn, { backgroundColor: colors.primaryFill }]}
          >
            <Feather name="plus" size={20} color={colors.primaryForeground} />
          </TouchableOpacity>
        }
      />

      <FlatList
        data={subs}
        keyExtractor={(s) => String(s.id)}
        contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
        onRefresh={manual.onRefresh}
        refreshing={manual.refreshing}
        ItemSeparatorComponent={() => <View style={{ height: 12 }} />}
        renderItem={({ item }) => {
          const status = subscriptionStatusPresentation(item);
          const tone = toneColor(status.tone, colors);
          const charge = subscriptionChargeDisplay(item, formatNaira);
          return (
            <TouchableOpacity
              style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
              onPress={() =>
                router.push({ pathname: '/subscription-detail', params: { id: String(item.id) } })
              }
              accessibilityRole="button"
            >
              <View style={[styles.cardStripe, { backgroundColor: tone }]} />
              <View style={styles.cardBody}>
                <View style={styles.cardTop}>
                  <View style={{ flex: 1 }}>
                    {/*
                      The server's cleaned title when it sent one, else `name` cleaned locally.
                      "DStv DStv Padi" was reaching this row verbatim.
                    */}
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
                      {subscriptionTitle(item)}
                    </Text>
                    <Text style={[styles.freq, { color: colors.mutedForeground }]}>
                      {frequencyLabel(item.frequency)}
                    </Text>
                  </View>
                  <View style={[styles.badge, { backgroundColor: `${tone}18` }]}>
                    <Text style={[styles.badgeText, { color: tone }]}>{status.label}</Text>
                  </View>
                </View>
                <View style={styles.cardBottom}>
                  {/*
                    The total the wallet will actually be debited, not the stored package price.

                    This showed `item.amount` — ₦4,400.00 — while the billing history on the detail
                    screen showed ₦4,600.00 for the same subscription. Both figures were real: the
                    stored amount is the PACKAGE price and the charge adds the convenience fee. The
                    two are not reconciled into one number (that would either hide a fee the
                    customer paid or misstate the package price); each is named instead, and the
                    caption below carries the breakdown.

                    Falls back to exactly this row's previous behaviour when the server sends no fee
                    fields — an older server, or a fee of zero — with no caption at all rather than
                    an empty line. See `subscriptionChargeDisplay`.
                  */}
                  <Text style={[styles.amount, { color: colors.foreground }]}>{charge.headline}</Text>
                  <Text style={[styles.next, { color: colors.mutedForeground }]}>
                    Next: {formatDate(item.nextPaymentDate)}
                  </Text>
                </View>
                {charge.caption && (
                  <Text
                    style={[styles.chargeBreakdown, { color: colors.mutedForeground }]}
                    numberOfLines={1}
                  >
                    {charge.caption}
                  </Text>
                )}
              </View>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          );
        }}
        /*
          Card subscriptions go in the FOOTER, under the wallet ones.
          
          Below rather than above because the list above is the one the customer can act on
          — these are informational. Rendered as a footer of the same FlatList rather than in
          a second scroll view so there is one scroll position and one pull-to-refresh.
        */
        ListFooterComponent={
          cardSubs.length > 0 ? (
            <View style={styles.cardSubsSection}>
              <View style={styles.cardSubsHead}>
                <Text style={[styles.sectionTitle, { color: colors.foreground }]}>On your cards</Text>
                <View style={[styles.trackedPill, { backgroundColor: colors.muted }]}>
                  <Feather name="eye" size={11} color={colors.mutedForeground} />
                  <Text style={[styles.trackedPillText, { color: colors.mutedForeground }]}>Tracked</Text>
                </View>
              </View>
              {/*
                Says plainly what PulsePay can and cannot do about these. Without this line
                the section reads as a list of things the app will manage, and the first
                thing a customer will look for is a cancel button that cannot exist.
              */}
              <Text style={[styles.cardSubsHint, { color: colors.mutedForeground }]}>
                Charges these merchants make against your card. To stop one, cancel it with the
                merchant — or freeze the card from Cards.
              </Text>

              {cardSubs.map((m) => (
                <View
                  key={m.merchantKey}
                  style={[styles.cardSubRow, { backgroundColor: colors.card, borderColor: colors.border }]}
                >
                  {/*
                    The merchant's own logo when the resolver has found one, and its initial
                    when it has not — never an empty square, which reads as a broken image.
                  */}
                  {m.logoUrl ? (
                    <Image source={{ uri: m.logoUrl }} style={styles.cardSubLogo} contentFit="contain" />
                  ) : (
                    <View style={[styles.cardSubLogo, styles.cardSubLogoFallback, { backgroundColor: colors.muted }]}>
                      <Text style={[styles.cardSubInitial, { color: colors.mutedForeground }]}>
                        {(m.label || '?').trim().charAt(0).toUpperCase()}
                      </Text>
                    </View>
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
                      {m.label}
                    </Text>
                    <Text style={[styles.freq, { color: colors.mutedForeground }]} numberOfLines={1}>
                      {m.chargeCount > 1 ? `${m.chargeCount} charges` : 'Seen once'}
                      {m.lastChargedAt ? ` · last ${formatDate(m.lastChargedAt)}` : ''}
                    </Text>
                  </View>
                  <Text style={[styles.amount, { color: colors.foreground }]}>
                    {m.currency === 'NGN'
                      ? formatNaira(Number(m.lastAmount))
                      : `${m.currency} ${Number(m.lastAmount).toFixed(2)}`}
                  </Text>
                </View>
              ))}
            </View>
          ) : null
        }
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : isError ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Couldn't load subscriptions</Text>
              <TouchableOpacity onPress={() => refetch()}>
                <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.empty}>
              <Feather name="zap" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No subscriptions yet</Text>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                Have PulsePay pay a bill for you on repeat — airtime, data, cable TV or
                electricity.
              </Text>
              <Button title="Automate a bill" onPress={() => setShowCreate(true)} style={{ marginTop: 6 }} />
            </View>
          )
        }
      />

      <SetUpSubscriptionSheet visible={showCreate} onClose={() => setShowCreate(false)} />
    </View>
  );
}

/**
 * Choose which bill to automate.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this replaces
 *
 * A form. Its first field was a `TextInput` placeholdered "Netflix, Spotify, rent…", then an
 * amount, a frequency and a start date — and it posted no biller fields at all.
 *
 * So every subscription created here had `billerKind = null`, and the biller charges such a
 * subscription with `toWalletId: null` and vends nothing. PulsePay cannot pay Netflix. The form
 * took money on a schedule and bought nothing with it, and the copy underneath it — "Track a
 * recurring payment. We'll deduct it automatically." — described that accurately without anybody
 * noticing what it meant.
 *
 * ## Why a chooser rather than a bigger form
 *
 * The flow a recurring bill needs is provider → package → account number → schedule, and those
 * screens already exist, one per biller. They hold the live catalogue, the authoritative price, the
 * name lookup that confirms a meter or smartcard belongs to who the customer thinks it does, the
 * PIN step-up and the fraud controls — and each already ends in an auto-renew toggle whose
 * frequency IS the schedule.
 *
 * Rebuilding four provider pickers here would be a second, unaudited description of the same
 * purchase, and the second one drifts. This screen manages subscriptions; the bill screens create
 * them.
 */
function SetUpSubscriptionSheet({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const colors = useColors();
  /*
   * The sheet reserves its own bottom clearance. It is drawn by a full-screen Modal, so it overlays
   * the tab bar and the only thing beneath it is the system navigation — which the hardcoded 34 it
   * used to carry did not clear on Android.
   */
  const { bottomPad } = useScreenLayout();

  return (
    <Modal visible={visible} transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.sheetFill}>
        <TouchableOpacity style={styles.sheetScrim} onPress={onClose} accessibilityLabel="Dismiss" />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: bottomPad + SHEET_BOTTOM_BREATHING_ROOM,
            },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={[styles.modalTitle, { color: colors.foreground }]}>Automate a bill</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
              <Feather name="x" size={22} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {/*
            Says what happens next, because tapping a row leaves this screen. Without it the
            navigation reads as the app losing the customer's place.
          */}
          {/*
            Says what happens next, and — since the schedule-only option exists — that paying today
            is a CHOICE rather than the price of setting one up. The previous wording ("switch on
            auto-renew before you pay") described the only flow there was, and reading it was how a
            customer concluded that scheduling for next month was impossible. It was.
          */}
          <Text style={[styles.sheetIntro, { color: colors.mutedForeground }]}>
            Pick what you want paid on repeat. You will choose the package and enter the number on
            the next screen, then switch on auto-renew and choose whether the first payment is today
            or next month.
          </Text>

          {SUBSCRIPTION_SETUP_ROUTES.map((option) => (
            <TouchableOpacity
              key={option.kind}
              onPress={() => {
                onClose();
                /*
                 * Carry the INTENT, not just the destination.
                 *
                 * A customer who taps "Cable TV" in a sheet titled "Automate a bill" has already
                 * said what they want. Without this they landed on a bill screen whose button said
                 * "Pay", with the auto-renew switch hidden until a package was chosen and then
                 * below the fold under a long package list — so the thing they came for was
                 * invisible and the thing they did not ask for was the primary action. That is why
                 * the report kept coming back as "it doesn't work, instead I pay immediately".
                 *
                 * The screen reads this and arrives already set up to schedule.
                 */
                /*
                 * A FRESH value each time, not a constant '1'.
                 *
                 * The bill screen seeds its auto-renew state from this param, and `useState` reads
                 * its initial value exactly once per mount. `/cable` can already be mounted — a
                 * customer who visited it earlier in the session, then came back here and tapped
                 * "Cable TV", got the screen they had already opened with its state captured from a
                 * visit that carried no intent. So the sheet appeared to do nothing: the button
                 * still said "Pay" and the checkout sheet still opened.
                 *
                 * A changing value makes the param itself the signal, so the effect that applies it
                 * re-runs on every arrival regardless of whether the screen was reused or the params
                 * happened to land after the first render.
                 */
                router.push({ pathname: option.route as any, params: { automate: String(Date.now()) } });
              }}
              style={[styles.setupRow, { borderColor: colors.border, backgroundColor: colors.card }]}
              accessibilityRole="button"
              accessibilityLabel={`${option.label}. ${option.detail}`}
              testID={`setup-subscription-${option.kind}`}
            >
              <View style={[styles.setupIcon, { backgroundColor: colors.primaryFill }]}>
                <Feather name={option.icon as any} size={18} color={colors.primaryForeground} />
              </View>
              <View style={styles.flex}>
                <Text style={[styles.setupLabel, { color: colors.foreground }]}>{option.label}</Text>
                <Text style={[styles.setupDetail, { color: colors.mutedForeground }]}>{option.detail}</Text>
              </View>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          ))}

          {/*
            The one thing a customer cannot do from here, stated rather than left to be discovered.
            Netflix and Spotify bill a CARD, not the wallet — those appear in the "Tracked" section
            of this screen when they charge a PulsePay card, and PulsePay does not hold the mandate
            for them. Saying so is what stops the removal of the free-text field reading as a
            capability that was taken away.
          */}
          <Text style={[styles.sheetFoot, { color: colors.mutedForeground }]}>
            Netflix, Spotify and other card subscriptions are billed by the merchant to your card.
            They show under "On your cards" below once they charge.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  /* ── "Automate a bill" sheet ─────────────────────────────────────────────── */
  sheetFill: { flex: 1, justifyContent: 'flex-end' },
  sheetScrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  /*
   * No `paddingBottom` here on purpose — it is applied per device at the call site.
   *
   * It was `34`, the iPhone home-indicator height, so on Android's three-button navigation (inset
   * around 48dp) the closing paragraph sat under the back/home/recents buttons. See
   * SHEET_BOTTOM_BREATHING_ROOM in lib/layout.ts.
   */
  sheet: { borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 20, gap: 10 },
  sheetIntro: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginBottom: 4 },
  sheetFoot: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: 6 },
  setupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  setupIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  setupLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  setupDetail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  addBtn: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  /* ── Card subscriptions (informational) ──────────────────────────────────── */
  cardSubsSection: { marginTop: 28, gap: 10 },
  cardSubsHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  /* "Tracked", not "Managed" — the word has to match what the app can actually do. */
  trackedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  trackedPillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5 },
  cardSubsHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  cardSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cardSubLogo: { width: 38, height: 38, borderRadius: 11 },
  cardSubLogoFallback: { alignItems: 'center', justifyContent: 'center' },
  cardSubInitial: { fontFamily: 'Outfit_700Bold', fontSize: 16 },

  card: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
    paddingRight: 12,
  },
  cardStripe: { width: 4, alignSelf: 'stretch' },
  cardBody: { flex: 1, padding: 14, gap: 12 },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  name: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, textTransform: 'capitalize' },
  freq: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  badge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11 },
  cardBottom: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' },
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, letterSpacing: -0.3 },
  next: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  /*
   * The breakdown under the amount — "Expected: ₦4,400.00 package + ₦200.00 fee".
   *
   * Smaller and lighter than `next` on purpose: it annotates the figure above it rather than
   * competing with it, and it is only rendered when there is genuinely a fee to declare.
   */
  chargeBreakdown: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 4 },
  loader: { marginTop: 60 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 70, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  // Modal
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 18, gap: 12 },
  modalHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  modalTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  modalSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  field: { gap: 6 },
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  input: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 50,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  /*
   * `amountRow`, `naira` and `amountInput` were removed with the hand-rolled field they
   * styled. Left behind they would be the template the next amount field on this screen gets
   * copied from, which is how there came to be one per screen in the first place.
   */
  chargeNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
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
export default function SubscriptionsScreenRoute() {
  // The section, so opening a subscription and coming back keeps the list where it was. Same defect
  // and same remedy as the transactions list. See SUBSCRIPTIONS_SECTION_ROUTES.
  return <SubscriptionsScreen key={useScreenInstance(SUBSCRIPTIONS_SECTION_ROUTES)} />;
}
