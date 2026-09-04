import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSystemColors } from '@/hooks/useSystemColors';
import { checkCompromisedDevice, initializeAppTransportSecurity } from '@/lib/appHardening';
import { recordLaunchStageDurable } from '@/lib/launchDiagnostics';
import { recordPinningResult } from '@/lib/diagnostics';

/**
 * Blocks the app entirely on a rooted or jailbroken device, and turns on
 * certificate pinning before anything else renders.
 *
 * ## Why this gate comes before every network call and every storage read
 *
 * NOTE: this is **not** the outermost component, and it used to say it was.
 * `SafeAreaProvider` and `ErrorBoundary` are both above it — see the provider-order
 * comment in `app/_layout.tsx`, which explains why the boundary was deliberately
 * moved above this gate. `RootLayout` also returns `null` until `useFonts`
 * resolves, so the first committed tree contains no gate at all.
 *
 * The stale claim was not harmless. An Android launch-crash investigation quoted
 * "`DeviceIntegrityGate`, the outermost component" from this comment as grounds for
 * concluding the crash must precede React rendering, and looked in the wrong place
 * as a result. A comment describing a structure the code no longer has is evidence
 * to whoever reads it next.
 *
 * What is still true is the ORDERING guarantee, which is the part that matters:
 * `AppLockGate` sits inside `AuthProvider` because its lock only makes sense
 * for a signed-in session. This gate is checked before ANY of that — before
 * the query client fires its first request, before a session cookie or a
 * biometric token is read — because a compromised device invalidates assumptions
 * the rest of the app makes unconditionally. `secureStorage.ts` promises hardware-backed storage;
 * that promise is the operating system's, and a rooted device is one where the
 * OS itself can no longer be trusted to keep it. Letting the app proceed far
 * enough to read a session cookie or a biometric token before this check runs
 * would mean those APIs executed under a false assumption of safety.
 *
 * SSL pinning is initialised here rather than lazily on first request for the
 * same reason: a request that goes out before `initializeAppTransportSecurity`
 * resolves is a request sent unpinned, and "sometimes protected" is not a
 * property worth claiming.
 *
 * ## Why this blocks rather than warns
 *
 * Every other security control in this app — the transaction PIN, biometric
 * approval, the app lock — assumes it is running inside an environment the
 * device manufacturer's sandboxing still enforces. On a rooted device none of
 * that holds: another app (or the "root" access itself) can read this app's
 * memory, replace its Keychain/Keystore responses, or inject into its process.
 * A dismissible warning on a banking app is a warning nobody will act on and a
 * false sense that the app considered the risk and proceeded anyway. Refusing
 * to run is the only response consistent with the rest of this app's design.
 */
export function DeviceIntegrityGate({ children }: { children: React.ReactNode }) {
  /*
   * `useSystemColors`, NOT `useColors`.
   *
   * This component renders above ThemeProvider — deliberately, see the note above — and
   * `useColors` reads that provider's context and throws when it is missing. It did, on
   * the first render of the app, above the ErrorBoundary and therefore uncatchable: the
   * app died at launch on every device with "PulsePay keeps stopping". A security gate
   * that prevents the app from starting at all is not a gate, and this one had no way of
   * telling anybody why.
   */
  const colors = useSystemColors();
  const [checked, setChecked] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        /*
         * Breadcrumbs around each native call, because this is the part of launch that can
         * fail in a way nothing here can observe.
         *
         * Both calls below reach a third-party native module, and both are made before the
         * error boundary exists in the tree. A module that faults kills the process; a
         * promise that never settles throws nothing. Neither leaves anything behind, which
         * is why a build that failed on launch could only be reported by a person.
         *
         * Recording the stage on either side of the pinning call is what makes the two
         * distinguishable afterwards: a leftover `pinning_started` means it was entered and
         * never returned, `pinning_settled` means pinning is exonerated and the
         * root-detection call is the remaining suspect. See lib/launchDiagnostics.ts.
         */
        /*
         * AWAITED, not fire-and-forget — see `recordLaunchStageDurable`.
         *
         * A field report read `stopped at stage "pinning_started"`, which taken literally means
         * the pinning call was entered and never returned. But pinning is disabled in this build,
         * so that call returns on its first line. The stage was simply STALE: later writes were
         * still queued when the process died, so the furthest durable stage was behind the
         * furthest reached one, and the report pointed at the wrong call.
         *
         * Inside this effect the whole purpose of the breadcrumb is to identify which of two
         * native calls killed the process. A stage that can lag cannot do that, so here — and
         * only here — the write is awaited.
         */
        await recordLaunchStageDurable('pinning_started');
        // Whatever pinning decides is recorded for the diagnostics screen. This value was
        // previously discarded, which is why a handset could not report whether pinning was
        // the reason it could not reach the API.

        // Pinning first: even the compromised-device check itself makes no
        // network calls today, but initialising the transport layer before ANY
        // other work in the app is what guarantees nothing downstream can race it.
        //
        // Internally bounded by PIN_INIT_TIMEOUT_MS — see the note there. An unbounded
        // await at this point in the tree is one dropped native promise away from an app
        // that renders the placeholder below forever.
        recordPinningResult(await initializeAppTransportSecurity());
        await recordLaunchStageDurable('pinning_settled');

        /*
         * `checkCompromisedDevice` is the only SYNCHRONOUS native call on the launch path:
         * `require("jail-monkey")` followed by `isJailBroken()`. A synchronous native call that
         * faults takes the process with it, and no `try`/`catch` above can see that — which is
         * why the stage on either side of it has to be durable before it runs.
         */
        const result = checkCompromisedDevice();
        await recordLaunchStageDurable('integrity_checked');
        if (result.compromised) setBlocked(result.reason);
      } finally {
        /*
         * `finally`, so this runs even if something above throws.
         *
         * Both helpers catch their own failures today, so this is insurance rather than a
         * fix for a known throw — but the failure mode it insures against is the worst one
         * available here: `checked` stays false, this component keeps returning an empty
         * View, and the app is a permanently blank screen. No error, no message, nothing
         * for a customer to report beyond "it will not open", and the ErrorBoundary above
         * cannot help because a rejected promise in an effect is not a render error.
         *
         * Failing OPEN is right for the same reason the two helpers do: this is
         * defence in depth over an already-encrypted channel and an OS sandbox, not the
         * only thing protecting anybody.
         */
        setChecked(true);
      }
    })();
  }, []);

  if (!checked) {
    // No spinner, no branding — nothing worth showing before this decision is
    // made. It resolves in well under a frame on a real device.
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
  title: { fontFamily: 'Outfit_700Bold', fontSize: 22, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14.5, textAlign: 'center', lineHeight: 21 },
});
