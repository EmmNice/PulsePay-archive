import React, { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner, ErrorState, LoadingState } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { DocumentCapture } from '@/components/DocumentCapture';
import { DatePickerField } from '@/components/DatePickerField';
import { useAuth } from '@/context/AuthContext';
import { tier2AddressOnFile } from '@/lib/kycPrefill';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import { kycApi, type KycIdType } from '@/lib/kyc';
import { onboardingApi } from '@/lib/onboarding';
import { ApiError } from '@/lib/api';
import {
  buildTier2Documents,
  emptyTier2Draft,
  isTier2Complete,
  nextStep,
  PEP_OPTIONS,
  previousStep,
  requiresExpiry,
  requiresSeparateNin,
  ninForUpgrade,
  stepNumber,
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_SPEC,
  TIER2_STEP_IMAGES,
  TIER2_STEP_LABELS,
  TIER2_STEPS,
  totalImageBytes,
  validateTier2Step,
  type CapturedImage,
  type Tier2Draft,
  type Tier2Step,
} from '@/lib/kycTier2';

export default function IdentityScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const { user } = useAuth();
  const [step, setStep] = useState<Tier2Step>('identity');
  /*
   * The address is not typed again. Registration saved it, so the residence step opens filled in
   * and the customer only checks it against their utility bill and adds what is genuinely new
   * (the nearest landmark, and a house number if their street line had none).
   */
  const onFile = useMemo(() => tier2AddressOnFile(user), [user]);
  const [draft, setDraft] = useState<Tier2Draft>(() => ({
    ...emptyTier2Draft(),
    houseNumber: onFile.houseNumber,
    streetName: onFile.streetName,
    city: onFile.city,
    state: onFile.state,
    localGovernment: onFile.lga,
    postalCode: onFile.postalCode,
    placeOfBirth: onFile.placeOfBirth,
  }));
  const [showErrors, setShowErrors] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  /*
   * AuthContext may finish refreshing after this screen mounts. Merge saved registration values
   * only into empty draft fields: they remain provider payload data without replacing anything the
   * customer has just entered on this screen.
   */
  useEffect(() => {
    setDraft((current) => ({
      ...current,
      houseNumber: current.houseNumber || onFile.houseNumber,
      streetName: current.streetName || onFile.streetName,
      city: current.city || onFile.city,
      state: current.state || onFile.state,
      localGovernment: current.localGovernment || onFile.lga,
      postalCode: current.postalCode || onFile.postalCode,
      placeOfBirth: current.placeOfBirth || onFile.placeOfBirth,
    }));
  }, [onFile]);

  const typesQ = useQuery({
    queryKey: ['kyc-id-types'],
    queryFn: kycApi.idTypes,
    staleTime: 60 * 60 * 1000,
  });

  const statusQ = useQuery({
    queryKey: ['kyc-status'],
    queryFn: kycApi.status,
    staleTime: 30_000,
  });
  const rejectionReason =
    statusQ.data?.identityStatus === 'FAILED' ? statusQ.data?.kycRejectionReason : null;

  const statesQ = useQuery({
    queryKey: ['onboarding-states'],
    queryFn: () => onboardingApi.states(),
    staleTime: 24 * 60 * 60 * 1000,
  });

  const lgaQ = useQuery({
    queryKey: ['onboarding-lgas', draft.state],
    queryFn: () => onboardingApi.states(draft.state),
    enabled: !!draft.state,
    staleTime: 24 * 60 * 60 * 1000,
  });

  useEffect(() => {
    if (typesQ.data?.default) {
      setDraft((d) => (d.idType ? d : { ...d, idType: typesQ.data!.default }));
    }
  }, [typesQ.data?.default]);

  const selectedType: KycIdType | undefined = typesQ.data?.idTypes.find(
    (t) => t.code === draft.idType,
  );

  const { valid: stepValid, errors } = useMemo(
    () => validateTier2Step(step, draft),
    [step, draft],
  );
  const complete = useMemo(() => isTier2Complete(draft), [draft]);
  const err = (key: keyof typeof errors) => (showErrors ? errors[key] : undefined);

  const set = <K extends keyof Tier2Draft>(key: K, value: Tier2Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setSubmitError(null);
  };

  // Picked, not typed: an issue date cannot be in the future, an expiry date not in the past.
  const dateBounds = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const inTwentyYears = `${new Date().getUTCFullYear() + 20}-12-31`;
    return {
      issue: { min: '1950-01-01', max: today },
      expiry: { min: today, max: inTwentyYears },
    };
  }, []);

  const setImage = (field: (typeof TIER2_IMAGE_FIELDS)[number], image: CapturedImage | undefined) => {
    setDraft((d) => {
      const images = { ...d.images };
      if (image) images[field] = image;
      else delete images[field];
      return { ...d, images };
    });
    setSubmitError(null);
  };

  const submit = useMutation({
    mutationFn: () =>
      kycApi.tier2({
        idType: draft.idType,
        idNumber: draft.idNumber.trim(),
        nin: ninForUpgrade(draft),
        ...(requiresExpiry(draft.idType) && draft.idExpiryDate
          ? { idExpiryDate: draft.idExpiryDate.trim() }
          : {}),
        postalCode: draft.postalCode.trim(),
        documents: buildTier2Documents(draft),
      }),
    onMutate: () => setSubmitError(null),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['kyc-status'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });

      if (data.status === 'PENDING_REVIEW') {
        router.replace({
          pathname: '/kyc/success',
          params: {
            tier: '2',
            pending: '1',
            note:
              data.message ??
              'Your documents are in review. Verification usually completes within a few minutes.',
          },
        });
        return;
      }
      router.replace({ pathname: '/kyc/success', params: { tier: '2', note: '' } });
    },
    onError: (e) => {
      if (e instanceof ApiError) {
        const missing = e.data?.missing;
        if (Array.isArray(missing) && missing.length) {
          setSubmitError(
            `We still need: ${missing.join(', ')}. Please check the earlier steps.`,
          );
          setStep('residence');
          setShowErrors(true);
          return;
        }
      }
      setSubmitError(toUserMessage(e, 'kyc'));
    },
  });

  const goNext = () => {
    if (!stepValid) {
      setShowErrors(true);
      return;
    }
    setShowErrors(false);
    setStep((s) => nextStep(s));
  };

  const goBack = () => {
    if (step === TIER2_STEPS[0]) {
      router.back();
      return;
    }
    setShowErrors(false);
    setStep((s) => previousStep(s));
  };

  if (typesQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Upgrade to Tier 2" />
        <LoadingState label="Loading accepted documents…" />
      </View>
    );
  }

  if (typesQ.isError) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Upgrade to Tier 2" />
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
        title="Upgrade to Tier 2"
        subtitle={`Step ${stepNumber(step)} of ${TIER2_STEPS.length} · ${TIER2_STEP_LABELS[step]}`}
        onBack={goBack}
      />

      {}
      <View style={styles.rail}>
        {TIER2_STEPS.map((s, i) => {
          const done = TIER2_STEPS.indexOf(step) > i;
          const active = s === step;
          return (
            <View key={s} style={styles.railItem}>
              <View
                style={[
                  styles.railDot,
                  {
                    backgroundColor: done
                      ? colors.success
                      : active
                        ? colors.primaryFill
                        : colors.muted,
                  },
                ]}
              >
                {done ? (
                  <Feather name="check" size={11} color={colors.successForeground} />
                ) : (
                  <Text
                    style={[
                      styles.railNum,
                      { color: active ? colors.primaryForeground : colors.mutedForeground },
                    ]}
                  >
                    {i + 1}
                  </Text>
                )}
              </View>
              {i < TIER2_STEPS.length - 1 && (
                <View
                  style={[
                    styles.railLine,
                    { backgroundColor: done ? colors.success : colors.border },
                  ]}
                />
              )}
            </View>
          );
        })}
      </View>

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        keyboardShouldPersistTaps="handled"
      >
        {}
        {rejectionReason ? (
          <Banner
            tone="error"
            title="Your previous submission was not approved"
            message={`${rejectionReason}\n\nYou can correct the issue and resubmit below.`}
          />
        ) : null}

        {}
        {step === 'identity' && (
          <>
            <StepIntro
              title="Your ID"
              body="Enter the details, then photograph both sides. We accept a NIN, driver's licence, voter's card or international passport."
            />
            <SelectField
              label="Document type"
              value={draft.idType}
              onChange={(next) => {
                setDraft((d) => ({ ...d, idType: next, idNumber: '', idExpiryDate: '' }));
                setShowErrors(false);
              }}
              options={(typesQ.data?.idTypes ?? []).map((t) => ({
                value: t.code,
                label: t.label,
                hint: t.hint,
              }))}
              error={err('idType')}
            />
            <FormInput
              label="ID number"
              placeholder={selectedType?.hint ?? 'As printed on the document'}
              value={draft.idNumber}
              onChangeText={(t) =>
                set('idNumber', draft.idType === '1' ? t.replace(/\D/g, '').slice(0, 11) : t)
              }
              keyboardType={draft.idType === '1' ? 'number-pad' : 'default'}
              autoCapitalize="characters"
              maxLength={draft.idType === '1' ? 11 : 20}
              error={err('idNumber')}
            />
            {}
            {requiresSeparateNin(draft.idType) && (
              <>
                <FormInput
                  label="Your NIN"
                  placeholder="11 digits"
                  value={draft.nin}
                  onChangeText={(t) => set('nin', t.replace(/\D/g, '').slice(0, 11))}
                  keyboardType="number-pad"
                  maxLength={11}
                  error={err('nin')}
                />
                <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
                  Your NIN is required for Tier 2 whichever document you upload.
                </Text>
              </>
            )}
            {}
            <DatePickerField
              label="Issue date"
              placeholder="Select the issue date"
              value={draft.idIssueDate}
              min={dateBounds.issue.min}
              max={dateBounds.issue.max}
              onChange={(iso) => set('idIssueDate', iso)}
              error={err('idIssueDate')}
              testID="input-id-issue-date"
            />
            {requiresExpiry(draft.idType) && (
              <DatePickerField
                label="Expiry date"
                placeholder="Select the expiry date"
                value={draft.idExpiryDate}
                min={dateBounds.expiry.min}
                max={dateBounds.expiry.max}
                onChange={(iso) => set('idExpiryDate', iso)}
                error={err('idExpiryDate')}
                testID="input-id-expiry-date"
              />
            )}
            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              A NIN does not expire, so no expiry date is needed for it.
            </Text>

            {}
            <StepImages
              fields={TIER2_STEP_IMAGES.identity}
              draft={draft}
              onChange={setImage}
              error={err('images') ? errors.images : undefined}
            />
          </>
        )}

        {}
        {step === 'selfie' && (
          <>
            <StepIntro
              title="Your photo"
              body="A picture of your face and a picture of your signature. Both must be clear and well lit."
            />
            <StepImages
              fields={TIER2_STEP_IMAGES.selfie}
              draft={draft}
              onChange={setImage}
              error={err('images') ? errors.images : undefined}
            />
          </>
        )}

        {}
        {step === 'residence' && (
          <>
            <StepIntro
              title="Where you live"
              body="We’ll use the address details already saved during registration. Add only the remaining details needed for this verification."
            />
            {!onFile.houseNumber ? (
              <FormInput
                label="House number"
                placeholder="e.g. 14B"
                value={draft.houseNumber}
                onChangeText={(t) => set('houseNumber', t)}
                error={err('houseNumber')}
              />
            ) : null}
            {!onFile.streetName ? (
              <FormInput
                label="Street name"
                placeholder="e.g. Adeola Odeku Street"
                value={draft.streetName}
                onChangeText={(t) => set('streetName', t)}
                autoCapitalize="words"
                error={err('streetName')}
              />
            ) : null}
            <FormInput
              label="Nearest landmark"
              placeholder="e.g. Opposite Zenith Bank"
              value={draft.nearestLandmark}
              onChangeText={(t) => set('nearestLandmark', t)}
              autoCapitalize="sentences"
              error={err('nearestLandmark')}
            />
            {!onFile.city ? (
              <FormInput
                label="City / town"
                placeholder="e.g. Victoria Island"
                value={draft.city}
                onChangeText={(t) => set('city', t)}
                autoCapitalize="words"
                error={err('city')}
              />
            ) : null}
            {!onFile.state ? (
              <SelectField
                label="State"
                placeholder="Select your state"
                value={draft.state}
                onChange={(next) => {
                  setDraft((d) => ({ ...d, state: next, localGovernment: '' }));
                }}
                options={withStored(statesQ.data?.states, draft.state)}
                error={err('state')}
              />
            ) : null}
            {!onFile.lga ? (
              <SelectField
                label="Local government area"
                placeholder={draft.state ? 'Select your LGA' : 'Select a state first'}
                value={draft.localGovernment}
                onChange={(next) => set('localGovernment', next)}
                options={withStored(lgaQ.data?.lgas, draft.localGovernment)}
                disabled={!draft.state || lgaQ.isLoading}
                error={err('localGovernment')}
              />
            ) : null}
            {!onFile.postalCode ? (
              <FormInput
                label="Postcode"
                placeholder="e.g. 100001"
                value={draft.postalCode}
                onChangeText={(t) => set('postalCode', t.replace(/[^0-9]/g, '').slice(0, 6))}
                keyboardType="number-pad"
                maxLength={6}
                help="Six digits for your area — not your street. It's required to issue a card, so entering it now means you won't be asked again when you create one."
                error={err('postalCode')}
              />
            ) : null}
            {!onFile.placeOfBirth ? (
              <FormInput
                label="Place of birth (optional)"
                placeholder="e.g. Enugu"
                value={draft.placeOfBirth}
                onChangeText={(t) => set('placeOfBirth', t)}
                autoCapitalize="words"
              />
            ) : null}
            {}
            <StepImages
              fields={TIER2_STEP_IMAGES.residence}
              draft={draft}
              onChange={setImage}
              error={err('images') ? errors.images : undefined}
            />

            {}
            <View style={styles.pepBlock}>
              <Text style={[styles.pepQuestion, { color: colors.foreground }]}>
                Are you a politically exposed person?
              </Text>
              <Text style={[styles.pepHelp, { color: colors.mutedForeground }]}>
                Nigerian regulation requires us to ask. Answering yes does not stop your
                upgrade — it only adds a compliance review.
              </Text>
              {PEP_OPTIONS.map((option) => {
                const active = draft.pep === option.value;
                return (
                  <TouchableOpacity
                    key={option.value}
                    onPress={() => set('pep', option.value)}
                    style={[
                      styles.pepRow,
                      {
                        backgroundColor: active ? `${colors.primary}12` : colors.card,
                        borderColor: active ? colors.primary : colors.border,
                        borderRadius: colors.radius,
                      },
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                  >
                    <Feather
                      name={active ? 'check-circle' : 'circle'}
                      size={18}
                      color={active ? colors.primary : colors.mutedForeground}
                    />
                    <Text style={[styles.pepText, { color: colors.foreground }]}>
                      {option.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              {err('pep') ? <Banner tone="error" message={errors.pep!} /> : null}
            </View>

            {}
            <SubmitSummary
              draft={draft}
              idTypeLabel={selectedType?.label ?? draft.idType}
              onEditIdentity={() => setStep('identity')}
              onEditSelfie={() => setStep('selfie')}
            />

            {!complete ? (
              <Banner
                tone="error"
                title="Something is still missing"
                message="Open the section marked above and complete it before submitting."
              />
            ) : null}
            {submitError ? <Banner tone="error" message={submitError} /> : null}

            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              The name on your ID must match the name on your BVN. Your documents are
              encrypted in transit and handled only for verifying your identity.
            </Text>
          </>
        )}

        {}
        {step === TIER2_STEPS[TIER2_STEPS.length - 1] ? (
          <Button
            title="Submit for verification"
            onPress={() => {
              if (!complete) {
                setShowErrors(true);
                return;
              }
              submit.mutate();
            }}
            loading={submit.isPending}
            disabled={submit.isPending}
            size="lg"
          />
        ) : (
          <Button title="Continue" onPress={goNext} size="lg" />
        )}

        {}
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

/** The list, with the saved value included, so a prefilled choice shows before the list loads. */
function withStored(fetched: readonly string[] | undefined, stored: string) {
  const list = [...(fetched ?? [])];
  if (stored && !list.includes(stored)) list.unshift(stored);
  return list.map((v) => ({ value: v, label: v }));
}

function StepIntro({ title, body }: { title: string; body: string }) {
  const colors = useColors();
  return (
    <View style={styles.intro}>
      <Text style={[styles.introTitle, { color: colors.foreground }]}>{title}</Text>
      <Text style={[styles.introBody, { color: colors.mutedForeground }]}>{body}</Text>
    </View>
  );
}

function StepImages({
  fields,
  draft,
  onChange,
  error,
}: {
  fields: readonly (typeof TIER2_IMAGE_FIELDS)[number][];
  draft: Tier2Draft;
  onChange: (
    field: (typeof TIER2_IMAGE_FIELDS)[number],
    image: CapturedImage | undefined,
  ) => void;
  error?: string;
}) {
  const colors = useColors();
  return (
    <>
      {fields.map((field) => (
        <DocumentCapture
          key={field}
          label={TIER2_IMAGE_SPEC[field].label}
          help={TIER2_IMAGE_SPEC[field].help}
          selfie={TIER2_IMAGE_SPEC[field].selfie}
          value={draft.images[field]}
          onChange={(image) => onChange(field, image)}
        />
      ))}
      {error ? <Banner tone="error" message={error} /> : null}
      <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
        Attached so far: {Math.round(totalImageBytes(draft.images) / 1024)} KB
      </Text>
    </>
  );
}

function SubmitSummary({
  draft,
  idTypeLabel,
  onEditIdentity,
  onEditSelfie,
}: {
  draft: Tier2Draft;
  idTypeLabel: string;
  onEditIdentity: () => void;
  onEditSelfie: () => void;
}) {
  const colors = useColors();
  const imageSummary = (fields: readonly (typeof TIER2_IMAGE_FIELDS)[number][]) => {
    const missing = fields.filter((f) => !draft.images[f]);
    if (!missing.length) return `${fields.length} attached`;
    return `${missing.map((f) => TIER2_IMAGE_SPEC[f].label).join(', ')} missing`;
  };
  const rows: [string, string, (() => void)?][] = [
    [idTypeLabel, draft.idNumber || '—', onEditIdentity],
    ['ID photos', imageSummary(TIER2_STEP_IMAGES.identity), onEditIdentity],
    ['Photo & signature', imageSummary(TIER2_STEP_IMAGES.selfie), onEditSelfie],
    ['Utility bill', imageSummary(TIER2_STEP_IMAGES.residence)],
    ['Politically exposed', draft.pep === 'true' ? 'Yes' : draft.pep === 'false' ? 'No' : '—'],
  ];

  return (
    <View
      style={[
        styles.reviewCard,
        { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
      ]}
    >
      <View style={styles.reviewHead}>
        <Text style={[styles.reviewTitle, { color: colors.foreground }]}>What we will send</Text>
        <Text style={[styles.reviewHint, { color: colors.mutedForeground }]}>
          Check before you submit
        </Text>
      </View>
      {rows.map(([label, value, onEdit]) => {
        const missing = value === '—' || value.endsWith('missing');
        return (
          <View key={label} style={styles.reviewRow}>
            <Text style={[styles.reviewLabel, { color: colors.mutedForeground }]}>{label}</Text>
            <View style={styles.reviewValueGroup}>
              <Text
                style={[
                  styles.reviewValue,
                  { color: missing ? colors.destructive : colors.foreground },
                ]}
                numberOfLines={2}
              >
                {value}
              </Text>
              {onEdit ? (
                <TouchableOpacity onPress={onEdit} hitSlop={8} accessibilityRole="button">
                  <Text style={[styles.reviewEdit, { color: colors.primary }]}>Edit</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  rail: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingBottom: 14 },
  railItem: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  railDot: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  railNum: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5 },
  railLine: { flex: 1, height: 2, marginHorizontal: 4 },
  content: { paddingHorizontal: 20, gap: 14 },
  intro: { gap: 4, marginBottom: 2 },
  introTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  introBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  pepBlock: { gap: 8 },
  pepQuestion: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  pepHelp: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  pepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1.5,
    padding: 14,
  },
  pepText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  reviewCard: { borderWidth: StyleSheet.hairlineWidth, padding: 14, gap: 8 },
  reviewHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  reviewTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  reviewHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  reviewEdit: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  reviewRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  reviewLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  reviewValueGroup: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    flexShrink: 1,
    justifyContent: 'flex-end',
  },
  reviewValue: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    flexShrink: 1,
    textAlign: 'right',
  },
});
