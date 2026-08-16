import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, ErrorState, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { toUserMessage } from '@/lib/errors';
import { useMoneyError } from '@/hooks/useMoneyError';
import { onboardingApi } from '@/lib/onboarding';

/**
 * The last onboarding step: getting a real NUBAN account number.
 *
 * The server decides what is needed next and reports it as `account.nextAction`.
 * This screen renders that decision rather than recomputing it — the priority
 * order between "finish your profile", "verify your identity", "generate the
 * account" and "retry provisioning" already exists server-side, and a second
 * implementation here would eventually disagree with it.
 *
 * `RETRY_PROVISIONING` is a state worth naming: the customer is fully verified and
 * the account creation call to 9PSB failed. Nothing they did is wrong and nothing
 * needs resubmitting, so it must not read as a rejection.
 */
export default function OnboardingAccountScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const describeError = useMoneyError('generic');

  const statusQ = useQuery({
    queryKey: ['onboarding-status'],
    queryFn: onboardingApi.status,
    staleTime: 0,
  });

  const generate = useMutation({
    mutationFn: onboardingApi.createVirtualAccount,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['onboarding-status'] });
      queryClient.invalidateQueries({ queryKey: ['wallet'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });
    },
  });

  if (statusQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Your account" />
        <LoadingState label="Checking your account…" />
      </View>
    );
  }

  if (statusQ.isError) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Your account" />
        <ErrorState
          message={toUserMessage(statusQ.error, 'load')}
          onRetry={() => statusQ.refetch()}
        />
      </View>
    );
  }

  const status = statusQ.data!;
  const { nextAction, provisioned, provisioningError } = status.account;

  // The generate call can fail with a restriction that has a proper destination
  // (KYC, or back to the profile form), so route it through the shared classifier.
  const failure = generate.error ? describeError(generate.error) : null;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Your account"
        subtitle={provisioned ? 'Ready to use' : 'Step 4 of 4'}
      />

      <View style={[styles.body, { paddingBottom: insets.bottom + 24 }]}>
        <View
          style={[
            styles.badge,
            {
              backgroundColor: provisioned
                ? `${colors.success}18`
                : `${colors.primary}18`,
            },
          ]}
        >
          <Feather
            name={provisioned ? 'check' : 'credit-card'}
            size={30}
            color={provisioned ? colors.success : colors.primary}
          />
        </View>

        {provisioned ? (
          <>
            <Text style={[styles.title, { color: colors.foreground }]}>
              You are all set
            </Text>
            <Text style={[styles.message, { color: colors.mutedForeground }]}>
              Your PulsePay account is open and ready to receive money.
            </Text>
            <Button
              title="Go to my account"
              onPress={() => router.replace('/(tabs)')}
              size="lg"
              style={styles.action}
            />
          </>
        ) : nextAction === 'COMPLETE_ONBOARDING' ? (
          <>
            <Text style={[styles.title, { color: colors.foreground }]}>
              A few details first
            </Text>
            <Text style={[styles.message, { color: colors.mutedForeground }]}>
              {status.missing.length
                ? status.missing.join(' · ')
                : 'Finish setting up your profile to open your account.'}
            </Text>
            <Button
              title="Continue setting up"
              onPress={() => router.replace('/onboarding/profile')}
              size="lg"
              style={styles.action}
            />
          </>
        ) : nextAction === 'VERIFY_IDENTITY' ? (
          <>
            <Text style={[styles.title, { color: colors.foreground }]}>
              Verify your identity
            </Text>
            <Text style={[styles.message, { color: colors.mutedForeground }]}>
              We need to confirm who you are with your BVN before we can open an
              account in your name. It takes about a minute.
            </Text>
            <Button
              title="Verify with my BVN"
              onPress={() => router.replace('/kyc/bvn')}
              size="lg"
              style={styles.action}
            />
          </>
        ) : (
          <>
            <Text style={[styles.title, { color: colors.foreground }]}>
              {nextAction === 'RETRY_PROVISIONING'
                ? 'Let us try that again'
                : 'Open your account'}
            </Text>
            <Text style={[styles.message, { color: colors.mutedForeground }]}>
              {nextAction === 'RETRY_PROVISIONING'
                ? 'Your details are all verified — we just could not reach the bank to finish opening your account. Nothing needs resubmitting.'
                : 'Everything is verified. Generate your account number to start receiving money.'}
            </Text>

            {provisioningError && nextAction === 'RETRY_PROVISIONING' ? (
              <Banner tone="warning" message={provisioningError} />
            ) : null}

            <Button
              title={
                nextAction === 'RETRY_PROVISIONING'
                  ? 'Try again'
                  : 'Generate my account number'
              }
              onPress={() => generate.mutate()}
              loading={generate.isPending}
              size="lg"
              style={styles.action}
            />
          </>
        )}

        {failure ? (
          <View style={styles.failure}>
            <Banner
              tone="error"
              title={failure.title}
              message={failure.message}
            />
            {failure.ctaLabel && failure.onCta ? (
              <Button
                title={failure.ctaLabel}
                variant="outline"
                onPress={failure.onCta}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { flex: 1, paddingHorizontal: 24, alignItems: 'center', gap: 12, paddingTop: 32 },
  badge: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 22,
    textAlign: 'center',
    marginTop: 4,
  },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  action: { alignSelf: 'stretch', marginTop: 12 },
  failure: { alignSelf: 'stretch', gap: 10, marginTop: 16 },
});
