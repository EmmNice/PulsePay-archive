import React, { useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';

const OTP_LENGTH = 6;

export default function ReactivateScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { reactivate } = useAuth();
  // Login passes userId (from 202 body) and maskedEmail so we can display it
  const params = useLocalSearchParams<{ userId: string; maskedEmail?: string }>();

  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<TextInput>(null);

  const handleReactivate = async () => {
    if (otp.length < OTP_LENGTH) {
      setError('Please enter the complete 6-digit code.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      // Backend: POST /api/auth/reactivate { otp, deviceId }
      await reactivate(params.userId || '', otp.trim());
      router.replace('/(tabs)');
    } catch (err: any) {
      // The server identifies the account from the session created when the
      // password was accepted, not from anything we send. If that session is gone
      // the code is irrelevant — send the customer back to sign in for a new one.
      if (err?.data?.code === 'REACTIVATION_NOT_STARTED') {
        setOtp('');
        router.replace('/(auth)/login');
        return;
      }
      setError(err?.message || 'Reactivation failed. Check your code and try again.');
    } finally {
      setLoading(false);
    }
  };

  const digits = otp.padEnd(OTP_LENGTH, ' ').split('');

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View
        style={[
          styles.container,
          { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 },
        ]}
      >
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="arrow-left" size={22} color={colors.foreground} />
        </TouchableOpacity>

        <View style={styles.header}>
          <View style={[styles.iconWrap, { backgroundColor: `${colors.warning}18` }]}>
            <Feather name="smartphone" size={32} color={colors.warning} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>New device detected</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            We've sent a 6-digit verification code to{'\n'}
            <Text style={{ color: colors.foreground, fontFamily: 'PlusJakartaSans_600SemiBold' }}>
              {params.maskedEmail ?? 'your registered email'}
            </Text>
            {'\n'}Enter it below to activate this device.
          </Text>
        </View>

        {/* OTP boxes */}
        <TouchableOpacity
          style={styles.otpRow}
          onPress={() => inputRef.current?.focus()}
          activeOpacity={1}
        >
          {digits.map((d, i) => (
            <View
              key={i}
              style={[
                styles.otpBox,
                {
                  borderColor: i === otp.length ? colors.warning : colors.border,
                  backgroundColor: colors.card,
                  borderRadius: colors.radius,
                },
              ]}
            >
              <Text style={[styles.otpDigit, { color: colors.foreground }]}>
                {d.trim() ? '•' : ''}
              </Text>
            </View>
          ))}
        </TouchableOpacity>

        {/* Hidden input */}
        <TextInput
          ref={inputRef}
          value={otp}
          onChangeText={(t) => {
            const clean = t.replace(/\D/g, '').slice(0, OTP_LENGTH);
            setOtp(clean);
            setError('');
            if (clean.length === OTP_LENGTH) {
              setTimeout(() => handleReactivate(), 100);
            }
          }}
          keyboardType="number-pad"
          maxLength={OTP_LENGTH}
          style={styles.hiddenInput}
          autoFocus
        />

        {error ? (
          <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}>
            <Feather name="alert-circle" size={14} color={colors.destructive} />
            <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
          </View>
        ) : null}

        <Button
          title="Activate This Device"
          onPress={handleReactivate}
          loading={loading}
          size="lg"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, paddingHorizontal: 24, gap: 24 },
  back: { alignSelf: 'flex-start', padding: 4 },
  header: { alignItems: 'center', gap: 12 },
  iconWrap: { width: 72, height: 72, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center', lineHeight: 22 },
  otpRow: { flexDirection: 'row', gap: 10, justifyContent: 'center' },
  otpBox: { width: 48, height: 56, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  otpDigit: { fontFamily: 'Outfit_700Bold', fontSize: 22 },
  hiddenInput: { position: 'absolute', opacity: 0, width: 0, height: 0 },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
});
