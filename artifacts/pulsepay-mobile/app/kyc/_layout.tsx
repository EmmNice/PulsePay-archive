import { Stack } from 'expo-router';

/**
 * The KYC step stack.
 *
 * `gestureEnabled: false` on the outcome screen only. Swiping back from a success
 * or "under review" screen would return the customer to the form they just
 * submitted, which reads as though the submission did not take and invites a
 * duplicate. The earlier steps keep the gesture, because backing out of a form is
 * a reasonable thing to want.
 */
export default function KycLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="bvn" />
      <Stack.Screen name="identity" />
      <Stack.Screen name="address" />
      <Stack.Screen name="success" options={{ gestureEnabled: false }} />
    </Stack>
  );
}
