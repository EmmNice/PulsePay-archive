import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { isUpdateReady, onUpdateReady } from '@/lib/updateReady';
import { applyPendingUpdate } from '@/hooks/useOtaUpdates';

/**
 * "PulsePay has an update ready — Restart".
 *
 * ## Why this exists at all
 *
 * `expo-updates` is configured with `checkAutomatically: "ON_LOAD"` and `fallbackToCacheTimeout: 0`,
 * which means a published bundle is downloaded quietly and applied only at the next COLD start.
 * Backgrounding and resuming is not a cold start. So the sequence for a customer was: open the app
 * and the new bundle downloads, keep using it and nothing changes, come back to it later and still
 * nothing changes, and it finally appears whenever they happen to fully kill and reopen the app.
 *
 * Nothing on screen said any of that. The report was "the subscription have not changed" about a
 * change that had shipped, been published, and was already sitting downloaded on the phone — which
 * from the outside is indistinguishable from the fix not working, and cost a round of investigation
 * into a bug that did not exist.
 *
 * ## Why it asks instead of just restarting
 *
 * `useOtaUpdates` used to call `reloadAsync()` on the launch check, and that produced a worse report
 * than the one above: "the app logs me out whenever an update ships". Launch is exactly when
 * something is in flight — `AuthContext.initAuth` has a `GET /api/auth/me` running as the tree
 * mounts, and tearing the JS context down under it surfaces as the "Can't reach PulsePay" screen, or
 * an unprompted biometric lock, or the login form. All three read as a logout.
 *
 * The distinction this component draws is consent. A restart the customer TAPPED is not a surprise:
 * they are looking at a prompt that says the app will restart, so a fresh lock screen afterwards is
 * an expected consequence. A restart imposed mid-session on an app holding their money is not.
 *
 * ## Why it is dismissible and unobtrusive
 *
 * Nothing is wrong. The customer's app works; there is simply a newer one available. So this is a
 * quiet row they can ignore or dismiss, not a modal and not a blocking gate — and dismissing it
 * costs nothing, because `expo-updates` still applies the bundle at the next cold start exactly as
 * it does today. This only ever ACCELERATES an update.
 *
 * ## Why it lives on the Home tab rather than the root layout
 *
 * An overlay at the root would sit on top of every screen, including a PIN keypad. The `['', '0',
 * 'del']` row of that keypad has already been covered twice by other means, each time locking
 * customers out of a tab, and a nicety that can hide it is not worth shipping. Home is where a
 * customer lands and where nothing is being authorised.
 */
export function UpdateReadyNotice() {
  const colors = useColors();
  /*
   * Seeded from `isUpdateReady()` rather than from `false`.
   *
   * The download can finish before this screen mounts — during the launch reveal, or while the
   * customer is on another tab. Listening alone would miss it and the prompt would never appear
   * until the NEXT published update, which is the same class of invisible-but-working bug this
   * component exists to fix.
   */
  const [ready, setReady] = useState(isUpdateReady);
  const [dismissed, setDismissed] = useState(false);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => onUpdateReady(() => setReady(true)), []);

  if (!ready || dismissed) return null;

  return (
    <View
      style={[
        styles.row,
        { backgroundColor: `${colors.primary}12`, borderColor: `${colors.primary}40`, borderRadius: colors.radius },
      ]}
      testID="update-ready-notice"
    >
      <Feather name="download" size={16} color={colors.primary} />
      <View style={styles.copy}>
        <Text style={[styles.title, { color: colors.foreground }]}>Update ready</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          Restart PulsePay to get the latest version. It takes a second.
        </Text>
      </View>

      <TouchableOpacity
        onPress={() => {
          /*
           * Latched before awaiting. `reloadAsync` does not resolve — it replaces the JS context —
           * so without this a second tap during the tear-down would fire a second reload.
           */
          setRestarting(true);
          void applyPendingUpdate();
        }}
        disabled={restarting}
        style={[styles.cta, { borderColor: colors.primary, opacity: restarting ? 0.5 : 1 }]}
        accessibilityRole="button"
        accessibilityLabel="Restart PulsePay to apply the update"
      >
        <Text style={[styles.ctaText, { color: colors.primary }]}>
          {restarting ? 'Restarting…' : 'Restart'}
        </Text>
      </TouchableOpacity>

      {/* Dismiss, because nothing is wrong and the update lands at the next cold start anyway. */}
      <TouchableOpacity
        onPress={() => setDismissed(true)}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
      >
        <Feather name="x" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  copy: { flex: 1, gap: 1 },
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 13.5 },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
  cta: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: 1.2 },
  ctaText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
});
