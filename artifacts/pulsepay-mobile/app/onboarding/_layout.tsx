import { Stack } from 'expo-router';

/**
 * Onboarding step stack.
 *
 * The back gesture is disabled throughout. These screens are not a browsable
 * hierarchy — they are a sequence the server enforces, and the server will not
 * accept a step out of order. Letting a customer swipe backwards out of the
 * profile form leaves them on a dashboard where everything answers 409.
 */
export default function OnboardingLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, gestureEnabled: false }}>
      <Stack.Screen name="profile" />
      <Stack.Screen name="account" />
    </Stack>
  );
}
