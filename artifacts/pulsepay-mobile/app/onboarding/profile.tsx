import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, ErrorState, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import { onboardingApi } from '@/lib/onboarding';
import {
  isProfileComplete,
  validateDateOfBirth,
  validateStreet,
} from '@/lib/onboardingLogic';

export default function OnboardingProfileScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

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

  useEffect(() => {
    const status = statusQ.data;
    if (!status || prefilled) return;

    setDateOfBirth(status.personal.dateOfBirth ?? '');
    setGender(status.personal.gender ?? '');
    setStreet(status.address.street ?? '');
    setCity(status.address.city ?? '');
    setPostalCode(status.address.postalCode ?? '');
    setState(status.address.state ?? '');
    setLga(status.address.lga ?? '');
    setPrefilled(true);
  }, [statusQ.data, prefilled]);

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
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['onboarding-status'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });
      queryClient.invalidateQueries({ queryKey: ['cards-eligibility'] });
      if (editing) {
        router.back();
        return;
      }
      router.replace({
        pathname: '/onboarding/account',
        params: data.dateOfBirthFromBvn ? { dobFromBvn: '1' } : {},
      });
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
    submit.mutate();
  };

  if (statusQ.isLoading) {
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
        title={editing ? 'Address and postcode' : 'About you'}
        subtitle={
          editing
            ? 'Used for your card. Your postcode is checked when a card is issued.'
            : 'Step 3 of 4 — required by Nigerian banking rules'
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

        <FormInput
          label="Date of birth"
          placeholder="YYYY-MM-DD"
          value={dateOfBirth}
          onChangeText={(t) => {
            setDateOfBirth(t);
            if (fieldError) setFieldError(null);
          }}
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          editable={!dobFromBvn}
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
          placeholder="Required to create a card"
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
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

const styles = StyleSheet.create({
  retry: { fontSize: 14, fontWeight: '700', marginTop: 6 },
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
