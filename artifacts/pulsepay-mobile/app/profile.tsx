import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { SvgUri } from 'react-native-svg';
import * as ImagePicker from 'expo-image-picker';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { Button } from '@/components/Button';
import { api, ApiError } from '@/lib/api';
import { TIER_DISPLAY } from '@/lib/kyc';
import {
  AVATAR_SEEDS,
  buildNamePayload,
  dicebearAvatarUrl,
  fullName,
  initials,
  memberSinceLabel,
  validateNameDraft,
} from '@/lib/profileLogic';
import {
  availableProofSources,
  proofFormatsNote,
  proofFromAsset,
  proofSourcesNote,
  type ProofSourceId,
} from '@/lib/proofPicker';
import {
  approvedChangeNotYetVisible,
  changedFields,
  describeNameChangeTime,
  draftFromCurrent,
  nameChangeCountdown,
  outcomeStillRelevant,
  pendingRequest,
  pendingReviewNotice,
  requestFormData,
  scheduledNameChangeOf,
  scheduledNameText,
  statusPresentation,
  validateDocument,
  validateDraft,
  DOCUMENT_TYPE_OPTIONS,
  REASON_MAX_LENGTH,
  type ChangeRequestDraft,
  type ChangeRequestSummary,
  type CurrentDetails,
} from '@/lib/changeRequestLogic';
import { queryClient } from '@/lib/queryClient';

/** Renders an avatar URL: DiceBear SVGs via SvgUri, uploaded data/photo via Image. */
function Avatar({
  url,
  size,
  fallback,
  colors,
}: {
  url?: string | null;
  size: number;
  fallback: string;
  colors: ReturnType<typeof useColors>;
}) {
  const isSvg = !!url && url.startsWith('http') && url.includes('dicebear');
  if (url && isSvg) {
    return <SvgUri width={size} height={size} uri={url} />;
  }
  if (url) {
    return <Image source={{ uri: url }} style={{ width: size, height: size }} contentFit="cover" />;
  }
  return (
    <View style={[styles.avatarFallback, { width: size, height: size, backgroundColor: colors.primaryFill }]}>
      <Text style={[styles.avatarInitials, { color: colors.primaryForeground, fontSize: size * 0.34 }]}>
        {fallback}
      </Text>
    </View>
  );
}

export default function ProfileScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user, refreshUser } = useAuth();
  const { accountNumber } = useAccountNumber();

  /*
   * Details the customer gave us that this screen never showed.
   *
   * All of them already arrive on `GET /api/auth/user` — `toSafeUser` returns the whole users
   * row minus a secret denylist — so these were data the screen declined to render rather than
   * data it did not have. Each is conditional: "Gender: —" for somebody who has not reached
   * the step that collects it is noise.
   */
  const genderLabel = (() => {
    const raw = String((user as any)?.gender ?? '').trim();
    if (!raw) return null;
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  })();

  /*
   * The server-composed address is preferred over rebuilding it from parts, so one spelling of
   * the customer's address exists in the product. The fallback covers rows written before
   * `users.address` was populated.
   */
  const addressLabel = (() => {
    const composed = String((user as any)?.address ?? '').trim();
    if (composed) return composed;
    const parts = [
      (user as any)?.streetAddress,
      (user as any)?.city,
      (user as any)?.lga,
      (user as any)?.state,
    ]
      .map((part) => String(part ?? '').trim())
      .filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  })();

  /*
   * Which document is on file, never the number. `bvnOnFile`/`ninOnFile` are the presence
   * booleans toSafeUser derives for exactly this; the encrypted values never leave the server.
   */
  const identityLabel = (() => {
    const held = [
      (user as any)?.bvnOnFile ? 'BVN' : null,
      (user as any)?.ninOnFile ? 'NIN' : null,
    ].filter(Boolean) as string[];
    return held.length ? `${held.join(' and ')} on file` : null;
  })();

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

  const changeRequestsQuery = useQuery<{ requests: ChangeRequestSummary[] }>({
    queryKey: ['/api/profile/change-requests'],
    queryFn: () => api.get<{ requests: ChangeRequestSummary[] }>('/api/profile/change-requests'),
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
  const firstProblem = draftProblem ?? validateDocument(requestDoc, requestDocType);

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
      return api.uploadForm(
        '/api/profile/change-requests',
        requestFormData(requestDraft, currentDetails, requestDoc, requestDocType),
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/profile/change-requests'] });
      setShowRequest(false);
      setRequestTouched(false);
      setRequestError(null);
      // Cleared with the rest of the form. A retained attachment would be silently reused
      // by the next request the customer opened.
      setRequestDoc(null);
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

  const [showAvatar, setShowAvatar] = useState(false);
  const [showNameEdit, setShowNameEdit] = useState(false);
  const [firstName, setFirstName] = useState(user?.firstName ?? '');
  const [middleName, setMiddleName] = useState(user?.middleName ?? '');
  const [lastName, setLastName] = useState(user?.lastName ?? '');
  const [error, setError] = useState<string | null>(null);

  const tier = (user?.kycTier ?? 0) as 0 | 1 | 2 | 3;
  const tierLabel = TIER_DISPLAY[tier]?.label ?? `Tier ${tier}`;
  const name = fullName(user ?? {});
  const memberSince = memberSinceLabel(user?.createdAt);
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

  const selectDicebear = useMutation({
    mutationFn: (avatarUrl: string) => api.patch('/api/auth/profile/avatar-url', { avatarUrl }),
    onSuccess: async () => {
      setShowAvatar(false);
      await refreshUser();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not update your avatar.'),
  });

  const uploadPhoto = useMutation({
    mutationFn: (file: { uri: string; name: string; type: string }) =>
      api.upload('/api/auth/profile/avatar', 'avatar', file),
    onSuccess: async () => {
      setShowAvatar(false);
      await refreshUser();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not upload your photo.'),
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
  const attachProof = async (source: ProofSourceId) => {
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
          : 'PulsePay needs access to your photos so you can attach your ID. You can enable it in Settings.',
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
    const problem = validateDocument(picked, requestDocType);
    if (problem) {
      setRequestError(problem.message);
      return;
    }
    setRequestDoc(picked);
    // Attaching counts as engaging with the form, so problems may surface from here on.
    setRequestTouched(true);
  };

  const pickPhoto = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        'Photo access needed',
        'PulsePay needs access to your photos so you can set a profile picture. You can enable it in Settings.',
      );
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.7,
      allowsEditing: true,
      aspect: [1, 1],
    });
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    uploadPhoto.mutate({
      uri: asset.uri,
      name: asset.fileName ?? 'avatar.jpg',
      type: asset.mimeType ?? 'image/jpeg',
    });
  };

  const openNameEdit = () => {
    setFirstName(user?.firstName ?? '');
    setMiddleName(user?.middleName ?? '');
    setLastName(user?.lastName ?? '');
    setShowNameEdit((v) => !v);
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Personal details" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Avatar + name */}
        <View style={styles.avatarBlock}>
          <View style={[styles.avatarRing, { borderColor: `${colors.primary}40` }]}>
            <View style={styles.avatarClip}>
              <Avatar url={user?.profileImageUrl} size={92} fallback={initials(user ?? {})} colors={colors} />
            </View>
            <TouchableOpacity
              style={[styles.avatarEdit, { backgroundColor: colors.primaryFill, borderColor: colors.background }]}
              onPress={() => setShowAvatar(true)}
              accessibilityLabel="Change photo"
            >
              <Feather name="camera" size={14} color={colors.primaryForeground} />
            </TouchableOpacity>
          </View>
          <Text style={[styles.name, { color: colors.foreground }]}>{name}</Text>
          <View style={[styles.tierChip, { backgroundColor: `${colors.primary}18` }]}>
            <Text style={[styles.tierText, { color: colors.primary }]}>
              Tier {tier} · {tierLabel}
            </Text>
          </View>
        </View>

        {/* Personal info */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.cardLabel, { color: colors.mutedForeground }]}>Personal information</Text>
          <InfoRow label="Full name" value={name} colors={colors} />
          <InfoRow label="Email" value={user?.email ?? '—'} verified colors={colors} />
          <InfoRow label="Phone" value={user?.phone ?? '—'} verified={user?.phoneVerified} colors={colors} />
          <InfoRow label="Date of birth" value={user?.dateOfBirth ?? 'Not provided'} colors={colors} />
          {/* From `virtual_accounts` via GET /api/virtual-account. Reading
              `user.accountNumber` here always produced the em dash. */}
          <InfoRow label="Account no." value={accountNumber ?? 'Not yet issued'} colors={colors} />
          {genderLabel && <InfoRow label="Gender" value={genderLabel} colors={colors} />}
          {addressLabel && <InfoRow label="Address" value={addressLabel} colors={colors} />}
          <InfoRow
            label="Identity"
            value={identityLabel ?? 'Not verified yet'}
            verified={!!identityLabel}
            colors={colors}
            last
          />
        </View>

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
                  These details are on your bank account, so a person checks each change. Nothing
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
                        onPress={() => attachProof(source.id)}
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

        {memberSince && <Text style={[styles.memberSince, { color: colors.mutedForeground }]}>{memberSince}</Text>}
      </ScrollView>

      {/* Avatar picker */}
      <Modal visible={showAvatar} transparent animationType="slide" onRequestClose={() => setShowAvatar(false)}>
        <View style={styles.sheetBackdrop}>
          <View style={[styles.sheet, { backgroundColor: colors.background, paddingBottom: bottomPad + 16 }]}>
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: colors.foreground }]}>Choose profile photo</Text>
              <TouchableOpacity onPress={() => setShowAvatar(false)} hitSlop={10} accessibilityLabel="Close">
                <Feather name="x" size={20} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[styles.uploadRow, { borderColor: colors.border }]}
              onPress={pickPhoto}
              disabled={uploadPhoto.isPending}
            >
              {uploadPhoto.isPending ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <Feather name="upload" size={16} color={colors.foreground} />
              )}
              <Text style={[styles.uploadText, { color: colors.foreground }]}>Upload a photo</Text>
            </TouchableOpacity>

            <Text style={[styles.orLabel, { color: colors.mutedForeground }]}>Or pick an avatar</Text>

            <FlatList
              data={AVATAR_SEEDS}
              keyExtractor={(s) => s}
              numColumns={4}
              columnWrapperStyle={{ gap: 12 }}
              contentContainerStyle={{ gap: 12 }}
              style={{ maxHeight: 320 }}
              renderItem={({ item: seed }) => {
                const url = dicebearAvatarUrl(seed);
                return (
                  <TouchableOpacity
                    style={[styles.avatarOption, { borderColor: colors.border }]}
                    onPress={() => selectDicebear.mutate(url)}
                    disabled={selectDicebear.isPending}
                  >
                    <SvgUri width={56} height={56} uri={url} />
                  </TouchableOpacity>
                );
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

function InfoRow({
  label,
  value,
  verified,
  colors,
  last,
}: {
  label: string;
  value: string;
  verified?: boolean;
  colors: ReturnType<typeof useColors>;
  last?: boolean;
}) {
  return (
    <View
      style={[
        styles.infoRow,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.infoLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.infoValueWrap}>
        <Text style={[styles.infoValue, { color: colors.foreground }]} numberOfLines={1}>
          {value}
        </Text>
        {verified && <Feather name="check-circle" size={13} color={colors.success} />}
      </View>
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

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  avatarBlock: { alignItems: 'center', gap: 10, paddingTop: 8 },
  avatarRing: { width: 104, height: 104, borderRadius: 26, borderWidth: 3, alignItems: 'center', justifyContent: 'center' },
  avatarClip: { width: 92, height: 92, borderRadius: 20, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  avatarInitials: { fontFamily: 'Outfit_700Bold' },
  avatarEdit: {
    position: 'absolute',
    bottom: -2,
    right: -2,
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 19, marginTop: 4 },
  tierChip: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: 20 },
  tierText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  cardLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 },
  infoRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 12 },
  infoLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textTransform: 'uppercase', letterSpacing: 0.3, width: 100 },
  infoValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
  infoValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5, flexShrink: 1, textAlign: 'right' },
  nameEditHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  nameEditTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  nameEditSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  nameForm: { gap: 12, marginTop: 14 },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  input: { borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, height: 46, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  requestHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  requestTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  requestSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, marginBottom: 6 },
  requestDiff: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 19 },
  requestLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  diffBox: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 2 },
  diffLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5 },
  // ── The supporting-document block ──────────────────────────────────────────
  requestHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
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
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center' },
  memberSince: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center' },
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 16, gap: 14 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontFamily: 'Outfit_700Bold', fontSize: 17 },
  uploadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    borderWidth: 1.5,
    borderRadius: 14,
    paddingVertical: 14,
  },
  uploadText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  orLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, textAlign: 'center' },
  avatarOption: {
    flex: 1,
    aspectRatio: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
