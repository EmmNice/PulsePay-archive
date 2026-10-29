import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';

const INK = '#101828';
const MUTED = '#667085';
const LINE = '#E4E7EC';
const ERROR = '#D92D20';

/**
 * The "talk to a person" form, shown in the chat once the customer asks for a human. Email and
 * account number are filled from the signed-in account; the customer only says what happened.
 */
export function HandoverForm({
  sessionId,
  email,
  accountNumber,
  accent,
  onSubmitted,
}: {
  sessionId: number;
  email?: string | null;
  accountNumber?: string | null;
  accent: string;
  onSubmitted: () => void;
}) {
  const [form, setForm] = useState({
    email: email ?? '',
    accountNumber: accountNumber ?? '',
    whatHappened: '',
    reference: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (v: string) => {
    setError(null);
    setForm((f) => ({ ...f, [k]: v }));
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/support/chat/sessions/${sessionId}/handover-form`, form);
      onSubmitted();
    } catch (e) {
      setError(toUserMessage(e, 'generic'));
    } finally {
      setBusy(false);
    }
  };

  const field = (
    label: string,
    key: keyof typeof form,
    opts: { placeholder: string; keyboard?: 'email-address' | 'number-pad'; multiline?: boolean; max?: number },
  ) => (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        value={form[key]}
        onChangeText={set(key)}
        placeholder={opts.placeholder}
        placeholderTextColor={MUTED}
        keyboardType={opts.keyboard ?? 'default'}
        autoCapitalize={key === 'email' ? 'none' : 'sentences'}
        multiline={opts.multiline}
        maxLength={opts.max}
        style={[styles.input, opts.multiline && styles.multiline]}
        testID={`handover-${key}`}
      />
    </View>
  );

  return (
    <View style={styles.card} testID="handover-form">
      <View style={styles.head}>
        <View style={[styles.headIcon, { backgroundColor: `${accent}1A` }]}>
          <Feather name="headphones" size={16} color={accent} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Talk to our support team</Text>
          <Text style={styles.sub}>A specialist will reply in this chat.</Text>
        </View>
      </View>
      {field('Email address', 'email', { placeholder: 'you@example.com', keyboard: 'email-address', max: 200 })}
      {field('Account number', 'accountNumber', { placeholder: '10-digit account number', keyboard: 'number-pad', max: 10 })}
      {field('What happened?', 'whatHappened', { placeholder: 'e.g. My data purchase has been pending for 2 hours', multiline: true, max: 1500 })}
      {field('Transaction reference (optional)', 'reference', { placeholder: 'From your receipt', max: 80 })}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <TouchableOpacity
        onPress={() => void submit()}
        disabled={busy}
        style={[styles.button, { backgroundColor: accent, opacity: busy ? 0.75 : 1 }]}
        accessibilityRole="button"
        testID="handover-submit"
      >
        {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.buttonText}>Send to support</Text>}
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 16, marginTop: 4, marginBottom: 12, padding: 16, borderRadius: 16, borderWidth: 1, borderColor: LINE, backgroundColor: '#FFFFFF', gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headIcon: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, color: INK },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, color: MUTED, marginTop: 1 },
  field: { gap: 6 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, color: INK },
  input: { borderWidth: 1, borderColor: LINE, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, color: INK, backgroundColor: '#F9FAFB' },
  multiline: { minHeight: 72, textAlignVertical: 'top' },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, color: ERROR },
  button: { height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  buttonText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, color: '#FFFFFF' },
});
