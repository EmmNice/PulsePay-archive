import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { OtpInput } from '@/components/OtpInput';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import {
  CBN_REACTIVATION_DAILY_LIMIT_LABEL,
  CBN_REACTIVATION_HOURS,
} from '@workspace/nigeria';

const OTP_LENGTH = 6;

export default function ReactivateScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { reactivate } = useAuth();
  const params = useLocalSearchParams<{ userId: string; maskedEmail?: string; cbnCeiling?: string }>();

  const cbnCeiling = params.cbnCeiling === 'true';

  useSuppressAppLock();

  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleReactivate = async (submitted?: string) => {
    const code = (submitted ?? otp).trim();
    if (code.length < OTP_LENGTH) {
      setError('Please enter the complete 6-digit code.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      await reactivate(params.userId || '', code);
      router.replace('/(tabs)');
    } catch (err: any) {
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

        {}
        <OtpInput
          value={otp}
          onChange={(next) => {
            setOtp(next);
            setError('');
            if (next.length === OTP_LENGTH) {
              setTimeout(() => handleReactivate(next), 100);
            }
          }}
          length={OTP_LENGTH}
          editable={!loading}
          onSubmit={() => handleReactivate()}
        />

        {cbnCeiling ? (
          <View
            style={[
              styles.noticeBox,
              { backgroundColor: `${colors.warning}15`, borderColor: `${colors.warning}33`, borderRadius: colors.radius },
            ]}
          >
            <Text style={[styles.noticeTitle, { color: colors.warning }]}>CBN regulatory notice</Text>
            <Text style={[styles.noticeBody, { color: colors.warning }]}>
              Because this changes the device registered to your account, a{' '}
              {CBN_REACTIVATION_DAILY_LIMIT_LABEL} daily transaction limit will apply for{' '}
              {CBN_REACTIVATION_HOURS} hours as required by CBN anti-fraud regulations.
            </Text>
          </View>
        ) : (
          <View
            style={[
              styles.noticeBox,
              { backgroundColor: colors.muted, borderColor: colors.border, borderRadius: colors.radius },
            ]}
          >
            <Text style={[styles.noticeBody, { color: colors.mutedForeground }]}>
              We just need to confirm it is you. Your usual transaction limits are unaffected.
            </Text>
          </View>
        )}

        {error ? (
          <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}>
            <Feather name="alert-circle" size={14} color={colors.destructive} />
            <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
          </View>
        ) : null}

        <Button
          title="Activate This Device"
          onPress={() => handleReactivate()}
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
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center', lineHeight: 22 },
  noticeBox: { borderWidth: 1, padding: 14, gap: 4 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  noticeBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
});
