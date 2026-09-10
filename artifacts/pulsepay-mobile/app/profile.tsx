import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { SvgUri } from 'react-native-svg';
import * as ImagePicker from 'expo-image-picker';
import { useMutation } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { api, ApiError } from '@/lib/api';
import { TIER_DISPLAY } from '@/lib/kyc';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  AVATAR_SEEDS,
  dicebearAvatarUrl,
  fullName,
  initials,
  memberSinceLabel,
} from '@/lib/profileLogic';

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

function ProfileScreen() {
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


  const [showAvatar, setShowAvatar] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tier = (user?.kycTier ?? 0) as 0 | 1 | 2 | 3;
  /*
   * Prefer the server's grant-aware label, so an approved Ultimate customer reads "Ultimate" rather
   * than the hardcoded "Pro Tier". Falls back to the local tier table for an older app build that
   * predates `effectiveLimits`. See `GET /api/auth/user`.
   */
  const tierLabel = user?.effectiveLimits?.label ?? TIER_DISPLAY[tier]?.label ?? `Tier ${tier}`;
  const name = fullName(user ?? {});
  const memberSince = memberSinceLabel(user?.createdAt);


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
          ── No correction entry point on this screen, deliberately ────────────────
          The form is its own screen and is reached from Services → "Name and date of birth".

          A row pointing at it used to sit here, on the argument that somebody opening Personal
          details BECAUSE their name is wrong should be able to report it from the screen showing
          the problem. That argument lost: Personal details is where a customer READS their
          details, and a second route into a three-day review process made the screen look like a
          place to edit them. One entry point, under Services, where the other requests live.
        */}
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
  correctionRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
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
export default function ProfileScreenRoute() {
  return <ProfileScreen key={useScreenInstance('/profile')} />;
}
