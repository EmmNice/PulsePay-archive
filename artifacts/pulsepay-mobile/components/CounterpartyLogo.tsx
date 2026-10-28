import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { ProviderMark } from '@/components/ProviderMark';
import { PulsePayMark } from '@/components/PulsePayMark';
import { LOGO_REQUEST_HEADERS } from '@/lib/billerLogos';
import { bankBadge } from '@/lib/transferLogic';
import { normaliseBankName } from '@workspace/nigeria';
import type { CounterpartyMarkSpec } from '@/lib/counterpartyMark';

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
  const qc = useQueryClient();
  const [failed, setFailed] = useState(false);
  const tile = bankBadge({ code: code ?? null, name }, 4);
  let url = logoUrl ?? null;
  if (!url) {
    const banks = qc.getQueryData<BankRow[]>(['banks']) ?? [];
    const key = normaliseBankName(name);
    url = banks.find((b) => (code && b.code === code) || (key && normaliseBankName(b.name) === key))?.logoUrl ?? null;
  }
  const show = !!url && url.startsWith('https://') && !failed;
  const radius = size / 2;

  return (
    <View
      style={[styles.tile, { width: size, height: size, borderRadius: radius, backgroundColor: show ? '#FFFFFF' : tile.bg }]}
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
        <Text style={[styles.short, { color: tile.fg, fontSize: Math.round(size * 0.24) }]} numberOfLines={1}>
          {tile.short || '—'}
        </Text>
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
      <View style={[styles.tile, { width: size, height: size, borderRadius: size / 2, backgroundColor: colors.primaryFill }]}>
        <PulsePayMark size={Math.round(size * 0.5)} color={colors.primaryForeground} />
      </View>
    );
  }
  if (spec.kind === 'biller') return <ProviderMark id={spec.id} kind={spec.billerKind} size={size} />;
  return <BankLogo name={spec.name} code={spec.code} logoUrl={spec.logoUrl} size={size} />;
}

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  short: { fontFamily: 'PlusJakartaSans_700Bold', textAlign: 'center' },
});
