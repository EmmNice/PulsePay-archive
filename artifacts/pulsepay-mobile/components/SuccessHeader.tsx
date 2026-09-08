import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

/**
 * "This worked" — the disc, the heading, and one line of explanation.
 *
 * ## Why this is a component
 *
 * Three screens end a money movement: the bill screens through `PurchaseResult`,
 * `send-internal` and `send-external`. All three drew their own version of this, and by the
 * time anyone looked they had drifted into three different screens:
 *
 *   - the bill screens had an 84px disc, a 23pt heading and a sentence;
 *   - the two transfer screens had a 100px disc and a 26pt heading — but ONLY on the
 *     fallback path, when the route answered without its receipt block;
 *   - on the normal path, where a receipt WAS returned, the transfer screens drew no disc
 *     and no heading at all.
 *
 * That last one only became visible when the duplicate tick was removed from
 * `ReceiptCard`: the card had been carrying a small tick of its own, so the transfer success
 * screens had something. Taking it out left them with a bare card and no confirmation
 * anywhere on the screen — a payment that ended in a table.
 *
 * So it is one component now, and every screen that finishes a payment uses it. The bug that
 * prompted it is the kind that only exists because three files each owned a copy.
 *
 * ## The disc is a solid brand fill
 *
 * Not a tinted one. The first attempt at retiring the green used the `accent` surface with
 * `accentForeground` ink; both pass contrast and it looked washed out, because in dark mode
 * `accent` is #3B211D — a desaturated brown. A confirmation should be one saturated shape
 * and one high-contrast glyph: `primaryFill` with a white tick, 4.27:1 in dark and 4.54:1
 * in light.
 *
 * `pending` keeps a TINTED amber deliberately. A solid amber disc would carry the same
 * visual weight as success, and "we are still confirming this" must not look like an
 * announcement.
 */
export function SuccessHeader({
  title,
  subtitle,
  tone = 'success',
  /** 84 on a screen that follows this with a receipt card; larger when it stands alone. */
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
          // Just over half the disc: a glyph that fills it reads as a button, and one much
          // smaller reads as a dot with a ring round it.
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
  /*
   * 23pt, which is the bill screens' size rather than the transfer screens' 26pt. Both were
   * in the product; this is the one the owner has actually seen and not objected to, and the
   * smaller heading leaves more of a screen that was already scrolling.
   */
  title: { fontFamily: 'Outfit_700Bold', fontSize: 23, letterSpacing: -0.4, textAlign: 'center' },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
});
