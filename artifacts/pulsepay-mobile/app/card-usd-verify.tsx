import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { DocumentCapture } from '@/components/DocumentCapture';
import { Button } from '@/components/Button';
import { Banner } from '@/components/StateViews';
import { api } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import type { CapturedImage } from '@/lib/kycTier2';

/**
 * The two pictures a USD card needs: a photo of the ID used for verification, and a passport
 * photograph. They finish the USD card check; a naira card never needs them.
 */
export default function CardUsdVerifyScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const [document, setDocument] = useState<CapturedImage | undefined>();
  const [passport, setPassport] = useState<CapturedImage | undefined>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (!document || !passport) return;
    setSaving(true);
    setError('');
    try {
      await api.post('/api/cards/usd-documents', { document: document.base64, passport: passport.base64 });
      await qc.invalidateQueries({ queryKey: ['cards-eligibility'] });
      router.back();
    } catch (e) {
      setError(toUserMessage(e, 'card'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Verify for a USD card" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}>
        <Text style={[styles.lede, { color: colors.mutedForeground }]}>
          We need these two pictures before we can give you a dollar card. Checking them usually takes a few minutes.
        </Text>
        <DocumentCapture
          label="Your ID"
          help="A clear photo of your NIN slip or national ID card, the one you verified with. All four corners in view, no glare."
          value={document}
          onChange={setDocument}
        />
        <DocumentCapture
          label="Passport photograph"
          help="Your face on a plain background, looking at the camera, with no hat or sunglasses."
          value={passport}
          onChange={setPassport}
          selfie
        />
        {error ? <Banner tone="error" message={error} /> : null}
        <Button title="Submit" onPress={() => void submit()} loading={saving} disabled={!document || !passport || saving} size="lg" />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 8, gap: 18 },
  lede: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
});
