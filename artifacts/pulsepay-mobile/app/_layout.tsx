import React, { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ErrorBoundary } from '@/components/ErrorBoundary';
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
} from '@expo-google-fonts/plus-jakarta-sans';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { AuthProvider } from '@/context/AuthContext';

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      retry: 1,
    },
  },
});

function RootLayoutNav() {
  return (
    <Stack screenOptions={{ headerBackTitle: 'Back' }}>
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
      <Stack.Screen name="vault-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="vault-create" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="referrals" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="settings" options={{ headerShown: false, presentation: 'modal' }} />
      {/*
        KYC is a card stack rather than a modal: it is a multi-step flow that a
        customer can be pushed into from a blocked action, and a modal presentation
        makes the intermediate steps dismissable by a downward swipe. Losing a
        half-finished BVN verification to an accidental gesture is worse than the
        slightly heavier transition.
      */}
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
  });

  useEffect(() => {
    if (fontsLoaded || fontError) {
      SplashScreen.hideAsync();
    }
  }, [fontsLoaded, fontError]);

  if (!fontsLoaded && !fontError) return null;

  return (
    <SafeAreaProvider>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <GestureHandlerRootView style={{ flex: 1 }}>
            <KeyboardProvider>
              <AuthProvider>
                <RootLayoutNav />
              </AuthProvider>
            </KeyboardProvider>
          </GestureHandlerRootView>
        </QueryClientProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
