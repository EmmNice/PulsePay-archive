import React from 'react';
import { useSegments } from 'expo-router';
import { PinStepUp } from '@/components/PinStepUp';
import { useAuth } from '@/context/AuthContext';
import { useColors } from '@/hooks/useColors';
import { queryClient } from '@/lib/queryClient';
import { registrationStop } from '@/lib/registrationGate';
import { FinPaymentAssistant } from './FinPaymentAssistant';
import { pulsePayFinPaymentAdapter } from './pulsePayAdapter';

export function PulsePayFinPaymentAssistant() {
  const { user } = useAuth();
  const segments = useSegments();
  const colors = useColors();

  if (
    !user ||
    registrationStop(user) !== null ||
    segments[0] === '(auth)' ||
    segments[0] === 'onboarding'
  ) {
    return null;
  }

  return (
    <FinPaymentAssistant
      adapter={pulsePayFinPaymentAdapter}
      palette={{
        background: colors.background,
        card: colors.card,
        border: colors.border,
        foreground: colors.foreground,
        mutedForeground: colors.mutedForeground,
        primary: colors.primary,
        primaryForeground: colors.primaryForeground,
        destructive: colors.destructive,
        success: colors.success,
      }}
      renderPinStep={({ summary, loading, error, attemptsLeft, onComplete, onBack }) => (
        <PinStepUp
          title="Confirm with your transaction PIN"
          summary={summary}
          loading={loading}
          error={error}
          attemptsLeft={attemptsLeft}
          onComplete={onComplete}
          onBack={onBack}
          sheetContext="payment"
        />
      )}
      onPaymentComplete={() => {
        void queryClient.invalidateQueries({ queryKey: ['transactions'] });
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      }}
    />
  );
}
