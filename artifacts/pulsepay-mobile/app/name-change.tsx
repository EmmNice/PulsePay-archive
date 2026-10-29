import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/Button';
import { api, ApiError } from '@/lib/api';
import { buildNamePayload, validateNameDraft } from '@/lib/profileLogic';
import {
  DOCUMENT_TYPE_OPTIONS,
  REASON_MAX_LENGTH,
  approvedChangeNotYetVisible,
  changedFields,
  describeNameChangeTime,
  draftFromCurrent,
  nameChangeCountdown,
  outcomeStillRelevant,
  pendingRequest,
  pendingReviewNotice,
  requestFormData,
  validateAuthorisationLetter,
  AUTHORISATION_LETTER_POINTS,
  AUTHORISATION_LETTER_SUMMARY,
  scheduledNameChangeOf,
  scheduledNameText,
  statusPresentation,
  validateDocument,
  validateDraft,
  type ChangeRequestDraft,
  type ChangeRequestSummary,
  type CurrentDetails,
} from '@/lib/changeRequestLogic';
import {
  availableProofSources,
  proofFormatsNote,
  proofFromAsset,
  proofSourcesNote,
  type ProofSourceId,
} from '@/lib/proofPicker';
import { queryClient } from '@/lib/queryClient';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { appAlert } from '@/lib/appDialog';
import { withLockSuppressed } from '@/lib/lockSuppression';

function NameChangeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, refreshUser } = useAuth();

  const currentDetails: CurrentDetails = {
    firstName: user?.firstName ?? null,
    middleName: (user as any)?.middleName ?? null,
    lastName: user?.lastName ?? null,
    dateOfBirth: user?.dateOfBirth ?? null,
  };

  const [showRequest, setShowRequest] = useState(false);
  const [requestDraft, setRequestDraft] = useState<ChangeRequestDraft>(() =>
    draftFromCurrent(currentDetails),
  );
  const [requestTouched, setRequestTouched] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [requestDoc, setRequestDoc] = useState<{
    uri: string;
    name: string;
    type: string;
    size?: number;
  } | null>(null);
  const [requestDocType, setRequestDocType] = useState<string>('NIN_SLIP');

  const changeRequestsQuery = useQuery<{
    requests: ChangeRequestSummary[];
    authorisationLetter?: { required?: boolean; summary?: string; mustInclude?: readonly string[] };
  }>({
    queryKey: ['/api/profile/change-requests'],
    queryFn: () =>
      api.get<{
        requests: ChangeRequestSummary[];
        authorisationLetter?: {
          required?: boolean;
          summary?: string;
          mustInclude?: readonly string[];
        };
      }>('/api/profile/change-requests'),
    staleTime: 30 * 1000,
  });
  const pending = pendingRequest(changeRequestsQuery.data?.requests);
  const decided = changeRequestsQuery.data?.requests?.find(
    (r) => r.status === 'APPROVED' || r.status === 'REJECTED',
  );
  const lastDecided = outcomeStillRelevant(decided) ? decided : undefined;

  const scheduledName = scheduledNameChangeOf(user as any);

  const staleApproval = approvedChangeNotYetVisible(
    changeRequestsQuery.data?.requests,
    currentDetails,
    scheduledName,
  );
  const refreshedForRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!staleApproval) return;
    if (refreshedForRequest.current === staleApproval.id) return;
    refreshedForRequest.current = staleApproval.id;
    void refreshUser();
  }, [staleApproval, refreshUser]);

  const scheduledAtMs = scheduledName?.effectiveAt.getTime() ?? null;
  const [dueTick, setDueTick] = useState(0);
  useEffect(() => {
    if (!scheduledAtMs) return;
    const msUntilDue = scheduledAtMs - Date.now();
    if (msUntilDue > 0) {
      const timer = setTimeout(() => setDueTick((v) => v + 1), msUntilDue + 5_000);
      return () => clearTimeout(timer);
    }
    void refreshUser();
    const poll = setInterval(() => {
      void refreshUser();
    }, 30_000);
    return () => clearInterval(poll);
  }, [scheduledAtMs, dueTick, refreshUser]);
  const draftProblem = validateDraft(requestDraft, currentDetails);
  const draftedChanges = changedFields(requestDraft, currentDetails);
  const [requestLetter, setRequestLetter] = useState<{
    uri: string;
    name: string;
    type: string;
    size?: number;
  } | null>(null);

  const letterPoints =
    changeRequestsQuery.data?.authorisationLetter?.mustInclude ?? AUTHORISATION_LETTER_POINTS;
  const letterSummary =
    changeRequestsQuery.data?.authorisationLetter?.summary ?? AUTHORISATION_LETTER_SUMMARY;

  const firstProblem =
    draftProblem ??
    validateDocument(requestDoc, requestDocType) ??
    validateAuthorisationLetter(requestLetter);

  const submitRequest = useMutation({
    mutationFn: () => {
      if (!requestDoc) throw new Error('Attach proof of the correction before submitting.');
      if (!requestLetter) {
        throw new Error('Attach your signed letter of authorisation before submitting.');
      }
      return api.uploadForm(
        '/api/profile/change-requests',
        requestFormData(
          requestDraft,
          currentDetails,
          requestDoc,
          requestDocType,
          requestLetter,
        ),
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/profile/change-requests'] });
      setShowRequest(false);
      setRequestTouched(false);
      setRequestError(null);
      setRequestDoc(null);
      setRequestLetter(null);
      appAlert('Request submitted', 'Our compliance team will review it. Nothing has changed yet.');
    },
    onError: (err: unknown) => {
      setRequestError(
        err instanceof ApiError ? err.message : 'Could not submit the request. Please try again.',
      );
    },
  });

  const withdrawRequest = useMutation({
    mutationFn: (id: number) => api.post(`/api/profile/change-requests/${id}/withdraw`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/profile/change-requests'] });
      setShowRequest(false);
      setRequestTouched(false);
      setRequestError(null);
      setRequestDoc(null);
      appAlert('Request withdrawn', 'You can submit a new one now.');
    },
    onError: (err: unknown) => {
      appAlert(
        'Could not withdraw',
        err instanceof ApiError ? err.message : 'Please try again.',
      );
    },
  });

  const [showNameEdit, setShowNameEdit] = useState(false);
  const [firstName, setFirstName] = useState(user?.firstName ?? '');
  const [middleName, setMiddleName] = useState(user?.middleName ?? '');
  const [lastName, setLastName] = useState(user?.lastName ?? '');
  const [error, setError] = useState<string | null>(null);
  const allowNameEdit = !!user?.allowNameEdit;

  const nameValidation = validateNameDraft(
    { firstName, middleName, lastName },
    { firstName: user?.firstName ?? '', middleName: user?.middleName ?? '', lastName: user?.lastName ?? '' },
  );

  const updateName = useMutation({
    mutationFn: () =>
      api.patch<{ nameChangeEffectiveAt?: string }>(
        '/api/auth/profile',
        buildNamePayload({ firstName, middleName, lastName }),
      ),
    onSuccess: async (result) => {
      setError(null);
      setShowNameEdit(false);
      await refreshUser();
      const effectiveAt = result?.nameChangeEffectiveAt
        ? new Date(result.nameChangeEffectiveAt)
        : null;
      if (effectiveAt && !Number.isNaN(effectiveAt.getTime())) {
        appAlert(
          'Name change saved',
          `Your account will show the new name ${describeNameChangeTime(effectiveAt)} — ` +
            `${nameChangeCountdown(effectiveAt)}. Your name is used on statements and your ` +
            `card, so changes take an hour to go through.`,
        );
      }
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not update your name.'),
  });

  const attachDocument = async (source: ProofSourceId, target: 'proof' | 'letter') => {
    setRequestError(null);

    if (source === 'files') {
      appAlert(
        'Attach a photo instead',
        'Choosing a PDF needs the next app update. For now, take or choose a photo of the document.',
      );
      return;
    }

    const permission =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      appAlert(
        source === 'camera' ? 'Camera access needed' : 'Photo access needed',
        source === 'camera'
          ? 'PulsePay needs your camera so you can photograph your ID. You can enable it in Settings.'
          : 'PulsePay needs access to your photos so you can attach your document. You can enable it in Settings.',
      );
      return;
    }
    const result =
      source === 'camera'
        ? await withLockSuppressed(() => ImagePicker.launchCameraAsync({ quality: 0.8 }))
        : await withLockSuppressed(() => ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            quality: 0.8,
            allowsMultipleSelection: false,
          }));
    if (result.canceled || !result.assets?.length) return;

    const picked = proofFromAsset(result.assets[0]!);
    const problem =
      target === 'proof'
        ? validateDocument(picked, requestDocType)
        : validateAuthorisationLetter(picked);
    if (problem) {
      setRequestError(problem.message);
      return;
    }
    if (target === 'letter') {
      setRequestLetter(picked);
      return;
    }
    setRequestDoc(picked);
    setRequestTouched(true);
  };

  const openNameEdit = () => {
    setFirstName(user?.firstName ?? '');
    setMiddleName(user?.middleName ?? '');
    setLastName(user?.lastName ?? '');
    setShowNameEdit((v) => !v);
  };
  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Name and date of birth" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad }]}
        keyboardShouldPersistTaps="handled"
      >
        {}
        <Text style={[styles.intro, { color: colors.mutedForeground }]}>
          Your name and date of birth are on your PulsePay account, so a person checks every change.
          Nothing changes until it is approved.
        </Text>

        {}
        {scheduledName && (
          <View
            style={[styles.card, { backgroundColor: `${colors.primary}0C`, borderColor: `${colors.primary}40` }]}
            testID="name-change-scheduled"
          >
            <View style={styles.requestHeaderRow}>
              <Feather name="clock" size={16} color={colors.primary} />
              <Text style={[styles.requestTitle, { color: colors.foreground }]}>
                Name change in progress
              </Text>
            </View>
            <Text style={[styles.requestSub, { color: colors.mutedForeground }]}>
              Your account will show{' '}
              <Text style={{ color: colors.foreground, fontWeight: '600' }}>
                {scheduledNameText(scheduledName)}
              </Text>{' '}
              {describeNameChangeTime(scheduledName.effectiveAt)}.
            </Text>
            <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
              Your name appears on your statements and your card, so a change takes an hour to
              go through. Nothing else about your account is affected.
            </Text>
          </View>
        )}

        {}
        {pending ? (
          <View
            style={[styles.card, { backgroundColor: `${colors.warning}12`, borderColor: `${colors.warning}40` }]}
            testID="change-request-pending"
          >
            <View style={styles.requestHeaderRow}>
              <Feather name="clock" size={16} color={colors.warning} />
              <Text style={[styles.requestTitle, { color: colors.foreground }]}>
                {statusPresentation(pending.status).label}
              </Text>
            </View>
            {}
            <Text
              style={[styles.requestSub, { color: colors.mutedForeground }]}
              testID="change-request-pending-notice"
            >
              {pendingReviewNotice(pending)}
            </Text>
            <Text style={[styles.requestSub, { color: colors.mutedForeground }]}>
              {statusPresentation(pending.status).detail}
            </Text>
            {pending.changes.map((c) => (
              <Text key={c.field} style={[styles.requestDiff, { color: colors.foreground }]}>
                {c.label}: {c.from || '(none)'} → {c.to || '(none)'}
              </Text>
            ))}
            <TouchableOpacity
              onPress={() => withdrawRequest.mutate(pending.id)}
              disabled={withdrawRequest.isPending}
              testID="button-withdraw-change-request"
              style={{ paddingVertical: 8 }}
            >
              <Text style={[styles.requestLink, { color: colors.primary }]}>
                {withdrawRequest.isPending ? 'Withdrawing…' : 'Withdraw this request'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <TouchableOpacity
              style={styles.nameEditHeader}
              onPress={() => {
                setShowRequest((v) => !v);
                if (!showRequest) {
                  setRequestDraft(draftFromCurrent(currentDetails));
                  setRequestTouched(false);
                  setRequestError(null);
                }
              }}
              testID="button-open-change-request"
            >
              <Feather name={showRequest ? 'x' : 'edit-2'} size={16} color={colors.primary} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.nameEditTitle, { color: colors.foreground }]}>
                  Something wrong here?
                </Text>
                <Text style={[styles.nameEditSub, { color: colors.mutedForeground }]}>
                  Request a correction to your name or date of birth
                </Text>
              </View>
            </TouchableOpacity>
            {showRequest && (
              <View style={styles.nameForm}>
                <Text style={[styles.requestSub, { color: colors.mutedForeground }]}>
                  These details are on your PulsePay account, so a person checks each change. Nothing
                  changes until it is approved.
                </Text>
                <LabeledInput
                  label="First name"
                  value={requestDraft.firstName}
                  onChangeText={(v) => setRequestDraft({ ...requestDraft, firstName: v })}
                  colors={colors}
                />
                <LabeledInput
                  label="Middle name (optional)"
                  value={requestDraft.middleName}
                  onChangeText={(v) => setRequestDraft({ ...requestDraft, middleName: v })}
                  colors={colors}
                />
                <LabeledInput
                  label="Last name"
                  value={requestDraft.lastName}
                  onChangeText={(v) => setRequestDraft({ ...requestDraft, lastName: v })}
                  colors={colors}
                />
                {}
                <Text
                  style={[styles.requestHint, { color: colors.mutedForeground }]}
                  testID="bvn-match-note"
                >
                  Ensure spelling matches your BVN/NIN records exactly to avoid rejection.
                </Text>
                <LabeledInput
                  label="Date of birth (YYYY-MM-DD)"
                  value={requestDraft.dateOfBirth}
                  onChangeText={(v) => setRequestDraft({ ...requestDraft, dateOfBirth: v })}
                  colors={colors}
                />

                {}
                <View
                  style={[
                    styles.proofBox,
                    { backgroundColor: colors.muted, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.requestHeaderRow}>
                    <Feather name="shield" size={15} color={colors.primary} />
                    <Text style={[styles.proofTitle, { color: colors.foreground }]}>
                      Proof of Name Correction / Legal ID
                    </Text>
                  </View>
                  <Text style={[styles.requestHint, { color: colors.mutedForeground }]}>
                    {proofSourcesNote()}
                  </Text>

                  <Text style={[styles.proofLabel, { color: colors.mutedForeground }]}>
                    Document type
                  </Text>
                  {}
                  <View style={styles.docTypeRow}>
                    {DOCUMENT_TYPE_OPTIONS.map((option) => {
                      const active = option.value === requestDocType;
                      return (
                        <TouchableOpacity
                          key={option.value}
                          onPress={() => setRequestDocType(option.value)}
                          style={[
                            styles.docTypeChip,
                            {
                              backgroundColor: active ? colors.primary : 'transparent',
                              borderColor: active ? colors.primary : colors.border,
                            },
                          ]}
                          testID={`chip-document-type-${option.value}`}
                        >
                          <Text
                            style={[
                              styles.docTypeChipText,
                              { color: active ? colors.primaryForeground : colors.mutedForeground },
                            ]}
                          >
                            {option.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  {}
                  <View style={styles.proofActions}>
                    {availableProofSources().map((source) => (
                      <TouchableOpacity
                        key={source.id}
                        onPress={() => attachDocument(source.id, 'proof')}
                        style={[styles.proofButton, { borderColor: colors.border }]}
                        testID={`button-attach-proof-${source.id}`}
                      >
                        <Feather name={source.icon} size={15} color={colors.primary} />
                        <Text style={[styles.proofButtonText, { color: colors.foreground }]}>
                          {source.label}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {requestDoc ? (
                    <View style={styles.requestHeaderRow}>
                      <Feather name="check-circle" size={15} color={colors.success} />
                      <Text
                        style={[styles.proofAttached, { color: colors.foreground }]}
                        numberOfLines={1}
                        testID="text-proof-attached"
                      >
                        {requestDoc.name}
                      </Text>
                      <TouchableOpacity
                        onPress={() => setRequestDoc(null)}
                        testID="button-remove-proof"
                      >
                        <Text style={[styles.requestLink, { color: colors.primary }]}>Remove</Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <Text
                      style={[styles.requestHint, { color: colors.mutedForeground }]}
                      testID="document-limits-note"
                    >
                      {proofFormatsNote()}
                    </Text>
                  )}
                </View>
                <LabeledInput
                  label="Why is this change needed?"
                  value={requestDraft.reason}
                  onChangeText={(v) => setRequestDraft({ ...requestDraft, reason: v })}
                  onBlur={() => setRequestTouched(true)}
                  multiline
                  maxLength={REASON_MAX_LENGTH}
                  colors={colors}
                />
                {}
                <View
                  style={[
                    styles.proofBox,
                    { backgroundColor: colors.muted, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.requestHeaderRow}>
                    <Feather name="edit-3" size={15} color={colors.primary} />
                    <Text style={[styles.proofTitle, { color: colors.foreground }]}>
                      Letter of authorisation
                    </Text>
                  </View>
                  <Text style={[styles.requestHint, { color: colors.mutedForeground }]}>
                    {letterSummary}
                  </Text>

                  <Text style={[styles.proofLabel, { color: colors.mutedForeground }]}>
                    Your letter must include
                  </Text>
                  {letterPoints.map((point) => (
                    <View key={point} style={styles.letterPointRow}>
                      <Feather name="check" size={13} color={colors.primary} />
                      <Text
                        style={[styles.letterPointText, { color: colors.foreground }]}
                      >
                        {point}
                      </Text>
                    </View>
                  ))}

                  <View style={styles.proofActions}>
                    {availableProofSources().map((source) => (
                      <TouchableOpacity
                        key={source.id}
                        onPress={() => attachDocument(source.id, 'letter')}
                        style={[styles.proofButton, { borderColor: colors.border }]}
                        testID={`button-attach-letter-${source.id}`}
                      >
                        <Feather name={source.icon} size={15} color={colors.primary} />
                        <Text style={[styles.proofButtonText, { color: colors.foreground }]}>
                          {source.label}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {requestLetter ? (
                    <View style={styles.requestHeaderRow}>
                      <Feather name="check-circle" size={15} color={colors.success} />
                      <Text
                        style={[styles.proofAttached, { color: colors.foreground }]}
                        numberOfLines={1}
                        testID="text-letter-attached"
                      >
                        {requestLetter.name}
                      </Text>
                      <TouchableOpacity
                        onPress={() => setRequestLetter(null)}
                        testID="button-remove-letter"
                      >
                        <Text style={[styles.requestLink, { color: colors.primary }]}>Remove</Text>
                      </TouchableOpacity>
                    </View>
                  ) : (
                    <Text
                      style={[styles.requestHint, { color: colors.mutedForeground }]}
                      testID="letter-limits-note"
                    >
                      {proofFormatsNote()}
                    </Text>
                  )}
                </View>

                {draftedChanges.length > 0 && (
                  <View style={[styles.diffBox, { backgroundColor: colors.muted, borderColor: colors.border }]}>
                    <Text style={[styles.diffLabel, { color: colors.mutedForeground }]}>
                      You are asking to change
                    </Text>
                    {draftedChanges.map((c) => (
                      <Text key={c.field} style={[styles.requestDiff, { color: colors.foreground }]}>
                        {c.label}: {c.from || '(none)'} → {c.to || '(none)'}
                      </Text>
                    ))}
                  </View>
                )}
                {}
                {requestTouched && firstProblem && (
                  <Text style={[styles.error, { color: colors.destructive }]} testID="change-request-problem">
                    {firstProblem.message}
                  </Text>
                )}
                {requestError && (
                  <Text style={[styles.error, { color: colors.destructive }]}>{requestError}</Text>
                )}
                <Button
                  title="Submit Correction Request"
                  onPress={() => {
                    setRequestError(null);
                    submitRequest.mutate();
                  }}
                  loading={submitRequest.isPending}
                  disabled={!!firstProblem || submitRequest.isPending}
                />
              </View>
            )}
          </View>
        )}

        {}
        {!pending && lastDecided && (
          <View
            style={[
              styles.card,
              {
                backgroundColor:
                  lastDecided.status === 'APPROVED' ? `${colors.success}12` : `${colors.destructive}12`,
                borderColor:
                  lastDecided.status === 'APPROVED' ? `${colors.success}40` : `${colors.destructive}40`,
              },
            ]}
            testID="change-request-outcome"
          >
            <View style={styles.requestHeaderRow}>
              <Feather
                name={lastDecided.status === 'APPROVED' ? 'check-circle' : 'x-circle'}
                size={16}
                color={lastDecided.status === 'APPROVED' ? colors.success : colors.destructive}
              />
              <Text style={[styles.requestTitle, { color: colors.foreground }]}>
                {statusPresentation(lastDecided.status).label}
              </Text>
            </View>
            <Text style={[styles.requestSub, { color: colors.mutedForeground }]}>
              {statusPresentation(lastDecided.status).detail}
            </Text>
            {lastDecided.reviewNote && (
              <Text style={[styles.requestDiff, { color: colors.foreground }]}>
                {lastDecided.reviewNote}
              </Text>
            )}
          </View>
        )}
        {}
        {allowNameEdit && (
          <View style={[styles.card, { backgroundColor: `${colors.primary}0C`, borderColor: `${colors.primary}40` }]}>
            <TouchableOpacity style={styles.nameEditHeader} onPress={openNameEdit}>
              <Feather name={showNameEdit ? 'x' : 'edit-2'} size={16} color={colors.primary} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.nameEditTitle, { color: colors.primary }]}>Update your name</Text>
                <Text style={[styles.nameEditSub, { color: colors.mutedForeground }]}>
                  One-time edit granted by support
                </Text>
              </View>
            </TouchableOpacity>
            {showNameEdit && (
              <View style={styles.nameForm}>
                <LabeledInput label="First name" value={firstName} onChangeText={setFirstName} error={nameValidation.errors.firstName} colors={colors} />
                <LabeledInput label="Middle name (optional)" value={middleName} onChangeText={setMiddleName} colors={colors} />
                <LabeledInput label="Last name" value={lastName} onChangeText={setLastName} error={nameValidation.errors.lastName} colors={colors} />
                {error && <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>}
                <Button
                  title="Save name"
                  onPress={() => {
                    setError(null);
                    updateName.mutate();
                  }}
                  loading={updateName.isPending}
                  disabled={!nameValidation.valid || !nameValidation.changed || updateName.isPending}
                />
                <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
                  Permission auto-expires after saving.
                </Text>
              </View>
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function LabeledInput({
  label,
  value,
  onChangeText,
  onBlur,
  error,
  multiline,
  maxLength,
  colors,
}: {
  label: string;
  value: string;
  onChangeText: (t: string) => void;
  onBlur?: () => void;
  error?: string;
  multiline?: boolean;
  maxLength?: number;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onBlur={onBlur}
        multiline={multiline}
        maxLength={maxLength}
        textAlignVertical={multiline ? 'top' : 'center'}
        style={[
          styles.input,
          multiline ? { height: 88, paddingTop: 10 } : null,
          { backgroundColor: colors.background, borderColor: error ? colors.destructive : colors.border, color: colors.foreground },
        ]}
      />
      {error && <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 20, paddingTop: 8, gap: 16 },
  intro: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  flex: { flex: 1 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  requestHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  requestTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  requestSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, marginBottom: 6 },
  requestHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
  requestDiff: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 19 },
  requestLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center' },
  nameEditHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  nameEditTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  nameEditSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  nameForm: { gap: 12, marginTop: 14 },
  proofBox: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 8 },
  proofTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, flex: 1 },
  proofLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5 },
  docTypeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  docTypeChip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 },
  docTypeChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  proofActions: { flexDirection: 'row', gap: 8 },
  proofButton: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, borderWidth: 1, borderStyle: 'dashed', borderRadius: 12, height: 44 },
  proofButtonText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  proofAttached: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, flex: 1 },
  letterPointRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 6 },
  letterPointText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
  },
  consentRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 12 },
  consentBox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  consentText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  diffBox: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 2 },
  diffLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  input: { borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, height: 46, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
});

export default function NameChangeScreenRoute() {
  return <NameChangeScreen key={useScreenInstance('/name-change')} />;
}
