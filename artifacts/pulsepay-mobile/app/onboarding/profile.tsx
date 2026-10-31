import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, ErrorState, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { DatePickerField } from '@/components/DatePickerField';
import { AppDialog } from '@/components/AppDialog';
import { useAuth } from '@/context/AuthContext';
import { isValidNigerianPostcode } from '@workspace/kyc-tier2';
import { registrationHref } from '@/lib/registrationGate';
import {
  clearProfileDraft,
  loadProfileDraft,
  mergeDraft,
  saveProfileDraft,
} from '@/lib/onboardingDraft';
import { SelectField } from '@/components/SelectField';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import { onboardingApi } from '@/lib/onboarding';
import {
  dateOfBirthBounds,
  isProfileComplete,
  normaliseDateOfBirth,
  validateDateOfBirth,
  validateStreet,
} from '@/lib/onboardingLogic';

export default function OnboardingProfileScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { user, refreshUser, logout } = useAuth();
  const [leaving, setLeaving] = useState(false);
  const dobBounds = useRef(dateOfBirthBounds()).current;

  const statusQ = useQuery({
    queryKey: ['onboarding-status'],
    queryFn: onboardingApi.status,
    staleTime: 0,
  });

  const [dateOfBirth, setDateOfBirth] = useState('');
  const [gender, setGender] = useState('');
  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [state, setState] = useState('');
  const [lga, setLga] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [prefilled, setPrefilled] = useState(false);

  const dobFromBvn = statusQ.data?.personal.source === 'BVN' && !!statusQ.data.personal.dateOfBirth;

  const editing = statusQ.data?.complete === true;

  /*
   * Not past the contact codes yet? Then this is the wrong screen. The server would refuse the
   * form ("Verify your email address and phone number before continuing") after the customer had
   * filled it all in — send them to the code they still owe instead.
   */
  const step = statusQ.data?.step;
  const contactsPending = !editing && (step === 'ACCOUNT' || step === 'VERIFY');
  useEffect(() => {
    if (!contactsPending || !statusQ.data) return;
    const emailVerified = statusQ.data.contact.emailVerified;
    router.replace(registrationHref(emailVerified ? 'phone' : 'email', user?.email ?? ''));
  }, [contactsPending, statusQ.data, user?.email]);

  useEffect(() => {
    const status = statusQ.data;
    if (!status || prefilled) return;
    let cancelled = false;

    void (async () => {
      const server = {
        dateOfBirth: normaliseDateOfBirth(status.personal.dateOfBirth ?? ''),
        gender: status.personal.gender ?? '',
        street: status.address.street ?? '',
        city: status.address.city ?? '',
        postalCode: status.address.postalCode ?? '',
        state: status.address.state ?? '',
        lga: status.address.lga ?? '',
      };
      // Anything typed before the app was closed or the connection dropped fills the gaps.
      const draft = !editing && user ? await loadProfileDraft(user.id) : null;
      if (cancelled) return;
      const form = mergeDraft(server, draft);
      setDateOfBirth(form.dateOfBirth ?? '');
      setGender(form.gender ?? '');
      setStreet(form.street ?? '');
      setCity(form.city ?? '');
      setPostalCode(status.address.postalCode || form.postalCode || '');
      setState(form.state ?? '');
      setLga(form.lga ?? '');
      setPrefilled(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [statusQ.data, prefilled, editing, user]);

  // Keep what has been typed, so a lost connection or a closed app does not cost it.
  useEffect(() => {
    if (!prefilled || editing || !user) return;
    const timer = setTimeout(() => {
      void saveProfileDraft(user.id, { dateOfBirth, gender, street, city, postalCode, state, lga });
    }, 400);
    return () => clearTimeout(timer);
  }, [prefilled, editing, user, dateOfBirth, gender, street, city, postalCode, state, lga]);

  const withStored = (fetched: readonly string[] | undefined, stored: string) => {
    const list = [...(fetched ?? [])];
    if (stored && !list.includes(stored)) list.unshift(stored);
    return list.map((v) => ({ value: v, label: v }));
  };

  const statesQ = useQuery({
    queryKey: ['onboarding-states'],
    queryFn: () => onboardingApi.states(),
    staleTime: 24 * 60 * 60 * 1000,
  });

  const lgaQ = useQuery({
    queryKey: ['onboarding-lgas', state],
    queryFn: () => onboardingApi.states(state),
    enabled: !!state,
    staleTime: 24 * 60 * 60 * 1000,
  });

  const submit = useMutation({
    mutationFn: () =>
      onboardingApi.profile({
        dateOfBirth,
        gender,
        street: street.trim(),
        ...(city.trim() ? { city: city.trim() } : {}),
        ...(postalCode.trim() ? { postalCode: postalCode.trim() } : {}),
        state,
        lga,
      }),
    onMutate: () => {
      setError(null);
      setFieldError(null);
    },
    onSuccess: async (data) => {
      await clearProfileDraft();
      // The registration gate reads the signed-in user; it must see COMPLETE before we move on,
      // or it would send the customer straight back here.
      await refreshUser();
      queryClient.invalidateQueries({ queryKey: ['onboarding-status'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });
      queryClient.invalidateQueries({ queryKey: ['cards-eligibility'] });
      if (editing) {
        router.back();
        return;
      }
      /*
       * Registration ends here. BVN is not part of creating an account: it is the tier upgrade a
       * customer does after signing in, from the Verify screen. So this goes to the app — whose
       * first stop is still the PIN setup if there is no PIN yet — never into a BVN step.
       */
      void data;
      router.replace('/(tabs)');
    },
    onError: (err) => setError(toUserMessage(err, 'auth')),
  });

  const handleSubmit = () => {
    const dobProblem = validateDateOfBirth(dateOfBirth);
    if (dobProblem) {
      setFieldError(dobProblem);
      return;
    }
    const streetProblem = validateStreet(street);
    if (streetProblem) {
      setFieldError(streetProblem);
      return;
    }
    if (!gender) {
      setFieldError('Select your gender.');
      return;
    }
    if (!state || !lga) {
      setFieldError('Select your state and local government area.');
      return;
    }
    if (postalCode.trim() && !isValidNigerianPostcode(postalCode.trim())) {
      setFieldError('A Nigerian postcode is 6 digits, like 100001.');
      return;
    }
    submit.mutate();
  };

  if (statusQ.isLoading || contactsPending) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="About you" />
        <LoadingState label="Loading your details…" />
      </View>
    );
  }

  if (statusQ.isError) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="About you" />
        <ErrorState
          message={toUserMessage(statusQ.error, 'load')}
          onRetry={() => statusQ.refetch()}
        />
      </View>
    );
  }

  const canSubmit = isProfileComplete({ dateOfBirth, gender, street, state, lga });

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {}
      <ScreenHeader
        onBack={editing ? undefined : () => setLeaving(true)}
        title={editing ? 'Address and postcode' : 'About you'}
        subtitle={
          editing
            ? 'Used for your card. Your postcode is checked when a card is issued.'
            : 'Last step — required by Nigerian banking rules'
        }
      />

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {dobFromBvn ? (
          <Banner
            tone="success"
            message="Your date of birth was confirmed by your BVN check, so it cannot be edited here."
          />
        ) : null}

        <DatePickerField
          label="Date of birth"
          placeholder="Select your date of birth"
          value={dateOfBirth}
          min={dobBounds.min}
          max={dobBounds.max}
          onChange={(iso) => {
            setDateOfBirth(iso);
            if (fieldError) setFieldError(null);
          }}
          disabled={dobFromBvn}
          testID="input-date-of-birth"
        />

        <SelectField
          label="Gender"
          placeholder="Select"
          value={gender}
          onChange={(next) => {
            setGender(next);
            if (fieldError) setFieldError(null);
          }}
          options={[
            { value: 'male', label: 'Male' },
            { value: 'female', label: 'Female' },
          ]}
        />

        <FormInput
          label="Street address"
          placeholder="House number and street"
          value={street}
          onChangeText={(t) => {
            setStreet(t);
            if (fieldError) setFieldError(null);
          }}
          autoCapitalize="words"
        />

        <FormInput
          label="City or town (optional)"
          placeholder="City or town"
          value={city}
          onChangeText={setCity}
          autoCapitalize="words"
        />

        <FormInput
          label="Postcode (needed for a card)"
          placeholder="6 digits, like 100001"
          help="Our card partner needs it to set up any PulsePay card."
          value={postalCode}
          onChangeText={setPostalCode}
          keyboardType="number-pad"
        />

        <SelectField
          label="State"
          placeholder="Select your state"
          value={state}
          onChange={(next) => {
            setState(next);
            setLga('');
            if (fieldError) setFieldError(null);
          }}
          options={withStored(statesQ.data?.states, state)}
        />
        {}
        {statesQ.isError && (
          <Banner tone="error" message="We couldn't load the list of states.">
            <TouchableOpacity onPress={() => statesQ.refetch()} accessibilityRole="button">
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </Banner>
        )}

        <SelectField
          label="Local government area"
          placeholder={state ? 'Select your LGA' : 'Choose a state first'}
          value={lga}
          disabled={!state || lgaQ.isLoading}
          onChange={(next) => {
            setLga(next);
            if (fieldError) setFieldError(null);
          }}
          options={withStored(lgaQ.data?.lgas, lga)}
        />
        {state && lgaQ.isError && (
          <Banner tone="error" message="We couldn't load the areas for that state.">
            <TouchableOpacity onPress={() => lgaQ.refetch()} accessibilityRole="button">
              <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
            </TouchableOpacity>
          </Banner>
        )}

        {fieldError ? <Banner tone="error" message={fieldError} /> : null}
        {error ? <Banner tone="error" message={error} /> : null}

        <Button
          title={editing ? 'Save changes' : 'Save and continue'}
          onPress={handleSubmit}
          disabled={!canSubmit}
          loading={submit.isPending}
          size="lg"
        />

        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          We are required to collect these details before opening an account for
          you.
        </Text>

        {!editing ? (
          <TouchableOpacity onPress={() => setLeaving(true)} accessibilityRole="button" hitSlop={8}>
            <Text style={[styles.leave, { color: colors.mutedForeground }]}>Finish later and sign out</Text>
          </TouchableOpacity>
        ) : null}
      </KeyboardAwareScrollViewCompat>

      <AppDialog
        visible={leaving}
        tone="info"
        title="Finish later?"
        message="What you have typed is saved on this phone. Sign in again any time and you will continue from this step."
        actions={[
          { label: 'Keep going' },
          {
            label: 'Sign out',
            quiet: true,
            onPress: () => {
              void (async () => {
                await logout();
                router.replace('/(auth)/login');
              })();
            },
          },
        ]}
        onDismiss={() => setLeaving(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  retry: { fontSize: 14, fontWeight: '700', marginTop: 6 },
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  leave: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 8,
  },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
