import React, { useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Banner } from '@/components/StateViews';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { toUserMessage } from '@/lib/errors';
import {
  isAcceptedDocumentName,
  KYC_DOC_MAX_BYTES,
  kycApi,
  NG_STATES,
  PROOF_OF_ADDRESS_TYPES,
} from '@/lib/kyc';

interface PickedDoc {
  uri: string;
  name: string;
  type: string;
  size?: number;
}

/**
 * Tier 3: address plus proof of address.
 *
 * Two server calls, in order: `POST /api/kyc/address` saves the address and moves
 * the record to AWAITING_DOCUMENT, then `POST /api/kyc/address/upload` attaches
 * the file as multipart. They are separate endpoints server-side and must stay
 * separate here.
 *
 * The ordering has a consequence worth being deliberate about: if the address
 * saves and the upload then fails, the customer's record sits in
 * AWAITING_DOCUMENT. Re-submitting is safe — the address call is idempotent in
 * effect (it overwrites the same fields) and the server rejects a second upload
 * once the document is in review. So on upload failure we keep the customer on
 * this screen with their file still selected rather than sending them back to the
 * start, because the only thing left to do is retry the upload.
 */
export default function AddressScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const [street, setStreet] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('');
  const [docType, setDocType] = useState<string>(PROOF_OF_ADDRESS_TYPES[0].value);
  const [doc, setDoc] = useState<PickedDoc | null>(null);
  const [error, setError] = useState<string | null>(null);

  const statusQ = useQuery({ queryKey: ['kyc-status'], queryFn: kycApi.status });
  const rejected = statusQ.data?.kycStatus === 'REJECTED';

  const pickDocument = async () => {
    setError(null);

    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        'Photo access needed',
        'PulsePay needs access to your photos so you can attach your proof of address. You can enable it in Settings.',
      );
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.8,
      // A single document; no editing UI, since cropping a utility bill tends to
      // remove the address or the date a reviewer needs.
      allowsMultipleSelection: false,
    });
    if (result.canceled || !result.assets?.length) return;

    const asset = result.assets[0];
    const name = asset.fileName ?? `proof-of-address.${guessExtension(asset.uri)}`;

    if (!isAcceptedDocumentName(name)) {
      setError('Attach a JPG, PNG, WebP or PDF file.');
      return;
    }
    if (asset.fileSize && asset.fileSize > KYC_DOC_MAX_BYTES) {
      setError('That file is larger than 5 MB. Please attach a smaller one.');
      return;
    }

    setDoc({
      uri: asset.uri,
      name,
      type: asset.mimeType ?? 'image/jpeg',
      size: asset.fileSize,
    });
  };

  const takePhoto = async () => {
    setError(null);

    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        'Camera access needed',
        'PulsePay needs your camera to photograph your proof of address. You can enable it in Settings.',
      );
      return;
    }

    const result = await ImagePicker.launchCameraAsync({ quality: 0.8 });
    if (result.canceled || !result.assets?.length) return;

    const asset = result.assets[0];
    setDoc({
      uri: asset.uri,
      name: asset.fileName ?? 'proof-of-address.jpg',
      type: asset.mimeType ?? 'image/jpeg',
      size: asset.fileSize,
    });
  };

  const submit = useMutation({
    mutationFn: async () => {
      const saved = await kycApi.address({
        address: street.trim(),
        city: city.trim(),
        state,
        documentType: docType,
      });

      // The server can grant Tier 3 outright in configurations that do not need a
      // document. Uploading afterwards would then be rejected as out of state.
      if (saved.kycTier === 3) return { uploaded: false };

      if (!doc) throw new Error('Attach your proof of address to continue.');
      await kycApi.uploadAddressDocument({
        uri: doc.uri,
        name: doc.name,
        type: doc.type,
      });
      return { uploaded: true };
    },
    onMutate: () => setError(null),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['kyc-status'] });
      router.replace({
        pathname: '/kyc/success',
        params: {
          tier: '3',
          pending: '1',
          note: 'An agent will review your document, usually within 24 hours.',
        },
      });
    },
    onError: (err) => setError(toUserMessage(err, 'kyc')),
  });

  const canSubmit =
    street.trim().length > 3 && city.trim().length > 1 && !!state && !!doc;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Confirm your address"
        subtitle="Unlocks the highest limits"
      />

      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {rejected && statusQ.data?.kycRejectionReason ? (
          <Banner
            tone="error"
            title="Your last submission was not accepted"
            message={statusQ.data.kycRejectionReason}
          />
        ) : null}

        <FormInput
          label="Street address"
          placeholder="House number and street"
          value={street}
          onChangeText={setStreet}
          autoCapitalize="words"
        />

        <FormInput
          label="City"
          placeholder="City or town"
          value={city}
          onChangeText={setCity}
          autoCapitalize="words"
        />

        <SelectField
          label="State"
          placeholder="Select your state"
          value={state}
          onChange={setState}
          options={NG_STATES.map((s) => ({ value: s, label: s }))}
        />

        <SelectField
          label="Proof of address"
          value={docType}
          onChange={setDocType}
          options={PROOF_OF_ADDRESS_TYPES.map((t) => ({
            value: t.value,
            label: t.label,
            hint: t.hint,
          }))}
        />

        {/* Attachment */}
        {doc ? (
          <View
            style={[
              styles.docRow,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                borderRadius: colors.radius,
              },
            ]}
          >
            <View style={[styles.docIcon, { backgroundColor: `${colors.success}18` }]}>
              <Feather name="paperclip" size={16} color={colors.success} />
            </View>
            <View style={styles.docBody}>
              <Text
                style={[styles.docName, { color: colors.foreground }]}
                numberOfLines={1}
              >
                {doc.name}
              </Text>
              {doc.size ? (
                <Text style={[styles.docMeta, { color: colors.mutedForeground }]}>
                  {(doc.size / 1024 / 1024).toFixed(2)} MB
                </Text>
              ) : null}
            </View>
            <TouchableOpacity onPress={() => setDoc(null)} hitSlop={10}>
              <Feather name="x" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.pickRow}>
            <Button
              title="Take a photo"
              variant="outline"
              size="sm"
              icon={<Feather name="camera" size={15} color={colors.primary} />}
              onPress={takePhoto}
              style={styles.pickBtn}
            />
            <Button
              title="Choose file"
              variant="outline"
              size="sm"
              icon={<Feather name="upload" size={15} color={colors.primary} />}
              onPress={pickDocument}
              style={styles.pickBtn}
            />
          </View>
        )}

        <Text style={[styles.hint, { color: colors.mutedForeground }]}>
          JPG, PNG, WebP or PDF, up to 5 MB. Your name and address must both be
          visible, and the document must be less than 3 months old.
        </Text>

        {error ? <Banner tone="error" message={error} /> : null}

        <Button
          title="Submit for review"
          onPress={() => submit.mutate()}
          disabled={!canSubmit}
          loading={submit.isPending}
          size="lg"
        />
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

function guessExtension(uri: string): string {
  const match = uri.match(/\.(jpe?g|png|webp|pdf)(\?|$)/i);
  return match ? match[1].toLowerCase() : 'jpg';
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 14 },
  pickRow: { flexDirection: 'row', gap: 10 },
  pickBtn: { flex: 1 },
  docRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  docIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  docBody: { flex: 1, gap: 1 },
  docName: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  docMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  hint: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
  },
});
