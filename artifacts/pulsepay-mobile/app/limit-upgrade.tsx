/**
 * Request Limit Upgrade — Premium VIP.
 * ─────────────────────────────────────────────────────────────────────────────
 * Services → Request limit upgrade → proof of address, income, volume, address → submit.
 *
 * ## Why the server decides eligibility, not this screen
 *
 * The gate is `kycTier >= 3`, and the obvious implementation reads the tier off the cached
 * `user` object from `AuthContext`. That object is populated at sign-in and can be hours
 * stale — so a customer whose tier changed would either be shown a form the server will
 * refuse, or blocked from one they now qualify for.
 *
 * `GET /api/limit-upgrade/eligibility` answers the whole question in one call: whether they
 * may apply, the sentence to show if not, whether they already have a grant, and the state of
 * any previous request. The dropdown options come from the same response, so the ids this
 * screen posts cannot drift from the ones the server validates.
 *
 * ## Why the steps are gated rather than validated at the end
 *
 * Four things are collected and none of them is optional. Validating on submit means a
 * customer who missed the document scrolls back through three answered questions to find out
 * which one was wrong. Each step here refuses to advance until it is satisfied, so the error
 * is always about the thing on screen.
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
// The one place the grant's customer-facing name lives, so this screen cannot drift from the others.
import { ULTIMATE_LABEL } from '@/lib/accountStanding';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, ApiError, formatNaira } from '@/lib/api';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { useScreenInstance } from '@/hooks/useScreenInstance';

interface Option {
  id: string;
  label: string;
}

interface Eligibility {
  eligible: boolean;
  /**
   * An approved grant that is not currently in effect, because the account is below the tier a grant
   * may be held at. Distinct from `granted` (in effect) and from never having applied — the three
   * need different words. Optional so an older payload without it behaves as before.
   */
  grantDormant?: boolean;
  kycTier: number;
  minTier: number;
  ineligibleReason: string | null;
  granted: boolean;
  grantedAt: string | null;
  grantedDailyNgn: number | null;
  request: {
    id: number;
    status: string;
    submittedAt: string;
    reviewedAt: string | null;
    rejectionReason: string | null;
  } | null;
  incomeSources: Option[];
  volumeBands: Option[];
}

/** A picked file, in the shape `api.uploadForm` needs. */
interface PickedDoc {
  uri: string;
  name: string;
  type: string;
}

/**
 * The extension, from the uri.
 *
 * Mirrors the server's multer filter (`.jpg .jpeg .png .pdf .webp`) so a file the picker
 * allows is one the server will accept — the alternative is a customer discovering the
 * restriction only after the upload fails.
 */
function guessExtension(uri: string): string {
  return uri.match(/\.(jpe?g|png|webp|pdf)(\?|$)/i)?.[1]?.toLowerCase() ?? 'jpg';
}

type Step = 'document' | 'income' | 'volume' | 'address' | 'review';

const STEP_ORDER: Step[] = ['document', 'income', 'volume', 'address', 'review'];

function LimitUpgradeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();

  const [step, setStep] = useState<Step>('document');
  const [doc, setDoc] = useState<PickedDoc | null>(null);
  const [incomeSource, setIncomeSource] = useState<string | null>(null);
  const [volume, setVolume] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');

  const eligibilityQ = useQuery({
    queryKey: ['limit-upgrade-eligibility'],
    queryFn: () => api.get<Eligibility>('/api/limit-upgrade/eligibility'),
    retry: 1,
  });

  const submit = useMutation({
    mutationFn: async () => {
      /*
       * One multipart request carrying the file AND the metadata, using `api.uploadForm`
       * rather than `api.upload` for exactly that reason. Two requests would risk a stored
       * document belonging to no request, or a request with no document — and a customer who
       * believes they have applied in both cases.
       */
      const form = new FormData();
      form.append('document', {
        uri: doc!.uri,
        name: doc!.name,
        type: doc!.type,
      } as unknown as Blob);
      form.append('incomeSource', incomeSource!);
      form.append('expectedMonthlyVolume', volume!);
      form.append('address', address.trim());
      return api.uploadForm<{ requestId: number; message: string }>(
        '/api/kyc/tier3-vip-request',
        form,
      );
    },
    onSuccess: () => {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      void qc.invalidateQueries({ queryKey: ['limit-upgrade-eligibility'] });
      setError('');
    },
    onError: (e: unknown) => {
      setError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
    },
  });

  const data = eligibilityQ.data;
  const incomeLabel = useMemo(
    () => data?.incomeSources.find((o) => o.id === incomeSource)?.label ?? null,
    [data, incomeSource],
  );
  const volumeLabel = useMemo(
    () => data?.volumeBands.find((o) => o.id === volume)?.label ?? null,
    [data, volume],
  );

  const pick = async (from: 'library' | 'camera') => {
    setError('');
    try {
      const permission =
        from === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        setError(
          from === 'camera'
            ? 'Camera access is needed to photograph your bill.'
            : 'Photo access is needed to attach your bill.',
        );
        return;
      }
      const result =
        from === 'camera'
          ? await ImagePicker.launchCameraAsync({ quality: 0.8 })
          : await ImagePicker.launchImageLibraryAsync({ quality: 0.8 });
      if (result.canceled || !result.assets?.length) return;
      const asset = result.assets[0]!;
      setDoc({
        uri: asset.uri,
        name: `proof-of-address.${guessExtension(asset.uri)}`,
        type: asset.mimeType || 'image/jpeg',
      });
    } catch {
      setError('That file could not be attached. Please try another.');
    }
  };

  const advance = () => {
    setError('');
    const i = STEP_ORDER.indexOf(step);
    if (i < STEP_ORDER.length - 1) setStep(STEP_ORDER[i + 1]!);
  };

  const back = () => {
    setError('');
    const i = STEP_ORDER.indexOf(step);
    if (i > 0) setStep(STEP_ORDER[i - 1]!);
    else router.back();
  };

  const header = (
    <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
      <TouchableOpacity onPress={back} style={styles.back} testID="limit-upgrade-back">
        <Feather name={step === 'document' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
      </TouchableOpacity>
      <Text style={[styles.headerTitle, { color: colors.foreground }]}>Request limit upgrade</Text>
      <View style={{ width: 30 }} />
    </View>
  );

  // ── Loading ────────────────────────────────────────────────────────────────
  if (eligibilityQ.isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        {header}
        <View style={styles.centre}>
          <ActivityIndicator color={colors.primary} />
        </View>
      </View>
    );
  }

  if (eligibilityQ.isError || !data) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        {header}
        <View style={styles.body}>
          <Notice tone="warning" title="Could not load this page">
            Check your connection and try again. Nothing about your account has changed.
          </Notice>
          <Button title="Try again" variant="outline" onPress={() => void eligibilityQ.refetch()} />
        </View>
      </View>
    );
  }

  // ── Already granted ────────────────────────────────────────────────────────
  if (data.granted) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        {header}
        <View style={styles.body}>
          <Notice tone="success" title="Your account is Ultimate">
            {data.grantedDailyNgn
              ? `Your daily transfer limit is ${formatNaira(data.grantedDailyNgn)} and there is no maximum balance on your wallet.`
              : 'Your high-volume limits are active.'}
          </Notice>
          <Button title="Done" onPress={() => router.back()} />
        </View>
      </View>
    );
  }

  // ── Pending review ─────────────────────────────────────────────────────────
  if (data.request?.status === 'PENDING_VIP_REVIEW' || submit.isSuccess) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        {header}
        <View style={styles.body}>
          <Notice tone="pending" title="Under review">
            Your request is with our compliance team, who confirm your transaction volume before
            granting Ultimate. This usually takes 2–3 business days, and we will email you as soon as
            it has been reviewed — there is nothing further to do. Your current limits are unaffected
            while you wait.
          </Notice>
          <Button title="Done" onPress={() => router.back()} />
        </View>
      </View>
    );
  }

  // ── Not eligible ───────────────────────────────────────────────────────────
  if (!data.eligible) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        {header}
        <View style={styles.body}>
          {/*
            The exact sentence the server supplies, rather than one written here. One message,
            one source — and a blocked customer is given the next step rather than only the
            refusal, which is the difference between a dead end and a route forward.
          */}
          {/*
            The title follows the state, because these are two different customers.
            "Tier 3 verification required" reads as "you have never had this" — which is wrong, and
            confusing, for somebody whose upgrade IS approved and is dormant only because their tier
            was reduced. They would reasonably wonder why they are being told to apply for something
            they already hold. The body sentence comes from the server either way.
          */}
          <Notice
            tone="warning"
            title={data.grantDormant ? `Your ${ULTIMATE_LABEL} limits are paused` : 'Tier 3 verification required'}
            testID="limit-upgrade-blocked"
          >
            {data.ineligibleReason ??
              'You must complete Tier 3 verification before requesting a high-volume limit upgrade.'}
          </Notice>
          <Button title="Complete Tier 3 verification" onPress={() => router.push('/kyc')} />
          <Button title="Not now" variant="ghost" onPress={() => router.back()} />
        </View>
      </View>
    );
  }

  const stepIndex = STEP_ORDER.indexOf(step);

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {header}

      {/* Progress, so a multi-step form says how long it is. */}
      <View style={styles.progressRow}>
        {STEP_ORDER.map((s, i) => (
          <View
            key={s}
            style={[
              styles.progressBar,
              { backgroundColor: i <= stepIndex ? colors.primary : colors.muted },
            ]}
          />
        ))}
      </View>

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {data.request?.status === 'REJECTED' && data.request.rejectionReason ? (
          <Notice tone="warning" title="Your last request was not approved">
            {data.request.rejectionReason} You can apply again below.
          </Notice>
        ) : null}

        {step === 'document' && (
          <>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>Proof of address</Text>
            <Text style={[styles.stepHint, { color: colors.mutedForeground }]}>
              A utility bill in your name — electricity, water or waste — issued in the last three
              months. Photos and PDFs up to 5MB.
            </Text>

            {doc ? (
              <View style={[styles.docCard, { backgroundColor: colors.card, borderColor: colors.primary, borderRadius: colors.radius }]}>
                {/* A PDF has no preview; the tile shows the filename instead of a broken image. */}
                {doc.name.endsWith('.pdf') ? (
                  <View style={[styles.pdfBox, { backgroundColor: `${colors.primary}18` }]}>
                    <Feather name="file-text" size={28} color={colors.primary} />
                  </View>
                ) : (
                  <Image source={{ uri: doc.uri }} style={styles.preview} resizeMode="cover" />
                )}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.docName, { color: colors.foreground }]} numberOfLines={1}>
                    {doc.name}
                  </Text>
                  <TouchableOpacity onPress={() => setDoc(null)}>
                    <Text style={[styles.docRemove, { color: colors.destructive }]}>Remove</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : (
              <View style={styles.pickRow}>
                <Button
                  title="Take a photo"
                  variant="outline"
                  onPress={() => void pick('camera')}
                  style={styles.pickBtn}
                  testID="limit-upgrade-camera"
                />
                <Button
                  title="Choose a file"
                  variant="outline"
                  onPress={() => void pick('library')}
                  style={styles.pickBtn}
                  testID="limit-upgrade-library"
                />
              </View>
            )}
          </>
        )}

        {step === 'income' && (
          <>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>
              Primary source of income
            </Text>
            <Text style={[styles.stepHint, { color: colors.mutedForeground }]}>
              What most of the money moving through your account comes from.
            </Text>
            <Choices
              options={data.incomeSources}
              value={incomeSource}
              onSelect={setIncomeSource}
              testIDPrefix="income"
            />
          </>
        )}

        {step === 'volume' && (
          <>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>
              Expected monthly volume
            </Text>
            <Text style={[styles.stepHint, { color: colors.mutedForeground }]}>
              Roughly how much you expect to move through PulsePay each month.
            </Text>
            <Choices
              options={data.volumeBands}
              value={volume}
              onSelect={setVolume}
              testIDPrefix="volume"
            />
          </>
        )}

        {step === 'address' && (
          <>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>
              Residential or business address
            </Text>
            <Text style={[styles.stepHint, { color: colors.mutedForeground }]}>
              It must match the address on the bill you attached.
            </Text>
            <FormInput
              value={address}
              onChangeText={setAddress}
              placeholder="House number, street, area, city, state"
              multiline
              testID="limit-upgrade-address"
            />
          </>
        )}

        {step === 'review' && (
          <>
            <Text style={[styles.stepTitle, { color: colors.foreground }]}>Check and submit</Text>
            <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <Row label="Proof of address" value={doc?.name ?? '—'} colors={colors} />
              <Row label="Income source" value={incomeLabel ?? '—'} colors={colors} />
              <Row label="Monthly volume" value={volumeLabel ?? '—'} colors={colors} />
              <Row label="Address" value={address.trim() || '—'} colors={colors} last />
            </View>
            <Text style={[styles.stepHint, { color: colors.mutedForeground }]}>
              Ultimate is for customers whose volume is above the Premium (Tier 3) ₦2,000,000 daily
              limit — typically small businesses. Our compliance team confirms your volume against
              your account history, usually within 2–3 business days. You will be emailed either way,
              and your current limits are unaffected while you wait.
            </Text>
          </>
        )}

        {error ? (
          <Text style={[styles.error, { color: colors.destructive }]} testID="limit-upgrade-error">
            {error}
          </Text>
        ) : null}

        <View style={{ height: 8 }} />

        {step === 'review' ? (
          <Button
            title="Submit request"
            onPress={() => submit.mutate()}
            loading={submit.isPending}
            testID="limit-upgrade-submit"
          />
        ) : (
          /*
            Disabled until the step is satisfied, with the reason in the label. Validating
            everything at the end would send a customer back through three answered questions
            to discover which one was incomplete.
          */
          <Button
            title={
              step === 'document'
                ? doc
                  ? 'Continue'
                  : 'Attach your bill'
                : step === 'income'
                  ? incomeSource
                    ? 'Continue'
                    : 'Choose one'
                  : step === 'volume'
                    ? volume
                      ? 'Continue'
                      : 'Choose one'
                    : address.trim().length >= 10
                      ? 'Continue'
                      : 'Enter your full address'
            }
            onPress={advance}
            disabled={
              (step === 'document' && !doc) ||
              (step === 'income' && !incomeSource) ||
              (step === 'volume' && !volume) ||
              (step === 'address' && address.trim().length < 10)
            }
            testID="limit-upgrade-continue"
          />
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Choices({
  options,
  value,
  onSelect,
  testIDPrefix,
}: {
  options: Option[];
  value: string | null;
  onSelect: (id: string) => void;
  testIDPrefix: string;
}) {
  const colors = useColors();
  return (
    <View style={{ gap: 10 }}>
      {options.map((o) => {
        const active = value === o.id;
        return (
          <TouchableOpacity
            key={o.id}
            testID={`${testIDPrefix}-${o.id}`}
            onPress={() => {
              void Haptics.selectionAsync();
              onSelect(o.id);
            }}
            activeOpacity={0.85}
            style={[
              styles.choice,
              {
                backgroundColor: active ? `${colors.primary}14` : colors.card,
                borderColor: active ? colors.primary : colors.border,
                borderRadius: colors.radius,
              },
            ]}
          >
            <Text style={[styles.choiceLabel, { color: colors.foreground }]}>{o.label}</Text>
            <Feather
              name={active ? 'check-circle' : 'circle'}
              size={20}
              color={active ? colors.primary : colors.mutedForeground}
            />
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

function Row({
  label,
  value,
  colors,
  last,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  last?: boolean;
}) {
  return (
    <View
      style={[
        styles.row,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: colors.foreground }]} numberOfLines={3}>
        {value}
      </Text>
    </View>
  );
}

function Notice({
  tone,
  title,
  children,
  testID,
}: {
  tone: 'warning' | 'success' | 'pending';
  title: string;
  children: React.ReactNode;
  testID?: string;
}) {
  const colors = useColors();
  const accent =
    tone === 'success' ? colors.success : tone === 'pending' ? colors.warning : colors.warning;
  return (
    <View
      testID={testID}
      style={[
        styles.notice,
        { borderColor: accent, backgroundColor: `${accent}12`, borderRadius: colors.radius },
      ]}
    >
      <Text style={[styles.noticeTitle, { color: colors.foreground }]}>{title}</Text>
      <Text style={[styles.noticeBody, { color: colors.mutedForeground }]}>{children}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  progressRow: { flexDirection: 'row', gap: 4, paddingHorizontal: 20, paddingTop: 14 },
  progressBar: { flex: 1, height: 3, borderRadius: 2 },
  body: { padding: 20, gap: 14, flexGrow: 1 },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  stepTitle: { fontFamily: 'Outfit_700Bold', fontSize: 20, letterSpacing: -0.3 },
  stepHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  pickRow: { flexDirection: 'row', gap: 10 },
  pickBtn: { flex: 1 },
  docCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderWidth: 1.5,
  },
  preview: { width: 56, height: 56, borderRadius: 8 },
  pdfBox: { width: 56, height: 56, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  docName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  docRemove: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, marginTop: 4 },
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderWidth: 1.5,
  },
  choiceLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15, flex: 1 },
  summary: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16 },
  row: { paddingVertical: 14, gap: 4 },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  notice: { padding: 16, borderWidth: 1, gap: 6 },
  noticeTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  noticeBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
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
export default function LimitUpgradeScreenRoute() {
  return <LimitUpgradeScreen key={useScreenInstance('/limit-upgrade')} />;
}
