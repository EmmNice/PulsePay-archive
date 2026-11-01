import { Stack } from 'expo-router';

export default function AuthLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, animation: 'fade' }}>
      <Stack.Screen name="login" />
      <Stack.Screen name="signup" />
      <Stack.Screen name="otp" />
      <Stack.Screen name="reactivate" />
      <Stack.Screen name="unlock-face" />
      <Stack.Screen name="unlock-support" />
      <Stack.Screen name="unlock" />
      <Stack.Screen name="pin-setup" />
      <Stack.Screen name="forgot-password" />
      <Stack.Screen name="reset-password" />
    </Stack>
  );
}
