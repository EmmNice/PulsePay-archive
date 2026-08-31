import React, { useEffect } from 'react';
import { View } from 'react-native';
/*
 * The shared client from `@/lib/queryClient`, not a locally constructed one.
 *
 * This branch predated that module and built its own `new QueryClient(...)` here.
 * Two clients in one app means two caches: a query written through one is invisible
 * to the other, and — more to the point — `clearQueryCacheForAuthChange()` clears
 * the shared one, so anything still reading from a second client would keep serving
 * the previous customer's data after a sign-in. That is exactly the leak fixed on
 * web in #211, and it must not be reintroduced on mobile through a merge.
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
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
} from '@expo-google-fonts/plus-jakarta-sans';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { AuthProvider } from '@/context/AuthContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { AppLockGate } from '@/components/AppLockGate';
import { LaunchReveal } from '@/components/LaunchReveal';
import { DeviceIntegrityGate } from '@/components/DeviceIntegrityGate';
import { useNotificationTaps } from '@/hooks/useNotificationTaps';
import { configureNotifications } from '@/lib/notifications';

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

/*
 * The client now lives in lib/queryClient.ts so the auth layer can clear it. It was
 * constructed here, unreachable from anywhere else, which is why logout never cleared
 * the cache — see the note in that module for the cross-customer leak that caused.
 */

function RootLayoutNav() {
  /*
   * Inside the navigator and inside AuthProvider, because it needs both the current
   * route and the signed-in user to decide when following a tap is safe. See
   * hooks/useNotificationTaps.ts — a tap is queued, never followed immediately,
   * so it cannot push a screen over the app lock.
   */
  useNotificationTaps();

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
      <Stack.Screen name="notifications" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="transactions" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="transaction-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="support" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="subscriptions" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="subscription-detail" options={{ headerShown: false, presentation: 'modal' }} />
      {/*
        Fin is no longer registered here. It moved from a modal at `/money-ai` to a tab at
        `(tabs)/fin`, so the tab navigator owns it now. Leaving a Stack.Screen behind would
        register a second, competing route of the same name.
      */}
      <Stack.Screen name="profile" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="account" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="security" options={{ headerShown: false, presentation: 'modal' }} />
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

  /*
   * The splash is NOT hidden here any more.
   *
   * It used to be hidden the moment fonts resolved, which is well before anything
   * meaningful renders — so the native splash gave way to a bare background colour
   * while `DeviceIntegrityGate` resolved, then a spinner, then another spinner, then
   * login. Five states, three of them indistinguishable from a stall.
   *
   * `LaunchReveal` now calls `hideAsync()` from its own first committed frame, so the
   * splash is only ever replaced by a frame that already has the brand on it and there
   * is no gap to flash through. See components/LaunchReveal.tsx.
   */

  /*
   * Install the foreground handler and create the Android channels once, at launch.
   *
   * Channels have to exist before the first notification arrives or Android files it
   * under a default channel whose importance cannot later be raised. This asks for
   * no permission and shows no prompt, so it is safe to do unconditionally; the
   * permission request happens in Settings when the customer chooses it.
   */
  useEffect(() => {
    void configureNotifications();
  }, []);

  if (!fontsLoaded && !fontError) return null;

  return (
    /*
     * The OUTERMOST wrapper, before SafeAreaProvider and everything else.
     *
     * See components/DeviceIntegrityGate.tsx: it turns on SSL certificate
     * pinning and refuses to render anything further on a rooted/jailbroken
     * device. It has to run before ANY network call or storage read happens
     * anywhere in the tree — including the ones ThemeProvider and AuthProvider
     * make on mount — or those calls would go out unpinned / under a false
     * assumption of OS-level sandboxing for exactly as long as this gate took
     * to resolve.
     */
    <DeviceIntegrityGate>
      <SafeAreaProvider>
        {/*
          `onError` reports the crash to the server.
          
          The boundary has always accepted this callback and nothing ever passed one, so a
          caught crash went as far as `componentStack` and then stopped — no error, no
          screen, no build reached us. That is worse on mobile than on web: there is no
          console to ask a customer to open, and a crash nobody can name stays in the store
          build until the next release.
        */}
        <ErrorBoundary onError={reportBoundaryError}>
          <QueryClientProvider client={queryClient}>
            <GestureHandlerRootView style={{ flex: 1 }}>
              <KeyboardProvider>
                {/*
                  Above AuthProvider: the appearance preference is not tied to
                  being signed in — the lock screen, the login form and the
                  signed-in app must all honour the same Light/Dark/System
                  choice, not just the parts reached after auth.
                */}
                <ThemeProvider>
                  <AuthProvider>
                    {/*
                      Inside AuthProvider because the lock only applies to a
                      signed-in session, and OVER the navigator rather than around
                      a screen — a lock that lives on one route can be navigated
                      past. See components/AppLockGate.tsx: the whole lock system
                      existed but had never been mounted anywhere, which is why
                      the biometric toggle appeared to do nothing.
                    */}
                    {/*
                      The launch reveal is a SIBLING of the lock gate, not a screen.

                      `app/index.tsx` is the obvious home for it and it is wrong: that
                      route `<Redirect>`s, which unmounts it, which would tear the
                      overlay off half way through its cross-fade. Mounted here it
                      survives the redirect, so the login screen — or the lock screen,
                      or the dashboard — emerges from underneath it.

                      It renders above the lock gate's own overlays deliberately; see
                      the zIndex note in LaunchReveal.
                    */}
                    <View style={{ flex: 1 }}>
                      <AppLockGate>
                        <RootLayoutNav />
                      </AppLockGate>
                      <LaunchReveal />
                    </View>
                  </AuthProvider>
                </ThemeProvider>
              </KeyboardProvider>
            </GestureHandlerRootView>
          </QueryClientProvider>
        </ErrorBoundary>
      </SafeAreaProvider>
    </DeviceIntegrityGate>
  );
}
