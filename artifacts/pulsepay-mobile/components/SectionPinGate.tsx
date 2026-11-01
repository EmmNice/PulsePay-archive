import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { useCardSession } from '@/context/CardSessionContext';
import { PinStepUp } from '@/components/PinStepUp';
import { api } from '@/lib/api';
import { attemptBiometricUnlock, checkBiometricAvailability } from '@/lib/appLock';
import { useColors } from '@/hooks/useColors';
import { toUserMessage } from '@/lib/errors';

export function SectionPinGate({
  children,
  title,
  summary,
}: {
  children: React.ReactNode;
  title: string;
  summary: string;
}) {
  const { user } = useAuth();
  const hasPin = user?.hasPin === true;
  const pinResetRequired = user?.pinResetRequired === true;
  const canUnlockWithExistingPin = hasPin && !pinResetRequired;

  const { unlocked, unlock } = useCardSession();

  const colors = useColors();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);

  const [biometric, setBiometric] = useState<{ available: boolean; kind?: string } | null>(null);
  const [biometricRunning, setBiometricRunning] = useState(false);

  const runBiometric = useCallback(async () => {
    if (!canUnlockWithExistingPin) return;
    setBiometricRunning(true);
    const failOpenToPin = setTimeout(() => setBiometricRunning(false), 12_000);
    try {
      const outcome = await attemptBiometricUnlock(
        'Unlock your cards',
        'Use PIN',
      );
      if (outcome.unlocked) {
        unlock();
        setError('');
        setAttemptsLeft(null);
      }
    } finally {
      clearTimeout(failOpenToPin);
      setBiometricRunning(false);
    }
  }, [canUnlockWithExistingPin, unlock]);

  const gated = (hasPin || pinResetRequired) && !unlocked;

  useEffect(() => {
    if (!gated || !canUnlockWithExistingPin) return;
    let cancelled = false;
    void (async () => {
      const availability = await checkBiometricAvailability();
      if (cancelled) return;
      setBiometric(
        availability.available
          ? { available: true, kind: availability.kind }
          : { available: false },
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [canUnlockWithExistingPin, gated]);

  const attempted = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!gated || !canUnlockWithExistingPin || !biometric?.available) return;
      if (attempted.current) return;
      attempted.current = true;
      void runBiometric();
    }, [canUnlockWithExistingPin, gated, biometric?.available, runBiometric]),
  );

  const submit = async (pin: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await api.post<{
        valid: boolean;
        attemptsLeft?: number;
        locked?: boolean;
        noPinSet?: boolean;
        error?: string;
      }>('/api/pin/verify', {
        pin,
        scope: 'card-view',
      });

      if (res?.valid) {
        unlock();
        setAttemptsLeft(null);
        return;
      }
      if (res?.noPinSet) {
        setError('Create or reset your transaction PIN to continue.');
        return;
      }
      if (res?.locked) {
        setAttemptsLeft(0);
        setError(
          biometric?.available
            ? `PIN locked for 24 hours. Use ${biometricNoun(biometric.kind)} below.`
            : 'PIN locked for 24 hours after too many wrong attempts.',
        );
        return;
      }
      setAttemptsLeft(typeof res?.attemptsLeft === 'number' ? res.attemptsLeft : null);
      setError(res?.error || 'Incorrect transaction PIN.');
    } catch (err) {
      setError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  if (!gated) return <>{children}</>;

  if (biometricRunning) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 32 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 16,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: `${colors.primary}15`,
          }}
        >
          <Feather name="lock" size={22} color={colors.primary} />
        </View>
        <Text
          style={{
            fontFamily: 'PlusJakartaSans_600SemiBold',
            fontSize: 17,
            color: colors.foreground,
            textAlign: 'center',
          }}
        >
          {title}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }} testID="section-pin-gate">
      {}
      <PinStepUp
        summary={summary}
        onComplete={(pin) => void submit(pin)}
        error={error}
        loading={busy}
        attemptsLeft={attemptsLeft}
        sheetContext="gate"
        belowKeypad={
          biometric?.available ? (
            <TouchableOpacity
              onPress={() => void runBiometric()}
              disabled={biometricRunning}
              accessibilityRole="button"
              testID="section-gate-biometric"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                paddingVertical: 12,
                opacity: biometricRunning ? 0.6 : 1,
              }}
            >
              <Feather
                name={biometric.kind === 'face' ? 'smile' : 'unlock'}
                size={16}
                color={colors.primary}
              />
              <Text
                style={{
                  fontFamily: 'PlusJakartaSans_500Medium',
                  fontSize: 14,
                  color: colors.primary,
                }}
              >
                Use {biometricNoun(biometric.kind)} instead
              </Text>
            </TouchableOpacity>
          ) : null
        }
      />
    </View>
  );
}

function biometricNoun(kind?: string): string {
  if (kind === 'face') return 'face unlock';
  if (kind === 'fingerprint') return 'your fingerprint';
  if (kind === 'iris') return 'iris unlock';
  return 'device unlock';
}
