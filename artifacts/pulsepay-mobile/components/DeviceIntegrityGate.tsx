import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSystemColors } from '@/hooks/useSystemColors';
import { checkCompromisedDevice, initializeAppTransportSecurity } from '@/lib/appHardening';
import { recordLaunchStageDurable } from '@/lib/launchDiagnostics';
import { recordPinningResult } from '@/lib/diagnostics';

export function DeviceIntegrityGate({ children }: { children: React.ReactNode }) {
  const colors = useSystemColors();
  const [checked, setChecked] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        await recordLaunchStageDurable('pinning_started');

        recordPinningResult(await initializeAppTransportSecurity());
        await recordLaunchStageDurable('pinning_settled');

        const result = checkCompromisedDevice();
        await recordLaunchStageDurable('integrity_checked');
        if (result.compromised) setBlocked(result.reason);
      } finally {
        setChecked(true);
      }
    })();
  }, []);

  if (!checked) {
    return <View style={{ flex: 1, backgroundColor: colors.background }} />;
  }

  if (blocked) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <View style={[styles.icon, { backgroundColor: `${colors.destructive}18` }]}>
          <Feather name="shield-off" size={32} color={colors.destructive} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>PulsePay can't run here</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>{blocked}</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          To protect your money, PulsePay does not run on a rooted or jailbroken device. Please
          use PulsePay on an unmodified device, or restore this one to its original settings.
        </Text>
      </View>
    );
  }

  return <>{children}</>;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
    paddingHorizontal: 32,
  },
  icon: { width: 72, height: 72, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 22, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14.5, textAlign: 'center', lineHeight: 21 },
});
