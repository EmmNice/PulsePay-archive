import { StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';

/**
 * Submitted.
 *
 * The next step is documents, and this screen leads with it rather than just
 * saying "we'll be in touch" — an application with no CAC certificate attached
 * cannot actually be approved, so a customer who stops here has not finished,
 * even though it looks like they have.
 *
 * No back gesture (pinned in `_layout.tsx`): returning to the review screen would
 * invite a second submission, which the server refuses with a 409 the customer
 * cannot interpret.
 */
export default function BusinessSuccessScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.screen, { backgroundColor: colors.background, paddingBottom: insets.bottom + 24 }]}>
      <View style={styles.centre}>
        <View style={[styles.icon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check" size={26} color={colors.success} />
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>Application submitted</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          One more thing: attach your CAC and TIN certificates. Compliance cannot approve a business without them, so
          your application waits until they are in.
        </Text>
      </View>

      <View style={styles.actions}>
        <Button title="Attach documents" onPress={() => router.replace('/business/documents')} />
        <Button title="Do this later" variant="ghost" onPress={() => router.replace('/business')} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 24, justifyContent: 'center' },
  centre: { alignItems: 'center', gap: 12 },
  icon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 22, letterSpacing: -0.4, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  actions: { position: 'absolute', left: 24, right: 24, bottom: 24, gap: 8 },
});
