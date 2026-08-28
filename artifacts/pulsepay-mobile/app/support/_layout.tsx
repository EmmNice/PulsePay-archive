import { Stack } from 'expo-router';

/** The support stack: hub, the create-ticket form, chat, and a single case. */
export default function SupportLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="chat" />
      <Stack.Screen name="create" />
      <Stack.Screen name="[reference]" />
    </Stack>
  );
}
