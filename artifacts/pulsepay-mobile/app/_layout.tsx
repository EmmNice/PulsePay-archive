import React, { useEffect, useState } from 'react';
import { AppState, type AppStateStatus, InteractionManager, StatusBar, View } from 'react-native';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import colorTokens from '@/constants/colors';
import { useSystemChrome } from '@/hooks/useSystemChrome';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { reportBoundaryError } from '@/lib/reportBoundaryError';
import {
  Outfit_400Regular,
  Outfit_500Medium,
  Outfit_600SemiBold,
  Outfit_700Bold,
} from '@expo-google-fonts/outfit';
import {
  PlusJakartaSans_400Regular,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from '@expo-google-fonts/plus-jakarta-sans';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { AuthProvider } from '@/context/AuthContext';
import { CardSessionProvider } from '@/context/CardSessionContext';
import { ThemeProvider, useThemePreference } from '@/context/ThemeContext';
import { useColors } from '@/hooks/useColors';
import { AppLockGate } from '@/components/AppLockGate';
import { useAppScreenshotBlocking } from '@/lib/secureScreen';
import { AppDialogHost } from '@/components/AppDialogHost';
import { LaunchReveal } from '@/components/LaunchReveal';
import { DeviceIntegrityGate } from '@/components/DeviceIntegrityGate';
import { useNotificationTaps } from '@/hooks/useNotificationTaps';
import { useRegistrationGate } from '@/hooks/useRegistrationGate';
import { useOtaUpdates } from '@/hooks/useOtaUpdates';
import { configureNotifications } from '@/lib/notifications';
import { loadServerClockOffset } from '@/lib/serverClock';
import {
  beginLaunchDiagnostics,
  completeLaunchDiagnostics,
  recordLaunchStage,
} from '@/lib/launchDiagnostics';

SplashScreen.preventAutoHideAsync();

function RootLayoutNav() {
  const colors = useColors();
  useNotificationTaps();
  useRegistrationGate();

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        headerBackTitle: 'Back',
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="(auth)" options={{ headerShown: false }} />
      <Stack.Screen name="send-internal" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="send-external" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="add-money" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="airtime" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="data-plans" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="electricity" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="cable" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="card-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="create-card" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="card-usd-verify" options={{ headerShown: false }} />
      <Stack.Screen name="vault-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="vault-create" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="referrals" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="cashback" options={{ headerShown: false, presentation: 'modal' }} />
      {}
      <Stack.Screen name="gift-cards" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="gift-card-buy" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="gift-card-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="settings" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="notifications" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="transactions" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="transaction-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="support" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="subscriptions" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="subscription-detail" options={{ headerShown: false, presentation: 'modal' }} />
      {}
      <Stack.Screen name="profile" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="name-change" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="account" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="account-details" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="scheduled-transfers" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="schedule-transfer" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="security" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="pin-change" options={{ headerShown: false }} />
      <Stack.Screen name="duress-pin" options={{ headerShown: false }} />
      <Stack.Screen name="emergency-lock" options={{ headerShown: false }} />
      <Stack.Screen name="account-recovery" options={{ headerShown: false }} />
      <Stack.Screen name="phone-change" options={{ headerShown: false }} />
      <Stack.Screen name="app-passcode" options={{ headerShown: false }} />
      <Stack.Screen name="close-account" options={{ headerShown: false }} />
      {}
      <Stack.Screen name="diagnostics" options={{ headerShown: false, presentation: 'modal' }} />
      {}
      <Stack.Screen name="kyc" options={{ headerShown: false }} />
      <Stack.Screen name="onboarding" options={{ headerShown: false }} />
    </Stack>
  );
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    Outfit_400Regular,
    Outfit_500Medium,
    Outfit_600SemiBold,
    Outfit_700Bold,
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
  });

  useEffect(() => {
    const updateQueryFocus = (state: AppStateStatus) => {
      focusManager.setFocused(state === 'active');
    };

    updateQueryFocus(AppState.currentState);
    const subscription = AppState.addEventListener('change', updateQueryFocus);

    return () => {
      subscription.remove();
      focusManager.setFocused(undefined);
    };
  }, []);

  const [otaAllowed, setOtaAllowed] = useState(false);
  useEffect(() => {
    const handle = InteractionManager.runAfterInteractions(() => setOtaAllowed(true));
    return () => handle.cancel();
  }, []);
  useOtaUpdates({ enabled: otaAllowed });
  // Screenshots and screen recording blocked on every screen (Settings → Security → Block screenshots).
  useAppScreenshotBlocking();

  useEffect(() => {
    const handle = InteractionManager.runAfterInteractions(() => {
      void configureNotifications();
    });
    return () => handle.cancel();
  }, []);

  useEffect(() => {
    void beginLaunchDiagnostics();
  }, []);

  useEffect(() => {
    void loadServerClockOffset();
  }, []);

  useEffect(() => {
    if (fontsLoaded || fontError) recordLaunchStage('fonts_ready');
  }, [fontsLoaded, fontError]);

  if (!fontsLoaded && !fontError) return null;

  return (
    <SafeAreaProvider>
      {}
      <ErrorBoundary onError={reportBoundaryError}>
        <DeviceIntegrityGate>
          <QueryClientProvider client={queryClient}>
            <GestureHandlerRootView style={{ flex: 1 }}>
              <KeyboardProvider>
                {}
                <ThemeProvider>
                  {}
                  <SystemChrome />
                  <AuthProvider>
                    {}
                    {}
                    {}
                    <CardSessionProvider>
                    <View style={{ flex: 1 }}>
                      <AppLockGate>
                        <RootLayoutNav />
                      </AppLockGate>
                      <AppDialogHost />
                      <LaunchReveal />
                      {}
                      <LaunchDiagnosticsComplete />
                    </View>
                    </CardSessionProvider>
                  </AuthProvider>
                </ThemeProvider>
              </KeyboardProvider>
            </GestureHandlerRootView>
          </QueryClientProvider>
        </DeviceIntegrityGate>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}

function LaunchDiagnosticsComplete() {
  useEffect(() => {
    recordLaunchStage('first_screen');
    completeLaunchDiagnostics();
  }, []);
  return null;
}

/**
 * System bars follow the app theme. The native default (app.json `light-content`) draws white icons,
 * which are invisible on the light canvas. Screens with a dark header (Cards) push their own style.
 */
function SystemChrome() {
  const { effective } = useThemePreference();
  const isDark = effective === 'dark';
  useSystemChrome(isDark ? colorTokens.dark.background : colorTokens.light.background, isDark);
  return (
    <StatusBar
      barStyle={isDark ? 'light-content' : 'dark-content'}
      backgroundColor="transparent"
      translucent
    />
  );
}
