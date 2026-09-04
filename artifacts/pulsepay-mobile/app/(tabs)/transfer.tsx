import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/**
 * The Pay hub — moving money only.
 *
 * ## Matched to web
 *
 * Web's version of this screen renders `PAYMENT_GROUPS` from `lib/navigation.ts`: a
 * single group titled "Move money" with exactly two rows — "Send money / To any
 * Nigerian bank account" and "Add money / Fund your wallet". This screen now says the
 * same things in the same order.
 *
 * Three things changed, and each was a real difference a customer would notice:
 *
 *  1. **The title was "Transfer".** Web calls the tab and the page "Pay", because the
 *     hub covers funding as well as sending, and "Transfer" describes only half of it.
 *
 *  2. **Every row had its own colour** — coral, violet, green. Web deliberately removed
 *     exactly that treatment; the note in its Dashboard calls the result "a tray of
 *     unrelated coloured chips". Unrelated hues imply the rows belong to different
 *     systems, and on a payments screen that is a claim about where the money goes. One
 *     brand tint, and the icon carries the meaning.
 *
 *  3. **Send money was split into two cards** — and collapsing them to one was WRONG.
 *
 *     The original reasoning was that `send-external` recognises a PulsePay account number
 *     on its own and offers the free internal route, so a chooser merely asks the customer
 *     to know something the app can work out. That argument was made against a version of
 *     web that no longer exists: web now leads with an explicit "PulsePay Transfer / Bank
 *     Transfer" choice, so the two clients disagreed — and it was the mobile app that had
 *     no way to reach PulsePay-to-PulsePay at all.
 *
 *     Auto-detection is also narrower than it looks. It keys on a 10-digit NUBAN, so it
 *     only helps somebody who already has the recipient's ACCOUNT NUMBER. It does nothing
 *     for the far more common case of sending to a PulsePay user you know by name, and
 *     `send-internal.tsx` — which handles exactly that — was left reachable only from a QR
 *     scan or from a redirect out of the bank-transfer screen.
 *
 *     The free route was also invisible. "Free — No charges" is the reason to use PulsePay
 *     over a bank app, and a feature nobody can find is not a feature. Both cards are back,
 *     PulsePay first, matching web. The auto-detect redirect stays as a safety net for
 *     someone who pastes a PulsePay number into the bank flow.
 *
 * The rows are grouped under a heading rather than floating, so adding a second group
 * later (web's `NavGroup[]` shape allows it) does not require re-laying-out the screen.
 */
interface PayItem {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  description: string;
  route: string;
}

interface PayGroup {
  id: string;
  title: string;
  items: PayItem[];
}

/**
 * Mirrors web's PAYMENT_GROUPS for the "Move money" group — same order, same
 * labels, same descriptions.
 *
 * ── THE QR GROUP IS DELIBERATELY MOBILE-ONLY ────────────────────────────────
 * It has no counterpart in web's `lib/navigation.ts`, and that is not drift to be
 * tidied up. Scanning needs a camera the browser build cannot rely on, and the
 * merchant showing a code needs the device they carry to the till. Adding these
 * rows to web would mean shipping a "Scan to pay" that cannot scan.
 */
const PAYMENT_GROUPS: PayGroup[] = [
  {
    id: 'move-money',
    title: 'Move money',
    items: [
      {
        icon: 'users',
        label: 'Send to PulsePay',
        // The reason to use PulsePay rather than a bank app. Stated on the row, because a
        // free route nobody can see is not a benefit.
        description: 'Instant and free, to any PulsePay user',
        route: '/send-internal',
      },
      {
        icon: 'repeat',
        label: 'Bank Transfer',
        description: 'To any Nigerian bank account',
        // Still recognises a PulsePay account number on its own and offers the free
        // internal route — now a safety net rather than the only way in.
        route: '/send-external',
      },
      {
        icon: 'credit-card',
        label: 'Add money',
        description: 'Fund your wallet',
        route: '/add-money',
      },
    ],
  },
  {
    id: 'qr',
    title: 'QR payments',
    items: [
      {
        icon: 'maximize',
        label: 'Scan to pay',
        description: 'Pay a PulsePay business by scanning',
        route: '/qr/scan',
      },
      {
        icon: 'grid',
        label: 'Get paid',
        description: 'Show your code and take payments',
        route: '/qr',
      },
    ],
  },
];

export default function PayScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  /*
   * QR is for verified businesses only.
   *
   * It was shown to every account, which was wrong twice over: an individual
   * cannot register as a QR merchant at all (9PSB require a TIN, which only comes
   * from an approved business verification), so the rows led to a dead end — and
   * "Get paid" on a personal account misrepresents what the product is.
   *
   * Gated on the merchant record rather than on account type, because that record
   * only exists once the business verification has been approved AND a settlement
   * account is provisioned. It is the narrowest true test of "this account can
   * actually use QR".
   *
   * `enabled` is left on for every user because the endpoint is cheap and returns
   * the eligibility summary; a 401/404 simply leaves `merchant` null and the group
   * hidden, which is the correct default.
   */
  const qr = useQuery<{ merchant: { status: string } | null }>({
    queryKey: ['qr-merchant'],
    queryFn: () => api.get('/api/qr/merchant'),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const qrAvailable = qr.data?.merchant?.status === 'ACTIVE';

  const groups = PAYMENT_GROUPS.filter((g) => g.id !== 'qr' || qrAvailable);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.heading, { color: colors.foreground }]}>Pay</Text>

      {groups.map((group) => (
        <View key={group.id} style={styles.group}>
          <Text style={[styles.groupTitle, { color: colors.mutedForeground }]}>{group.title}</Text>

          <View
            style={[
              styles.groupCard,
              { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius },
            ]}
          >
            {group.items.map((item, i) => (
              <TouchableOpacity
                key={item.route}
                style={[
                  styles.row,
                  // Hairline between rows, none after the last — the grouped-list
                  // treatment web uses for every one of its hub screens.
                  i < group.items.length - 1 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                ]}
                onPress={() => router.push(item.route as any)}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={`${item.label}. ${item.description}`}
              >
                {/* One tint for every row. See point 2 in the note above. */}
                <View style={[styles.iconWrap, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name={item.icon} size={19} color={colors.primary} />
                </View>
                <View style={styles.info}>
                  <Text style={[styles.label, { color: colors.foreground }]}>{item.label}</Text>
                  <Text style={[styles.desc, { color: colors.mutedForeground }]}>{item.description}</Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            ))}
          </View>
        </View>
      ))}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20 },
  heading: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5, marginBottom: 18 },
  group: { gap: 8, marginBottom: 18 },
  groupTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  groupCard: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 14, gap: 13 },
  iconWrap: { width: 38, height: 38, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  desc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
});
