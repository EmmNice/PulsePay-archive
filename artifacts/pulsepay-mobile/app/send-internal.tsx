import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { checkAffordability } from '@workspace/money-rules';
import { CurrencyInput } from '@/components/CurrencyInput';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';

import { Banner } from '@/components/StateViews';
import { ReducedLimitBanner } from '@/components/ReducedLimitBanner';
import { Avatar } from '@/components/Avatar';
import { p2pQuotePath, readP2PQuote, type P2PQuoteResponse } from '@/lib/p2pFee';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { toUserMessage } from '@/lib/errors';
import { ReceiptCard } from '@/components/ReceiptCard';
import { SuccessHeader } from '@/components/SuccessHeader';
import { ViewFullReceipt } from '@/components/FullReceipt';
import { ShareReceipt } from '@/components/ShareReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransferReceipt, type TransferReceiptPayload } from '@/lib/receiptFromTransaction';
import {
  isInternalBeneficiary,
  maskAccountForDisplay,
  recentBeneficiaries,
  recipientInitials,
  recipientShortName,
  type Beneficiary,
} from '@/lib/transferLogic';
import type { ReceiptData } from '@/lib/receipt';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { useClipboardAccountSuggestion } from '@/hooks/useClipboardAccountSuggestion';
import { formatAccountForDisplay } from '@/lib/clipboardAccount';

/*
 * `'pin'` is gone from this union.
 *
 * Authorising a PulsePay-to-PulsePay transfer now happens inside `CheckoutSheet`, the same
 * sheet the bank transfer and all four bill flows use — so there is no separate full-screen
 * PIN step to be in. See the note on the sheet below.
 */
type Step = 'recipient' | 'amount' | 'success' | 'outcome';

interface RecipientInfo {
  id: string;
  accountNumber: string;
  name: string;
  firstName?: string;
  lastName?: string;
  tag?: string;
  email?: string;
}

function SendInternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();

  /**
   * Available balance, so "more than you have" is caught on the form rather than after the
   * customer has authorised with their PIN.
   *
   * `parseAmount` rather than a `typeof === 'number'` test: `/api/wallet` serialises `balance`
   * from a Postgres `numeric`, so it arrives as the STRING "19000.00". A type check falls
   * through to null every time, which is exactly how the same check on the bank-transfer
   * screen was silently dead until it was fixed.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<{ balance?: string | number | null }>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  const availableBalance = parseAmount(walletQ.data?.balance);

  /*
   * ── RECENT PULSEPAY RECIPIENTS ──────────────────────────────────────────────────
   *
   * This screen had no recents list at all, and that is why the reported bug looked the
   * way it did: the rows exist, they have been written on every internal transfer since
   * `saved_beneficiaries` was created, and the only screen rendering them was the
   * BANK-transfer form — where a PulsePay wallet cannot be paid. So the customer saw their
   * PulsePay contacts in exactly the one place they were useless, and not in the place
   * they belong.
   *
   * Same endpoint and same shared helper as the Send-money hub, so ordering ("who did I
   * pay last", not "who have I paid most"), de-duplication and the drop-a-nameless-row
   * rule are defined once. Filtered BEFORE `recentBeneficiaries` rather than after,
   * because that helper caps its output — filtering afterwards would let six external
   * rows fill the cap and return an empty strip on a screen that has internal rows to
   * show.
   */
  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  const recentInternal = useMemo(
    () => recentBeneficiaries((beneficiariesQ.data ?? []).filter(isInternalBeneficiary), 8),
    [beneficiariesQ.data],
  );

  /*
   * Faces for the people this customer has already paid. The server returns photos only for the
   * caller's own saved PulsePay recipients (api-server transfers/recipientPhotos.ts), so a first-time
   * account number never shows a face. No photo, or a failed load: initials, exactly as before.
   */
  const photosQ = useQuery({
    queryKey: ['beneficiary-photos'],
    queryFn: () => api.get<{ photos: Record<string, string> }>('/api/transfers/beneficiaries/photos'),
    enabled: recentInternal.length > 0,
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
  const photoFor = (accountNumber: string | null | undefined): string | null =>
    (accountNumber && photosQ.data?.photos?.[accountNumber]) || null;

  /**
   * An account number handed over by the bank-transfer screen.
   *
   * That screen resolves a number, finds it is one of ours, and offers this route
   * instead. Arriving with an empty field would make the customer retype the ten
   * digits they had just typed — and give them a fresh chance to mistype one.
   */
  const { account } = useLocalSearchParams<{ account?: string }>();

  const [step, setStep] = useState<Step>('recipient');
  /*
   * The receipt for the transfer just made, from the route's own receipt block — which this screen
   * was discarding along with the rest of the response.
   */
  const [transferReceipt, setTransferReceipt] = useState<ReceiptData | null>(null);
  /** The view the image receipt is captured from. */
  const receiptRef = useRef<View>(null);
  const receiptOwner = useReceiptOwner();
  const [identifier, setIdentifier] = useState(account ?? '');

  /*
   * Only while picking a recipient. Nothing to offer on the amount or success steps, and a paste
   * banner over those would be noise the customer cannot act on.
   */
  const ownAccount = useAccountNumber();
  const clipboardAccount = useClipboardAccountSuggestion({
    current: identifier,
    ownAccountNumber: ownAccount.accountNumber,
    enabled: step === 'recipient',
  });
  const [recipient, setRecipient] = useState<RecipientInfo | null>(null);
  /** Whether the review-and-authorise sheet is up. Mirrors send-external. */
  const [reviewOpen, setReviewOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);

  /*
   * Which account number the in-flight lookup is for.
   *
   * The debounce cancels the pending TIMER when the field changes; it cannot cancel
   * a request that has already left. Type ten digits, wait for it to fire, then
   * correct a digit, and two lookups are in flight with nothing ordering their
   * replies. If the first lands second it overwrites `recipient` — and on this
   * screen `recipient` is who the money goes to, not merely a name displayed for
   * reassurance. A stale reply here is a transfer to the wrong person.
   *
   * Same guard as web Transfer and mobile send-external (`resolveRequestToken`),
   * checked where the result is APPLIED rather than where the request is made,
   * because applying it sets the destination.
   */
  const resolveRequestToken = useRef<string>('');
  const [error, setError] = useState('');
  /** Why the automatic account lookup could not finish — kept on screen with a retry. */
  const [resolveError, setResolveError] = useState('');
  /** The institution the resolver named, shown beside the account holder. */
  const [bankLabel, setBankLabel] = useState('');
  const [pinError, setPinError] = useState('');
  const [txRef, setTxRef] = useState('');
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const describeError = useMoneyError('transfer');

  // One key per transfer intent, so a retry of this transfer cannot become a
  // second transfer. See the note in send-external.tsx.
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const handleLookup = async () => {
    if (!identifier.trim()) { setError('Enter account number, tag, or email'); return; }
    setLookupLoading(true);
    setError('');
    try {
      // Backend search endpoint: GET /api/users/search?q=
      const results = await api.get<RecipientInfo[]>(
        `/api/users/search?q=${encodeURIComponent(identifier.trim())}`
      );
      const found = Array.isArray(results) ? results[0] : results;
      if (!found) { setError('User not found'); return; }
      setRecipient(found);
      setStep('amount');
    } catch (err: any) {
      setError(err?.message || 'User not found');
    } finally {
      setLookupLoading(false);
    }
  };

  /**
   * Resolve a 10-digit account number to a name, without being asked.
   *
   * `/api/transfers/resolve-account` answers with the account holder AND the
   * institution, and it checks our own accounts before spending a provider name
   * enquiry — so for the case this screen is for, the answer costs nothing.
   *
   * The manual "Look up" button stays for a @tag or an email: those go through
   * user search, which takes a free-text query and cannot be resolved this way.
   */
  const resolveAccountNumber = async (acct: string) => {
    // Claim the lookup, so a slower earlier reply cannot set the recipient.
    const token = acct;
    resolveRequestToken.current = token;
    setLookupLoading(true);
    setError('');
    setResolveError('');
    try {
      const res = await api.post<{
        resolved?: boolean;
        isInternal?: boolean;
        isSelf?: boolean;
        userId?: string;
        accountNumber?: string;
        accountName?: string;
        bankName?: string | null;
      }>('/api/transfers/resolve-account', { accountNumber: acct });

      // The number on screen moved on while this was travelling. Applying the
      // answer would name — and pay — the holder of a number the customer has
      // already corrected.
      if (resolveRequestToken.current !== token) return;

      if (res.resolved && res.isInternal && res.userId) {
        if (res.isSelf) {
          setError('That is your own account. Enter someone else\'s account number.');
          return;
        }
        setRecipient({
          id: res.userId,
          accountNumber: res.accountNumber ?? acct,
          name: res.accountName ?? 'PulsePay user',
        });
        setBankLabel(res.bankName || 'PulsePay');
        return;
      }
      /*
       * A real account, but not one of ours. Said as a route rather than a
       * refusal: the number is fine, it just needs the bank-transfer flow, where
       * the bank has to be chosen because the provider's name enquiry requires it.
       */
      setResolveError('Not a PulsePay account. Send it as a bank transfer instead.');
    } catch (err: unknown) {
      // A stale request's failure is not this request's failure.
      if (resolveRequestToken.current !== token) return;
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      // Only the newest lookup owns the spinner, or a stale reply clears it while a
      // newer enquiry is still running and the screen looks settled.
      if (resolveRequestToken.current === token) setLookupLoading(false);
    }
  };

  /**
   * Debounced at 500ms, and only once all 10 digits are in.
   *
   * The endpoint is rate-limited, so a request per keystroke would spend the
   * allowance on partial numbers that cannot resolve and leave the one that
   * matters to be refused.
   */
  useEffect(() => {
    const acct = identifier.trim();
    if (!/^\d{10}$/.test(acct)) {
      // Abandon any in-flight lookup: the number it was asked about is no longer
      // the number on screen, so its answer must not set the recipient.
      resolveRequestToken.current = '';
      setResolveError('');
      setBankLabel('');
      return;
    }
    const timer = setTimeout(() => {
      void resolveAccountNumber(acct);
    }, 500);
    return () => clearTimeout(timer);
  }, [identifier]);

  /*
   * What this PulsePay transfer costs — the server's answer under the admin-configured rule (free,
   * or N free a day then a fee). Shown on the confirm sheet; the server charges what it decides.
   */
  const quotedAmount = parseAmount(amount) ?? 0;
  const feeQuoteQ = useQuery({
    queryKey: ['p2p-fee-preview', quotedAmount],
    queryFn: () => api.get<P2PQuoteResponse>(p2pQuotePath(quotedAmount)),
    enabled: step === 'amount' && quotedAmount > 0,
    staleTime: 0,
    retry: 1,
  });
  const p2pQuote = feeQuoteQ.data ? readP2PQuote(feeQuoteQ.data, quotedAmount) : null;

  const handleAmountNext = () => {
    const num = parseFloat(amount.replace(/,/g, ''));
    if (!num || num <= 0) { setError('Enter a valid amount'); return; }

    /*
     * "More than you have" is caught HERE, not after the PIN.
     *
     * This screen had no balance check at all — unlike the bank-transfer screen beside it,
     * which has had one since the balance-parsing bug was fixed. So a PulsePay-to-PulsePay
     * transfer for more than the wallet held collected four PIN digits or a fingerprint and
     * only then failed, spending an attempt against the customer's lockout counter and
     * leaving a failed row in their history for a debit that could never have completed.
     *
     * An unknown balance does NOT block — see lib/affordability.ts. The server is the real
     * gate; this is only faster, kinder feedback.
     *
     * Checked against the TOTAL — amount plus the server-quoted PulsePay fee, which is ₦0 while
     * PulsePay transfers are free or the day's free allowance lasts.
     */
    if (feeQuoteQ.isError) {
      setError('We could not confirm the transfer fee just now. Check your connection and try again.');
      return;
    }
    if (!p2pQuote) {
      setError('Confirming the fee — one moment.');
      return;
    }
    const affordability = checkAffordability(p2pQuote.total, availableBalance);
    if (!affordability.affordable) {
      setError(
        `Insufficient wallet balance. You need ${formatNaira(affordability.shortfall)} more to send this.`,
      );
      return;
    }

    setError('');
    setIdempotencyKey(newIdempotencyKey());
    /*
     * Open the review-and-authorise sheet, rather than pushing a full-screen PIN step.
     * `CheckoutSheet` shows what is about to happen and collects the PIN in one place —
     * see the note at the sheet itself.
     */
    setReviewOpen(true);
  };

  /**
   * Two ways to reach this: a typed PIN, or a biometric grant nonce.
   *
   * The typed-PIN path keeps its client-side `verifyPin` pre-check, which exists
   * so a wrong PIN is caught on THIS screen with the right copy (remaining
   * attempts, the last-attempt warning) before the transfer endpoint is ever
   * called. A biometric grant has no such pre-check to run: `verifyPin` calls
   * `/api/pin/verify`, which knows nothing about biometrics and would simply
   * report "PIN required" for a request carrying no PIN. The grant was already
   * proved by Face ID and is single-use, so it goes straight to the transfer,
   * which accepts it as an alternative through `checkPinForDebit`.
   */
  const handlePin = async (pin?: string, biometricAuthorization?: string) => {
    setPinError('');
    setLoading(true);
    try {
      if (pin) {
        const pinCheck = await verifyPin(pin);
        if (!pinCheck.valid) {
          // Surface the backend's own message: it carries the remaining attempts and,
          // on the fourth failure, the 24-hour money-out restriction.
          setPinError(pinCheck.message ?? 'Incorrect PIN');
          setLoading(false);
          return;
        }
      }
      const num = parseFloat(amount.replace(/,/g, ''));
      // Backend requires: toUserId, amount, note (opt), pin (opt), or
      // biometricAuthorization as an alternative to pin.
      const sent = await api.post<{ receipt?: TransferReceiptPayload }>(
        '/api/transfers/internal',
        {
          toUserId: recipient?.id,
          amount: num,
          /*
         * The narration ONLY, with no fabricated fallback.
         *
         * This was `narration || \`Transfer to ${recipient?.name}\``, which meant the note column
         * held either the customer's remark or a synthesised sentence naming the recipient — and the
         * history screen titled rows from that column. So the name was in the title only when the
         * customer left the note EMPTY; type "carry buy airtime" and the name was discarded and the
         * errand became the title.
         *
         * The server now resolves the counterparty for display, so baking a name into free text is
         * both unnecessary and actively harmful: it would show up as "Transfer to Ada Obi" inside the
         * Note row of a receipt that already has a "Sent to" row saying the same thing.
         *
         * Undefined rather than an empty string when there is no narration, so the column stays NULL
         * and `txNarration` reports honestly that the customer wrote nothing.
         */
        note: narration.trim() || undefined,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      /*
       * ── CLOSE THE SHEET, OR THE SUCCESS SCREEN IS INVISIBLE ──────────────────
       *
       * Reported as: *"I made transfer funds to my account, that was successful, I didn't even get
       * like a confirm UI that it was successful."* The confirmation screen was never missing — it
       * renders below, with the tick, the receipt and the share button. It was rendering UNDERNEATH
       * `CheckoutSheet`, which is a real `Modal` covering the whole screen including the tab bar, and
       * which nothing here ever dismissed.
       *
       * So the customer authorised the transfer, the spinner cleared, and they were left looking at
       * the confirm sheet again — with the money already sent. The receipt was one manual dismissal
       * away, on a screen they had every reason to have already backed out of.
       *
       * `send-external.tsx` has always had this line, with the reasoning spelled out beside it. This
       * file is the same flow minus one call, which is why the receipt tests never caught it: they
       * assert the receipt is RENDERED, and it was — just behind a modal.
       */
      setReviewOpen(false);
      if (sent?.receipt) {
        setTransferReceipt(buildTransferReceipt(sent.receipt, receiptOwner, narration, { kind: 'pulsepay' }));
      }
      setStep('success');
    } catch (err: unknown) {
      const view = describeError(err);
      // A wrong PIN stays on the pad; anything else is a decision about the
      // transfer and needs its own screen.
      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
        /*
         * Closed here too, and this is the more dangerous of the two. The `outcome` step carries the
         * "we could not confirm this transfer" case — the one the customer most needs to read — and
         * it was being drawn behind the same modal, leaving them looking at a populated form with a
         * working Send button after a transfer that may already have moved money.
         */
        setReviewOpen(false);
        setOutcome(view);
        setStep('outcome');
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => (step === 'recipient' ? router.back() : setStep(step === 'amount' ? 'recipient' : 'recipient'))} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Send to PulsePay</Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        `style={styles.flex}` and a real bottom inset, for the same reason send-external needed
        them (see lib/__tests__/transferLayout.test.ts).

        This screen was missed when the pinned-bar screens were fixed, and it had BOTH halves of
        the defect:

         1. **No explicit flex on the container.** How tall the scroll view is came down to
            React Native's default sizing, which is not something a reader can state — and it
            decides whether the last CTA is reachable.

         2. **No bottom padding at all.** `insets.top` was used for the header and nothing was
            used at the bottom, so the scroll content ended flush with the screen edge. Every
            CTA on this screen is the last child inside the scroll container, so on a gesture-
            navigation Android device the button sat under the navigation bar: its lower half
            was untappable and a tap that landed there went Home instead of sending money.

        `flexGrow: 1` on `content` is the third part. Without it a short step — the recipient
        step is one input — clusters under the header with a band of empty background below,
        which is the "too much space, and it scrolls" reading of the same layout.

        Clearance IS legitimate here, unlike on the pinned-bar screens: the button really is
        inside the scroll container, so the content has to reserve its own room. `Math.max(…, 12)`
        covers a device reporting a zero inset, where flush-to-edge still looks wrong.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {step === 'recipient' && (
          <View style={styles.section}>
            <ReducedLimitBanner />
            {/*
              Recents first, because for a returning customer the answer to "who are you
              sending to?" is usually already on this row, and tapping it skips typing ten
              digits and waiting for a name lookup.

              Tapping sets `identifier`, which is all it needs to do: the debounced effect
              below already resolves a 10-digit number to a name on its own, so the chip
              takes exactly the same path as typing and gets the same confirmation. It does
              NOT trust the saved name — an account can be closed or reassigned, and the
              name that reaches the amount step is the one the server returns.

              No bank badge, unlike the bank-transfer strip: every recipient here is a
              PulsePay wallet, so a badge saying so on all of them would be noise. That is
              also the tell that these were on the wrong screen — over there they rendered
              a coral "PULS" pill, which was the screen labelling them as unreachable while
              offering them anyway.
            */}
            {recentInternal.length > 0 ? (
              <View style={styles.stripBlock}>
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.strip}
                >
                  {recentInternal.map((b) => {
                    const active = identifier.replace(/\D/g, '') === b.recipientAccountNumber;
                    return (
                      <TouchableOpacity
                        key={b.recipientAccountNumber}
                        style={styles.stripItem}
                        onPress={() => {
                          setError('');
                          setResolveError('');
                          setRecipient(null);
                          setIdentifier(b.recipientAccountNumber);
                        }}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`${b.recipientAccountName}, PulsePay`}
                        testID={`internal-recent-${b.recipientAccountNumber}`}
                      >
                        <View
                          style={[
                            styles.stripAvatar,
                            {
                              backgroundColor: active ? colors.primary : `${colors.primary}1F`,
                              borderColor: active ? colors.primary : 'transparent',
                            },
                          ]}
                        >
                          {photoFor(b.recipientAccountNumber) ? (
                            <Avatar
                              url={photoFor(b.recipientAccountNumber)}
                              size={46}
                              radius={23}
                              fallback={recipientInitials(b.recipientAccountName)}
                            />
                          ) : (
                            <Text
                              style={[
                                styles.stripInitials,
                                { color: active ? colors.primaryForeground : colors.primary },
                              ]}
                            >
                              {recipientInitials(b.recipientAccountName)}
                            </Text>
                          )}
                        </View>
                        <Text
                          style={[
                            styles.stripName,
                            { color: active ? colors.primary : colors.foreground },
                          ]}
                          numberOfLines={1}
                        >
                          {recipientShortName(b.recipientAccountName)}
                        </Text>
                        <Text
                          style={[styles.stripAccount, { color: colors.mutedForeground }]}
                          numberOfLines={1}
                        >
                          {maskAccountForDisplay(b.recipientAccountNumber)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            <Text style={[styles.label, { color: colors.foreground }]}>Who are you sending to?</Text>
            <FormInput
              placeholder="Account number, @tag, or email"
              value={identifier}
              onChangeText={(t) => { setIdentifier(t); setError(''); setRecipient(null); }}
              autoFocus
              autoCapitalize="none"
              leftIcon={<Feather name="search" size={16} color={colors.mutedForeground} />}
            />

            {/*
              The account number already on the clipboard.

              This field also takes a @tag or an email, so the offer only ever appears for something
              that is unambiguously a ten-digit account number — see lib/clipboardAccount.ts. Tapping
              it sets `identifier`, and the debounced lookup above confirms the name from there, the
              same as if it had been typed.
            */}
            {clipboardAccount.suggestion ? (
              <View style={styles.pasteRow}>
                <Pressable
                  onPress={() => {
                    setIdentifier(clipboardAccount.suggestion!);
                    setError('');
                    setRecipient(null);
                    clipboardAccount.accept();
                  }}
                  style={styles.pasteTap}
                  accessibilityRole="button"
                  accessibilityLabel={`Use copied account number ${formatAccountForDisplay(clipboardAccount.suggestion)}`}
                  testID="internal-clipboard-suggestion"
                >
                  <Feather name="clipboard" size={14} color={colors.primary} />
                  <Text style={[styles.pasteText, { color: colors.foreground }]} numberOfLines={1}>
                    Use{' '}
                    <Text style={{ fontFamily: 'PlusJakartaSans_600SemiBold' }}>
                      {formatAccountForDisplay(clipboardAccount.suggestion)}
                    </Text>
                    {' '}from your clipboard
                  </Text>
                </Pressable>
                <Pressable
                  onPress={clipboardAccount.dismiss}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss the copied account number"
                  testID="internal-clipboard-dismiss"
                >
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </Pressable>
              </View>
            ) : null}

            {/*
              A 10-digit account number resolves on its own, so this area has to
              account for it out loud: working, found, or stopped and why. The
              account holder's name is confirmed BEFORE the amount screen — it is
              the last chance to notice a mistyped digit.
            */}
            {lookupLoading ? (
              <View style={styles.resolvingRow}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                  Checking account name…
                </Text>
              </View>
            ) : resolveError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="warning" message={resolveError} />
                <Button
                  title="Try again"
                  variant="outline"
                  onPress={() => void resolveAccountNumber(identifier.trim())}
                />
                <Button
                  title="Send as a bank transfer"
                  variant="ghost"
                  onPress={() => router.replace('/send-external')}
                />
              </View>
            ) : recipient ? (
              <View style={{ gap: 12 }}>
                <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                  <RecipientFace
                    photo={photoFor(recipient.accountNumber)}
                    name={recipient.name}
                    tint={colors.primary}
                  />
                  <View>
                    <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                    <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>
                      {recipient.accountNumber}
                      {bankLabel ? ` · ${bankLabel}` : ''}
                    </Text>
                  </View>
                </View>
                <Button title="Continue" onPress={() => { setError(''); setStep('amount'); }} />
              </View>
            ) : null}

            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}

            {/* Only a @tag or an email needs this — an account number resolves itself. */}
            {!recipient && !lookupLoading && !/^\d{10}$/.test(identifier.trim()) ? (
              <Button title="Look up" onPress={handleLookup} loading={lookupLoading} />
            ) : null}
          </View>
        )}

        {step === 'amount' && recipient && (
          <View style={styles.section}>
            <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <RecipientFace
                photo={photoFor(recipient.accountNumber)}
                name={recipient.name}
                tint={colors.primary}
              />
              <View>
                <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>{recipient.accountNumber}</Text>
              </View>
            </View>
            {/*
              The shared amount field. Live grouping so 20000 cannot be misread as 200000, and
              the spelled-out amount underneath so it cannot be misread at all — which matters
              most here, on the screen where the money actually leaves.
              See components/CurrencyInput.tsx.
            */}
            <Text style={[styles.label, { color: colors.foreground, fontSize: 13 }]}>Amount</Text>
            <CurrencyInput
              size="hero"
              value={amount}
              onChangeValue={(v) => { setAmount(v); setError(''); }}
              testID="send-internal-amount"
            />
            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />
            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title={`Send ${amount ? formatNaira(parseFloat(amount)) : ''}`} onPress={handleAmountNext} />
          </View>
        )}



        {step === 'outcome' && outcome && (
          <View style={styles.section}>
            <Banner
              tone={
                outcome.action === 'already-done'
                  ? 'success'
                  : outcome.mayHaveMoved
                    ? 'warning'
                    : 'error'
              }
              title={outcome.title}
              message={outcome.message}
            />

            {outcome.ctaLabel && outcome.onCta ? (
              <Button title={outcome.ctaLabel} onPress={outcome.onCta} size="lg" />
            ) : null}

            {outcome.mayHaveMoved ? (
              <Button
                title="Back to home"
                variant="outline"
                onPress={() => router.replace('/(tabs)')}
              />
            ) : (
              <Button
                title="Change the details"
                variant="ghost"
                onPress={() => {
                  setOutcome(null);
                  setIdempotencyKey(null);
                  setStep('amount');
                }}
              />
            )}
          </View>
        )}

        {step === 'success' && (
          <View style={styles.successContainer}>
            {/*
              A receipt rather than a dead end — see the same change on send-external. The tick and
              one line of amount-and-name are kept as the fallback for a route that answers without
              its receipt block, because a missing reference must not empty the screen.
            */}
            {/*
              The disc and the heading now sit OUTSIDE the receipt branch.

              They used to be inside the fallback only, so on the normal path — where the
              route does return its receipt block — this screen drew no tick and no heading
              at all. That was survivable while `ReceiptCard` carried a small tick of its
              own; removing that duplicate left a completed transfer ending in a bare table
              with nothing on screen saying it had worked.
            */}
            <SuccessHeader
              title="Transfer sent"
              subtitle={
                transferReceipt
                  ? null
                  : `${formatNaira(parseFloat(amount))} sent to ${recipient?.name}`
              }
            />

            {transferReceipt ? (
              <>
                <ReceiptCard ref={receiptRef} data={transferReceipt} />
                {/* The document you can hold up at a counter — see PurchaseResult. */}
                <ViewFullReceipt receipt={transferReceipt} />
                <ShareReceipt receipt={transferReceipt} variant="link" />
              </>
            ) : null}
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}
      </ScrollView>

      {/*
        ── THE SAME SHEET AS EVERY OTHER MONEY-OUT FLOW ────────────────────────────────
        Reported plainly: "PulsePay to PulsePay transfer PIN side is not like the normal
        bank, both should be the same."

        It was not. Sending to another bank opened `CheckoutSheet` — a review of what is
        about to happen, the amount, the destination, the fee, the balance it comes out of,
        and the keypad in the same surface. Sending to another PulsePay wallet pushed a
        bare full-screen PIN step instead. Two different answers to the same question, on
        the two screens a customer is most likely to compare, and the FREE one looked like
        the lesser product.

        `pinProcessingFeedback.test.ts` already had this pending in a comment —
        "send-internal is the last full-screen step and has not been moved yet" — so this
        is a debt the codebase had already written down.

        The rows are what differs, and only because the facts differ: no bank and no
        account-name lookup on an internal transfer, so the destination row is the
        recipient PulsePay resolved. Fee is stated rather than omitted: "Free" is the
        selling point of this rail, and a missing fee row invites the question.
      */}
      <CheckoutSheet
        visible={reviewOpen}
        onClose={() => { setReviewOpen(false); setPinError(''); }}
        onAuthorize={(pin) => void handlePin(pin)}
        biometricScope="transfer"
        onBiometricAuthorized={(nonce) => void handlePin(undefined, nonce)}
        processing={loading}
        error={pinError}
        title="Confirm transfer"
        confirmLabel="Confirm & Send"
        amount={parseFloat(amount.replace(/,/g, '')) || 0}
        productName={recipient?.name || 'PulsePay transfer'}
        rows={[
          { label: 'To', value: recipient?.name ?? '—' },
          ...(recipient?.accountNumber
            ? [{ label: 'Account', value: recipient.accountNumber }]
            : []),
          ...(recipient?.tag ? [{ label: 'PulsePay tag', value: `@${recipient.tag}` }] : []),
          ...(narration.trim() ? [{ label: 'Note', value: narration.trim() }] : []),
          ...(p2pQuote && p2pQuote.fee > 0 ? [] : [{ label: 'Fee', value: 'Free', muted: true }]),
          ...(p2pQuote?.summary ? [{ label: 'PulsePay transfers', value: p2pQuote.summary, muted: true }] : []),
        ]}
        utilityFee={p2pQuote && p2pQuote.fee > 0 ? p2pQuote.fee : undefined}
        feeLabels={{ base: 'Transfer amount', fee: 'PulsePay fee', total: 'Total to be debited' }}
        sourceBalance={availableBalance ?? undefined}
      />
    </KeyboardAvoidingView>
  );
}

/** A saved recipient's photo, or their initial — the confirmed name beside it is still what matters. */
function RecipientFace({ photo, name, tint }: { photo: string | null; name?: string; tint: string }) {
  if (photo) return <Avatar url={photo} size={44} radius={22} fallback={name?.[0] ?? '?'} />;
  return (
    <View style={[styles.recipientAvatar, { backgroundColor: `${tint}18` }]}>
      <Text style={[styles.recipientInitial, { color: tint }]}>{name?.[0] ?? '?'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  /*
   * `paddingBottom` is supplied at the call site from the safe-area inset rather than being a
   * constant here — the value depends on the device, and the two screens that hardcoded it
   * (120 and 150) are exactly how the dead-air scroll got shipped.
   */
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  section: { gap: 14 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 18 },

  /*
   * ── The recents strip ────────────────────────────────────────────────────────────
   * Deliberately the same measurements as the bank-transfer screen's strip, so the two
   * Send screens read as one product: 52px avatar, 62px tile, 11.5pt name. The only
   * difference is that this one carries the masked account number instead of a bank
   * badge — every recipient here is a PulsePay wallet, so the badge would say the same
   * thing on every tile, while the number is what distinguishes two people with the
   * same first name.
   */
  stripBlock: { gap: 10 },
  stripLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },
  strip: { gap: 14, paddingRight: 4, paddingBottom: 2, flexDirection: 'row' },
  stripItem: { width: 62, alignItems: 'center', gap: 4 },
  stripAvatar: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
  },
  /*
   * Plus Jakarta Sans, not Outfit. Initials carry no naira sign so Outfit would render
   * them correctly here — but see `moneyGlyphs.test.ts`: Outfit has no U+20A6, and
   * keeping one numeric/identity face across these tiles is what stops the next person
   * copying an Outfit style onto something that does show an amount.
   */
  stripInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  stripName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  stripAccount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  /*
   * The clipboard offer. A plain row, not a card or a banner: it is a shortcut the customer may
   * ignore, and it must not look like the confirmed recipient name, which is the one thing on this
   * screen they have to read before sending.
   */
  pasteRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 2 },
  pasteTap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
  pasteText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },

  resolvingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  recipientCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: StyleSheet.hairlineWidth },
  recipientAvatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  recipientInitial: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  recipientName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  recipientId: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  /*
   * Centred rather than pinned 40px from the top. With `flexGrow: 1` on `content` this section
   * can finally take the full height, and a success screen sitting just under the header with a
   * screen of blank space beneath it was the most visible instance of the clustering above.
   */
  successContainer: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 24 },
  /* The disc, heading and subtitle for this screen now come from `SuccessHeader`. */
});

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function SendInternalScreenRoute() {
  return <SendInternalScreen key={useScreenInstance('/send-internal')} />;
}
