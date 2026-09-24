import { Stack } from 'expo-router';

export default function QrLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="request" />
      <Stack.Screen name="scan" />
    </Stack>
  );
}
