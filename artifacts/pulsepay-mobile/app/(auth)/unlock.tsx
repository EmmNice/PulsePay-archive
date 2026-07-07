import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Logo } from '@/components/Logo';
import { Button } from '@/components/Button';

export default function UnlockScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { biometricUnlock, logout, user } = useAuth();
  const [error, setError] = useState('');

  useEffect(() => {
    void attempt();
  }, []);

  const attempt = async () => {
    setError('');
    const ok = await biometricUnlock();
    if (ok) {
      router.replace('/(tabs)');
    } else {
      setError('Biometric authentication failed. Try again or use your password.');
    }
  };

  const handlePassword = async () => {
    await logout();
    router.replace('/(auth)/login');
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          paddingTop: insets.top + 60,
          paddingBottom: insets.bottom + 40,
        },
      ]}
    >
      <Logo size="lg" />

      <View style={styles.body}>
        <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
          <Feather name="lock" size={40} color={colors.primary} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>
          Welcome back{user?.firstName ? `, ${user.firstName}` : ''}
        </Text>
        <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
          Use biometrics to unlock your account
        </Text>

        {error ? (
          <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
        ) : null}

        <TouchableOpacity
          style={[styles.biometricBtn, { backgroundColor: `${colors.primary}18`, borderRadius: 20 }]}
          onPress={attempt}
          activeOpacity={0.8}
        >
          <Feather name="cpu" size={44} color={colors.primary} />
        </TouchableOpacity>
        <Text style={[styles.hint, { color: colors.mutedForeground }]}>Tap to authenticate</Text>
      </View>

      <Button
        title="Use password instead"
        variant="ghost"
        onPress={handlePassword}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', paddingHorizontal: 32, gap: 40 },
  body: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, width: '100%' },
  iconWrap: { width: 100, height: 100, borderRadius: 30, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
  error: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center' },
  biometricBtn: { width: 100, height: 100, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
