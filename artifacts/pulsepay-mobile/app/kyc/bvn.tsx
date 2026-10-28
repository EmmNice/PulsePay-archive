import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { DatePickerField } from '@/components/DatePickerField';
import { useAuth } from '@/context/AuthContext';
import { identityOnFile, localPhoneNumber } from '@/lib/kycPrefill';
import { dateOfBirthBounds, validateDateOfBirth } from '@/lib/onboardingLogic';
import { formatLongDate } from '@/lib/datePicker';
import { OtpInput } from '@/components/OtpInput';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import { SelfieCapture } from '@/components/SelfieCapture';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import {
  hasExpired,
  isExpiredOtpSession,
  isRetryableOtpError,
  isVerificationInProgress,
  kycApi,
  secondsUntil,
  type IdentitySession,
} from '@/lib/kyc';

type Step = 'form' | 'otp' | 'recovering';

export default function BvnScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  /*
   * Registration already collected the date of birth and gender. They are shown, not asked for
   * again — the server reads them from the account — unless the customer chooses to correct them
   * (they must match the BVN record) or the account has none.
   */
  const onFile = identityOnFile(user);
  const [editIdentity, setEditIdentity] = useState(false);
  const askIdentity = !onFile.complete || editIdentity;
  const dobBounds = useRef(dateOfBirthBounds()).current;

  const [step, setStep] = useState<Step>('form');
  useSuppressAppLock(step === 'otp');
  const [bvn, setBvn] = useState('');
  const [dob, setDob] = useState(onFile.dateOfBirth);
  const [phone, setPhone] = useState(() => localPhoneNumber(user?.phone));
  const [gender, setGender] = useState<string>(onFile.gender);
  const [formError, setFormError] = useState<string | null>(null);
  const [selfie, setSelfie] = useState<string | null>(null);

  const [session, setSession] = useState<IdentitySession | null>(null);
  const [otp, setOtp] = useState('');
  const [otpError, setOtpError] = useState<string | null>(null);

  const [clock, setClock] = useState(() => Date.now());
  const autoResumeAttempt = useRef<string | null>(null);

  const sessionQ = useQuery({
    queryKey: ['kyc-identity-session'],
    queryFn: kycApi.identitySession,
    staleTime: 0,
  });

  const adopt = useCallback((next: IdentitySession | null) => {
    setSession(next);
    if (!next || next.status === 'NONE') {
      setStep('form');
      return;
    }
    if (next.status === 'PENDING_OTP') {
      setStep('otp');
      return;
    }
    setStep('recovering');
  }, []);

  useEffect(() => {
    if (sessionQ.data) adopt(sessionQ.data);
  }, [sessionQ.data, adopt]);

  const needsClock = step === 'recovering';
  useEffect(() => {
    if (!needsClock) return;
    const id = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, [needsClock]);

  useEffect(() => {
    if (step === 'recovering' && hasExpired(session?.expiresAt, clock)) {
      adopt(null);
      setFormError(
        'That verification attempt timed out. Please start again — your details were not saved.',
      );
    }
  }, [step, session?.expiresAt, clock, adopt]);

  const tier1 = useMutation({
    mutationFn: kycApi.tier1,
    onMutate: () => {
      setFormError(null);
      setOtpError(null);
    },
    onSuccess: (data) => {
      queryClient.setQueryData(['kyc-identity-session'], data);

      if (data.status === 'PENDING_OTP') {
        setOtp('');
        adopt(data);
        return;
      }
      if (data.status === 'RECOVERING' || data.status === 'VERIFYING_OTP') {
        adopt(data);
        return;
      }
      /*
       * Only a server that says it granted the tier counts. Anything else is not a success,
       * whatever its HTTP status — the screen must never show "verified" on a guess.
       */
      if (data.success === true && typeof data.kycTier === 'number' && data.kycTier >= 1) {
        finish();
        return;
      }
      setFormError('We could not confirm your identity yet. Please try again.');
    },
    onError: async (error) => {
      /*
       * The handset can time out before 9PSB answers while the server safely keeps
       * processing the same idempotent identity session. Re-read that durable state
       * before showing a failure so a customer is taken to OTP/recovery instead of
       * re-sending their BVN request and seeing an endless button spinner.
       */
      try {
        const refreshed = await sessionQ.refetch();
        if (refreshed.data && refreshed.data.status !== 'NONE') {
          adopt(refreshed.data);
          return;
        }
      } catch {
        // The original error below remains the useful message when reconciliation fails too.
      }

      if (isVerificationInProgress(error as never)) {
        adopt({
          status: 'RECOVERING',
          message:
            'We are still confirming your details with your bank. This takes a few seconds.',
          retryAt: new Date(Date.now() + 15_000).toISOString(),
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          transactionRef: session?.transactionRef,
          maskedPhone: session?.maskedPhone,
        });
        return;
      }
      setFormError(toUserMessage(error, 'kyc'));
    },
  });

  useEffect(() => {
    if (
      step !== 'recovering' ||
      !session?.transactionRef ||
      secondsUntil(session.retryAt, clock) > 0 ||
      tier1.isPending
    ) {
      return;
    }

    const attemptKey = `${session.transactionRef}:${session.retryAt ?? ''}`;
    if (autoResumeAttempt.current === attemptKey) return;
    autoResumeAttempt.current = attemptKey;

    const timer = setTimeout(() => tier1.mutate({ resume: true }), 0);
    return () => clearTimeout(timer);
  }, [step, session?.transactionRef, session?.retryAt, clock, tier1.isPending]);

  const verifyOtp = useMutation({
    mutationFn: () => kycApi.verifyOtp(session?.transactionRef ?? '', otp),
    onMutate: () => setOtpError(null),
    onSuccess: (data) => {
      if (data.accountProvisioningError) {
        finish(
          'Identity verified, but no account number was created. Check Home and tap the account-number message to try again.',
        );
        return;
      }
      finish();
    },
    onError: (error) => {
      if (isExpiredOtpSession(error as never)) {
        adopt(null);
        setOtp('');
        setFormError(
          'That verification code expired. Please start again to get a new one.',
        );
        return;
      }
      if (isRetryableOtpError(error as never)) {
        setOtpError(toUserMessage(error, 'kyc'));
        setOtp('');
        return;
      }
      setOtpError(toUserMessage(error, 'kyc'));
    },
  });

  function finish(note?: string) {
    queryClient.invalidateQueries({ queryKey: ['kyc-status'] });
    queryClient.invalidateQueries({ queryKey: ['kyc-identity-session'] });
    queryClient.invalidateQueries({ queryKey: ['auth-user'] });
    queryClient.invalidateQueries({ queryKey: ['wallet'] });
    router.replace({
      pathname: '/kyc/success',
      params: { tier: '1', note: note ?? '' },
    });
  }

  const submitForm = () => {
    const cleanBvn = bvn.replace(/\D/g, '');
    if (cleanBvn.length !== 11) {
      setFormError('Your BVN is 11 digits.');
      return;
    }
    if (askIdentity) {
      const dobProblem = validateDateOfBirth(dob);
      if (dobProblem) {
        setFormError(dobProblem);
        return;
      }
    }
    if (phone.replace(/\D/g, '').length < 11) {
      setFormError('Enter the phone number registered to your BVN.');
      return;
    }
    // Gender is prefilled from registration; it is required either way, because 9PSB refuses to
    // open an account without it.
    if (!gender) {
      setFormError('Select your gender — we need it to open your account.');
      return;
    }
    tier1.mutate({
      bvn: cleanBvn,
      // Sent only when asked for here; otherwise the server uses what registration saved.
      ...(askIdentity ? { dateOfBirth: dob } : {}),
      phone: phone.trim(),
      ...(gender ? { gender } : {}),
      ...(selfie ? { image: selfie } : {}),
    });
  };

  const retrySeconds = secondsUntil(session?.retryAt, clock);

  if (sessionQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Verify your BVN" />
        <LoadingState label="Checking your verification status…" />
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Verify your BVN"
        subtitle={
          step === 'otp'
            ? 'Enter the code we sent you'
            : 'Required to create your account number and enable transfers'
        }
      />

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {step === 'form' ? (
          <>
            <Banner
              tone="info"
              message="We use your BVN only to confirm your identity. It does not give us access to your other bank accounts."
            />

            <FormInput
              label="Bank Verification Number"
              placeholder="11 digits"
              value={bvn}
              onChangeText={(t) => setBvn(t.replace(/\D/g, '').slice(0, 11))}
              keyboardType="number-pad"
              maxLength={11}
            />

            {!askIdentity ? (
              <View
                style={[
                  styles.onFile,
                  { borderColor: colors.border, backgroundColor: colors.card, borderRadius: colors.radius },
                ]}
              >
                <View style={styles.onFileText}>
                  <Text style={[styles.onFileLabel, { color: colors.mutedForeground }]}>
                    From your registration
                  </Text>
                  <Text style={[styles.onFileValue, { color: colors.foreground }]}>
                    {formatLongDate(onFile.dateOfBirth)} · {onFile.gender === 'male' ? 'Male' : 'Female'}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => setEditIdentity(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Change date of birth or gender"
                  hitSlop={8}
                >
                  <Text style={[styles.onFileEdit, { color: colors.primary }]}>Change</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <DatePickerField
                label="Date of birth"
                placeholder="Select your date of birth"
                value={dob}
                min={dobBounds.min}
                max={dobBounds.max}
                onChange={setDob}
                testID="input-bvn-date-of-birth"
              />
            )}

            <FormInput
              label="Phone number registered to your BVN"
              placeholder="080…"
              value={phone}
              onChangeText={(t) => setPhone(t.replace(/[^\d+]/g, '').slice(0, 14))}
              keyboardType="phone-pad"
            />

            {askIdentity ? (
              <SelectField
                label="Gender"
                placeholder="Select your gender"
                value={gender}
                onChange={setGender}
                options={[
                  { value: 'male', label: 'Male' },
                  { value: 'female', label: 'Female' },
                ]}
              />
            ) : null}

            {}
            <View style={styles.selfieBlock}>
              <Text style={[styles.selfieTitle, { color: colors.foreground }]}>
                Confirm it's you
              </Text>
              <Text style={[styles.selfieBody, { color: colors.mutedForeground }]}>
                Take a selfie to be confirmed straight away. Without one, we text a 6-digit code to
                the phone on your BVN record, and you must enter it to finish.
              </Text>
              <SelfieCapture
                value={selfie}
                onCapture={(base64) => {
                  setSelfie(base64);
                  setFormError(null);
                }}
                onClear={() => setSelfie(null)}
                hint={selfie ? 'Selfie added — we will match it to your BVN photo.' : 'Recommended — fastest way to verify.'}
              />
            </View>

            {tier1.isPending ? (
              <Banner
                tone="info"
                message="Contacting your bank… please keep this screen open. We will safely continue with your code if the request finishes after your connection times out."
              />
            ) : null}

            {formError ? <Banner tone="error" message={formError} /> : null}

            <Button
              title={selfie ? 'Verify with my selfie' : 'Send me a code'}
              onPress={submitForm}
              loading={tier1.isPending}
              size="lg"
            />

            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              Dial *565*0# on the line registered to your BVN if you do not know
              it.
            </Text>
          </>
        ) : null}

        {step === 'otp' ? (
          <>
            {session?.sandboxOtp ? (
              <Banner
                tone="warning"
                title="Test mode"
                message={`Use code ${session.sandboxOtp}. No SMS is sent in test mode.`}
              />
            ) : (
              <Banner
                tone="info"
                message={
                  session?.maskedPhone
                    ? `We sent a 6-digit code to ${session.maskedPhone}.`
                    : 'We sent a 6-digit code to the phone registered to your BVN.'
                }
              />
            )}

            <View style={styles.otpBlock}>
              <OtpInput
                value={otp}
                onChange={(next) => {
                  setOtp(next);
                  if (otpError) setOtpError(null);
                }}
                editable={!verifyOtp.isPending}
                onSubmit={() => otp.length === 6 && verifyOtp.mutate()}
              />
            </View>

            {otpError ? <Banner tone="error" message={otpError} /> : null}

            <Button
              title="Confirm code"
              onPress={() => verifyOtp.mutate()}
              disabled={otp.length !== 6}
              loading={verifyOtp.isPending}
              size="lg"
            />

            <Button
              title="Start again"
              variant="ghost"
              onPress={() => {
                adopt(null);
                setOtp('');
                setOtpError(null);
              }}
            />
          </>
        ) : null}

        {step === 'recovering' ? (
          <>
            <Banner
              tone="info"
              title="Confirming your details"
              message={
                session?.message ??
                'We are confirming your details with your bank. This usually takes a few seconds.'
              }
            />

            <Button
              title={
                retrySeconds > 0 ? `Continue in ${retrySeconds}s` : 'Continue'
              }
              onPress={() => tier1.mutate({ resume: true })}
              disabled={retrySeconds > 0 || tier1.isPending}
              loading={tier1.isPending}
              size="lg"
            />

            {}
            {session?.transactionRef ? (
              <Button
                title="I already have a code"
                variant="outline"
                onPress={() => {
                  setStep('otp');
                  setOtp('');
                  setOtpError(null);
                }}
              />
            ) : null}

            {formError ? <Banner tone="error" message={formError} /> : null}
          </>
        ) : null}
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  otpBlock: { marginTop: 4, marginBottom: 2 },
  selfieBlock: { gap: 8, marginTop: 2 },
  selfieTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  selfieBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  onFile: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  onFileText: { flex: 1, gap: 2 },
  onFileLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  onFileValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  onFileEdit: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
