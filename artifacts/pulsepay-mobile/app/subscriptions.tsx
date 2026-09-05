import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { CurrencyInput } from '@/components/CurrencyInput';
import { SelectField } from '@/components/SelectField';
import { api, ApiError, formatDate, formatNaira, newIdempotencyKey } from '@/lib/api';
import {
  buildCreatePayload,
  datePresetOptions,
  frequencyLabel,
  subscriptionStatusPresentation,
  SUPPORTED_FREQUENCIES,
  validateSubscriptionDraft,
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

export default function SubscriptionsScreen() {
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

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: SUBS_KEY,
    queryFn: () => api.get<Subscription[]>('/api/subscriptions'),
    retry: 1,
  });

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
            accessibilityLabel="Add subscription"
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
        onRefresh={refetch}
        refreshing={isRefetching}
        ItemSeparatorComponent={() => <View style={{ height: 12 }} />}
        renderItem={({ item }) => {
          const status = subscriptionStatusPresentation(item);
          const tone = toneColor(status.tone, colors);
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
                    <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
                      {item.name}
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
                  <Text style={[styles.amount, { color: colors.foreground }]}>
                    {formatNaira(Number(item.amount))}
                  </Text>
                  <Text style={[styles.next, { color: colors.mutedForeground }]}>
                    Next: {formatDate(item.nextPaymentDate)}
                  </Text>
                </View>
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
                Track a recurring payment and we'll deduct it automatically.
              </Text>
              <Button title="Add subscription" onPress={() => setShowCreate(true)} style={{ marginTop: 6 }} />
            </View>
          )
        }
      />

      <CreateSubscriptionModal visible={showCreate} onClose={() => setShowCreate(false)} />
    </View>
  );
}

/**
 * Create a subscription.
 *
 * The first cycle is charged immediately by the server, so the confirm copy says
 * so — a customer who does not expect an instant debit reads it as an error.
 * Sends an Idempotency-Key because this moves money: a retried create must not
 * charge twice.
 */
function CreateSubscriptionModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();

  const presets = useMemo(() => datePresetOptions(), [visible]);
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [frequency, setFrequency] = useState<string>('monthly');
  const [dateIso, setDateIso] = useState(presets[0]?.value ?? new Date().toISOString());
  const [error, setError] = useState<string | null>(null);
  // Idempotency key is generated once per open intent, reused across retries.
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());

  const reset = () => {
    setName('');
    setAmount('');
    setFrequency('monthly');
    setDateIso(presets[0]?.value ?? new Date().toISOString());
    setError(null);
    setIdempotencyKey(newIdempotencyKey());
  };

  const close = () => {
    reset();
    onClose();
  };

  const draft = { name, amount, frequency, nextPaymentDate: dateIso };
  const validation = validateSubscriptionDraft(draft);

  const create = useMutation({
    mutationFn: () => api.post<Subscription>('/api/subscriptions', buildCreatePayload(draft), { idempotencyKey }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: SUBS_KEY });
      qc.invalidateQueries({ queryKey: ['wallet'] });
      close();
    },
    onError: (e) => {
      setError(e instanceof ApiError ? e.message : 'Could not create subscription. Please try again.');
    },
  });

  const freqOptions = SUPPORTED_FREQUENCIES.map((f) => ({ value: f, label: frequencyLabel(f) }));
  const dateOptions = presets.map((p) => ({ value: p.value, label: p.label }));

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.modalBackdrop}>
        <View style={[styles.modalSheet, { backgroundColor: colors.background, paddingBottom: bottomPad + 16 }]}>
          <View style={styles.modalHeader}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.modalTitle, { color: colors.foreground }]}>Add subscription</Text>
              <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
                Track a recurring payment. We'll deduct it automatically.
              </Text>
            </View>
            <TouchableOpacity onPress={close} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <View style={styles.field}>
            <Text style={[styles.label, { color: colors.mutedForeground }]}>Name</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="Netflix, Spotify, rent…"
              placeholderTextColor={colors.mutedForeground}
              maxLength={120}
              style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
            />
          </View>

          <View style={styles.field}>
            <Text style={[styles.label, { color: colors.mutedForeground }]}>Amount</Text>
            {/*
              The shared amount field — see components/CurrencyInput.tsx. This screen had
              hand-rolled the whole thing: its own bordered row, its own `₦` glyph, its own
              `TextInput` and `t.replace(/[^0-9.]/g, '')`.

              A recurring amount is the worst place to get a digit wrong, because the mistake
              repeats every month without anyone re-reading it. It now groups as the customer
              types and spells the figure out underneath.
            */}
            <CurrencyInput
              value={amount}
              onChangeValue={setAmount}
              showSymbol
              testID="subscription-amount"
            />
          </View>

          <View style={styles.field}>
            <SelectField label="Frequency" value={frequency} options={freqOptions} onChange={setFrequency} />
          </View>

          <View style={styles.field}>
            <SelectField label="First payment" value={dateIso} options={dateOptions} onChange={setDateIso} />
          </View>

          <Text style={[styles.chargeNote, { color: colors.mutedForeground }]}>
            The first payment of {amount ? formatNaira(Number(amount) || 0) : 'this amount'} is charged now.
            Later cycles are deducted automatically.
          </Text>

          {error && <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>}

          <Button
            title="Create subscription"
            onPress={() => {
              setError(null);
              create.mutate();
            }}
            loading={create.isPending}
            disabled={!validation.valid || create.isPending}
            style={{ marginTop: 6 }}
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
  amount: { fontFamily: 'Outfit_700Bold', fontSize: 20, letterSpacing: -0.3 },
  next: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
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
