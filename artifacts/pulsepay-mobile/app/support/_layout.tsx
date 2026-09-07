import { Stack } from 'expo-router';

/** The support stack: hub, the create-ticket form, chat, the full case list, and a single case. */
export default function SupportLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="chat" />
      <Stack.Screen name="create" />
      <Stack.Screen name="tickets" />
      <Stack.Screen name="[reference]" />
    </Stack>
  );
}
