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
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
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

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: SUBS_KEY,
    queryFn: () => api.get<Subscription[]>('/api/subscriptions'),
    retry: 1,
  });

  const subs = useMemo(() => data ?? [], [data]);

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
            <View style={[styles.amountRow, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.naira, { color: colors.mutedForeground }]}>₦</Text>
              <TextInput
                value={amount}
                onChangeText={(t) => setAmount(t.replace(/[^0-9.]/g, ''))}
                placeholder="0.00"
                placeholderTextColor={colors.mutedForeground}
                keyboardType="decimal-pad"
                style={[styles.amountInput, { color: colors.foreground }]}
              />
            </View>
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
  amountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 50,
    gap: 8,
  },
  naira: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  amountInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  chargeNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
});
