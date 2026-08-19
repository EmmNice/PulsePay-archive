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
  stepNumber,
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_SPEC,
  TIER2_STEP_LABELS,
  TIER2_STEPS,
  totalImageBytes,
  validateTier2Step,
  type CapturedImage,
  type Tier2Draft,
  type Tier2Step,
} from '@/lib/kycTier2';

/**
 * Tier 2 — the 9PSB wallet upgrade.
 *
 * ## Why this is a wizard and not one field
 *
 * The web app asks for a NIN and nothing else, and that is exactly why Tier 2 has
 * been failing: 9PSB's `wallet_upgrade` (WaaS v3.1 §6a) is the only route to Tier
 * 2 — there is no standalone NIN lookup — and it requires a full document bundle.
 * The provider adapter checks that bundle before it will even call out, so a
 * request carrying only an ID number is rejected locally with "Missing required
 * document fields". Collecting all of it is the minimum that works.
 *
 * Fourteen fields and five photos cannot go on one phone screen, so they are split
 * into four short steps plus a review. `lib/kycTier2.ts` owns the field list, the
 * per-step rules and the payload builder, so what the customer is asked for and
 * what the provider is sent can never drift apart.
 *
 * The state lives in ONE `Tier2Draft` object held for the whole wizard. Going back
 * a step never discards anything — a customer who has photographed four documents
 * and then taps Back to correct a street name would otherwise lose the lot.
 */
export default function IdentityScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Tier2Step>('document');
  const [draft, setDraft] = useState<Tier2Draft>(() => emptyTier2Draft());
  const [showErrors, setShowErrors] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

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

  // LGAs depend on the chosen state, and 9PSB validates the pair — so they are
  // fetched per state rather than guessed from a bundled list that could drift.
  const lgaQ = useQuery({
    queryKey: ['onboarding-lgas', draft.state],
    queryFn: () => onboardingApi.states(draft.state),
    enabled: !!draft.state,
    staleTime: 24 * 60 * 60 * 1000,
  });

  // Adopt the server's default ID type rather than assuming NIN.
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
        ...(requiresExpiry(draft.idType) && draft.idExpiryDate
          ? { idExpiryDate: draft.idExpiryDate.trim() }
          : {}),
        documents: buildTier2Documents(draft),
      }),
    onMutate: () => setSubmitError(null),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['kyc-status'] });
      queryClient.invalidateQueries({ queryKey: ['auth-user'] });

      // A 202 means 9PSB has taken the upgrade but not settled it; the §9b
      // account-upgrade webhook resolves it later. Reporting that as success would
      // be a lie, and reporting it as failure would invite a duplicate submission.
      if (data.status === 'PENDING_REVIEW') {
        router.replace({
          pathname: '/kyc/success',
          params: {
            tier: '2',
            pending: '1',
            note:
              data.message ??
              'We have sent your documents to our banking partner. Verification usually completes within a few minutes.',
          },
        });
        return;
      }
      router.replace({ pathname: '/kyc/success', params: { tier: '2', note: '' } });
    },
    onError: (e) => {
      /*
       * The adapter answers a short bundle with `missing: [...]`. Naming the
       * fields is far more useful than "verification failed", and it is the error
       * a customer is most likely to hit.
       */
      if (e instanceof ApiError) {
        const missing = e.data?.missing;
        if (Array.isArray(missing) && missing.length) {
          setSubmitError(
            `Our banking partner still needs: ${missing.join(', ')}. Please check the earlier steps.`,
          );
          setStep('review');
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
    if (step === 'document') {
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

      {/* Step rail */}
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
        {/* Rejection banner — shown when user is resubmitting after a decline */}
        {rejectionReason ? (
          <Banner
            tone="error"
            title="Your previous submission was not approved"
            message={`${rejectionReason}\n\nYou can correct the issue and resubmit below.`}
          />
        ) : null}

        {/* ── Step 1: the document ─────────────────────────────────────────── */}
        {step === 'document' && (
          <>
            <StepIntro
              title="Your identity document"
              body="Our banking partner accepts a NIN, driver's licence, voter's card or international passport."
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
            <FormInput
              label="Issue date"
              placeholder="YYYY-MM-DD"
              value={draft.idIssueDate}
              onChangeText={(t) => set('idIssueDate', t)}
              keyboardType="numbers-and-punctuation"
              maxLength={10}
              error={err('idIssueDate')}
            />
            {requiresExpiry(draft.idType) && (
              <FormInput
                label="Expiry date"
                placeholder="YYYY-MM-DD"
                value={draft.idExpiryDate}
                onChangeText={(t) => set('idExpiryDate', t)}
                keyboardType="numbers-and-punctuation"
                maxLength={10}
                error={err('idExpiryDate')}
              />
            )}
            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              A NIN does not expire, so no expiry date is needed for it.
            </Text>
          </>
        )}

        {/* ── Step 2: photos ───────────────────────────────────────────────── */}
        {step === 'photos' && (
          <>
            <StepIntro
              title="Photos of you and your document"
              body="Five images are required by our banking partner. Keep each one clear and readable."
            />
            {TIER2_IMAGE_FIELDS.map((field) => (
              <DocumentCapture
                key={field}
                label={TIER2_IMAGE_SPEC[field].label}
                help={TIER2_IMAGE_SPEC[field].help}
                selfie={TIER2_IMAGE_SPEC[field].selfie}
                value={draft.images[field]}
                onChange={(image) => setImage(field, image)}
              />
            ))}
            {err('images') ? <Banner tone="error" message={errors.images!} /> : null}
            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              Attached so far: {Math.round(totalImageBytes(draft.images) / 1024)} KB
            </Text>
          </>
        )}

        {/* ── Step 3: address ──────────────────────────────────────────────── */}
        {step === 'address' && (
          <>
            <StepIntro
              title="Your residential address"
              body="This must match the address on the utility bill you attached."
            />
            <FormInput
              label="House number"
              placeholder="e.g. 14B"
              value={draft.houseNumber}
              onChangeText={(t) => set('houseNumber', t)}
              error={err('houseNumber')}
            />
            <FormInput
              label="Street name"
              placeholder="e.g. Adeola Odeku Street"
              value={draft.streetName}
              onChangeText={(t) => set('streetName', t)}
              autoCapitalize="words"
              error={err('streetName')}
            />
            <FormInput
              label="Nearest landmark"
              placeholder="e.g. Opposite Zenith Bank"
              value={draft.nearestLandmark}
              onChangeText={(t) => set('nearestLandmark', t)}
              autoCapitalize="sentences"
              error={err('nearestLandmark')}
            />
            <FormInput
              label="City / town"
              placeholder="e.g. Victoria Island"
              value={draft.city}
              onChangeText={(t) => set('city', t)}
              autoCapitalize="words"
              error={err('city')}
            />
            <SelectField
              label="State"
              placeholder="Select your state"
              value={draft.state}
              onChange={(next) => {
                // Changing state invalidates the LGA: 9PSB validates the pair, and
                // some LGA names repeat across states.
                setDraft((d) => ({ ...d, state: next, localGovernment: '' }));
              }}
              options={(statesQ.data?.states ?? []).map((s) => ({ value: s, label: s }))}
              error={err('state')}
            />
            <SelectField
              label="Local government area"
              placeholder={draft.state ? 'Select your LGA' : 'Select a state first'}
              value={draft.localGovernment}
              onChange={(next) => set('localGovernment', next)}
              options={(lgaQ.data?.lgas ?? []).map((l) => ({ value: l, label: l }))}
              disabled={!draft.state || lgaQ.isLoading}
              error={err('localGovernment')}
            />
            <FormInput
              label="Place of birth (optional)"
              placeholder="e.g. Enugu"
              value={draft.placeOfBirth}
              onChangeText={(t) => set('placeOfBirth', t)}
              autoCapitalize="words"
            />
          </>
        )}

        {/* ── Step 4: declaration ──────────────────────────────────────────── */}
        {step === 'declaration' && (
          <>
            <StepIntro
              title="Regulatory declaration"
              body="Nigerian regulation requires us to ask whether you are a politically exposed person. Answering yes does not stop your upgrade — it only adds a compliance review."
            />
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
          </>
        )}

        {/* ── Step 5: review ──────────────────────────────────────────────── */}
        {step === 'review' && (
          <>
            <StepIntro
              title="Check your details"
              body="These go to our banking partner exactly as shown. Tap any section to correct it."
            />

            <ReviewCard
              title="Document"
              onEdit={() => setStep('document')}
              rows={[
                ['Type', selectedType?.label ?? draft.idType],
                ['Number', draft.idNumber || '—'],
                ['Issued', draft.idIssueDate || '—'],
                ...(requiresExpiry(draft.idType)
                  ? ([['Expires', draft.idExpiryDate || '—']] as [string, string][])
                  : []),
              ]}
            />
            <ReviewCard
              title="Photos"
              onEdit={() => setStep('photos')}
              rows={TIER2_IMAGE_FIELDS.map((f) => [
                TIER2_IMAGE_SPEC[f].label,
                draft.images[f] ? 'Attached' : 'Missing',
              ])}
            />
            <ReviewCard
              title="Address"
              onEdit={() => setStep('address')}
              rows={[
                ['House number', draft.houseNumber || '—'],
                ['Street', draft.streetName || '—'],
                ['Landmark', draft.nearestLandmark || '—'],
                ['City', draft.city || '—'],
                ['State', draft.state || '—'],
                ['LGA', draft.localGovernment || '—'],
                ...(draft.placeOfBirth
                  ? ([['Place of birth', draft.placeOfBirth]] as [string, string][])
                  : []),
              ]}
            />
            <ReviewCard
              title="Declaration"
              onEdit={() => setStep('declaration')}
              rows={[['Politically exposed', draft.pep === 'true' ? 'Yes' : 'No']]}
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
              encrypted in transit and sent only to our licensed banking partner.
            </Text>
          </>
        )}

        {/* Nav */}
        {step === 'review' ? (
          <Button
            title="Submit to our banking partner"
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

        {/*
          No "Back" button here.

          `ScreenHeader` above is already given `onBack={goBack}`, so this rendered
          a second control calling the same handler — one at the top of the screen
          and one at the bottom of the form. The customer reported the same
          duplication on the web version of this screen.
        */}
      </KeyboardAwareScrollViewCompat>
    </View>
  );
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

function ReviewCard({
  title,
  rows,
  onEdit,
}: {
  title: string;
  rows: [string, string][];
  onEdit: () => void;
}) {
  const colors = useColors();
  return (
    <View
      style={[
        styles.reviewCard,
        { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
      ]}
    >
      <View style={styles.reviewHead}>
        <Text style={[styles.reviewTitle, { color: colors.foreground }]}>{title}</Text>
        <TouchableOpacity onPress={onEdit} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.reviewEdit, { color: colors.primary }]}>Edit</Text>
        </TouchableOpacity>
      </View>
      {rows.map(([label, value]) => {
        const missing = value === 'Missing' || value === '—';
        return (
          <View key={label} style={styles.reviewRow}>
            <Text style={[styles.reviewLabel, { color: colors.mutedForeground }]}>{label}</Text>
            <Text
              style={[
                styles.reviewValue,
                { color: missing ? colors.destructive : colors.foreground },
              ]}
              numberOfLines={2}
            >
              {value}
            </Text>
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
  introTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  introBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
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
  reviewTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5 },
  reviewEdit: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  reviewRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  reviewLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  reviewValue: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    flexShrink: 1,
    textAlign: 'right',
  },
});
