/**
 * Correcting the name or date of birth on the account.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is its own screen
 *
 * It used to be a collapsed card two thirds of the way down Personal details, under the identity
 * rows. That put a request that takes a person three days to review behind a screen customers open
 * to look at their own phone number, and behind a heading — "Something wrong here?" — that only
 * makes sense once you have already scrolled past the thing that is wrong.
 *
 * It is now a Services entry, alongside the other things a customer ASKS PulsePay to do: a limit
 * upgrade, a broadband subscription, a support case. That is the right shelf for it. A correction to
 * the name on a bank account is a request with a review and an outcome, not a setting you toggle, and
 * everything else shaped like that already lives in Services.
 *
 * Personal details still SHOWS the name; this screen is where you ask for it to be changed. The two
 * are linked by a row on Services rather than by nesting, so neither screen has to know about the
 * other's state.
 *
 * ## What is on it, in the order a customer needs it
 *
 *   1. A change already authorised but not yet live — the answer to "why does it still say the old
 *      name", which has to come before anything inviting a new request.
 *   2. The pending request, if one exists, with the option to withdraw it.
 *   3. Otherwise the form: the fields, the BVN/NIN warning, the mandatory proof, and the reason.
 *   4. The outcome of the last decided request, so a decline and its reason outlive the email.
 *   5. The one-time direct edit, when support has granted it. Still last, because it is the
 *      exception and not the door.
 *
 * The code here was MOVED rather than rewritten. Every sentence of copy on this screen was iterated
 * on for a reason — the BVN spelling warning exists because it is the most common cause of a decline,
 * the withdraw handler resets the draft because otherwise the card reopened itself already expanded —
 * and retyping it would have quietly lost some of that. The logic in lib/changeRequestLogic.ts is
 * untouched and is still shared with web.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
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

function NameChangeScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, refreshUser } = useAuth();

  // ── Request a correction ──────────────────────────────────────────────────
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
  /*
   * The proof of the correction, and what kind of document it is.
   *
   * `size` is optional because ImagePicker does not always report `fileSize` — see
   * `validateDocument`, which lets an unmeasurable file through to the server rather than
   * refusing it on the basis of a missing field.
   */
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
  /*
   * An outcome is news, not a permanent fixture.
   *
   * `decided` is simply the newest decided row in a twenty-row history, so this card used to
   * render for ever — which is the reported complaint: finishing a name update and still
   * seeing the notice about it afterwards. `outcomeStillRelevant` gives an approval a day
   * and a decline a month, because a decline carries the only copy of the reviewer's reason.
   */
  const lastDecided = outcomeStillRelevant(decided) ? decided : undefined;

  /*
   * A name change that is authorised but not live yet.
   *
   * The name waits an hour before it becomes visible — see lib/changeRequestLogic.ts and
   * api-server/src/nameChangeSchedule.ts. Until then the screen must show the CURRENT name
   * (which is still the truth) and say plainly when the new one arrives.
   */
  const scheduledName = scheduledNameChangeOf(user as any);

  /*
   * Pull the new name through when it actually lands.
   *
   * Approval happens server-side, out of band, and the write now happens an hour later
   * again — so there are two moments this screen can be wrong, and they need different
   * treatment.
   *
   * `approvedChangeNotYetVisible` handles the first: an approved change whose values are not
   * what is on screen AND which is not merely waiting for its hour. Passing `scheduledName`
   * is what makes that distinction; without it, the one-shot below would fire immediately,
   * refetch, still see the old name because the hour has not passed, and never retry —
   * leaving "Approved" above the old name for the whole hour with nothing left to correct
   * it. That is the original bug, reintroduced by the delay.
   *
   * The timer handles the second: when a schedule is armed, refresh once it is due.
   */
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

  /*
   * Wake up when the scheduled change is due.
   *
   * Two phases, because the server applies the change on a two-minute sweep rather than at
   * the exact second:
   *
   *   before the effective time → ONE timer for the whole wait. Not a poll: a customer
   *     sitting on this screen for an hour should not generate 120 requests to be told
   *     nothing has changed yet.
   *   after it → poll every 30s, because the sweep may be up to two minutes behind, and
   *     stop as soon as the row comes back with the schedule cleared. That happens by
   *     itself: `scheduledAtMs` becomes null, this effect re-runs and returns early.
   */
  const scheduledAtMs = scheduledName?.effectiveAt.getTime() ?? null;
  const [dueTick, setDueTick] = useState(0);
  useEffect(() => {
    if (!scheduledAtMs) return;
    const msUntilDue = scheduledAtMs - Date.now();
    if (msUntilDue > 0) {
      // +5s so the first look happens after the sweep has plausibly run, not before it.
      const timer = setTimeout(() => setDueTick((v) => v + 1), msUntilDue + 5_000);
      return () => clearTimeout(timer);
    }
    void refreshUser();
    const poll = setInterval(() => {
      void refreshUser();
    }, 30_000);
    return () => clearInterval(poll);
    // `dueTick` is what promotes this effect from "waiting" to "polling".
  }, [scheduledAtMs, dueTick, refreshUser]);
  const draftProblem = validateDraft(requestDraft, currentDetails);
  const draftedChanges = changedFields(requestDraft, currentDetails);
  /*
   * Field problems are reported before document problems.
   *
   * Fetching an ID document is the more expensive errand, so asking for it while the form is
   * still malformed wastes that trip. The button stays disabled for either.
   */
  /*
   * ── The customer's signed letter of authorisation ──────────────────────────
   *
   * The authority for the change, in the customer's own words. A name correction changes the name on
   * a real account, so the instruction has to come from the person whose account it is.
   *
   * This replaced a consent tick-box and an e-mail field. Both were the wrong instrument: a tick
   * records that a screen was passed, not that anybody instructed anything, and the wording it asked
   * customers to agree to had PulsePay forwarding their documents to somebody else and warned them a
   * third party might get in touch. PulsePay holds the account and makes the correction itself. The
   * letter is addressed to us, and nothing on this screen suggests otherwise.
   *
   * A second attachment rather than a second screen: the customer is already here with a document in
   * their hand, and splitting the two uploads across steps is how one of them gets forgotten.
   */
  const [requestLetter, setRequestLetter] = useState<{
    uri: string;
    name: string;
    type: string;
    size?: number;
  } | null>(null);

  /*
   * Guidance from the server, with the same list as a local fallback.
   *
   * Falling back to the same points rather than to nothing: a customer on an older build is about to
   * write a letter by hand, and an empty checklist means they write the wrong one and have to do it
   * twice. A parity test pins the two copies equal.
   */
  const letterPoints =
    changeRequestsQuery.data?.authorisationLetter?.mustInclude ?? AUTHORISATION_LETTER_POINTS;
  const letterSummary =
    changeRequestsQuery.data?.authorisationLetter?.summary ?? AUTHORISATION_LETTER_SUMMARY;

  const firstProblem =
    draftProblem ??
    validateDocument(requestDoc, requestDocType) ??
    validateAuthorisationLetter(requestLetter);

  /*
   * Multipart, not JSON.
   *
   * The server requires a supporting document on every correction, so `api.post` — which
   * JSON-stringifies — can no longer carry this request at all. `api.request` is handed a
   * `FormData` body; `apiFetch` sees it and leaves the Content-Type unset so the platform
   * can add the multipart boundary, and skips HMAC signing, which only covers string bodies.
   */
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
      // Cleared with the rest of the form. A retained attachment would be silently reused
      // by the next request the customer opened — and reusing a LETTER would be worse than
      // reusing a proof, because it would carry the previous request's instruction.
      setRequestDoc(null);
      setRequestLetter(null);
      Alert.alert('Request submitted', 'Our compliance team will review it. Nothing has changed yet.');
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
      /*
       * Reset the form state, not just the query.
       *
       * Withdrawing flips the render from the pending card back to the "Something wrong
       * here?" card — and `showRequest` was still true from before the request was
       * submitted, so that card came back already expanded, with the stale draft in it and
       * the close icon showing. The screen looked like it had reopened itself for editing.
       */
      setShowRequest(false);
      setRequestTouched(false);
      setRequestError(null);
      setRequestDoc(null);
      Alert.alert('Request withdrawn', 'You can submit a new one now.');
    },
    onError: (err: unknown) => {
      Alert.alert(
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
      /*
       * Say what happened, because nothing on screen will change for an hour.
       *
       * Closing the form silently after a save that has no visible effect reads as a
       * failure — the name above is still the old one. The server returns the effective
       * time precisely so this can be stated rather than guessed at.
       */
      const effectiveAt = result?.nameChangeEffectiveAt
        ? new Date(result.nameChangeEffectiveAt)
        : null;
      if (effectiveAt && !Number.isNaN(effectiveAt.getTime())) {
        Alert.alert(
          'Name change saved',
          `Your account will show the new name ${describeNameChangeTime(effectiveAt)} — ` +
            `${nameChangeCountdown(effectiveAt)}. Your name is used on statements and your ` +
            `card, so changes take an hour to go through.`,
        );
      }
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not update your name.'),
  });

  /*
   * Attach the proof of the correction.
   *
   * ## Why the camera and the library, and not a document browser
   *
   * `expo-document-picker` would add PDFs, and it is a native module — adding it means a new
   * binary, so every customer on the current build would have to reinstall before they could
   * request a correction at all. An ID document is something you photograph, so the camera
   * and the photo library cover the real cases; the validator still accepts a `.pdf` if one
   * ever arrives from elsewhere, and the copy on this screen promises only what these two
   * buttons can actually produce.
   *
   * The size and extension checks are `validateDocument`'s, shared with web, so a file this
   * screen accepts is one the server will accept.
   */
  /*
   * One picker for both attachments.
   *
   * `target` says which slot the result lands in. Copying this function for the letter would mean
   * two permission flows, two normalisers and two sets of copy to keep in step — and the one that
   * got less attention would be the letter, which is the attachment that actually carries the
   * customer's authority.
   */
  const attachDocument = async (source: ProofSourceId, target: 'proof' | 'letter') => {
    setRequestError(null);

    /*
     * ── The PDF source ───────────────────────────────────────────────────────
     * `availableProofSources()` only offers this once `expo-document-picker` is in
     * MODULES_IN_BINARY, so on a build that has it this branch is replaced by the picker
     * call — see DEFERRED_UNTIL_NATIVE_BUILD in lib/nativeBinaryContract.ts, which explains
     * why a lazy require in a try/catch is NOT an acceptable substitute. Everything after the
     * picker returns is already wired: `proofFromAsset` normalises a document asset exactly
     * as it normalises a photo.
     *
     * Unreachable on the current binary, and kept as a courtesy rather than a dead end in
     * case a build lands the module without this call being written.
     */
    if (source === 'files') {
      Alert.alert(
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
      Alert.alert(
        source === 'camera' ? 'Camera access needed' : 'Photo access needed',
        source === 'camera'
          ? 'PulsePay needs your camera so you can photograph your ID. You can enable it in Settings.'
          : 'PulsePay needs access to your photos so you can attach your document. You can enable it in Settings.',
      );
      return;
    }
    const result =
      source === 'camera'
        ? await ImagePicker.launchCameraAsync({ quality: 0.8 })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            quality: 0.8,
            allowsMultipleSelection: false,
          });
    if (result.canceled || !result.assets?.length) return;

    /*
     * One normaliser for every source. It settles the filename against the reported MIME
     * type, which matters more than it did: the server now verifies magic bytes, so a name
     * whose extension contradicts the content is refused as a format mismatch — a refusal
     * caused by our own naming rather than by anything the customer did.
     */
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
    // Attaching counts as engaging with the form, so problems may surface from here on.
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
        {/*
          Said once, at the top. On Personal details this context was carried by the surrounding
          identity rows; on a screen of its own it has to be stated, or the customer arrives at a form
          with no idea that a person reads it or how long that takes.
        */}
        <Text style={[styles.intro, { color: colors.mutedForeground }]}>
          Your name and date of birth are on your PulsePay account, so a person checks every change.
          Nothing changes until it is approved.
        </Text>

        {/*
          ── A name change that is authorised but not live yet ────────────────────
          Shown above everything else about corrections, because it is the answer to the
          question a customer has when the name on this screen is not the one they just
          asked for. It states the new name and the clock time it arrives — a clock time
          rather than a countdown, so it is still correct when the screen is reopened.
        */}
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

        {/*
          ── Request a correction ────────────────────────────────────────────────
          The normal path now. `allowNameEdit` below is the support exception rather than the
          only door — see lib/changeRequestLogic.ts for why that order was backwards.
        */}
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
            {/*
              The submission date and the review state in one sentence, because that is the
              pair of facts a waiting customer is actually after. The `detail` line that
              follows says what has NOT happened yet, which the date alone does not give.
            */}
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
                {/*
                  The single most common reason a correction is declined. The name we hold is
                  matched against the BVN/NIN record on every identity call, so a spelling
                  that differs from those records cannot be approved however correct it
                  looks — saying so here is cheaper for the customer than a decline three
                  days later.
                */}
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

                {/*
                  ── Proof of the correction ──────────────────────────────────────────────
                  Mandatory, and placed directly under the fields it evidences. A reviewer is
                  being asked to change the name on a bank account; before this existed the
                  only thing they had to go on was the sentence in `reason`.
                */}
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
                  {/*
                    Chips rather than a picker. React Native has no cross-platform inline
                    select, and a modal for six options is more ceremony than the choice
                    deserves. The values are the server's own DOCUMENT_TYPES.
                  */}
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

                  {/*
                    Rendered from `availableProofSources()`, which consults MODULES_IN_BINARY.
                    The PDF source appears by itself in the build that ships
                    expo-document-picker — there is no second place to remember to update, so
                    the buttons and the formats line below cannot get out of step and promise
                    a format nothing on this build can produce.
                  */}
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
                {/*
                  ── Letter of authorisation ─────────────────────────────────────────────
                  Placed last, after the customer has seen exactly what they are asking to change,
                  because the letter has to state the corrected spelling and they need it in front
                  of them to write it.

                  A second attachment, and deliberately not a tick-box. The version this replaced
                  asked the customer to agree to a statement and give an e-mail address a third
                  party would write to — neither of which is an instruction, and the third party was
                  not something a PulsePay customer should have been reading about at all. This is
                  their letter, addressed to us.

                  The checklist comes from the server so the guidance on screen and the rule the
                  reviewer applies are the same list.
                */}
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
                {/*
                  Held until the reason has been blurred: every field starts unchanged, so the
                  form would otherwise be red the instant it opens.
                */}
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

        {/* The outcome of the last decided request, so a decline and its reason outlive the email. */}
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
        {/* Name edit (gated) — the one-time unlock an admin can still grant directly. */}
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
  /** Used by the change-request form to hold validation back until the field is left. */
  onBlur?: () => void;
  error?: string;
  /** The reason field is a paragraph a human reads, so it needs room to be one. */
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
        // A multiline TextInput on Android centres its text vertically without this, which puts
        // the first line of a three-line box in the middle of it.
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

/*
 * The style keys the form uses, copied VERBATIM from the screen it moved off.
 *
 * Not rewritten. The first version of this file used generic sizes and dropped the fontFamily
 * entries, which would have rendered the whole form in the system font while every other screen in
 * the app uses Plus Jakarta Sans - a change nobody asked for, on the screen where a customer is
 * reading their own name back carefully.
 *
 * `content` and `intro` are the only additions, and only because this is now a screen with its own
 * scroll container rather than a card inside somebody else's.
 */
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
  /** One line of the "your letter must include" checklist. */
  letterPointRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 6 },
  letterPointText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
  },
  consentRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 12 },
  /* 20px and square: a tick target smaller than this is missed on a phone, and a round one reads as
     a radio button, i.e. as one of several choices rather than a single agreement. */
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

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function NameChangeScreenRoute() {
  return <NameChangeScreen key={useScreenInstance('/name-change')} />;
}
