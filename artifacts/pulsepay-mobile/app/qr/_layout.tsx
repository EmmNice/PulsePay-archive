import { Stack } from 'expo-router';

/** The QR stack: the merchant's own code, a payment request, and the scanner. */
export default function QrLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="request" />
      <Stack.Screen name="scan" />
    </Stack>
  );
}
