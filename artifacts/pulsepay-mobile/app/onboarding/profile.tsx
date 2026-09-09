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

/**
 * The PROFILE onboarding step: date of birth, gender and residential address.
 *
 * This step did not exist on mobile. Without it a customer could verify their
 * contacts and then get stuck — the server holds them at PROFILE and answers
 * `409 ONBOARDING_INCOMPLETE` when they try to generate an account.
 *
 * Two details are load-bearing:
 *
 *  • Prefilled from `GET /api/onboarding/status`, so returning to a half-finished
 *    signup does not mean retyping. The status endpoint is the source of truth for
 *    what is outstanding; the client never guesses.
 *  • A date of birth that came from a BVN check is shown read-only. The server
 *    preserves it (`dateOfBirthSource === "BVN"`), so letting it be edited would
 *    present a change that silently does not happen.
 */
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
  /*
   * Postcode. Not enforced by this form, but required by the card issuer — for BOTH currencies,
   * since naira cards became Swerv Verve cards on the same customer record.
   *
   * The label used to read "(optional)" with the hint "Only needed for a USD card". Both were
   * misleading: it is not optional to anyone who wants a card, and it is no longer USD-only. A
   * customer who read "optional" and skipped it got as far as paying before anything told them
   * otherwise.
   *
   * It stays un-enforced at the field level on purpose — onboarding must not be blocked for someone
   * who does not want a card, and plenty of Nigerian addresses have no postcode in daily use. The
   * honest framing is "needed for a card", which is exactly what it is.
   *
   * Collected on THIS screen because it is the one place the address is written — asking anywhere else
   * would make a customer enter their address twice. Optional because no naira service needs it: 9PSB
   * asks for a postcode nowhere.
   */
  const [postalCode, setPostalCode] = useState('');
  const [state, setState] = useState('');
  const [lga, setLga] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [prefilled, setPrefilled] = useState(false);

  const dobFromBvn = statusQ.data?.personal.source === 'BVN' && !!statusQ.data.personal.dateOfBirth;

  /*
   * Whether this is a customer EDITING a finished profile rather than working through onboarding.
   *
   * ## The bug this replaced
   *
   * This screen used to bounce anyone whose onboarding was complete:
   *
   *     if (status.complete) { router.replace('/(tabs)'); return; }
   *
   * The intent was right — a finished customer must not be dropped back into the funnel — but it
   * was implemented as "you may not open this screen at all", and this is the ONLY screen that
   * writes the customer's address.
   *
   * So when the postcode became required for a USD card, the notice on New Card correctly sent
   * customers here to add one, and every customer who had already onboarded was thrown straight
   * back to Home before the form rendered. The field existed and could not be reached by exactly
   * the people who needed it.
   *
   * Editing is not the funnel. A completed customer now gets the same form, prefilled, and is
   * returned where they came from on save instead of being pushed on to the next onboarding step.
   */
  const editing = statusQ.data?.complete === true;

  // Prefill once, so it cannot clobber what the customer is typing on a refetch.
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

  /*
   * Options that always CONTAIN whatever is already stored.
   *
   * `SelectField` renders the label of the option matching `value`, so a value with no matching
   * option displays as the placeholder — the field looks empty while holding a real answer. That
   * happens for a moment on every open while the lists are in flight, and indefinitely if a fetch
   * fails or the saved value is no longer in the list.
   *
   * For a customer returning to check their address, an apparently blank State is indistinguishable
   * from having lost it, and re-picking is the obvious response — which then clears the LGA. Folding
   * the stored value into the options means what is on file is always visible, immediately, whatever
   * the network is doing.
   */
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

  /*
   * LGAs are fetched per state, and the state/LGA pair is validated together on the
   * server — a few LGA names occur in more than one state, so a stale LGA from a
   * previously chosen state would be rejected as LGA_INVALID.
   */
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
      /*
       * Card eligibility is derived from these fields, so it has to be refetched or the customer
       * saves a postcode and still sees "we need your postcode" on the screen they came from.
       */
      queryClient.invalidateQueries({ queryKey: ['cards-eligibility'] });
      if (editing) {
        // Back where they came from — New Card, or Services. Never onward into onboarding.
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
      {/*
        "Step 3 of 4" is a lie once onboarding is finished, and this screen is now reachable from
        New Card and from Services for exactly that case.
      */}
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
          // Only male/female: these are the values the identity provider accepts.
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
            // Clear the LGA: it is validated against the state, so keeping it
            // would submit a pair the server rejects.
            setLga('');
            if (fieldError) setFieldError(null);
          }}
          options={withStored(statesQ.data?.states, state)}
        />
        {/*
          An empty dropdown is not an acceptable failure.
          ────────────────────────────────────────────────
          These two lists come over the network, and both fields rendered `data?.x ?? []` with no
          error branch. So a failed fetch produced a control that opened onto NOTHING: no options, no
          message, no retry. The customer cannot select a state, therefore cannot select an LGA,
          therefore cannot save — and nothing on screen says why or what to do.

          That is the same silent dead end the bank-transfer screen had when the bank list came back
          empty, and it is worth fixing the same way: say it failed, and offer the retry.
        */}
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
          // "and continue" promises an onward step that does not exist when editing.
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
