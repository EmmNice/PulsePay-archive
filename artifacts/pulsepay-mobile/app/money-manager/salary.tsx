import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { PinSheet } from '@/components/PinSheet';
import { Banner, ErrorState, Skeleton } from '@/components/StateViews';
import { AmountRow, mmText, Section } from '@/components/moneyManager/Section';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { formatNaira } from '@/lib/formatMoney';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import {
  canConfirmSalary,
  MM_KEYS,
  previewSplits,
  SALARY_STATUS_LABEL,
  shortDate,
  type Overview,
  type SalaryEvent,
  type SalaryRule,
} from '@/lib/moneyManager';

const MAX_RULES = 8;
const DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: `Day ${i + 1}` }));

type DraftRule = SalaryRule & { key: string; text: string };

const draft = (r: SalaryRule, i: number): DraftRule => ({ ...r, key: `r${i}-${r.label}`, text: String(r.value) });

/**
 * Smart Salary: when the salary comes, how it is split, and whether the split happens on its own.
 *
 * Turning automatic splitting on authorises money to move into the customer's Vaults on payday,
 * so saving with it on asks for the transaction PIN. Splitting one salary by hand asks for it too.
 */
export default function SalaryScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: MM_KEYS.overview, queryFn: () => api.get<Overview>('/api/money-manager/overview') });

  const [amount, setAmount] = useState('');
  const [day, setDay] = useState('25');
  const [employer, setEmployer] = useState('');
  const [rules, setRules] = useState<DraftRule[]>([]);
  const [auto, setAuto] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pinFor, setPinFor] = useState<null | { kind: 'save' } | { kind: 'split'; event: SalaryEvent }>(null);
  const [pinError, setPinError] = useState('');
  const [idemKey, setIdemKey] = useState(newIdempotencyKey());

  // Start from the saved plan, or from what the records suggest is the salary.
  useEffect(() => {
    const o = q.data;
    if (!o || loaded) return;
    const plan = o.salary.plan;
    const candidate = o.salary.candidates[0];
    if (plan) {
      setAmount(String(plan.expectedAmount));
      setDay(String(plan.expectedDay));
      setEmployer(plan.employerName ?? '');
      setRules(plan.rules.map(draft));
      setAuto(plan.autoAllocate);
    } else if (candidate) {
      setAmount(String(candidate.typicalAmount));
      setDay(String(candidate.typicalDay));
      setEmployer(candidate.payerName);
    }
    setLoaded(true);
  }, [q.data, loaded]);

  const vaults = q.data?.vaults ?? [];
  const salary = Number(amount) || 0;
  const preview = useMemo(() => previewSplits(salary, rules), [salary, rules]);

  const body = (pin?: string) => ({
    employerName: employer.trim() || null,
    expectedAmount: salary,
    expectedDay: Number(day),
    autoAllocate: auto,
    rules: rules.map(({ label, destination, vaultId, mode, value }) => ({ label, destination, vaultId, mode, value })),
    ...(pin ? { pin } : {}),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: MM_KEYS.all });

  const save = useMutation({
    mutationFn: (pin?: string) => api.put('/api/money-manager/salary', body(pin)),
    onSuccess: () => {
      setPinFor(null);
      setPinError('');
      void refresh();
      appAlert('Salary plan saved', auto ? 'Your salary will be split automatically when it arrives.' : 'We will ask you to confirm the split when your salary arrives.');
      router.back();
    },
    onError: (e) => {
      const message = toUserMessage(e, 'generic');
      if (pinFor) setPinError(message);
      else setError(message);
    },
  });

  const split = useMutation({
    mutationFn: ({ event, pin }: { event: SalaryEvent; pin: string }) =>
      api.post<{ status: string }>(`/api/money-manager/salary/events/${event.id}/allocate`, { pin }, { idempotencyKey: idemKey }),
    onSuccess: (r) => {
      setPinFor(null);
      setPinError('');
      setIdemKey(newIdempotencyKey());
      void refresh();
      appAlert(r.status === 'allocated' ? 'Salary split' : 'Split not finished', r.status === 'allocated' ? 'Your salary was split as planned.' : 'Some parts could not be done. Check your balance and try again.');
    },
    onError: (e) => setPinError(toUserMessage(e, 'generic')),
  });

  const onSave = () => {
    setError(null);
    if (salary <= 0) return setError('Enter your usual salary amount.');
    if (preview.remaining < 0) return setError('Your splits add up to more than your salary.');
    if (auto) {
      setPinFor({ kind: 'save' });
      return;
    }
    save.mutate(undefined);
  };

  const updateRule = (key: string, patch: Partial<DraftRule>) =>
    setRules((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const addRule = () =>
    setRules((list) => [
      ...list,
      {
        key: `new-${Date.now()}`,
        label: vaults.length ? 'Savings' : 'Rent',
        destination: vaults.length ? 'vault' : 'set_aside',
        vaultId: vaults[0]?.id ?? null,
        mode: 'percent',
        value: 10,
        text: '10',
      },
    ]);

  if (q.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Smart salary" />
        <View style={styles.content}><Skeleton height={220} /><Skeleton height={160} /></View>
      </View>
    );
  }
  if (q.isError || !q.data) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Smart salary" />
        <View style={styles.content}><ErrorState message={toUserMessage(q.error, 'generic')} onRetry={() => void q.refetch()} /></View>
      </View>
    );
  }

  const events = q.data.salary.events;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Smart salary" subtitle="Split your pay the moment it lands" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 40 }]} keyboardShouldPersistTaps="handled">
        {events.filter(canConfirmSalary).map((e) => (
          <Section key={e.id} testID={`mm-salary-event-${e.id}`}>
            <AmountRow label="Salary received" value={formatNaira(e.amount)} hint={`${shortDate(e.receivedAt.slice(0, 10))} · ${SALARY_STATUS_LABEL[e.status]}`} />
            <Button title="Split it now" onPress={() => setPinFor({ kind: 'split', event: e })} testID={`mm-split-${e.id}`} />
          </Section>
        ))}

        <Section title="Your salary">
          <Text style={[mmText.label, { color: colors.mutedForeground }]}>USUAL AMOUNT</Text>
          <CurrencyInput value={amount} onChangeValue={setAmount} showWords={false} testID="mm-salary-amount" />
          <SelectField label="Usually arrives on" value={day} options={DAY_OPTIONS} onChange={setDay} />
          <FormInput
            label="Paid by (optional)"
            value={employer}
            onChangeText={setEmployer}
            placeholder="Your employer's name, as it shows on your alerts"
            help="Helps us tell your salary apart from other money coming in."
            autoCapitalize="words"
            testID="mm-salary-employer"
          />
        </Section>

        <Section title="How to split it">
          {rules.length === 0 ? (
            <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
              Add a split to send part of your salary into a Vault, or keep part aside for rent and bills.
            </Text>
          ) : null}
          {rules.map((r) => (
            <View key={r.key} style={[styles.rule, { borderColor: colors.border }]}>
              <View style={styles.ruleTop}>
                <FormInput value={r.label} onChangeText={(t) => updateRule(r.key, { label: t })} placeholder="Name" style={{ flex: 1 }} />
                <TouchableOpacity onPress={() => setRules((l) => l.filter((x) => x.key !== r.key))} hitSlop={8} accessibilityLabel={`Remove ${r.label}`}>
                  <Feather name="trash-2" size={18} color={colors.mutedForeground} />
                </TouchableOpacity>
              </View>
              <SelectField
                label="Goes to"
                value={r.destination === 'vault' ? `vault:${r.vaultId}` : 'set_aside'}
                options={[
                  ...vaults.map((v) => ({ value: `vault:${v.id}`, label: `Vault: ${v.name}`, hint: `${formatNaira(v.saved)} saved` })),
                  { value: 'set_aside', label: 'Keep aside in my wallet', hint: 'Counted as reserved, not moved' },
                ]}
                onChange={(v) =>
                  updateRule(r.key, v === 'set_aside' ? { destination: 'set_aside', vaultId: null } : { destination: 'vault', vaultId: Number(v.split(':')[1]) })
                }
              />
              <View style={styles.modeRow}>
                {(['percent', 'fixed'] as const).map((m) => (
                  <TouchableOpacity
                    key={m}
                    onPress={() => updateRule(r.key, { mode: m })}
                    style={[styles.mode, { borderColor: r.mode === m ? colors.primary : colors.border, backgroundColor: r.mode === m ? `${colors.primary}14` : 'transparent' }]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: r.mode === m }}
                  >
                    <Text style={[mmText.body, { color: r.mode === m ? colors.primary : colors.mutedForeground }]}>{m === 'percent' ? 'Percentage' : 'Fixed amount'}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              <FormInput
                value={r.text}
                onChangeText={(t) => updateRule(r.key, { text: t, value: Number(t.replace(/[^0-9.]/g, '')) || 0 })}
                keyboardType="decimal-pad"
                placeholder={r.mode === 'percent' ? 'e.g. 20' : 'e.g. 50000'}
                rightIcon={<Text style={[mmText.body, { color: colors.mutedForeground }]}>{r.mode === 'percent' ? '%' : '₦'}</Text>}
              />
            </View>
          ))}
          {rules.length < MAX_RULES ? <Button title="Add a split" variant="outline" size="sm" onPress={addRule} testID="mm-add-split" /> : null}
          {vaults.length === 0 ? (
            <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
              Open a Pulse Vault to save part of your salary automatically.{' '}
              <Text style={{ color: colors.primary }} onPress={() => router.push('/vault-create')}>Open a Vault</Text>
            </Text>
          ) : null}
        </Section>

        <Section title={`On a ${formatNaira(salary)} salary`} testID="mm-salary-preview">
          {preview.splits.map((s, i) => (
            <AmountRow key={i} label={s.label || 'Split'} value={formatNaira(s.amount)} />
          ))}
          <AmountRow label="Left to spend" value={formatNaira(preview.remaining)} />
        </Section>

        <Section>
          <View style={styles.autoRow}>
            <View style={{ flex: 1 }}>
              <Text style={[mmText.strong, { color: colors.foreground }]}>Split automatically</Text>
              <Text style={[mmText.muted, { color: colors.mutedForeground }]}>
                When your salary arrives we move the Vault splits for you. Turn it off any time.
              </Text>
            </View>
            <Switch value={auto} onValueChange={setAuto} testID="mm-salary-auto" />
          </View>
          {auto ? <Banner tone="info" message="You will confirm with your transaction PIN when you save." /> : null}
        </Section>

        {error ? <Banner tone="error" message={error} /> : null}
        <Button title="Save salary plan" onPress={onSave} loading={save.isPending && !pinFor} testID="mm-salary-save" />
        {q.data.salary.plan?.autoAllocate ? (
          <Button
            title="Pause automatic splitting"
            variant="ghost"
            onPress={() =>
              api
                .post('/api/money-manager/salary/pause', {})
                .then(() => {
                  setAuto(false);
                  void refresh();
                })
                .catch((e) => appAlert('Could not pause', toUserMessage(e, 'generic')))
            }
          />
        ) : null}
      </ScrollView>

      <PinSheet
        visible={pinFor !== null}
        onDismiss={() => {
          setPinFor(null);
          setPinError('');
        }}
        onComplete={(pin) => {
          if (pinFor?.kind === 'split') split.mutate({ event: pinFor.event, pin });
          else save.mutate(pin);
        }}
        label="Enter your transaction PIN"
        subtitle={pinFor?.kind === 'split' ? 'This moves the Vault splits from your wallet now.' : 'This lets us split your salary into your Vaults when it arrives.'}
        error={pinError}
        loading={save.isPending || split.isPending}
        attemptsLeft={(save.error instanceof ApiError ? (save.error.data as any)?.attemptsLeft : null) ?? null}
        testID="mm-salary-pin"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 16, gap: 14 },
  rule: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 10 },
  ruleTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  modeRow: { flexDirection: 'row', gap: 8 },
  mode: { flex: 1, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: 'center' },
  autoRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
});
