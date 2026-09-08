import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { formatNaira } from '@/lib/api';
import type { AccountNextAction } from '@/hooks/useAccountNumber';
import type { BalanceDisplay } from '@/lib/dashboardState';
import { useBalanceVisibility } from '@/hooks/useBalanceVisibility';
import { MASKED_BALANCE } from '@/lib/balanceVisibility';

interface BalanceCardProps {
  /**
   * As the API sends it — a string from a `numeric` column, or a number.
   *
   * Accepts both because `formatNaira` coerces, and narrowing it to `number` here is what
   * hid the missing thousands separators: the value arrived as `"19000.00"`, satisfied a
   * `number` annotation at runtime because TypeScript is not checked there, and rendered
   * unformatted.
   */
  /**
   * The balance, or the honest absence of one.
   *
   * This used to be `string | number` and the dashboard passed
   * `walletQ.data?.balance ?? 0` — so a failed wallet request rendered **₦0.00 as a fact**.
   * To a customer with money, on a bad connection, that is indistinguishable from having been
   * emptied. "We could not load this" and "you have nothing" are opposite claims and the card
   * had no way to say the first.
   *
   * A plain `string | number` is still accepted, and means exactly what it did before — a
   * known amount. That keeps every other caller working unchanged.
   */
  balance: string | number | BalanceDisplay;
  /**
   * Retry the balance read, offered when it could not be established.
   *
   * Optional: a caller that has no way to refetch simply gets the message with no action,
   * which is still better than a fabricated zero.
   */
  onRetryBalance?: () => void;
  /**
   * How old a remembered figure is, e.g. "12 minutes ago" — from `describeCacheAge`.
   *
   * Shown only while a hydrated balance is still being confirmed. Null means no claim, which
   * must render as nothing at all rather than as an implied "just now".
   */
  lastUpdatedLabel?: string | null;
  /** The customer's NUBAN, when one has been provisioned. */
  accountNumber?: string;
  /**
   * The real bank name from the provider. Only the FALLBACK is generic — naming
   * our provider on a record that has not come back yet tells the customer
   * nothing and puts a third party's brand in front of them. Same reasoning as
   * web's AccountState.
   */
  bankName?: string;
  /**
   * What the customer must do to get an account number, resolved by the server's
   * `/api/onboarding/status`. Drives the chip copy and where it leads when there is
   * no number yet — see the comment on that branch.
   */
  nextAction?: AccountNextAction;
  /** Run the "generate my account" action. Provided by the screen that owns the mutation. */
  onResolveAccount?: () => void;
  /** True while that action is in flight, so the chip cannot be double-tapped. */
  resolvingAccount?: boolean;
}

/**
 * The chip's copy, for exactly one reason at a time.
 *
 * Kept as a function rather than inlined so the label and the accessibility label
 * cannot drift apart — a screen reader announcing something different from what is
 * printed is its own bug.
 */
function accountChipLabel(nextAction: AccountNextAction | undefined, busy?: boolean): string {
  if (busy) return 'Creating your account number…';
  switch (nextAction) {
    case 'COMPLETE_ONBOARDING':
      return 'Finish setting up to get your account number';
    case 'GENERATE_ACCOUNT':
      // Verified already. The account simply has not been opened yet.
      return 'Tap to get your account number';
    case 'RETRY_PROVISIONING':
      // It was attempted and failed. Do not imply the customer did anything wrong.
      return "We couldn't create your account number — tap to retry";
    case 'VERIFY_IDENTITY':
      return 'Verify to get your account number';
    default:
      /*
       * `NOTHING` with no number, or status not loaded yet. The server believes an
       * account exists but we have not got it, so asking the customer to verify
       * would be wrong. Neutral wording, and the tap still leads somewhere useful.
       */
      return 'Account number unavailable — tap for details';
  }
}

/**
 * The home balance hero — mirrors web's Dashboard.tsx balance card.
 *
 * ## Why the eye toggle appeared broken
 *
 * The toggle's state wiring was always correct: `hidden` flipped, and the
 * amount below read from it. What was wrong is that the two decorative circles
 * were rendered AFTER the toggle in JSX order and were NOT marked
 * `pointerEvents="none"`. In React Native, later siblings paint on top and
 * receive touches first — and `circle1` (140x140 at right:-30 / top:-40) sits
 * directly over the top-right corner where the eye button is. So every tap
 * landed on a decorative circle instead of the button, and nothing happened.
 *
 * Adding `hitSlop` (an earlier attempt at this) could never have fixed it: the
 * problem was never the size of the target, it was that something invisible was
 * sitting on top of it. Both circles are now `pointerEvents="none"`, and they
 * are rendered FIRST so the paint order matches the intent as well.
 *
 * ## What is shown
 *
 * Matches web: "TOTAL BALANCE" / "NGN Wallet", the amount (masked as `₦ *****`
 * when hidden), the account-number chip, then Add Money + Send Money.
 *
 * The account chip mirrors web's `<AccountState/>`: "Bank | 1234567890" with a
 * tap-to-copy, because that number is what the customer reads out to receive
 * money. When no account has been provisioned yet it points at identity
 * verification rather than rendering an empty gap — an empty space where an
 * account number should be tells the customer nothing about why it is missing.
 */
export const BalanceCard = React.memo(function BalanceCard({
  balance,
  onRetryBalance,
  lastUpdatedLabel,
  accountNumber,
  bankName,
  nextAction,
  onResolveAccount,
  resolvingAccount,
}: BalanceCardProps) {
  /*
   * Normalise the two accepted prop shapes to one.
   *
   * A bare string/number is the legacy form and means "a known amount". `BalanceDisplay` is
   * the honest form, which can also say "pending" or "we could not establish this".
   */
  const display: BalanceDisplay =
    typeof balance === 'object' && balance !== null && 'kind' in balance
      ? balance
      : { kind: 'amount', amount: Number(balance) || 0, stale: false };
  /*
   * The eye toggle, PERSISTED.
   *
   * This was `useState(false)`, so hiding the balance lasted until the component
   * unmounted — backgrounding the app, navigating away and back, or a cold start all put
   * the figure back on screen. Somebody hides their balance because of who might see the
   * phone, and the phone being picked up again later is precisely when the preference
   * needs to still hold.
   *
   * `masked` is true while the stored preference is still being read, so a customer who
   * had hidden their balance does not see it flash on screen for a frame during every
   * launch. See lib/balanceVisibility.ts for that asymmetry.
   */
  const { masked: hidden, preference, toggle } = useBalanceVisibility();
  const [copied, setCopied] = useState(false);

  const copyAccount = async () => {
    if (!accountNumber) return;
    await Clipboard.setStringAsync(accountNumber);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <LinearGradient
      /* Pulse Coral ramp, replacing a blue gradient that predated the coral
         identity. Deepens rather than brightens so the white balance figure on
         top keeps climbing in contrast across the card. */
      colors={['#D86552', '#C34430', '#9F3724']}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={styles.card}
    >
      {/*
        Decorative only — rendered FIRST and pointerEvents="none" so they can
        never intercept a tap meant for the eye toggle. See the docblock: this
        is the actual cause of the "hide balance does nothing" report.
      */}
      <View style={styles.circle1} pointerEvents="none" />
      <View style={styles.circle2} pointerEvents="none" />

      <View style={styles.top}>
        <View>
          <Text style={styles.label}>TOTAL BALANCE</Text>
          <Text style={styles.sublabel}>NGN Wallet</Text>
        </View>
        <TouchableOpacity
          onPress={toggle}
          hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
          style={styles.eyeToggle}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
          accessibilityState={{ selected: !hidden }}
          /*
           * Disabled only while the preference is genuinely unknown — a tap in that window
           * would resolve against a value we are about to overwrite from storage, so the
           * customer could tap "Show" and have the loaded preference immediately hide it
           * again. It is a single AsyncStorage read, so this is imperceptible.
           */
          disabled={preference === null}
          testID="balance-eye-toggle"
        >
          <Feather name={hidden ? 'eye-off' : 'eye'} size={18} color="#FFFFFF" />
        </TouchableOpacity>
      </View>

      {/*
        Three outcomes, never conflated. See the note on the `balance` prop for why a
        fabricated ₦0.00 was the bug this replaces.
      */}
      {display.kind === 'unavailable' ? (
        <View style={styles.balanceUnavailable}>
          <Text style={styles.balanceUnavailableText} testID="balance-unavailable">
            Balance unavailable
          </Text>
          {onRetryBalance ? (
            <TouchableOpacity
              onPress={onRetryBalance}
              accessibilityRole="button"
              accessibilityLabel="Retry loading your balance"
              hitSlop={8}
              testID="balance-retry"
            >
              <Text style={styles.balanceRetryText}>Try again</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : display.kind === 'pending' ? (
        /*
          A dimmed placeholder at the balance figure's own height, so the card does not
          change size when the number lands. Not a spinner: the card is already on screen
          with the customer's account number on it, and a spinner over that reads as an
          error rather than as a value arriving.
        */
        <View style={styles.balancePending} testID="balance-pending" />
      ) : (
        <>
          <Text
            style={styles.balance}
            accessibilityLabel={hidden ? 'Balance hidden' : formatNaira(display.amount)}
            testID="balance-amount"
          >
            {hidden ? MASKED_BALANCE : formatNaira(display.amount)}
          </Text>
          {/*
            The disclosure that makes instant paint honest.
            
            A hydrated balance is a fact about the past. Showing this morning's figure with no
            indication that it has not been confirmed is the money-honesty failure that would
            make the whole persisted-cache optimisation not worth having. It appears only while
            the confirming refetch is actually outstanding, and disappears when it lands — even
            if the number did not change, because by then it HAS been confirmed.
          */}
          {display.stale && lastUpdatedLabel && !hidden ? (
            <Text style={styles.balanceStale} testID="balance-stale">
              Last updated {lastUpdatedLabel} · updating…
            </Text>
          ) : null}
        </>
      )}

      {/*
        The account number. Deliberately NOT masked by the eye toggle: hiding the
        balance is about the amount, and a customer who has hidden their balance
        still needs to be able to read out their account number to receive money.
      */}
      {accountNumber ? (
        /*
          Two lines, not one.
          The bank name and the account number were previously crammed into a
          single "Bank | 1234567890" string at 11pt with a 12px icon. Both parts
          competed at the same weight, and the copy affordance was small enough to
          read as decoration — so the number that is the whole point of this chip
          was the hardest thing on the card to read out or copy.

          The number now gets its own line with tabular figures and letter
          spacing, and the copy control is a labelled pill. Both the row and the
          pill copy, so a tap anywhere sensible works.
        */
        <TouchableOpacity
          style={styles.acctBlock}
          onPress={copyAccount}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={`Account number ${accountNumber?.split('').join(' ')} at ${bankName || 'PulsePay'}. Double tap to copy.`}
        >
          <View style={{ flex: 1 }}>
            <Text style={styles.acctBank} numberOfLines={1}>
              {bankName || 'PulsePay'}
            </Text>
            <Text style={styles.acctNumber} selectable>
              {accountNumber}
            </Text>
          </View>
          <View style={[styles.copyPill, copied && styles.copyPillDone]}>
            <Feather
              name={copied ? 'check' : 'copy'}
              size={13}
              color={copied ? '#0E3F26' : '#FFFFFF'}
            />
            <Text style={[styles.copyPillText, copied && { color: '#0E3F26' }]}>
              {copied ? 'Copied' : 'Copy'}
            </Text>
          </View>
        </TouchableOpacity>
      ) : (
        /*
          No account number yet — but say WHICH reason, and offer the matching action.

          This used to be a single "Verify to get your account number" chip pointing
          at /kyc, shown whenever `accountNumber` was falsy. Two problems. First, the
          prop was fed from fields that do not exist, so it was falsy for everyone and
          this branch was all anyone ever saw. Second, even with the data fixed, the
          copy asserts the one cause that is usually wrong: a customer whose identity
          IS verified but whose 9PSB provisioning has not run (or failed) was told to
          go and verify again, which they cannot do and which would not help.

          `nextAction` is resolved by the server's own ladder, so the four states here
          are the four states web's AccountState already renders.
        */
        <TouchableOpacity
          style={styles.acctChip}
          onPress={() => {
            if (onResolveAccount && (nextAction === 'GENERATE_ACCOUNT' || nextAction === 'RETRY_PROVISIONING')) {
              onResolveAccount();
              return;
            }
            router.push(nextAction === 'COMPLETE_ONBOARDING' ? '/onboarding/profile' : '/kyc');
          }}
          activeOpacity={0.7}
          disabled={resolvingAccount}
          accessibilityRole="button"
          accessibilityLabel={accountChipLabel(nextAction, resolvingAccount)}
        >
          <Feather
            name={
              nextAction === 'RETRY_PROVISIONING'
                ? 'alert-triangle'
                : nextAction === 'GENERATE_ACCOUNT'
                  ? 'plus-circle'
                  : 'shield'
            }
            size={12}
            color="rgba(255,255,255,0.7)"
          />
          <Text style={styles.acctText}>{accountChipLabel(nextAction, resolvingAccount)}</Text>
        </TouchableOpacity>
      )}

      {/* Add Money / Send Money — the same two primary actions, in the same
          order, as web's balance card. */}
      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionSecondary]}
          onPress={() => router.push('/add-money')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Add money"
        >
          <Feather name="plus-circle" size={16} color="#FFFFFF" />
          <Text style={styles.actionText}>Add Money</Text>
        </TouchableOpacity>
        {/*
          Send Money opens the CHOICE, not the bank form.

          This pushed straight to `/send-external`, so the most prominent button in the app led to
          exactly one of the two ways to send money — and the free one was the one it skipped.
          `(tabs)/transfer` already offers "Send to PulsePay" and "Bank Transfer" together, in that
          order, and its own docblock argues at length that collapsing the two was wrong. But it is
          `href: null` — registered, not a tab — so the only route to it was a "Transfer" tile behind
          "View more" on Home. In practice the choice existed and nobody could reach it.

          Bank Transfer is still one tap from here, and it still auto-detects a PulsePay account
          number pasted into it, so nothing gets slower for someone who wants a bank.
        */}
        <TouchableOpacity
          style={[styles.actionBtn, styles.actionPrimary]}
          onPress={() => router.push('/(tabs)/transfer')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Send money"
        >
          {/* Same `#8A2E1C` as `actionTextPrimary` — the glyph and its label are one
              element and must not be two different colours. */}
          <Feather name="arrow-up-right" size={16} color="#8A2E1C" />
          <Text style={[styles.actionText, styles.actionTextPrimary]}>Send Money</Text>
        </TouchableOpacity>
      </View>
    </LinearGradient>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 20,
    padding: 22,
    overflow: 'hidden',
    position: 'relative',
    gap: 14,
  },
  top: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  label: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 11,
    letterSpacing: 1.2,
    color: 'rgba(255,255,255,0.9)',
  },
  sublabel: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    color: 'rgba(255,255,255,0.65)',
    marginTop: 2,
  },
  eyeToggle: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balance:{
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 36,
    color: '#FFFFFF',
    letterSpacing: -0.5,
  },
  /*
   * The three balance states all occupy the SAME vertical space — 43px, which is 36pt Outfit
   * at its rendered line height. That is what stops the card resizing as the figure resolves,
   * which would move everything below it on the dashboard.
   */
  balancePending: {
    height: 43,
    width: '55%',
    borderRadius: 10,
    /* A lift off the gradient rather than a grey: a muted token would read as a hole. */
    backgroundColor: 'rgba(255,255,255,0.18)',
  },
  balanceUnavailable: { height: 43, justifyContent: 'center', gap: 2 },
  balanceUnavailableText:{
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 19,
    color: 'rgba(255,255,255,0.92)',
  },
  balanceRetryText: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 12.5,
    color: '#FFFFFF',
    textDecorationLine: 'underline',
  },
  balanceStale: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.72)',
    marginTop: 2,
  },
  acctChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  acctText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, color: 'rgba(255,255,255,0.92)' },
  /* The provisioned NUBAN block: bank name, then the number, then a labelled
     copy pill. Full width rather than `alignSelf: 'flex-start'` so the pill sits
     at the trailing edge where a control is expected. */
  acctBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  acctBank: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    color: 'rgba(255,255,255,0.72)',
    letterSpacing: 0.2,
  },
  acctNumber: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 17,
    color: '#FFFFFF',
    letterSpacing: 1.6,
    marginTop: 1,
    // Digits must not jitter in width — this number is read out aloud and
    // compared against a screenshot more than anything else on the dashboard.
    fontVariant: ['tabular-nums'],
  },
  /*
   * A pill, and a slightly stronger ground than the block it sits in.
   *
   * At 0.20 over a 0.14 block the pill was only six points of white away from its own
   * container, so on the mid-tones of the coral gradient it stopped reading as a separate
   * control. 0.26 plus a hairline edge keeps it legible over every stop of the ramp
   * without going opaque enough to compete with the balance figure.
   */
  copyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.26)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.34)',
  },
  copyPillDone: { backgroundColor: '#8FE3B0', borderColor: '#8FE3B0' },
  copyPillText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12, color: '#FFFFFF' },
  actions: { flexDirection: 'row', gap: 12 },
  /*
   * Pill-shaped, fixed height, and both buttons the same shape.
   *
   * `borderRadius: 12` on a 45pt-tall button is a rounded rectangle, not a pill — and the
   * two CTAs differed only by fill, so "Add Money" on a 16%-white ground was the weakest
   * text on a card whose whole job is those two actions. Now: a true pill at
   * `borderRadius: 999`, a fixed 48pt height so they cannot drift apart as the font
   * scales, and a secondary ground raised to 0.22 with a 0.4 border so its white label
   * clears the gradient underneath.
   */
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 48,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  actionSecondary: {
    backgroundColor: 'rgba(255,255,255,0.22)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.4)',
  },
  /* The white pill carries a border too, so both CTAs have the same silhouette. */
  actionPrimary: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#FFFFFF',
  },
  actionText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14.5, color: '#FFFFFF' },
  /* `#8A2E1C` rather than `#9F3724`: on pure white the darker end of the brand ramp
     reaches 5.9:1 where the lighter one sat at 4.6:1, and this is a primary CTA. */
  actionTextPrimary: { color: '#8A2E1C', fontFamily: 'PlusJakartaSans_700Bold' },
  circle1: {
    position: 'absolute',
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(255,255,255,0.06)',
    right: -30,
    top: -40,
  },
  circle2: {
    position: 'absolute',
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: 'rgba(255,255,255,0.05)',
    right: 40,
    bottom: -20,
  },
});
