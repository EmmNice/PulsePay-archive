import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { OtpInput } from '@/components/OtpInput';
import { useSuppressAppLock } from '@/hooks/useSuppressAppLock';
import { SelfieCapture } from '@/components/SelfieCapture';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import {
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  DATE_OF_BIRTH_RULE,
  formatDateInput,
  parseDateInput,
} from '@/lib/dateInput';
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

/**
 * Tier 1: BVN verification.
 *
 * The awkward part of this screen is that it is not a form with a submit button —
 * it is a client for a **durable server-side state machine**, and the server can
 * be mid-flight when the screen mounts. A customer can start verification, get
 * the SMS, kill the app, and come back; or tap Verify twice; or lose signal while
 * the provider is deciding. Each of those leaves state on the server that this
 * screen has to discover rather than assume.
 *
 * Hence three things that would look like over-engineering in a normal form:
 *
 *  • `GET /api/kyc/identity-session` on mount, to rehydrate an in-flight session
 *    instead of asking for a BVN the server already holds.
 *  • `{ resume: true }`, so continuing never re-sends the BVN, date of birth or
 *    phone from the device. That PII is not kept locally at all.
 *  • A recovery panel with a countdown, because the server answers "a check is
 *    already running, come back in N seconds" and a retry before then just earns
 *    the same answer.
 */
export default function BvnScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Step>('form');
  /*
   * The BVN OTP arrives by SMS from the identity provider, so the customer has to
   * leave for their messages app. Suppress the privacy lock only while the OTP
   * step is actually on screen — see lib/lockSuppression.ts.
   */
  useSuppressAppLock(step === 'otp');
  const [bvn, setBvn] = useState('');
  const [dob, setDob] = useState('');
  const [phone, setPhone] = useState('');
  const [gender, setGender] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  /** Base64 selfie. Present means the FACIAL path; absent means the OTP path. */
  const [selfie, setSelfie] = useState<string | null>(null);

  const [session, setSession] = useState<IdentitySession | null>(null);
  const [otp, setOtp] = useState('');
  const [otpError, setOtpError] = useState<string | null>(null);

  // Ticks once a second purely so the countdown re-renders. Storing the clock
  // rather than the remaining seconds keeps the source of truth as `retryAt`.
  const [clock, setClock] = useState(() => Date.now());

  const sessionQ = useQuery({
    queryKey: ['kyc-identity-session'],
    queryFn: kycApi.identitySession,
    staleTime: 0,
  });

  /** Adopt whatever the server says the live session is. */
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
    // VERIFYING_OTP and RECOVERING both mean "the server is busy with this".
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

  // Once the session's own expiry passes there is nothing left to resume, so drop
  // the panel rather than leaving a dead "Continue" button on screen.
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
      // No session status means the provider settled it synchronously — the
      // FACIAL path and the sandbox both do this, with no OTP step at all.
      finish();
    },
    onError: (error) => {
      // "Already running" is progress, not failure.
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

  const verifyOtp = useMutation({
    mutationFn: () => kycApi.verifyOtp(session?.transactionRef ?? '', otp),
    onMutate: () => setOtpError(null),
    onSuccess: (data) => {
      if (data.accountProvisioningError) {
        // They ARE verified. Say so, and be honest that the account number is
        // still being created rather than letting them hunt for it.
        finish(
          'Identity verified. Your account number is still being created — it will appear shortly.',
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
    /*
     * The date is typed as YYYY/MM/DD and converted here, so the guard checks the
     * PARSE rather than a shape. The old regex only proved the string looked like a
     * date — `9999-99-99` passed it — and it also asked the customer for a format
     * nobody in Nigeria writes.
     */
    const parsedDob = parseDateInput(dob, DATE_OF_BIRTH_RULE);
    if (!parsedDob.ok) {
      setFormError(parsedDob.error);
      return;
    }
    if (phone.replace(/\D/g, '').length < 11) {
      setFormError('Enter the phone number registered to your BVN.');
      return;
    }
    /*
      Blocking, in the same style as the three checks above, rather than only
      disabling the button — the button is reachable by keyboard submit and this
      screen has a separate selfie path into the same mutation.

      Without a gender 9PSB refuse the wallet outright ("Gender can not be null"),
      and our own provisioning correctly declines to guess one. Catching it here
      means the customer fixes it in a form they are already looking at, instead of
      completing verification and discovering days later that they have no account
      number.
    */
    if (!gender) {
      // First person. The customer is opening an account with PulsePay; whose API
      // requires the field is our problem, not theirs. See no-vendor-names-in-ui.test.ts.
      setFormError('Select your gender — we need it to open your account.');
      return;
    }
    tier1.mutate({
      bvn: cleanBvn,
      dateOfBirth: parsedDob.iso,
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
            : 'Unlocks transfers and your account number'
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

            {/*
              Typed, with the slashes inserted as the digits arrive — see
              `@workspace/date-input`. `number-pad` because the separators are not
              the customer's job.
            */}
            <FormInput
              label="Date of birth"
              placeholder={DATE_INPUT_PLACEHOLDER}
              value={dob}
              onChangeText={(t) => setDob(formatDateInput(t))}
              keyboardType="number-pad"
              maxLength={DATE_INPUT_MAX_LENGTH}
            />

            <FormInput
              label="Phone number registered to your BVN"
              placeholder="080…"
              value={phone}
              onChangeText={(t) => setPhone(t.replace(/[^\d+]/g, '').slice(0, 14))}
              keyboardType="phone-pad"
            />

            {/*
              REQUIRED, and it used to be optional with a "Prefer not to say"
              placeholder. That is what stranded customers.

              9PSB refuse to open a wallet without a gender — verbatim from their
              sandbox: `"message": "Gender can not be null"`. It was optional on the
              reasoning that the value is normally present on the verified BVN
              record, but when it was not, our code correctly refused to guess and
              the customer ended up verified with no account number.

              The BVN record still wins where it carries a gender. This guarantees
              there is always something to fall back to.
            */}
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

            {/*
              A selfie switches the provider to its FACIAL check, which settles in
              one call — no SMS, no code to wait for and retype. It is offered
              rather than required because the OTP route must stay available: a
              customer on a cracked screen, in bad light, or wearing something they
              will not remove for a camera still has to be able to verify.
            */}
            <View style={styles.selfieBlock}>
              <Text style={[styles.selfieTitle, { color: colors.foreground }]}>
                Verify instantly with a selfie
              </Text>
              <SelfieCapture
                value={selfie}
                onCapture={(base64) => {
                  setSelfie(base64);
                  setFormError(null);
                }}
                onClear={() => setSelfie(null)}
                hint="Optional. With a selfie we can confirm you straight away instead of sending you a code."
              />
            </View>

            {formError ? <Banner tone="error" message={formError} /> : null}

            <Button
              title="Verify my identity"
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

            {/*
              The SMS sometimes arrives while the server is still settling the
              provider call. Without this, a customer holding a valid code has no
              way to use it and waits out a countdown for nothing.
            */}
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
  selfieTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
