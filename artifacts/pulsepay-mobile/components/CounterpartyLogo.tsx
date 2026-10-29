import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';
import { MastercardMark, VerveMark, VisaMark } from '@/components/CardItem';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useColors } from '@/hooks/useColors';
import { PULSEPAY_BRAND_FILL } from '@/constants/colors';
import { ProviderMark } from '@/components/ProviderMark';
import { PulsePayMark } from '@/components/PulsePayMark';
import { LOGO_REQUEST_HEADERS } from '@/lib/billerLogos';
import { normaliseBankName } from '@workspace/nigeria';
import type { CardNetwork, CounterpartyMarkSpec } from '@/lib/counterpartyMark';

interface BankRow { code: string; name: string; logoUrl?: string | null }

/**
 * The bank's logo, drawn over the bank's coloured tile. The tile shows first and stays if the
 * logo is missing or fails to load. When no logo URL is passed, it is looked up in the bank list
 * the app already has, by name or code.
 */
export function BankLogo({
  name,
  code,
  logoUrl,
  size = 40,
}: {
  name: string;
  code?: string | null;
  logoUrl?: string | null;
  size?: number;
}) {
  const colors = useColors();
  const [failed, setFailed] = useState(false);
  // Same key and lifetime as the send screens, so this shares their cached list (one request per hour).
  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<BankRow[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
    enabled: !logoUrl,
  });
  let url = logoUrl ?? null;
  if (!url) {
    const banks = banksQ.data ?? [];
    const key = normaliseBankName(name);
    url = banks.find((b) => (code && b.code === code) || (key && normaliseBankName(b.name) === key))?.logoUrl ?? null;
  }
  const show = !!url && url.startsWith('https://') && !failed;
  const radius = size / 2;

  return (
    <View
      style={[styles.tile, { width: size, height: size, borderRadius: radius, backgroundColor: show ? '#FFFFFF' : colors.primaryFill }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {show ? (
        <Image
          source={{ uri: url!, headers: LOGO_REQUEST_HEADERS }}
          style={{ width: size, height: size, borderRadius: radius }}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={120}
          onError={() => setFailed(true)}
        />
      ) : (
        // No logo for this bank: a bank building in the theme colour, like the PulsePay mark.
        <MaterialCommunityIcons name="bank" size={Math.round(size * 0.5)} color={colors.primaryForeground} />
      )}
    </View>
  );
}

/**
 * The card scheme's logo on white, as the card itself shows it. A row that does not name the
 * scheme takes it from the customer's own card of that currency; a plain card icon only when
 * neither is known.
 */
function CardSchemeMark({
  network,
  currency,
  size,
}: {
  network: CardNetwork | null;
  currency: 'NGN' | 'USD' | null;
  size: number;
}) {
  const colors = useColors();
  const cardsQ = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Array<{ cardType?: string | null; currency?: string | null; status?: string | null }>>('/api/cards'),
    enabled: !network,
    staleTime: 5 * 60 * 1000,
  });
  let scheme = network;
  if (!scheme) {
    // A naira card is always Verve.
    if (currency === 'NGN') scheme = 'VERVE';
    else {
      const own = (cardsQ.data ?? []).find(
        (c) => (!currency || c.currency === currency) && c.status !== 'terminated',
      );
      const t = String(own?.cardType ?? '').toUpperCase();
      scheme = t === 'VISA' || t === 'MASTERCARD' || t === 'VERVE' ? (t as CardNetwork) : null;
    }
  }
  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: scheme ? '#FFFFFF' : colors.primaryFill,
          borderWidth: scheme ? StyleSheet.hairlineWidth : 0,
          borderColor: colors.border,
        },
      ]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {scheme === 'MASTERCARD' ? (
        <MastercardMark size={Math.round(size * 0.36)} wordmark={false} />
      ) : scheme === 'VISA' ? (
        <VisaMark width={Math.round(size * 0.66)} color="#1A1F71" />
      ) : scheme === 'VERVE' ? (
        <VerveMark height={Math.round(size * 0.26)} />
      ) : (
        <Feather name="credit-card" size={Math.round(size * 0.45)} color={colors.primaryForeground} />
      )}
    </View>
  );
}

/** The logo for whoever a payment went to or came from. */
export function CounterpartyLogo({ spec, size = 40 }: { spec: CounterpartyMarkSpec | null | undefined; size?: number }) {
  const colors = useColors();
  if (!spec) return null;
  if (spec.kind === 'pulsepay') {
    return (
      <View style={[styles.tile, { width: size, height: size, borderRadius: size / 2, backgroundColor: PULSEPAY_BRAND_FILL }]}>
        <PulsePayMark size={Math.round(size * 0.5)} color="#FFFFFF" />
      </View>
    );
  }
  if (spec.kind === 'biller') return <ProviderMark id={spec.id} kind={spec.billerKind} size={size} />;
  if (spec.kind === 'card') return <CardSchemeMark network={spec.network} currency={spec.currency ?? null} size={size} />;
  return <BankLogo name={spec.name} code={spec.code} logoUrl={spec.logoUrl} size={size} />;
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  short: { fontFamily: 'PlusJakartaSans_700Bold', textAlign: 'center' },
});
