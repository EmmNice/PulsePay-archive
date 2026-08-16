import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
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
import { kycApi, validateIdNumber, type KycIdType } from '@/lib/kyc';
import { ApiError } from '@/lib/api';

/**
 * Tier 2: a government identity document.
 *
 * The ID types come from `GET /api/kyc/id-types` rather than being hard-coded.
 * That matters because the backend already accepts four document types (NIN,
 * driver's licence, voter's card, passport) while the web app still asks only for
 * a NIN — so a customer without a NIN can complete Tier 2 here but not on the
 * web. Fetching the list means adding a fifth type server-side needs no mobile
 * release, and it is also what lets the server tell us which types need an expiry
 * date instead of us guessing.
 */
export default function IdentityScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const [idType, setIdType] = useState('');
  const [idNumber, setIdNumber] = useState('');
  const [expiry, setExpiry] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const typesQ = useQuery({
    queryKey: ['kyc-id-types'],
    queryFn: kycApi.idTypes,
    staleTime: 60 * 60 * 1000,
  });

  // Adopt the server's default rather than assuming NIN.
  useEffect(() => {
    if (!idType && typesQ.data?.default) setIdType(typesQ.data.default);
  }, [typesQ.data?.default, idType]);

  const selected: KycIdType | undefined = typesQ.data?.idTypes.find(
    (t) => t.code === idType,
  );

  const submit = useMutation({
    mutationFn: () =>
      kycApi.tier2({
        idType,
        idNumber: idNumber.trim(),
        ...(selected?.requiresExpiry ? { idExpiryDate: expiry } : {}),
      }),
    onMutate: () => {
      setError(null);
      setFieldError(null);
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['kyc-status'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });

      // A 202 means the provider has taken it but not settled it. That is not an
      // error and not a success — showing either would be a lie, and telling them
      // to try again would create a duplicate upgrade request.
      if (data.status === 'PENDING_REVIEW') {
        router.replace({
          pathname: '/kyc/success',
          params: {
            tier: '2',
            pending: '1',
            note:
              data.message ??
              'We have received your ID. Verification usually completes within a few minutes.',
          },
        });
        return;
      }
      router.replace({ pathname: '/kyc/success', params: { tier: '2', note: '' } });
    },
    onError: (err) => {
      // The server returns the accepted types alongside a validation failure, so
      // the message can name what would work instead of just rejecting.
      if (err instanceof ApiError) {
        if (
          err.code === 'ID_NUMBER_INVALID' ||
          err.code === 'ID_TYPE_INVALID' ||
          err.code === 'ID_EXPIRY_REQUIRED'
        ) {
          setFieldError(toUserMessage(err, 'kyc'));
          return;
        }
      }
      setError(toUserMessage(err, 'kyc'));
    },
  });

  const handleSubmit = () => {
    const problem = validateIdNumber(idType, idNumber);
    if (problem) {
      setFieldError(problem);
      return;
    }
    if (selected?.requiresExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
      setFieldError('Enter the expiry date as YYYY-MM-DD.');
      return;
    }
    submit.mutate();
  };

  if (typesQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Add a valid ID" />
        <LoadingState label="Loading accepted documents…" />
      </View>
    );
  }

  if (typesQ.isError) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Add a valid ID" />
        <ErrorState
          message={toUserMessage(typesQ.error, 'load')}
          onRetry={() => typesQ.refetch()}
        />
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Add a valid ID"
        subtitle="Raises your limits and unlocks USD cards"
      />

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <SelectField
          label="Document type"
          value={idType}
          onChange={(next) => {
            setIdType(next);
            setIdNumber('');
            setExpiry('');
            setFieldError(null);
          }}
          options={(typesQ.data?.idTypes ?? []).map((t) => ({
            value: t.code,
            label: t.label,
            hint: t.hint,
          }))}
        />

        <FormInput
          label="ID number"
          placeholder={selected?.hint ?? 'As printed on the document'}
          value={idNumber}
          onChangeText={(t) => {
            // The NIN is strictly numeric; other documents are alphanumeric.
            setIdNumber(idType === '1' ? t.replace(/\D/g, '').slice(0, 11) : t);
            if (fieldError) setFieldError(null);
          }}
          keyboardType={idType === '1' ? 'number-pad' : 'default'}
          autoCapitalize="characters"
          maxLength={idType === '1' ? 11 : 20}
        />

        {selected?.requiresExpiry ? (
          <FormInput
            label="Expiry date"
            placeholder="YYYY-MM-DD"
            value={expiry}
            onChangeText={(t) => {
              setExpiry(t);
              if (fieldError) setFieldError(null);
            }}
            keyboardType="numbers-and-punctuation"
            maxLength={10}
          />
        ) : null}

        {fieldError ? <Banner tone="error" message={fieldError} /> : null}
        {error ? <Banner tone="error" message={error} /> : null}

        <Button
          title="Submit for verification"
          onPress={handleSubmit}
          loading={submit.isPending}
          size="lg"
        />

        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          The name on your ID must match the name on your BVN.
        </Text>
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
});
