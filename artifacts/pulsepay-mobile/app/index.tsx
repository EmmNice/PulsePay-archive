import { Redirect } from 'expo-router';
import { View } from 'react-native';
import { useAuth } from '@/context/AuthContext';
import { useColors } from '@/hooks/useColors';

/**
 * The launch decision: which destination a cold start lands on.
 *
 * ## Why there is no spinner here any more
 *
 * This used to render a large `ActivityIndicator` while `isLoading` was true. That was
 * one of five visual states a cold launch went through, and it was the one that made
 * the app feel slow — a bare spinner on an empty canvas, sitting between the native
 * splash and the login form.
 *
 * `LaunchReveal` (mounted in `_layout.tsx`, above the lock gate) now covers this whole
 * window with the brand sequence, and deliberately holds until the session check has
 * finished before it dissolves. So by the time anything here is visible, `isLoading` is
 * already false and the redirect below has already been decided.
 *
 * The waiting branch is kept as a plain background-coloured `View`, not deleted: the
 * reveal has a ceiling on how long it will wait for a hung `/api/auth/me`, and if it
 * gives up early this is what shows through. A flat canvas in the launch colour is the
 * right thing to reveal — it is indistinguishable from the reveal's own background, so
 * a slow network degrades to stillness rather than to a spinner.
 */
export default function Index() {
  const { user, isLoading, biometricEnabled } = useAuth();
  const colors = useColors();

  if (isLoading) {
    return <View style={{ flex: 1, backgroundColor: colors.background }} />;
  }

  if (!user) return <Redirect href="/(auth)/login" />;
  if (biometricEnabled) return <Redirect href="/(auth)/unlock" />;
  return <Redirect href="/(tabs)" />;
}
