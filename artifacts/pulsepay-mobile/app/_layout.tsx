import React, { useEffect, useState } from 'react';
import { AppState, type AppStateStatus, InteractionManager, View } from 'react-native';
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
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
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
  /*
   * ExtraBold exists for exactly one thing: the Verve wordmark in `components/CardItem`.
   * A scheme lockup set in a lighter weight than the reference reads as a lookalike, and
   * the whole point of that mark is that a customer recognises it instantly. Registered
   * here rather than loaded on demand because `useFonts` is the only font gate in the app
   * and a card can be the first screen after a cold start.
   */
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
import { LaunchReveal } from '@/components/LaunchReveal';
import { DeviceIntegrityGate } from '@/components/DeviceIntegrityGate';
import { useNotificationTaps } from '@/hooks/useNotificationTaps';
import { useOtaUpdates } from '@/hooks/useOtaUpdates';
import { configureNotifications } from '@/lib/notifications';
import { loadServerClockOffset } from '@/lib/serverClock';
import {
  beginLaunchDiagnostics,
  completeLaunchDiagnostics,
  recordLaunchStage,
} from '@/lib/launchDiagnostics';

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

/*
 * The client now lives in lib/queryClient.ts so the auth layer can clear it. It was
 * constructed here, unreachable from anywhere else, which is why logout never cleared
 * the cache — see the note in that module for the cross-customer leak that caused.
 */

function RootLayoutNav() {
  // The navigator's own container colour — see `contentStyle` below for why this matters.
  const colors = useColors();
  /*
   * Inside the navigator and inside AuthProvider, because it needs both the current
   * route and the signed-in user to decide when following a tap is safe. See
   * hooks/useNotificationTaps.ts — a tap is queued, never followed immediately,
   * so it cannot push a screen over the app lock.
   */
  useNotificationTaps();

  /*
   * `headerShown: false` is a DEFAULT on the stack below, not only a per-route option.
   *
   * Every route in this app draws its own header — back chevron, title and theme colours
   * are all screen-level. This stack previously set only `headerBackTitle`, so
   * `headerShown` fell through to react-navigation's default of `true`, and any route NOT
   * explicitly listed below got a native header stacked on top of the one the screen had
   * already drawn.
   *
   * That is what put a white bar reading a lowercase "business" above the dark Business
   * verification screen. `app/business/_layout.tsx` does set `headerShown: false`, but
   * that governs the screens INSIDE its stack — it cannot hide the header the ROOT stack
   * draws for the `business` route itself, and `business` was never registered here.
   * `app/qr/` had the identical latent bug.
   *
   * Defaulting to false fixes both, and means the next route group added cannot
   * reintroduce it merely by being forgotten.
   */
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        headerBackTitle: 'Back',
        /*
         * ── THE WHITE BAR AT THE BOTTOM OF EVERY SCREEN ────────────────────────
         *
         * This is what it was. React Navigation paints the container BEHIND each screen
         * with its own theme's `colors.background`, and this app never gives it a theme:
         * the `ThemeProvider` above is PulsePay's own (`@/context/ThemeContext`), not
         * react-navigation's, so the navigator fell through to its built-in DEFAULT
         * (light) theme — a near-white `rgb(242,242,242)`. Every pixel a screen did not
         * itself paint showed that, which under `edgeToEdgeEnabled` is the strip along
         * the bottom between the content and the system navigation bar.
         *
         * It was NOT the Android navigation bar, and that is why the previous attempt
         * failed: v22 added `expo-navigation-bar` calls, but every one of its setters is
         * documented "supported only when edge-to-edge is disabled" and this app has
         * edge-to-edge ON — so those calls are no-ops and the strip survived a whole
         * native build. Painting the navigator's own container is the actual fix, and it
         * ships over the air because it is ordinary JavaScript.
         *
         * Taken from the live theme rather than a literal so it follows light mode too,
         * where the correct colour is `#FFF6F5` and not white either.
         */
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
      <Stack.Screen name="vault-detail" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="vault-create" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="referrals" options={{ headerShown: false, presentation: 'modal' }} />
      {/* PulseGifts: the hub, the amount picker, and one card with its code behind a PIN. */}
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
      {/*
        Fin is no longer registered here. It moved from a modal at `/money-ai` to a tab at
        `(tabs)/fin`, so the tab navigator owns it now. Leaving a Stack.Screen behind would
        register a second, competing route of the same name.
      */}
      <Stack.Screen name="profile" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="name-change" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="account" options={{ headerShown: false, presentation: 'modal' }} />
      <Stack.Screen name="security" options={{ headerShown: false, presentation: 'modal' }} />
      {/*
        Reachable from the sign-in screen and from the failed-session screen, both of which
        a customer can be stuck on with no way to tell us why. See app/diagnostics.tsx.
      */}
      <Stack.Screen name="diagnostics" options={{ headerShown: false, presentation: 'modal' }} />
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

  /*
   * Pull and apply an over-the-air update on launch and on foreground, so a published
   * bundle lands without the customer having to cold-start the app twice. A no-op in
   * development builds and offline; see hooks/useOtaUpdates.ts. Declared above the
   * `!fontsLoaded` early return so it runs even on a launch still resolving fonts.
   */
  /*
   * Deferred until the first interactions have settled.
   *
   * The check-then-download competes for bandwidth with the launch's critical path:
   * `/api/auth/me`, and then the five dashboard queries warmed alongside the reveal. On a
   * Nigerian mobile connection a bundle download running against those is not a background
   * task, it is the reason they are slow — and an OTA that lands two seconds later costs
   * nobody anything, because it is not applied until the next cold start regardless.
   *
   * `InteractionManager.runAfterInteractions` rather than a `setTimeout`: it waits for the
   * queued interactions and animations to finish, which is precisely "the reveal has played
   * and the first screen is up", instead of guessing at a duration.
   */
  const [otaAllowed, setOtaAllowed] = useState(false);
  useEffect(() => {
    const handle = InteractionManager.runAfterInteractions(() => setOtaAllowed(true));
    return () => handle.cancel();
  }, []);
  useOtaUpdates({ enabled: otaAllowed });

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
  /*
   * Deferred for the same reason as the OTA check, though the cost here is CPU rather than
   * bandwidth: `configureNotifications` dynamically imports `expo-notifications` and creates
   * every Android channel, which is a burst of native bridge work during the animation.
   *
   * Safe to defer by a frame or two — the requirement is only that channels exist before the
   * first notification ARRIVES, which cannot happen while the app is still starting up, and
   * it asks for no permission so there is no prompt to be late for.
   */
  useEffect(() => {
    const handle = InteractionManager.runAfterInteractions(() => {
      void configureNotifications();
    });
    return () => handle.cancel();
  }, []);

  /*
   * Launch diagnostics.
   *
   * `beginLaunchDiagnostics` reads the breadcrumb left by the previous launch before
   * overwriting it, so if that launch died this is where it gets reported — by this run,
   * because the run that failed is not around to do it. See lib/launchDiagnostics.ts for
   * why the error boundary cannot cover this: a faulting native module takes the JS
   * context with it, and a native promise that never settles throws nothing.
   *
   * That read-then-write ordering is enforced inside `beginLaunchDiagnostics`, so this
   * effect's position relative to the others here does not matter.
   *
   * It is declared ABOVE the `if (!fontsLoaded)` early return, which does matter: effects
   * still run on a render that returns null, so a launch that never gets past `useFonts`
   * is recorded too. A font that fails to decode is a launch failure worth seeing.
   */
  useEffect(() => {
    void beginLaunchDiagnostics();
  }, []);

  /*
   * Restore the server-clock offset before anything can be signed.
   *
   * A signed money-moving request is refused when its timestamp is more than five minutes from the
   * server's clock, so on a handset whose clock is wrong the offset is the difference between being
   * able to transfer and not. It is re-learned from the `Date` header of the first response anyway
   * — see lib/serverClock.ts — and loading the persisted value here means even the first signed
   * request of a cold start is corrected rather than the first one after some other request has
   * happened to come back.
   *
   * Declared above the `if (!fontsLoaded)` early return for the same reason the diagnostics effect
   * is: effects run on a render that returns null, and this must not wait on a font.
   */
  useEffect(() => {
    void loadServerClockOffset();
  }, []);

  useEffect(() => {
    if (fontsLoaded || fontError) recordLaunchStage('fonts_ready');
  }, [fontsLoaded, fontError]);

  if (!fontsLoaded && !fontError) return null;

  return (
    /*
     * ── Provider order, and why the top two changed ───────────────────────────
     *
     * `SafeAreaProvider` is outermost, then `ErrorBoundary`, then
     * `DeviceIntegrityGate`. The gate used to be first, above the boundary.
     *
     * The guarantee the gate needs is that nothing performs a NETWORK CALL or a
     * STORAGE READ before it resolves — otherwise a request goes out unpinned, or
     * the Keystore is read under a false assumption that the OS sandbox is intact.
     * `QueryClientProvider`, `ThemeProvider`, `AuthProvider` and `AppLockGate` all
     * do one or the other on mount, and the gate is still outside every one of
     * them. `SafeAreaProvider` does neither: it measures window insets. Putting it
     * above the gate costs nothing the gate was protecting.
     *
     * What it buys is that the ERROR BOUNDARY now sits above the gate, and the gate
     * is the single most dangerous component in this tree. It is the only place the
     * app calls into third-party native modules — certificate pinning and root
     * detection — before any React error handling exists. While it was outermost, a
     * throw anywhere in it, or in anything it imports, was uncatchable: the app died
     * at launch with no screen and no report. That has already happened once, when
     * this component read `useColors()` and threw because ThemeProvider was below it
     * (see the note in DeviceIntegrityGate.tsx). The fix then was to stop it reading
     * that context; the fix now is to make the class of failure survivable.
     *
     * `ErrorFallback` calls `useSafeAreaInsets()`, which is why the boundary goes
     * INSIDE `SafeAreaProvider` rather than above it — a fallback screen that cannot
     * render is not a fallback.
     */
    <SafeAreaProvider>
      {/*
        `onError` reports the crash to the server.

        The boundary has always accepted this callback and nothing ever passed one, so a
        caught crash went as far as `componentStack` and then stopped — no error, no
        screen, no build reached us. That is worse on mobile than on web: there is no
        console to ask a customer to open, and a crash nobody can name stays in the store
        build until the next release.

        Note what this still cannot see, and what `lib/launchDiagnostics.ts` exists to
        cover: a native module that faults takes the JS context with it, and a native
        promise that never settles throws nothing at all. No boundary catches either.
      */}
      <ErrorBoundary onError={reportBoundaryError}>
        <DeviceIntegrityGate>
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
                  {/*
                    Paints the Android window and navigation bar to match the theme.

                    Inside ThemeProvider because it has to follow the customer's CHOSEN
                    appearance, and a sibling of AuthProvider rather than a wrapper because it
                    renders nothing — it only issues side effects, so wrapping the tree in it
                    would add a layout node for no reason.
                  */}
                  <SystemChrome />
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
                    {/*
                      The card-section PIN session lives here, above the navigator, because
                      the unlock it holds must survive a modal push over the Cards tab.
                      `card-detail` and `create-card` are root-stack modals — siblings of
                      `(tabs)` — so opening a card blurs the Cards tab; storing the unlock in
                      the tab's own gate meant that blur re-locked it and the customer was
                      asked for their PIN on every card they opened. Held here, it clears only
                      when the customer leaves the card section or the app leaves the
                      foreground. See context/CardSessionContext.tsx.

                      Inside AuthProvider so a sign-out unmounts it and the next customer
                      starts locked; inside the navigator context so it can read the route.
                    */}
                    <CardSessionProvider>
                    <View style={{ flex: 1 }}>
                      <AppLockGate>
                        <RootLayoutNav />
                      </AppLockGate>
                      <LaunchReveal />
                      {/*
                        Marks the launch as successful, and must be a SIBLING of AppLockGate
                        rather than inside it.

                        Inside, it would only mount once the lock was satisfied, so a
                        customer who opened the app and left it on the lock screen would be
                        recorded as a failed launch and reported as one on their next open.
                        Here it mounts as soon as every provider above has, which is the
                        actual condition being asserted: the app started.
                      */}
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

/**
 * Renders nothing; clears the launch breadcrumb on mount.
 *
 * A component rather than an effect in `RootLayout` because it has to run at a point in the
 * TREE, not at a point in time: the guarantee wanted is "every provider mounted and the
 * navigator is rendering", and the only way to express that is to be a descendant of all of
 * them. An effect in `RootLayout` would fire while the gate below it was still deciding.
 */
function LaunchDiagnosticsComplete() {
  useEffect(() => {
    recordLaunchStage('first_screen');
    completeLaunchDiagnostics();
  }, []);
  return null;
}


/**
 * Applies the theme to the Android system chrome. Renders nothing.
 *
 * A component rather than a call in `RootLayout` because the colour depends on
 * `useThemePreference`, which is only available inside `ThemeProvider` — and `RootLayout` is
 * what mounts that provider, so it cannot consume it.
 */
function SystemChrome() {
  const { effective } = useThemePreference();
  const isDark = effective === 'dark';
  /*
   * The literal hexes match `expo.backgroundColor` / `expo.android.backgroundColor` in
   * app.json for dark, and the light palette's canvas for light. They are stated rather than
   * read from `useColors` deliberately: the static config has to carry the same dark value so
   * the very first frame is right, and two sources that can silently disagree about the
   * window colour is what produced a white flash on launch. Keeping the pair adjacent and
   * commented is the cheapest way to keep them honest.
   */
  useSystemChrome(isDark ? '#000000' : '#FFF6F5', isDark);
  return null;
}
