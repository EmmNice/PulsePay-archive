import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

export function SuccessHeader({
  title,
  subtitle,
  tone = 'success',
  size = 84,
}: {
  title: string;
  subtitle?: string | null;
  tone?: 'success' | 'pending';
  size?: number;
}) {
  const colors = useColors();
  const succeeded = tone === 'success';

  return (
    <>
      <View
        style={[
          styles.disc,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: succeeded ? colors.primaryFill : `${colors.warning}18`,
          },
        ]}
      >
        <Feather
          name={succeeded ? 'check' : 'clock'}
          size={Math.round(size * 0.52)}
          color={succeeded ? colors.primaryForeground : colors.warning}
        />
      </View>

      <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
      {subtitle ? (
        <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{subtitle}</Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  disc: { alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 23, letterSpacing: -0.4, textAlign: 'center' },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
});
