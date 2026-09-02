import { useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { DOCUMENT_KINDS } from '@/lib/business';
import { KYC_DOC_MAX_BYTES, isAcceptedDocumentName } from '@/lib/kyc';

interface UploadedDoc {
  kind: string;
  name: string;
  uploadedAt: string;
}

/**
 * Attach the certificates a compliance reviewer has to actually read.
 *
 * ## Why the 5 MB file path and not `DocumentCapture`
 *
 * `DocumentCapture` compresses to base64 under roughly 75 KB, because that is what
 * 9PSB's inline `wallet_upgrade` fields accept. That is the right tool for a
 * selfie or an ID card thumbnail and the wrong one here: a human has to read the
 * registration number off a CAC certificate, and 75 KB of a full page of text is
 * not legible. This uses the same multipart path as the proof-of-address upload,
 * with the same 5 MB ceiling and extension whitelist.
 *
 * Re-uploading the same kind REPLACES it, server-side. Correcting a bad photo of
 * your CAC certificate is the common case, and appending would leave a reviewer
 * choosing between two files with no way to tell which is current.
 */
export default function BusinessDocumentsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const [busyKind, setBusyKind] = useState<string | null>(null);

  const { data, isLoading } = useQuery<{ application: { documentCount: number; status: string } | null }>({
    queryKey: ['business-verification'],
    queryFn: () => api.get('/api/business/verification'),
    staleTime: 0,
  });

  const [uploaded, setUploaded] = useState<UploadedDoc[]>([]);

  const upload = useMutation({
    mutationFn: async ({ kind }: { kind: string }) => {
      const ImagePicker = await import('expo-image-picker');
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.8,
        allowsMultipleSelection: false,
      });
      if (picked.canceled || !picked.assets?.[0]) return null;

      const asset = picked.assets[0];
      /*
       * Checked on the device before uploading. The server enforces both limits
       * again — this exists so a customer on a slow connection is not made to wait
       * for a 5 MB upload only to be told the file was never acceptable.
       */
      const name = asset.fileName ?? `document-${Date.now()}.jpg`;
      if (!isAcceptedDocumentName(name)) {
        throw new Error('Attach a JPG, PNG, WebP or PDF file.');
      }
      if (asset.fileSize && asset.fileSize > KYC_DOC_MAX_BYTES) {
        throw new Error('That file is larger than 5 MB. Try a smaller photo.');
      }

      return api.upload<{ documents: UploadedDoc[] }>(
        '/api/business/verification/documents',
        'document',
        { uri: asset.uri, name, type: asset.mimeType ?? 'image/jpeg' },
        { kind },
      );
    },
    onSuccess: (result) => {
      if (!result) return; // cancelled
      setUploaded(result.documents ?? []);
      queryClient.invalidateQueries({ queryKey: ['business-verification'] });
    },
    onError: (e: unknown) =>
      Alert.alert(
        'Could not attach that',
        e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Please try again.',
      ),
    onSettled: () => setBusyKind(null),
  });

  const attachedKinds = new Set(uploaded.map((d) => d.kind));
  const closed = data?.application && data.application.status !== 'PENDING' && data.application.status !== 'UNDER_REVIEW';

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Documents" subtitle="Attach your business certificates" />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {isLoading ? (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : !data?.application ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>No application yet</Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              Submit your business details first, then come back to attach your certificates.
            </Text>
          </View>
        ) : closed ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              {data.application.status === 'APPROVED' ? 'Already verified' : 'This application is closed'}
            </Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              {data.application.status === 'APPROVED'
                ? 'Your business is verified — there is nothing left to attach.'
                : 'Start a new application to submit fresh documents.'}
            </Text>
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {DOCUMENT_KINDS.map((doc, i) => {
              const attached = attachedKinds.has(doc.kind);
              const busy = busyKind === doc.kind;
              return (
                <TouchableOpacity
                  key={doc.kind}
                  onPress={() => { setBusyKind(doc.kind); upload.mutate({ kind: doc.kind }); }}
                  disabled={busy}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Attach ${doc.label}`}
                  style={[
                    styles.row,
                    i === DOCUMENT_KINDS.length - 1
                      ? null
                      : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                  ]}
                >
                  <View
                    style={[
                      styles.tile,
                      { backgroundColor: attached ? `${colors.success}18` : `${colors.primary}15` },
                    ]}
                  >
                    {busy ? (
                      <ActivityIndicator size="small" color={colors.primary} />
                    ) : (
                      <Feather
                        name={attached ? 'check' : 'upload'}
                        size={16}
                        color={attached ? colors.success : colors.primary}
                      />
                    )}
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.rowTitle, { color: colors.foreground }]}>
                      {doc.label}
                      {doc.required ? ' *' : ''}
                    </Text>
                    <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>
                      {attached ? 'Attached — tap to replace' : doc.hint}
                    </Text>
                  </View>
                  <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          * Required. JPG, PNG, WebP or PDF, up to 5 MB each. Make sure the registration number is readable — an
          unreadable certificate is the most common reason an application comes back.
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  centre: { paddingVertical: 64, alignItems: 'center' },
  flex: { flex: 1 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 4,
    overflow: 'hidden',
  },
  cardTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, marginTop: 14 },
  cardBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20, marginBottom: 14 },
  tile: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
});
