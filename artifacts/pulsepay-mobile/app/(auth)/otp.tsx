import React, { useRef, useState } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';

const OTP_LENGTH = 6;

export default function OtpScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyOtp } = useAuth();
  const params = useLocalSearchParams<{ email: string; mode?: string }>();
  const email = params.email || '';

  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<TextInput>(null);

  const handleVerify = async () => {
    if (otp.length < OTP_LENGTH) {
      setError('Please enter the complete 6-digit code.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      await verifyOtp(email, otp.trim());
      router.replace('/(tabs)');
    } catch (err: any) {
      setError(err?.message || 'Invalid OTP. Please try again.');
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
          <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
            <Feather name="mail" size={32} color={colors.primary} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>Check your email</Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            We sent a 6-digit code to{'\n'}
            <Text style={{ color: colors.foreground, fontFamily: 'PlusJakartaSans_600SemiBold' }}>
              {email}
            </Text>
          </Text>
        </View>

        {/* OTP boxes — tap to open keyboard */}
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
                  borderColor:
                    i === otp.length
                      ? colors.primary
                      : otp.length > i
                        ? colors.border
                        : colors.border,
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
              setTimeout(() => handleVerify(), 100);
            }
          }}
          keyboardType="number-pad"
          maxLength={OTP_LENGTH}
          style={styles.hiddenInput}
          autoFocus
        />

        {error ? (
          <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
        ) : null}

        <Button
          title="Verify Code"
          onPress={handleVerify}
          loading={loading}
          size="lg"
          style={{ marginTop: 8 }}
        />

        <View style={styles.resend}>
          <Text style={[styles.resendText, { color: colors.mutedForeground }]}>
            Didn't receive it?{' '}
          </Text>
          <Text style={[styles.resendLink, { color: colors.primary }]}>Resend code</Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, paddingHorizontal: 24, gap: 24 },
  back: { alignSelf: 'flex-start', padding: 4, marginBottom: 4 },
  header: { alignItems: 'center', gap: 12 },
  iconWrap: { width: 72, height: 72, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center', lineHeight: 22 },
  otpRow: { flexDirection: 'row', gap: 10, justifyContent: 'center' },
  otpBox: { width: 48, height: 56, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  otpDigit: { fontFamily: 'Outfit_700Bold', fontSize: 22 },
  hiddenInput: { position: 'absolute', opacity: 0, width: 0, height: 0 },
  error: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', marginTop: -8 },
  resend: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', marginTop: 8 },
  resendText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  resendLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
