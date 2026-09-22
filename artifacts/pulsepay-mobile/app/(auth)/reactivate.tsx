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
  // Login passes userId (from 202 body) and maskedEmail so we can display it
  const params = useLocalSearchParams<{ userId: string; maskedEmail?: string; cbnCeiling?: string }>();

  /*
   * Whether verifying will actually apply the CBN ₦20,000 / 24-hour limit.
   *
   * This screen previously said nothing about it at all, while the server applied the cap
   * on every completion. So a mobile customer whose device really had changed was limited
   * to ₦20,000 for a day with no warning anywhere — the web screen carried a notice and
   * this one did not, and the cap is applied server-side regardless of which client asked.
   * They discovered it by having a transfer refused.
   *
   * REQUIRES an explicit 'true'. This was `!== 'false'`, which shows the notice for any
   * other value — including a missing param.
   *
   * The old reasoning was that under-warning is worse than over-warning, and that is true
   * in the abstract. It was the wrong call here, for two reasons. First, `AuthContext` had
   * already been corrected the opposite way — it computes `cbnCeiling: body.cbnCeiling === true`
   * precisely so a response without the field does not announce a downgrade — so the two
   * layers contradicted each other and the screen's default won. Second, a false regulatory
   * notice is not a mild inconvenience: it tells a customer, citing the CBN, that their
   * account has been restricted when it has not. That erodes trust in every future notice
   * we show, including the real ones.
   *
   * The server sends this on both the 202 and 200 reactivation paths, computed from
   * `accountState === "PENDING_REACTIVATION" || bindingStepUp` — so an absent value means
   * "we were not told", and the honest response to that is to say nothing about limits.
   * A genuine device change still carries the flag and still shows the warning.
   */
  const cbnCeiling = params.cbnCeiling === 'true';

  /*
   * Hold the app lock open for this screen.
   *
   * The code is in the customer's email, so completing this screen REQUIRES
   * leaving the app and coming back — and the lock's default is to engage the
   * moment you leave. They returned to an unlock screen on top of a half-filled
   * form, and on a handset with no biometrics enrolled unlocking wants the account
   * password, which is circular during the one flow whose purpose is proving this
   * device. See lib/lockSuppression.ts.
   */
  useSuppressAppLock();

  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  /*
   * `submitted` is passed explicitly by the auto-submit path.
   *
   * Reading `otp` from state there would race: the sixth digit arrives in the same
   * React batch that schedules this call, so state can still hold five digits and
   * the auto-submit would reject the customer's own complete code as incomplete.
   */
  const handleReactivate = async (submitted?: string) => {
    const code = (submitted ?? otp).trim();
    if (code.length < OTP_LENGTH) {
      setError('Please enter the complete 6-digit code.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      // Backend: POST /api/auth/reactivate { otp, deviceId }
      await reactivate(params.userId || '', code);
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

        {/*
          The shared OtpInput, rather than the bespoke copy this screen used to
          carry. That copy drew its own boxes over a 0×0 `opacity: 0` TextInput,
          which is unreliable to focus on Android and had no way at all to restore
          focus after the app was switched away from — so once the keyboard went,
          it stayed gone. OtpInput refocuses on foreground and on screen focus, and
          stretches the real input across the row so a tap cannot miss it.
        */}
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
  title: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5, textAlign: 'center' },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center', lineHeight: 22 },
  noticeBox: { borderWidth: 1, padding: 14, gap: 4 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  noticeBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
});
