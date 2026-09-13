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
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  ID_EXPIRY_DATE_RULE,
  ID_ISSUE_DATE_RULE,
  formatDateInput,
  parseDateInput,
  toDateInputDisplay,
  type DateInputRule,
} from '@/lib/dateInput';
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
 * Fourteen fields and five photos cannot go on one phone screen, so they are split.
 * `lib/kycTier2.ts` owns the field list, the per-step rules and the payload builder,
 * so what the customer is asked for and what the provider is sent can never drift
 * apart.
 *
 * ## Three steps, not five
 *
 * The split was `document → photos → address → declaration → review`, which followed
 * the shape of the §6a payload rather than anything a customer recognises. The
 * complaint was about the count: *"NIN verification should be one step not 4 … I
 * thought it NIN other ID and Utility?"* Two of those five hardly earned a screen —
 * `declaration` was one radio group, `review` collected nothing.
 *
 * It is now `identity → selfie → residence`, grouped by what the customer is holding,
 * with each photo on the step for the thing it is a photo of. Nothing left the
 * payload: 9PSB rejects an incomplete bundle, so this is a regrouping and not a
 * reduction. The review summary survives as a compact card above the submit button on
 * `residence`.
 *
 * The state lives in ONE `Tier2Draft` object held for the whole wizard. Going back
 * a step never discards anything — a customer who has photographed four documents
 * and then taps Back to correct a street name would otherwise lose the lot.
 */
export default function IdentityScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Tier2Step>('identity');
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

  /*
   * Dates are typed, not picked, so the field shows YYYY/MM/DD while the draft
   * keeps the ISO form the shared validator and the API both expect.
   *
   * Two pieces of state for one field looks redundant until you consider a
   * half-typed value: `15/01/20` is not a date, so the draft must NOT hold it —
   * `validateTier2Step` would otherwise let the customer continue with a year of
   * `20`. The draft is therefore only written when the value parses, and cleared
   * when it does not, which is what keeps the Continue button honest.
   */
  const [dateText, setDateText] = useState<Record<'idIssueDate' | 'idExpiryDate', string>>({
    idIssueDate: toDateInputDisplay(draft.idIssueDate),
    idExpiryDate: toDateInputDisplay(draft.idExpiryDate),
  });

  const onDateChange = (field: 'idIssueDate' | 'idExpiryDate', typed: string) => {
    const display = formatDateInput(typed);
    setDateText((prev) => ({ ...prev, [field]: display }));
    const rule = field === 'idIssueDate' ? ID_ISSUE_DATE_RULE : ID_EXPIRY_DATE_RULE;
    const parsed = parseDateInput(display, rule);
    set(field, parsed.ok ? parsed.iso : '');
  };

  /*
   * Prefer our own message over the shared validator's. The shared one can only say
   * the field is missing, because from its point of view an unparsed date and an
   * untouched field look identical — both are `''`. `parseDateInput` knows WHY:
   * "That issue date is in the future", "The month you entered has 30 days".
   */
  const dateErr = (field: 'idIssueDate' | 'idExpiryDate', rule: DateInputRule) => {
    if (!showErrors) return undefined;
    const parsed = parseDateInput(dateText[field], rule);
    return parsed.ok ? undefined : parsed.error;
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
        /*
         * Always sent: 9PSB refuse with `96 nin is required` when it is absent, whatever `idType`
         * says. `ninForUpgrade` reads it from `idNumber` for a NIN submission and from the separate
         * field for the other three documents.
         */
        nin: ninForUpgrade(draft),
        ...(requiresExpiry(draft.idType) && draft.idExpiryDate
          ? { idExpiryDate: draft.idExpiryDate.trim() }
          : {}),
        /*
         * Top-level, and NOT inside `documents`.
         *
         * `documents` is forwarded verbatim to 9PSB, which has no postcode field. Putting
         * it there would send an unrecognised key into the wallet-upgrade payload to
         * satisfy the card issuer instead — see `buildTier2Documents`. Here it is our own
         * field on our own request, which the server persists for the card KYC sync.
         */
        postalCode: draft.postalCode.trim(),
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
              'Your documents are in review. Verification usually completes within a few minutes.',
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
            `We still need: ${missing.join(', ')}. Please check the earlier steps.`,
          );
          // Stay on `residence`: it holds the submit button and the summary, so the
          // missing list is read next to the thing it is about.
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

        {/* ── Step 1: identity — the ID's details AND its two scans ────────── */}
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
            {/*
              The NIN, asked for whenever the chosen document is NOT a NIN.

              9PSB require it on every Tier 2 upgrade regardless of the document uploaded — measured,
              `96 nin is required` — so picking a driver's licence, voter's card or passport used to
              earn a provider rejection after the customer had photographed four documents and taken
              a selfie. Asked on the screen where the document is chosen instead.
            */}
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
            {/*
              `number-pad` rather than `numbers-and-punctuation`: the separators are
              inserted for the customer, so a keyboard offering `/` and `-` only
              invites the malformed input this field used to accept.
            */}
            <FormInput
              label="Issue date"
              placeholder={DATE_INPUT_PLACEHOLDER}
              value={dateText.idIssueDate}
              onChangeText={(t) => onDateChange('idIssueDate', t)}
              keyboardType="number-pad"
              maxLength={DATE_INPUT_MAX_LENGTH}
              error={dateErr('idIssueDate', ID_ISSUE_DATE_RULE)}
            />
            {requiresExpiry(draft.idType) && (
              <FormInput
                label="Expiry date"
                placeholder={DATE_INPUT_PLACEHOLDER}
                value={dateText.idExpiryDate}
                onChangeText={(t) => onDateChange('idExpiryDate', t)}
                keyboardType="number-pad"
                maxLength={DATE_INPUT_MAX_LENGTH}
                error={dateErr('idExpiryDate', ID_EXPIRY_DATE_RULE)}
              />
            )}
            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              A NIN does not expire, so no expiry date is needed for it.
            </Text>

            {/*
              The ID card scans, directly under the number they carry. These were two
              of five uploads on a separate "Photos" screen, so the customer typed a
              number here and photographed the card it came from two screens later.
            */}
            <StepImages
              fields={TIER2_STEP_IMAGES.identity}
              draft={draft}
              onChange={setImage}
              error={err('images') ? errors.images : undefined}
            />
          </>
        )}

        {/* ── Step 2: selfie — the two pictures of the person ──────────────── */}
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

        {/* ── Step 3: residence — address, bill, PEP, summary, submit ──────── */}
        {step === 'residence' && (
          <>
            <StepIntro
              title="Where you live"
              body="This must match the address on the utility bill you attach below."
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
            {/*
              Postcode.
              
              Asked here so it is asked once, on the screen already about where the
              customer lives, rather than turning up later as a lone blocker on Create
              Card. The help text explains why a Nigerian bank is asking for something no
              Nigerian bank has ever asked them for, and says it is the area's code rather
              than the street's — which is the misunderstanding that otherwise produces a
              made-up number.
            */}
            <FormInput
              label="Postcode"
              placeholder="e.g. 100001"
              value={draft.postalCode}
              onChangeText={(t) => set('postalCode', t.replace(/[^0-9]/g, '').slice(0, 6))}
              keyboardType="number-pad"
              maxLength={6}
              help="Six digits, for your area — not your street. It's required to issue a card, so entering it now means you won't be asked again when you create one."
              error={err('postalCode')}
            />
            <FormInput
              label="Place of birth (optional)"
              placeholder="e.g. Enugu"
              value={draft.placeOfBirth}
              onChangeText={(t) => set('placeOfBirth', t)}
              autoCapitalize="words"
            />
            {/*
              The utility bill sits with the address it is evidence for, rather than
              three screens away in a bundle of five unrelated uploads.
            */}
            <StepImages
              fields={TIER2_STEP_IMAGES.residence}
              draft={draft}
              onChange={setImage}
              error={err('images') ? errors.images : undefined}
            />

            {/*
              The PEP declaration. This had a screen to itself, which is hard to
              justify for one radio group — and it is a question about the customer's
              standing, which belongs with the rest of their circumstances.
            */}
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

            {/*
              The summary, immediately above submit.

              This is what the `review` step used to be. The check was worth keeping — a
              customer about to hand over an ID number and five photos should see what is
              going — but a screen that collected nothing was the fifth of five, and being
              counted through it is what the complaint was about. So it is one card, not a
              page, with taps back to the two steps that are not on screen.
            */}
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

        {/* Nav — the last step submits; every other step continues. */}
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

/**
 * The capture cards belonging to one step, plus that step's image error.
 *
 * Extracted because all three steps now capture something — the old wizard had a
 * single `photos` screen, so this loop existed once inline. Driven by the shared
 * `TIER2_STEP_IMAGES` map, so a step cannot show a card for an image the shared
 * validator does not check on that step, or the other way round.
 *
 * The running total is the whole bundle's, not this step's: 9PSB's budget applies to
 * the request, so a per-step figure would understate what is being sent.
 */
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

/**
 * A compact "here is what we are about to send", rendered above the submit button.
 *
 * One line per group rather than the four cards the `review` screen used, because on a
 * phone this has to sit above the submit button without burying it — the point is that
 * the customer checks and submits in one place, instead of being walked to a fifth
 * screen to do it.
 *
 * Only `identity` and `selfie` get Edit taps. The address, bill and PEP answer are on
 * this screen already, so a link back to it would be a link to here.
 */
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
  const addressLine =
    [draft.houseNumber, draft.streetName].filter(Boolean).join(' ') +
    [draft.city, draft.state]
      .filter(Boolean)
      .map((part) => `, ${part}`)
      .join('');

  const rows: [string, string, (() => void)?][] = [
    [idTypeLabel, draft.idNumber || '—', onEditIdentity],
    ['ID photos', imageSummary(TIER2_STEP_IMAGES.identity), onEditIdentity],
    ['Photo & signature', imageSummary(TIER2_STEP_IMAGES.selfie), onEditSelfie],
    ['Address', addressLine || '—'],
    ['Local government', draft.localGovernment || '—'],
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
        // '—' and '… missing' both mean 9PSB would reject this, so both read red.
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
  introTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  introBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  pepBlock: { gap: 8 },
  pepQuestion: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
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
  reviewTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 14.5 },
  reviewHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  reviewEdit: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  reviewRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  reviewLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  /* Value and its Edit tap share the right-hand column, so the row stays one line. */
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
