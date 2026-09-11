import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey, parseAmount } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { CheckoutSheet } from '@/components/CheckoutSheet';
import { groupAmountInput, sanitiseAmountInput } from '@/lib/amountInput';
import { amountToWords } from '@workspace/statement-period';
import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';
import { toUserMessage } from '@/lib/errors';
import {
  bankBadge,
  filterBanks,
  isInternalBeneficiary,
  matchBeneficiaries,
  maskAccountForDisplay,
  recipientInitials,
  recipientShortName,
  validateTransferAmount,
  type Beneficiary,
} from '@/lib/transferLogic';
import { ReceiptCard } from '@/components/ReceiptCard';
import { SuccessHeader } from '@/components/SuccessHeader';
import { ViewFullReceipt } from '@/components/FullReceipt';
import { ShareReceipt } from '@/components/ShareReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransferReceipt, type TransferReceiptPayload } from '@/lib/receiptFromTransaction';
import type { ReceiptData } from '@/lib/receipt';
import type { Bank, Wallet } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';

/*
 * No `'pin'` step any more.
 *
 * Authorising happens inside the checkout sheet (components/CheckoutSheet.tsx), the
 * same one the four bill screens use: "Confirm & Pay" flips it into PIN mode, Face ID
 * is offered there, and the fourth digit fires the transfer. The customer never leaves
 * the summary they just agreed to, which is the whole point — a full-screen redirect
 * replaced the figures being confirmed with an empty keypad.
 */
type Step = 'form' | 'success' | 'pending' | 'outcome';

/**
 * Tap-to-fill transfer amounts.
 *
 * The three most common round figures plus the balance. Deliberately not derived from
 * the customer's history: a "you usually send ₦4,500" chip on a payment screen is a
 * suggestion about someone else's money, and the point of these is speed, not insight.
 */
const AMOUNT_PRESETS = [1000, 5000, 10000] as const;

function SendExternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  /*
   * ── Arriving from a saved recipient ────────────────────────────────────────
   *
   * The Send money screen now lists the people this customer actually pays, and a chip that dropped
   * them on an empty form would be a shortcut to nothing. These four params are what a tap carries.
   *
   * The name is shown immediately and is NOT treated as settled: the moment the account number is
   * ten digits the screen's own lookup runs and the review sheet shows whatever the bank returns.
   * An account can be closed or reassigned, and a saved name is a memory, not a confirmation.
   */
  const prefill = useLocalSearchParams<{
    account?: string;
    bank?: string;
    bankName?: string;
    name?: string;
  }>();

  const [step, setStep] = useState<Step>('form');
  /*
   * The receipt for the transfer just made, built from the route's own receipt block.
   *
   * Held in state rather than derived from the form: the reference and the settlement status come
   * from the server, and a receipt assembled out of what we asked for would be a claim about a
   * payment rather than a record of one.
   */
  const [transferReceipt, setTransferReceipt] = useState<ReceiptData | null>(null);
  /** The view the image receipt is captured from. */
  const receiptRef = useRef<View>(null);
  const receiptOwner = useReceiptOwner();
  const [bankCode, setBankCode] = useState(prefill.bank ?? '');
  const [bankName, setBankName] = useState(prefill.bankName ?? '');
  const [accountNumber, setAccountNumber] = useState((prefill.account ?? '').replace(/\D/g, '').slice(0, 10));
  /*
   * Seeded from the saved recipient so the form does not read as empty for the second it takes the
   * lookup to answer. Overwritten by that lookup either way — including with '' if the number no
   * longer resolves, which is the honest outcome and stops the review sheet showing a name the bank
   * did not give us.
   */
  const [accountName, setAccountName] = useState(prefill.name ?? '');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pinError, setPinError] = useState('');
  const [showBankPicker, setShowBankPicker] = useState(false);
  /** The order-review sheet, between the form and the PIN. */
  const [reviewOpen, setReviewOpen] = useState(false);
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const [verifyFailed, setVerifyFailed] = useState(false);
  /** Why the last name lookup could not complete — shown inline, with a retry. */
  const [resolveError, setResolveError] = useState('');
  /** Set when the number turns out to be a PulsePay account: an offer, not an error. */
  const [internalOffer, setInternalOffer] = useState<string | null>(null);
  /*
   * The server looked, found no PulsePay account, and cannot go further without
   * knowing which bank to ask. Distinct from `verifyFailed`: nothing failed, the
   * customer simply has one field left to fill. Tracked as state rather than
   * inferred from `!bankCode` so the hint only appears once the lookup has
   * actually come back and said so.
   */
  const [needsBank, setNeedsBank] = useState(false);
  const describeError = useMoneyError('transfer');

  /*
   * Which (number, bank) pair the in-flight lookup belongs to.
   *
   * The debounce stops most overlap but not all of it: type ten digits, let the
   * request leave, then pick a bank, and the first response is still travelling
   * when the second one starts. Nothing orders them, so a late reply for the
   * bankless enquiry can land after the bank-specific one and overwrite a correct
   * name with a stale one. Showing the wrong account holder is the single thing
   * this lookup exists to prevent, so every result is checked against this ref
   * before it is applied — the same guard web uses (`resolveRequestToken`).
   */
  const resolveRequestToken = useRef<string>('');

  /*
   * One key per transfer intent, generated when the customer commits at the PIN
   * step and held until the transfer resolves or they change the details.
   *
   * This is what makes a retry safe. Without it the backend falls back to
   * fingerprinting the request, which cannot distinguish a genuine second ₦5,000
   * transfer to the same person from a retry of the first one — so it must guess,
   * and either guess loses somebody money.
   */
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<Bank[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
    // The provider list is a transient dependency — a 502/503 from 9PSB or a blip on
    // the customer's connection should not permanently strand the transfer form, so
    // retry a couple of times before surfacing the error+retry UI below.
    retry: 2,
  });

  const banks = banksQ.data ?? [];
  /** Free-text filter for the bank picker — the list is hundreds of institutions long. */
  const [bankQuery, setBankQuery] = useState('');
  const filteredBanks = filterBanks(banks, bankQuery);

  /*
   * Prior recipients, so a customer paying someone again does not retype ten digits
   * or hunt for the bank. `/api/transfers/beneficiaries` returns them most-recent
   * first; `matchBeneficiaries` prefix-matches what has been typed so far.
   */
  const beneficiariesQ = useQuery({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
  });
  /*
   * The recents strip at the top of the screen.
   *
   * Same data as the type-ahead suggestions below, shown a second way and for a
   * different moment: the strip is for "pay Tolu again", which the customer knows
   * before they touch the keyboard, whereas the suggestion list can only appear once
   * enough digits are typed to match on. Capped at eight — beyond that the strip is a
   * directory, and a directory needs search, not horizontal scrolling.
   *
   * De-duplicated on (number, bank) because the endpoint returns one row per prior
   * TRANSFER, so somebody paid weekly appears weekly and would otherwise fill the
   * strip on their own.
   */
  /*
   * ── OTHER BANKS ONLY ────────────────────────────────────────────────────────────
   *
   * This strip was showing PulsePay wallets. Two of them appeared here badged "PULS" in
   * PulsePay coral — the badge is derived from the row's own bank name, so the screen was
   * literally labelling them as internal while offering them on the bank-transfer form.
   *
   * Tapping one filled the form with `bankCode: "pulsepay"`, which is not a NIP
   * institution code and no bank rail will accept, so the shortcut led to a dead end on a
   * screen that exists to save the customer from typing.
   *
   * They belong on the PulsePay-to-PulsePay screen and they now appear there — see the
   * recents strip added to `send-internal.tsx`. Not silently dropped: the whole point of
   * the feature is that a recipient you have paid before is one tap away, so the fix moves
   * them rather than hiding them.
   */
  const recentRecipients: Beneficiary[] = useMemo(() => {
    const seen = new Set<string>();
    const out: Beneficiary[] = [];
    for (const b of beneficiariesQ.data ?? []) {
      if (isInternalBeneficiary(b)) continue;
      const key = `${b.recipientAccountNumber}:${b.recipientBankCode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
      if (out.length === 8) break;
    }
    return out;
  }, [beneficiariesQ.data]);
  // Suggestions are for the "pick a prior recipient" path: shown only while no bank is
  // chosen and no name confirmed. Once either is true the customer is in the manual
  // flow and the live lookup owns the name.
  const beneficiaryMatches =
    accountName || internalOffer || bankCode ? [] : matchBeneficiaries(beneficiariesQ.data ?? [], accountNumber);

  /*
   * Available balance, read once, to catch "more than you have" on the form rather
   * than after the customer has authorised with their PIN. The server remains the
   * real gate; this is only faster feedback.
   */
  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    staleTime: 30 * 1000,
  });
  /*
   * Coerced, not type-checked.
   *
   * `/api/wallet` serialises `balance` from a Postgres `numeric`, which arrives as a
   * STRING ("19000.00") even though the type once claimed `number`. A `typeof === 'number'`
   * test therefore fell through to `null` every single time — silently disabling both the
   * "Balance: …" hint below and the client-side "more than you have" check in `handleNext`,
   * so the customer only learned they were short after entering their PIN. Parse and check
   * finiteness instead, so a malformed value still yields `null` rather than `NaN`
   * (which would compare false against everything and quietly pass the check again).
   */
  const availableBalance = parseAmount(walletQ.data?.balance);

  /*
   * ── WHAT THIS TRANSFER ACTUALLY COSTS, FROM THE SERVER ──────────────────────
   *
   * The confirm sheet used to state `{ label: 'Fee', value: 'Free' }` as a hardcoded string while
   * the server charged a flat ₦50 from `admin_pricing_tiers`. A customer authorised ₦100 and ₦150
   * left their wallet. `lib/utilityFee.ts` documents this exact bug being fixed for cable and
   * electricity — "was hardcoded and therefore said 'Free' while a fee was being charged" — and a
   * test forbids it on those screens. This screen, the one that moves the most money, kept it.
   *
   * `GET /api/pricing/fee-preview` already existed and nothing called it. It reports the fee, the
   * total, and the minimum the server will enforce. Read from the server rather than compiled in,
   * because an operator can change the fee tiers at any time with no redeploy — a figure in the
   * bundle would be a second source of truth that silently disagrees with the debit.
   *
   * `previewTransferFee` does NOT consume a free-transfer token, so asking is safe to repeat.
   */
  const quotedAmount = parseAmount(amount);
  const feeQuoteQ = useQuery({
    queryKey: ['transfer-fee-preview', quotedAmount],
    queryFn: () =>
      api.get<{ fee: number; total: number; minimumTransferNgn: number; belowMinimum: boolean }>(
        `/api/pricing/fee-preview?amount=${encodeURIComponent(String(quotedAmount))}`,
      ),
    // Only once there is a real amount to price. Typing "1" must not fire a request per keystroke
    // against an amount the customer is halfway through.
    enabled: typeof quotedAmount === 'number' && quotedAmount > 0,
    /*
     * `staleTime: 0` — the operator can change the fee at any moment, and a cached quote would
     * show a figure the server will not honour. Same reasoning as the card FX quote.
     */
    staleTime: 0,
    retry: 1,
  });
  const feeQuote = feeQuoteQ.data ?? null;

  /*
   * The typed amount, spelled out. Null while there is nothing worth saying, which renders as
   * no line at all rather than "Zero naira" under a field being typed into.
   */
  const amountWords = amountToWords(parseAmount(amount));

  /*
   * Whether the CTA can state the transaction rather than say "Continue".
   *
   * Deliberately NOT the same test as `handleNext`. This only decides the wording, so
   * it asks the cheap questions: is there a confirmed name, a bank, and a parseable
   * amount. `handleNext` still runs the full `validateTransferAmount` — including the
   * floor, the two-decimal rule and the balance — because a button that reads
   * "Send ₦5.00" and then refuses is better than one that silently disables itself and
   * never says why.
   */
  const parsedAmount = parseFloat(amount || '0');
  const ctaReady =
    !!accountName && !!bankCode && !internalOffer && Number.isFinite(parsedAmount) && parsedAmount > 0;

  /** Fill everything from a saved beneficiary in one tap. */
  const pickBeneficiary = (b: Beneficiary) => {
    setAccountNumber(b.recipientAccountNumber);
    setBankCode(b.recipientBankCode);
    setBankName(b.recipientBankName);
    // Show the known name immediately; the effect below still re-confirms it against
    // the provider, so a renamed or closed account is caught rather than trusted.
    setAccountName(b.recipientAccountName);
    setShowBankPicker(false);
    setBankQuery('');
  };

  /**
   * Resolve the account name from the number and the bank.
   *
   * Goes through `/api/transfers/resolve-account` rather than
   * `/verify-account`, because that endpoint checks PulsePay's own accounts
   * before spending a provider name enquiry — so a number that belongs to
   * another PulsePay customer is recognised as one, and the customer can be
   * offered the instant, free route instead of paying a bank-transfer fee to
   * reach a wallet next door.
   *
   * The bank is NOT required to ask.
   *
   * This used to return early without one, which meant a customer who typed a
   * PulsePay account number saw no name at all until they had also picked a bank
   * — for a destination where the bank is irrelevant, because the account lives
   * in our own `virtual_accounts` table. The server already handles the bankless
   * case: it checks internal accounts first and, only when the number is not one
   * of ours, replies `needsBank: true` instead of guessing. Web has always called
   * it this way; mobile was the outlier.
   */
  const resolveAccount = async () => {
    if (accountNumber.length !== 10) return;
    // Claim the lookup, so a slower earlier response cannot overwrite this one's result.
    const token = `${accountNumber}|${bankCode}`;
    resolveRequestToken.current = token;
    setVerifyLoading(true);
    setAccountName('');
    setVerifyFailed(false);
    setResolveError('');
    setInternalOffer(null);
    setNeedsBank(false);
    try {
      const res = await api.post<{
        resolved?: boolean;
        isInternal?: boolean;
        isSelf?: boolean;
        accountName?: string;
        bankName?: string | null;
        needsBank?: boolean;
        message?: string;
      }>('/api/transfers/resolve-account', {
        accountNumber,
        // Omitted rather than sent empty: the server treats a missing bank as
        // "internal lookup only, then tell me if you need one", whereas a blank
        // string is a bank code it would try to use.
        ...(bankCode ? { bankCode } : {}),
      });

      // The pair on screen moved on while this was in flight — drop the answer.
      if (resolveRequestToken.current !== token) return;

      /*
       * Not a PulsePay account, and the server needs a bank before it can ask
       * anyone else. Handled explicitly: this field was declared in the response
       * type above but never read, so the bankless call — had it been made — would
       * have fallen through to `verifyFailed` and told the customer their account
       * "could not be confirmed" when in truth nothing had been checked yet.
       */
      if (res.needsBank) {
        setNeedsBank(true);
        return;
      }

      if (res.resolved && res.isInternal) {
        /*
         * Phrased as an offer rather than a correction. The customer is on the
         * bank-transfer screen and there is nothing wrong with the number they
         * typed — it just happens to have a better route.
         */
        setInternalOffer(
          res.isSelf
            ? 'This is your own PulsePay account.'
            : 'This is a PulsePay account — send instantly and free instead?',
        );
        // Trimmed, and only when there is something to set: `handleNext` gates on a
        // non-empty `accountName`, so assigning a blank one produces a screen that
        // shows a confirmed PulsePay match yet refuses to continue.
        const internalName = String(res.accountName ?? '').trim();
        if (internalName) setAccountName(internalName);
        return;
      }
      if (res.resolved) {
        /*
         * `resolved` is not the same as "there is a name".
         *
         * The provider could answer `resolved: true` with an empty `accountName`
         * — a successful call that identified nobody. Falling through to
         * `verifyFailed` would be safe but mute: it states the account could not
         * be confirmed and offers nothing to do about it. A blank name is a failed
         * enquiry, so it gets the error branch and its retry, same as web.
         */
        const name = String(res.accountName ?? '').trim();
        if (!name) {
          setResolveError(
            "We couldn't confirm this account name. Check the number and the bank, then try again.",
          );
          return;
        }
        setAccountName(name);
        // The provider's own name for the institution, when it gives one — it is
        // the name that will appear on the recipient's statement.
        if (res.bankName) setBankName(res.bankName);
        return;
      }
      /*
       * A failed lookup is NOT a name. This previously assigned the literal string
       * "Could not verify" to `accountName`, which then flowed into the confirm
       * screen ("Send ₦5,000 to Could not verify") and was submitted to the
       * backend as the recipient name — so an unverified account could be paid
       * with a placeholder recorded as the beneficiary.
       */
      setVerifyFailed(true);
    } catch (err: unknown) {
      // A stale request's failure is not this request's failure: showing it would
      // put an error under a name that resolved perfectly well.
      if (resolveRequestToken.current !== token) return;
      // Keep the reason on screen with a retry. Silently clearing the field is
      // how a customer ends up staring at a form that will not let them continue
      // and cannot say why.
      setResolveError(toUserMessage(err, 'transfer'));
    } finally {
      // Only the newest lookup owns the spinner. A stale response clearing it would
      // hide the fact that a newer enquiry is still running.
      if (resolveRequestToken.current === token) setVerifyLoading(false);
    }
  };

  /**
   * Run the lookup off the customer's typing — no button to press.
   *
   * Nothing is sent under 10 digits — a partial number cannot resolve, and asking
   * costs a billable provider call and a hit against the endpoint's rate limit. A
   * bank is NOT required: without one the server still checks our own accounts,
   * which is exactly the case that was broken (a PulsePay number showed no name
   * until a bank the transfer would never use had been picked).
   *
   * The 500ms delay matters: `/resolve-account` is rate limited, and firing on
   * every keystroke while somebody corrects the last digit spends the allowance on
   * requests whose answers are already stale.
   *
   * Re-runs whenever either half of the pair changes — the same number at a
   * different bank is a different account, so a previously resolved name must not
   * survive the change.
   */
  useEffect(() => {
    if (accountNumber.length !== 10) {
      // Abandon any in-flight lookup: the number it was asked about is no longer
      // the number on screen, so its answer must not be applied.
      resolveRequestToken.current = '';
      setAccountName('');
      setVerifyFailed(false);
      setResolveError('');
      setInternalOffer(null);
      setNeedsBank(false);
      return;
    }
    const timer = setTimeout(() => {
      void resolveAccount();
    }, 500);
    return () => clearTimeout(timer);
  }, [accountNumber, bankCode]);

  const handleNext = () => {
    if (!bankCode || !accountNumber || !amount) {
      setError('Please fill in all fields');
      return;
    }
    if (!accountName) {
      setError('We could not confirm this account. Check the number and bank.');
      return;
    }
    /*
     * ── NOTHING IS AUTHORISED UNTIL THE TERMS ARE KNOWN ────────────────────────
     *
     * The PIN sheet does not open until the server has told us the fee, the total and the floor.
     *
     * Refusing to proceed on an unknown fee is the whole point: asking somebody to authorise a
     * debit whose size we cannot state is what produced "Fee — Free" against a ₦150 debit. The
     * previous code validated against a ₦10 client-side default while the server enforced ₦100, so
     * a ₦50 transfer reached the keypad and was refused after the PIN — spending one of the four
     * attempts that pause money-out for 24 hours.
     */
    if (feeQuoteQ.isError) {
      setError('We could not confirm the transfer fee just now. Check your connection and try again.');
      return;
    }
    if (!feeQuote) {
      setError('Confirming the fee — one moment.');
      return;
    }

    /*
     * The SERVER's floor and the SERVER's fee, so the form refuses exactly what the route would
     * refuse. `validateTransferAmount` no longer has a default minimum precisely so this cannot
     * silently drift again.
     */
    const amountCheck = validateTransferAmount(
      amount,
      availableBalance,
      feeQuote.minimumTransferNgn,
      feeQuote.fee,
    );
    if (!amountCheck.ok) {
      setError(amountCheck.message);
      return;
    }
    /*
     * The destination is one of our own accounts. Continuing would build a
     * bank-transfer request the backend refuses outright (ACCOUNT_IS_INTERNAL),
     * and even if it did not, the customer would be charged a fee to move money
     * between two PulsePay wallets. The free route is one tap above.
     */
    if (internalOffer) {
      setError('This is a PulsePay account — use "Send instantly and free" above to avoid the transfer fee.');
      return;
    }
    setError('');
    setPinError('');
    // New intent, new key. Generated here rather than per attempt so that a
    // retry of THIS transfer reuses it.
    setIdempotencyKey(newIdempotencyKey());
    setReviewOpen(true);
  };

  /*
   * Two ways to reach this: a typed PIN, or a biometric grant nonce — see the
   * matching note in send-internal.tsx. The client-side `verifyPin` pre-check
   * only makes sense for a typed PIN; a biometric grant was already proved by
   * Face ID and goes straight to the transfer.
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
      /*
       * The response is read now, rather than discarded.
       *
       * It carries the receipt block — reference, amount, fee, total, status, destination — which is
       * everything the success screen needs to be a receipt instead of a tick. Typed loosely and
       * guarded below: an older build that answers without it must degrade to the plain confirmation,
       * not to a card with holes in it.
       */
      const sent = await api.post<{
        success?: boolean;
        accepted?: boolean;
        status?: 'completed' | 'pending' | 'failed';
        outcome?: 'completed' | 'pending_confirmation' | 'failed';
        receipt?: TransferReceiptPayload;
      }>(
        '/api/transfers/external',
        {
          bankCode,
          /*
           * Sent, at last.
           *
           * This payload omitted `bankName` and the server's fallback for a missing one was the
           * RECIPIENT'S ACCOUNT NUMBER — so every transfer from this screen recorded and printed
           * the account number where the bank belonged, on the emailed receipt, the success
           * receipt, the PDF statement and the saved-beneficiary list.
           *
           * The server no longer trusts or needs this: it resolves the name from `bankCode` against
           * the provider's list, and this is a hint used only if that list is briefly unreadable.
           * It is sent because the screen already knows the answer — the customer picked it from
           * the dropdown — and withholding it would leave the degraded path worse for no reason.
           */
          ...(bankName ? { bankName } : {}),
          accountNumber,
          accountName,
          amount: parseFloat(amount),
          narration: narration || `Transfer to ${accountName}`,
          ...(pin ? { pin } : {}),
          ...(biometricAuthorization ? { biometricAuthorization } : {}),
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      setReviewOpen(false);
      if (sent?.receipt) {
        setTransferReceipt(buildTransferReceipt(sent.receipt, receiptOwner, narration));
      }
      if (sent?.status === 'completed' && sent?.success === true) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setStep('success');
      } else if (sent?.status === 'pending' || sent?.outcome === 'pending_confirmation') {
        // Accepted is not settled. A warning pulse and a locked receipt prevent a second send while
        // PulsePay confirms the receiving-bank outcome.
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        setStep('pending');
      } else {
        // A resolved but unrecognised 2xx response is still not evidence of settlement. Keep the
        // attempted transfer in the no-resubmit pending state rather than manufacturing success.
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        setStep('pending');
      }
    } catch (err: unknown) {
      const view = describeError(err);

      /*
       * A wrong PIN belongs on the PIN pad so it can be retried in place — which now
       * means inside the sheet, which stays open for exactly that reason.
       * Everything else is a decision about the transfer itself and gets its own
       * screen — most importantly the unconfirmed case, which must not leave the
       * customer looking at a populated form with a working Send button. Those close
       * the sheet, because a summary of a transfer that has already been attempted is
       * not something to confirm again.
       */
      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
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
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Bank Transfer</Text>
        <View style={{ width: 32 }} />
      </View>

      {/*
        ── The beneficiary header ─────────────────────────────────────────────
        Who is being paid, pinned above the scroll area.

        This is NOT a duplicate of the confirmation card inside the account bar below,
        and the difference is the whole reason it exists: that card scrolls away. By the
        time the customer is typing an amount and choosing a preset, the only thing still
        on screen telling them who the money is going to was the account number they had
        already stopped reading. The last screen before a debit should never make "who am
        I paying" a thing you scroll back up to check.

        The card below stays as the VERIFICATION moment — it is what appears the instant
        the provider confirms a name, positioned against the input that produced it. This
        is the standing answer to a different question.

        Only rendered once a name is actually confirmed. A header that appears empty and
        then fills in shifts the entire form down mid-typing.
      */}
      {step === 'form' && accountName ? (
        <View
          style={[styles.beneHeader, { backgroundColor: colors.card, borderBottomColor: colors.border }]}
          testID="transfer-beneficiary-header"
        >
          <View
            style={[
              styles.beneHeaderAvatar,
              { backgroundColor: `${colors.primary}1F`, borderColor: colors.primary },
            ]}
          >
            <Text style={[styles.beneHeaderInitials, { color: colors.primary }]}>
              {recipientInitials(accountName)}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.beneHeaderName, { color: colors.foreground }]} numberOfLines={1}>
              {accountName}
            </Text>
            <Text
              style={[styles.beneHeaderMeta, { color: colors.mutedForeground }]}
              numberOfLines={1}
            >
              {maskAccountForDisplay(accountNumber)}
            </Text>
          </View>
          {/*
            The bank's own tile rather than its name in text. The name is long, this row is
            narrow, and the tile is the thing the customer recognises at a glance — the same
            component and colours as the recents strip, so the bank looks identical wherever
            it appears in this flow.
          */}
          {(() => {
            const badge = bankBadge({ code: bankCode, name: bankName }, 6);
            return badge.short ? (
              <View style={[styles.beneHeaderBank, { backgroundColor: badge.bg }]}>
                <Text style={[styles.beneHeaderBankText, { color: badge.fg }]} numberOfLines={1}>
                  {badge.short}
                </Text>
              </View>
            ) : null;
          })()}
        </View>
      ) : null}

      {/*
        `style={styles.flex}` is what makes the pay bar's position provable rather than
        incidental.

        Without an explicit flex on the ScrollView itself, whether it stops above the pinned bar
        or grows past it depends on React Native's default sizing — and the answer decides
        whether the last field is reachable. That ambiguity is why `content` used to reserve
        120px of clearance for a bar that sits outside the scroll container: the padding was
        insurance against a layout nobody could state with confidence.

        Pinned to `flex: 1`, the ScrollView takes exactly the space left above the bar, the bar
        overlays nothing, and the clearance is unnecessary rather than merely unused.
      */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {step === 'form' && (
          <View style={styles.section}>
            {/*
              ── Recent recipients ──────────────────────────────────────────────
              The fastest transfer is the one where nothing is typed.

              Most transfers on a wallet go to a handful of the same people, so the
              people come before the form: a tap fills the number, the bank and the
              name at once, and the lookup below re-confirms it against the provider so
              a closed or renamed account is still caught rather than trusted.

              Only rendered when there is something to show — an empty strip with a
              heading over it is a promise the screen cannot keep on first use.
            */}
            {/*
              ── The slot is reserved while we do not yet know ──────────────────
              
              This was `recentRecipients.length > 0 && …`, which renders NOTHING while
              `beneficiariesQ` is in flight and then inserts the label plus a row of 52px
              avatars — about 116px — into a form the customer has already started reading.
              The account-number field, the bank picker, the amount and the narration all
              jumped down together, a beat after the screen appeared. That is the reported
              shift, and on a screen where the next tap is a money field it is worse than
              cosmetic: the target moves under a finger already travelling towards it.
              
              The placeholder is built from the SAME `stripItem` / `stripAvatar` styles as the
              real thing, so its height is identical by construction rather than by a magic
              number that has to be maintained alongside them. Three circles because the strip
              caps at eight and three is what fits without implying a specific count.
              
              A customer with no saved recipients still sees one transition — placeholder to
              nothing — but it SHRINKS, which moves the form up into place rather than pushing
              it away, and it happens once per install rather than on every visit.
            */}
            {beneficiariesQ.isPending ? (
              <View style={styles.stripBlock} testID="transfer-recents-placeholder">
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <View style={styles.strip}>
                  {[0, 1, 2].map((i) => (
                    <View key={i} style={styles.stripItem}>
                      <View style={styles.stripAvatarWrap}>
                        <View style={[styles.stripAvatar, { backgroundColor: colors.muted, borderColor: colors.border }]} />
                      </View>
                      {/* Two text rows reserved, matching stripName + stripTag below. */}
                      <View style={[styles.stripNamePlaceholder, { backgroundColor: colors.muted }]} />
                      <View style={[styles.stripTagPlaceholder, { backgroundColor: colors.muted }]} />
                    </View>
                  ))}
                </View>
              </View>
            ) : recentRecipients.length > 0 ? (
              <View style={styles.stripBlock}>
                <Text style={[styles.stripLabel, { color: colors.mutedForeground }]}>Recent</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.strip}
                >
                  {recentRecipients.map((b) => {
                    const active =
                      accountNumber === b.recipientAccountNumber && bankCode === b.recipientBankCode;
                    const badge = bankBadge(
                      { code: b.recipientBankCode, name: b.recipientBankName },
                      4,
                    );
                    return (
                      <TouchableOpacity
                        key={`${b.recipientAccountNumber}:${b.recipientBankCode}`}
                        style={styles.stripItem}
                        onPress={() => pickBeneficiary(b)}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`${b.recipientAccountName}, ${b.recipientBankName}`}
                        testID={`transfer-recent-${b.recipientAccountNumber}`}
                      >
                        <View style={styles.stripAvatarWrap}>
                          <View
                            style={[
                              styles.stripAvatar,
                              {
                                backgroundColor: active ? colors.primary : `${colors.primary}1F`,
                                borderColor: active ? colors.primary : 'transparent',
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.stripInitials,
                                { color: active ? colors.primaryForeground : colors.primary },
                              ]}
                            >
                              {recipientInitials(b.recipientAccountName)}
                            </Text>
                          </View>
                          {/*
                            The bank, as a badge on the avatar rather than a third line of
                            text. Two people with the same first name at different banks are
                            common enough that the tile has to distinguish them, and the
                            badge does it without making the tile taller.
                          */}
                          {badge.short ? (
                            <View
                              style={[
                                styles.stripBadge,
                                // The bank's colour, with the card colour kept as the ring so
                                // the badge still reads as sitting on top of the avatar.
                                { backgroundColor: badge.bg, borderColor: colors.card },
                              ]}
                            >
                              <Text
                                style={[styles.stripBadgeText, { color: badge.fg }]}
                                numberOfLines={1}
                              >
                                {badge.short}
                              </Text>
                            </View>
                          ) : null}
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
                        {/*
                          The masked account number, not the bank tag.
                          
                          The tag was here AND on the badge above, so the tile spent both of its
                          subtitle slots saying the same thing twice and never showed which
                          account. Two accounts at the same bank — a customer's own and their
                          business's — were indistinguishable. The badge carries the bank now, so
                          this line can carry the part that actually tells them apart.
                        */}
                        <Text style={[styles.stripTag, { color: colors.mutedForeground }]} numberOfLines={1}>
                          {maskAccountForDisplay(b.recipientAccountNumber)}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {/*
              ── The smart account bar ──────────────────────────────────────────
              One container: the ten digits, the bank, and the name that comes back.

              These used to be two separate fields with the bank FIRST — a dropdown of
              several hundred institutions asked before the only thing the customer
              actually has to hand. The number now leads, the bank sits inside the same
              bar as a secondary control, and the resolved name appears in the same
              box rather than as a loose row somewhere underneath it. That matters
              because the name is the answer to the number: putting them in one
              container is what makes it read as confirmation rather than as a
              separate, unrelated notice.
            */}
            <View
              style={[
                styles.smartBar,
                {
                  backgroundColor: colors.card,
                  borderColor: accountName
                    ? colors.success
                    : verifyFailed || resolveError
                      ? colors.warning
                      : colors.border,
                  borderRadius: 18,
                },
              ]}
            >
              <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>
                Recipient account number
              </Text>

              <View style={styles.smartRow}>
                <TextInput
                  value={accountNumber}
                  onChangeText={(t) => setAccountNumber(t.replace(/\D/g, '').slice(0, 10))}
                  placeholder="0000000000"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="number-pad"
                  maxLength={10}
                  style={[styles.smartInput, { color: colors.foreground }]}
                  accessibilityLabel="Recipient account number"
                  testID="transfer-account-input"
                />
                {accountNumber.length > 0 && !verifyLoading ? (
                  <Pressable
                    onPress={() => setAccountNumber('')}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel="Clear account number"
                  >
                    <Feather name="x-circle" size={18} color={colors.mutedForeground} />
                  </Pressable>
                ) : null}
              </View>

              {/* The bank, inside the bar. Secondary to the number, not a gate in front of it. */}
              <TouchableOpacity
                style={[styles.bankChip, { backgroundColor: colors.muted, borderColor: colors.border }]}
                onPress={() => setShowBankPicker(true)}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel={bankName ? `Bank: ${bankName}. Change` : 'Choose the recipient bank'}
                testID="transfer-bank-chip"
              >
                <Feather name="home" size={14} color={colors.mutedForeground} />
                <Text
                  style={[
                    styles.bankChipText,
                    { color: bankName ? colors.foreground : colors.mutedForeground },
                  ]}
                  numberOfLines={1}
                >
                  {bankName || 'Choose bank'}
                </Text>
                <Feather name="chevron-down" size={15} color={colors.mutedForeground} />
              </TouchableOpacity>

              {/*
                Every state of a lookup that runs by itself, rendered INSIDE the bar.

                Because there is no button to press, the bar has to narrate: it is
                working, this is the name, or this is why it stopped. An empty space
                where the name should be reads as a broken app.
              */}
              {verifyLoading ? (
                /*
                  A skeleton, not a spinner on its own. It occupies the exact height the
                  resolved name will, so the bar does not jump when the answer lands —
                  and it reads as "a name is coming" rather than "something is busy".
                */
                <View style={[styles.skeletonCard, { backgroundColor: colors.muted }]} testID="transfer-resolving">
                  <View style={[styles.skeletonDot, { backgroundColor: colors.border }]} />
                  <View style={{ flex: 1, gap: 6 }}>
                    <View style={[styles.skeletonLine, { backgroundColor: colors.border, width: '62%' }]} />
                    <View style={[styles.skeletonLine, { backgroundColor: colors.border, width: '38%', height: 8 }]} />
                  </View>
                  <ActivityIndicator size="small" color={colors.mutedForeground} />
                </View>
              ) : accountName && !internalOffer ? (
                /*
                  The confirmed recipient. Solid success fill, because this is the one
                  thing on the screen the customer must actually read before their money
                  leaves — a 7%-alpha tint made it the faintest element in the form.
                */
                <View
                  style={[styles.resolvedCard, { backgroundColor: colors.success }]}
                  testID="transfer-resolved"
                >
                  <Feather name="check-circle" size={17} color={colors.successForeground} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={[styles.resolvedName, { color: colors.successForeground }]}
                      numberOfLines={1}
                    >
                      {accountName}
                    </Text>
                    <Text
                      style={[styles.resolvedBank, { color: colors.successForeground }]}
                      numberOfLines={1}
                    >
                      {bankName || 'Verified account'}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>

            {/*
              Prior recipients, surfaced as the number is typed.

              Shown only while the customer is still typing (no confirmed name yet)
              and the digits so far match someone they have paid before. Tapping a
              suggestion fills the number, the bank and the name at once — the whole
              point of "their account may start with the number without typing
              everything".
            */}
            {beneficiaryMatches.length > 0 && (
              <View style={[styles.beneList, { borderColor: colors.border, borderRadius: colors.radius, backgroundColor: colors.card }]}>
                {beneficiaryMatches.map((b) => (
                  <TouchableOpacity
                    key={`${b.recipientAccountNumber}:${b.recipientBankCode}`}
                    style={[styles.beneItem, { borderBottomColor: colors.border }]}
                    onPress={() => pickBeneficiary(b)}
                  >
                    <View style={[styles.beneAvatar, { backgroundColor: `${colors.primary}18` }]}>
                      <Feather name="user" size={14} color={colors.primary} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.beneName, { color: colors.foreground }]} numberOfLines={1}>{b.recipientAccountName}</Text>
                      <Text style={[styles.beneMeta, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {maskAccountForDisplay(b.recipientAccountNumber)} · {b.recipientBankName}
                      </Text>
                    </View>
                    <Feather name="corner-up-left" size={14} color={colors.mutedForeground} />
                  </TouchableOpacity>
                ))}
              </View>
            )}

            {/*
              The outcomes that are NOT "here is the name".
              
              The working state and the confirmed name both render inside the smart bar
              above, next to the digits they describe. What is left here are the cases
              that need more room and their own action: a failed enquiry with a retry, a
              PulsePay account with a better route, an unconfirmable account, and the one
              remaining field. Keeping those out of the bar stops it growing to four
              times its height on the unhappy paths.
            */}
            {verifyLoading ? null : resolveError ? (
              <View style={{ gap: 8 }}>
                <Banner tone="error" message={resolveError} />
                <Button title="Try again" variant="outline" onPress={() => void resolveAccount()} />
              </View>
            ) : internalOffer ? (
              <View style={{ gap: 8 }}>
                <Banner
                  tone="success"
                  title={accountName || 'PulsePay account'}
                  message={internalOffer}
                />
                <Button
                  title="Send instantly and free"
                  /* The number travels with them: making the customer retype the
                     ten digits they just typed is a second chance to mistype. */
                  onPress={() =>
                    router.replace({ pathname: '/send-internal', params: { account: accountNumber } })
                  }
                />
              </View>
            ) : verifyFailed ? (
              <Banner
                tone="warning"
                message="We could not confirm this account. Check the account number and the bank before continuing."
              />
            ) : needsBank ? (
              /* Say what is still needed. Not what the account is not — the
                 customer chose Bank Transfer, so being told this "isn't a PulsePay
                 account" is noise that reads as a rejection.

                 Driven by the server's `needsBank` rather than by `!bankCode`, so it
                 appears only after the internal lookup has come back empty. Before
                 that it would be actively wrong: a PulsePay number resolves with no
                 bank at all, and telling that customer to pick one is the bug. */
              <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
                Select the recipient's bank and we'll confirm the account name.
              </Text>
            ) : null}

            {/*
              ── The amount ─────────────────────────────────────────────────────
              A figure, at the size of a figure.

              This was a 15pt bordered text field identical to the narration box below
              it, so the single most consequential number on the screen was styled the
              same as an optional note. It is now the largest thing in the form, with
              the naira sign set as a permanent prefix rather than an icon that
              disappears once typing starts.
            */}
            {/*
              ── The amount block, as one unit ──────────────────────────────────
              
              Was an inline `{ gap: 12 }` wrapper with the available balance trailing BELOW the
              chip row as a separate caption. Three separate things — the label, the chips, the
              caption — each at a different indent with nothing tying them together, which is
              the "misaligned and floating" in the report.
              
              Now: the label row carries the available figure on its right, so "how much" and
              "how much is there" are read together at the top of the block; the field and its
              rule follow; the chips sit directly under the rule as one wrapping row. Four rows
              at one gap, in one named container.
            */}
            <View style={styles.amountSection}>
              <View style={styles.amountLabelRow}>
                <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>Amount</Text>
                {/*
                  Moved up here from underneath the chips. It is a fact ABOUT the field, so it
                  belongs on the field's own label line — and putting it there removes a
                  free-floating fifth row from the block.
                */}
                {availableBalance !== null ? (
                  <Text style={[styles.amountAvailable, { color: colors.mutedForeground }]}>
                    Available {formatNaira(availableBalance)}
                  </Text>
                ) : null}
              </View>
              <View style={styles.amountRow}>
                <Text style={[styles.amountPrefix, { color: amount ? colors.foreground : colors.mutedForeground }]}>
                  ₦
                </Text>
                {/*
                  Grouped as it is typed, and stored clean.
                  
                  This displayed `amount` raw, so a ₦200,000 transfer read as `200000` in a
                  32pt field — one character different from `20000` in the middle of a run of
                  zeros, which is exactly where the eye does not count. It is the single
                  highest-stakes number in the app.
                  
                  `sanitiseAmountInput` also fixes pasting: the old
                  `replace(/[^0-9.]/g, '')` turned a pasted "₦200,000.00" into "200000.00"
                  correctly by luck, but "₦2,00,000" (a mistyped paste) into "200000" —
                  silently. The shared helper normalises both the same way.
                  
                  Kept as a bare `TextInput` rather than swapped for `CurrencyInput` because
                  this field is composed INTO the amount block — the ₦ prefix, the hairline
                  rule and the preset pills below it are laid out around it — and the shared
                  component brings its own frame. The formatter and the words preview are the
                  parts that matter, and both are here.
                */}
                <TextInput
                  value={groupAmountInput(amount)}
                  onChangeText={(t) => { setAmount(sanitiseAmountInput(t)); setError(''); }}
                  placeholder="0.00"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="decimal-pad"
                  style={[styles.amountInput, { color: colors.foreground }]}
                  accessibilityLabel="Amount to send"
                  /* The spelled-out figure as the announced value, so a screen reader does not
                     read "two zero zero zero zero zero". */
                  accessibilityValue={amountWords ? { text: amountWords } : undefined}
                  testID="transfer-amount-input"
                />
              </View>
              <View style={[styles.amountRule, { backgroundColor: colors.border }]} />

              {/*
                The amount in words, directly under the figure.
                
                The verification that makes a mistyped digit visible rather than merely
                present. Rendered only when there is something to say — an empty field shows
                nothing rather than "Zero naira", which looks like a stuck control.
              */}
              {amountWords ? (
                <Text
                  style={[styles.amountWords, { color: colors.mutedForeground }]}
                  numberOfLines={2}
                  testID="transfer-amount-words"
                >
                  {amountWords}
                </Text>
              ) : null}

              {/*
                Tap-to-fill amounts, and the balance as one of them.

                "Balance: ₦6,795.00" was a read-only caption sitting under the field —
                information the customer had to act on by hand, retyping a figure that
                was already on screen. As a chip it becomes the action it was always
                describing: send everything. It is the only preset that is not a round
                number, so it is styled apart from the other three.
              */}
              <View style={styles.pillRow}>
                {AMOUNT_PRESETS.map((preset) => {
                  const active = parseFloat(amount || '0') === preset;
                  /*
                    A preset above the balance is offered but marked, not hidden. Hiding
                    it silently changes the row's contents between customers and hides the
                    reason; `validateTransferAmount` still refuses it on Continue.
                  */
                  const affordable = availableBalance === null || preset <= availableBalance;
                  return (
                    <TouchableOpacity
                      key={preset}
                      style={[
                        styles.pill,
                        {
                          backgroundColor: active ? colors.primary : colors.card,
                          borderColor: active ? colors.primary : colors.border,
                          opacity: affordable ? 1 : 0.45,
                        },
                      ]}
                      onPress={() => { setAmount(String(preset)); setError(''); }}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      testID={`transfer-preset-${preset}`}
                    >
                      <Text
                        style={[
                          styles.pillText,
                          { color: active ? colors.primaryForeground : colors.foreground },
                        ]}
                      >
                        ₦{preset.toLocaleString()}
                      </Text>
                    </TouchableOpacity>
                  );
                })}

                {availableBalance !== null && availableBalance > 0 ? (
                  <TouchableOpacity
                    style={[
                      styles.pill,
                      styles.pillBalance,
                      {
                        backgroundColor: `${colors.primary}14`,
                        borderColor: colors.primary,
                      },
                    ]}
                    onPress={() => {
                      // Two decimals, because the field accepts at most two and the raw
                      // numeric could carry float noise the validator would then reject.
                      setAmount(availableBalance.toFixed(2));
                      setError('');
                    }}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={`Use your full balance of ${formatNaira(availableBalance)}`}
                    testID="transfer-use-balance"
                  >
                    <Feather name="zap" size={12} color={colors.primary} />
                    <Text style={[styles.pillText, { color: colors.primary }]}>Use balance</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>

            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />

            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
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

            {/*
              Returning to the form is only offered when the outcome is genuinely
              a non-event. If the money may have moved, the only route out is the
              transaction history — re-showing the form is how a double send
              happens.
            */}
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
                  setStep('form');
                }}
              />
            )}
          </View>
        )}

        {step === 'pending' && (
          <View style={styles.successContainer}>
            <SuccessHeader
              tone="pending"
              title="Being confirmed"
              subtitle="Your transfer is pending confirmation. Do not send it again — you can follow its status in your activity."
            />
            {transferReceipt ? (
              <>
                <ReceiptCard ref={receiptRef} data={transferReceipt} />
                <ViewFullReceipt receipt={transferReceipt} />
                <ShareReceipt receipt={transferReceipt} variant="link" />
              </>
            ) : null}
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}

        {step === 'success' && (
          <View style={styles.successContainer}>
            {/*
              ── A receipt, not a dead end ──────────────────────────────────────
              This was a tick, "Transfer Sent!", one line of amount-and-name, and Done. No
              reference, no date, nothing to keep, and no way to send anybody proof — for the one
              screen in the product where a customer most wants exactly that. The reference was in
              the response all along; `await api.post(...)` was discarding it.

              `transferReceipt` is null only if the route answered without its receipt block, in
              which case the old summary is still shown rather than an empty card.
            */}
            {/*
              Outside the receipt branch — see the same change on send-internal. These used to
              be drawn only when the route answered WITHOUT a receipt, so the normal path had
              no tick and no heading once `ReceiptCard`'s duplicate tick was removed.
            */}
            <SuccessHeader
              title="Transfer sent"
              subtitle={
                transferReceipt
                  ? null
                  : `${formatNaira(parseFloat(amount))} sent to ${accountName}`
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
        ── The pay bar ────────────────────────────────────────────────────────
        Pinned above the Android navigation bar, not appended to the scroll list.

        The reported collision: the button was the last child inside the ScrollView, so on a
        device with on-screen navigation buttons it rendered UNDERNEATH them — the bottom of
        the CTA was unreachable, and tapping where it looked like it was hit the system Home
        button instead. Two things were missing. It had no bottom safe-area inset, and it was
        inside a scroll container, so its position depended on how much content happened to be
        above it.

        `insets.bottom` is the gesture bar or the button row, whichever this device has, so the
        button clears both without hardcoding either. `Math.max(..., 12)` covers devices that
        report a zero inset — an older phone with hardware keys — where a flush-to-edge button
        still looks wrong.
      */}
      {step === 'form' && (
        <View
          style={[
            styles.ctaBar,
            {
              backgroundColor: colors.background,
              borderTopColor: colors.border,
              paddingBottom: Math.max(insets.bottom, 12) + 8,
            },
          ]}
        >
          {/*
            The CTA names the amount and the recipient.

            "Continue" said nothing about what continuing did. Once the form holds a
            confirmed name and a valid figure the button states the transaction — which is
            also the last chance to notice a mistyped amount before the summary sheet opens.
          */}
          <Button
            title={ctaReady ? `Send ${formatNaira(parseFloat(amount))}` : 'Continue'}
            onPress={handleNext}
            size="lg"
          />
        </View>
      )}

      {/*
        ── The bank selector ──────────────────────────────────────────────────
        A real modal, not an inline panel.

        This used to expand in place inside the form, which pushed the account number
        field and the resolved name off-screen and gave a list of several hundred
        institutions a 220px window to live in. As a sheet it gets the height the list
        needs, the search field gets focus on open, and dismissing it puts the customer
        back exactly where they were.
      */}
      <Modal
        visible={showBankPicker}
        animationType="slide"
        transparent
        onRequestClose={() => { setShowBankPicker(false); setBankQuery(''); }}
      >
        <View style={styles.modalRoot}>
          {/* Tapping the dimmed area dismisses — the expected gesture for a sheet. */}
          <Pressable
            style={styles.modalScrim}
            onPress={() => { setShowBankPicker(false); setBankQuery(''); }}
            accessibilityRole="button"
            accessibilityLabel="Close bank list"
          />
          <View
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                paddingBottom: insets.bottom + 12,
              },
            ]}
          >
            <View style={[styles.modalGrip, { backgroundColor: colors.border }]} />
            <View style={styles.modalHead}>
              <Text style={[styles.modalTitle, { color: colors.foreground }]}>Choose bank</Text>
              <TouchableOpacity
                onPress={() => { setShowBankPicker(false); setBankQuery(''); }}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close"
              >
                <Feather name="x" size={20} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>

            {/* Search — the provider returns hundreds of banks; scrolling to find
                one is the difference between a 2-second and a 30-second transfer. */}
            <View style={[styles.bankSearch, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Feather name="search" size={16} color={colors.mutedForeground} />
              <TextInput
                value={bankQuery}
                onChangeText={setBankQuery}
                placeholder="Search bank name"
                placeholderTextColor={colors.mutedForeground}
                autoFocus
                autoCorrect={false}
                style={[styles.bankSearchInput, { color: colors.foreground }]}
                testID="transfer-bank-search"
              />
              {bankQuery ? (
                <TouchableOpacity onPress={() => setBankQuery('')} hitSlop={8}>
                  <Feather name="x-circle" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              ) : null}
            </View>

            {banksQ.isLoading ? (
              <View style={styles.bankState}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>Loading banks…</Text>
              </View>
            ) : banksQ.isError ? (
              /* A failed provider list is recoverable in place — the old screen
                 showed an empty picker with no way forward, which is what
                 "sometimes the banks don't load" was. */
              <View style={styles.bankState}>
                <Feather name="wifi-off" size={20} color={colors.mutedForeground} />
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>
                  Couldn't load the bank list.
                </Text>
                <Button title="Retry" variant="outline" size="sm" onPress={() => void banksQ.refetch()} />
              </View>
            ) : filteredBanks.length === 0 ? (
              <View style={styles.bankState}>
                <Text style={[styles.bankStateText, { color: colors.mutedForeground }]}>
                  {bankQuery ? `No bank matches "${bankQuery}".` : 'No banks available.'}
                </Text>
              </View>
            ) : (
              <ScrollView style={styles.bankList} keyboardShouldPersistTaps="handled">
                {filteredBanks.map((b) => {
                  const chosen = b.code === bankCode;
                  return (
                    <TouchableOpacity
                      key={b.code}
                      style={[styles.bankItem, { borderBottomColor: colors.border }]}
                      onPress={() => {
                        setBankCode(b.code);
                        setBankName(b.name);
                        setShowBankPicker(false);
                        setBankQuery('');
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: chosen }}
                    >
                      {/*
                        The short code doubles as the row's avatar — it is the tag the customer
                        will see again on the recents strip, so the two agree.
                        
                        On the bank's OWN colour now, not PulsePay coral at 8% opacity. Every
                        row in this list was previously the same faint pink square, which made
                        the tile pure decoration: it took up avatar-sized space and carried no
                        information the adjacent name did not. A list of forty banks is
                        scrolled and scanned, and colour is the only thing that survives
                        scanning. An unrecognised bank gets a neutral grey tile rather than a
                        coloured guess.
                      */}
                      {(() => {
                        const tile = bankBadge({ code: b.code, name: b.name }, 4);
                        return (
                          <View style={[styles.bankMark, { backgroundColor: tile.bg }]}>
                            <Text style={[styles.bankMarkText, { color: tile.fg }]} numberOfLines={1}>
                              {tile.short || '—'}
                            </Text>
                          </View>
                        );
                      })()}
                      <Text style={[styles.bankName, { color: colors.foreground }]} numberOfLines={1}>
                        {b.name}
                      </Text>
                      {chosen ? <Feather name="check" size={18} color={colors.primary} /> : null}
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      {/*
        The summary, with the PIN inside it. Same sheet the four bill screens use, so
        authorising a transfer and authorising a bill purchase are the same gesture.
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
        amount={parsedAmount}
        productName={accountName || 'Bank transfer'}
        rows={[
          { label: 'Bank', value: bankName || '—' },
          { label: 'Account', value: accountNumber },
          ...(narration ? [{ label: 'Narration', value: narration }] : []),
        ]}
        /*
         * ── THE HEADLINE MUST BE WHAT LEAVES THE WALLET ─────────────────────────
         *
         * Reported: the sheet showed ₦100.00 in 31px type, "Total to be debited ₦150.00" in a small
         * row below it, and "Paying ₦100.00" on the spinner. Three figures for one debit, and the
         * two prominent ones were the wrong one.
         *
         * The previous fix here added the fee and total as hand-built ROWS, which was half the job:
         * it made the breakdown honest and left the headline, the processing text and the biometric
         * prompt all still quoting `amount`. Adding a row cannot correct a number stated twice as
         * large in type.
         *
         * `utilityFee` is the mechanism this component already has for exactly this — it drives
         * `payable`, which IS the headline, the affordability check, the spinner and the Face ID
         * prompt. The four bill screens have used it since fees existed. This screen was the only
         * money-out flow computing its own fee display, and being the odd one out is what let the
         * numbers disagree.
         *
         * So: no new prop for the amount, no second source of truth. Pass the server's fee in and
         * every figure follows from it.
         */
        utilityFee={feeQuote?.fee}
        /*
          "PulsePay fee", not "Fee". The fee is ours, and naming it is the difference between a
          customer reading the ₦15 as something PulsePay charges and assuming their recipient's
          bank is deducting it from what arrives. The recipient receives the full transfer amount —
          the fee is added on top of it, never taken out of it — so the label has to say whose it is.
        */
        feeLabels={{ base: 'Transfer amount', fee: 'PulsePay fee', total: 'Total to be debited' }}
        /*
         * Blocks confirm when the fee could not be read.
         *
         * The server adds the fee whether or not this client fetched it, so quoting the amount as
         * the total would understate the debit — and this screen's own guard at `feeQuoteQ.isError`
         * already refuses to proceed. This makes the sheet itself refuse too, so the two cannot
         * disagree about whether the price is known. `isLoading` is excluded: a fee still in flight
         * is not an unavailable fee, and blocking on it would flash a disabled button on every open.
         */
        utilityFeeUnavailable={!feeQuote && !feeQuoteQ.isLoading}
        onRetryUtilityFee={() => void feeQuoteQ.refetch()}
        sourceBalance={availableBalance ?? undefined}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },

  /*
   * The beneficiary header. 14 vertical, inside the 12–16 rhythm the rest of the screen uses,
   * so adding it does not push the amount field toward the fold — which is the whole reason
   * the paddings were tightened in the first place.
   */
  beneHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  beneHeaderAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  beneHeaderInitials: { fontFamily: 'Outfit_700Bold', fontSize: 14 },
  beneHeaderName: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  beneHeaderMeta: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, marginTop: 1 },
  beneHeaderBank: {
    paddingHorizontal: 8,
    height: 22,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  beneHeaderBankText: { fontFamily: 'Outfit_700Bold', fontSize: 10, letterSpacing: 0.2 },
  /*
   * ── Why this screen was scrolling with nothing on it ──────────────────────
   *
   * `paddingBottom` was **120**, described as clearance for a pay bar that "is pinned and
   * therefore covers the last ~100px of scroll content".
   *
   * That stopped being true when the button was moved OUT of the ScrollView to fix the
   * collision with the Android navigation bar (see the pay bar below). It is now a sibling in
   * the flex column with its own `insets.bottom` padding, so it occupies its own space and
   * covers nothing. The 120px became dead air at the end of the scroll content — and it was
   * enough on its own to push a form that otherwise fits onto a second screen. The reported
   * symptom was exactly that: too much space, and it scrolls.
   *
   * 16 is real breathing room above the pay bar's hairline seam. The clearance the old value
   * was for is now the bar's own padding, in one place instead of two that have to agree.
   *
   * `flexGrow: 1` is the other half. Without it a form shorter than the viewport clusters at
   * the top under a band of empty background; with it the content owns the full height, which
   * is what makes the spacing read as composed rather than left over.
   *
   * The ScrollView stays. It is not needed at rest on a 6.1" screen, but it is needed with the
   * keyboard up, at large font scales, and on a 5.5" device — and a form that cannot scroll in
   * those cases is unusable rather than merely tight.
   */
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 10, flexGrow: 1 },
  section: { gap: 12 },
  /* The pinned pay bar. A hairline seam so it reads as a shelf over the list. */
  ctaBar: {
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },

  /* ── Recent recipients strip ───────────────────────────────────────────── */
  /*
   * The block wrapper, named rather than an inline `{ gap: 10 }`, so the loading placeholder
   * and the real strip are laid out by the SAME rule. An inline object at each of two call
   * sites is how the two heights come to differ by a few pixels and reintroduce the shift.
   */
  stripBlock: { gap: 10 },
  stripLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, letterSpacing: 0.3, textTransform: 'uppercase' },
  strip: { gap: 14, paddingRight: 4, paddingBottom: 2, flexDirection: 'row' },
  /*
   * Placeholder text rows, sized to the lines they stand in for: `stripName` is 11.5pt with
   * `marginTop: 2` and `stripTag` is 9.5pt. Reserving them is what makes the placeholder the
   * same height as a real tile — without them the strip would still grow by two lines when
   * the names arrive.
   */
  stripNamePlaceholder: { height: 11.5, width: 44, borderRadius: 4, marginTop: 2 },
  stripTagPlaceholder: { height: 9.5, width: 34, borderRadius: 4 },
  /* 62 wide holds a first name at 11.5pt without truncating the common cases. */
  stripItem: { width: 62, alignItems: 'center', gap: 6 },
  stripAvatarWrap: { width: 52, height: 52 },
  stripAvatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center', borderWidth: 2 },
  stripInitials: { fontFamily: 'Outfit_700Bold', fontSize: 17 },
  /* The bank badge overlaps the avatar's lower edge so the tile stays 52px tall. */
  stripBadge: {
    position: 'absolute',
    bottom: -4,
    left: -3,
    right: -3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 3,
    paddingVertical: 1.5,
    alignItems: 'center',
  },
  stripBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 8, letterSpacing: 0.2 },
  stripName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, marginTop: 2 },
  stripTag: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5 },

  /* ── The smart account bar ─────────────────────────────────────────────── */
  smartBar: { borderWidth: 1.5, padding: 14, gap: 12 },
  smartRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  /* Tabular figures and wide tracking: a ten-digit NUBAN is read back digit by digit. */
  smartInput: {
    flex: 1,
    fontFamily: 'Outfit_700Bold',
    fontSize: 22,
    letterSpacing: 2,
    padding: 0,
    fontVariant: ['tabular-nums'],
  },
  bankChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bankChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, flexShrink: 1 },
  /* Same footprint as `resolvedCard`, so the bar does not resize when the name lands. */
  skeletonCard: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 12, minHeight: 58 },
  skeletonDot: { width: 30, height: 30, borderRadius: 15 },
  skeletonLine: { height: 10, borderRadius: 5 },
  resolvedCard: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 12, minHeight: 58 },
  resolvedName: { fontFamily: 'Outfit_700Bold', fontSize: 15.5 },
  resolvedBank: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, marginTop: 1, opacity: 0.85 },

  /* ── Amount ────────────────────────────────────────────────────────────── */
  /*
   * The whole amount block at ONE gap, matching `section`.
   *
   * 12 and not the 20 a brief might reach for, because gaps COMPOUND across nesting levels
   * here: `content` is 10, `section` is 12, and this sits inside both. The screen previously
   * ran 20/16/14 at three levels and the space between the recipients strip and the account bar
   * was the sum of two of them — which is the drift `transferLayout.test.ts` now forbids
   * ("does not compound gaps across nesting levels"). Uniformity is the fix; a bigger number
   * would just be a bigger version of the original problem.
   */
  amountSection: { gap: 12 },
  amountLabelRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  /*
   * `flexShrink` so a large balance truncates rather than pushing "Amount" off the row —
   * `justifyContent: space-between` alone does not stop a text child forcing its parent wider.
   */
  amountAvailable: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    flexShrink: 1,
  },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  amountPrefix: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32 },
  amountInput:{ flex: 1, fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32, letterSpacing: -0.5, padding: 0 },
  amountRule: { height: StyleSheet.hairlineWidth, marginTop: -2 },
  amountWords: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: -4,
  },
  /*
   * One wrapping row for the presets AND "Use balance", vertically centred.
   *
   * `alignItems: 'center'` matters once it wraps: the pills are a fixed 36 high but the row's
   * cross-axis default is `stretch`, so a wrapped second line was stretching its pill and the
   * borders on the two lines did not match. `rowGap` is stated separately from the column gap
   * because a wrapped row needs more vertical separation than horizontal to read as two lines
   * of one group rather than two unrelated rows — which is what the screenshot shows.
   */
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 8,
    rowGap: 10,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    height: 36,
    borderRadius: 18,
    borderWidth: 1.5,
  },
  /*
   * Solid, where this was `borderStyle: 'dashed'`.
   *
   * The dash was meant to mark it apart from the three round-number presets — it is the only
   * one that is not a fixed figure. But a dashed outline is the platform vocabulary for a
   * PLACEHOLDER or a drop target, so on a payment screen it read as unfinished chrome rather
   * than as a button, which is the "floating" in the report. It is already distinguished three
   * other ways: the coral tint, the coral border, and the bolt glyph.
   */
  pillBalance: {},
  pillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  /* ── Bank selector modal ───────────────────────────────────────────────── */
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  modalScrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  modalSheet: {
    maxHeight: '85%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 10,
    gap: 12,
  },
  modalGrip: { width: 40, height: 4, borderRadius: 2, alignSelf: 'center' },
  modalHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  modalTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  bankSearch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    height: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bankSearchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  bankState: { alignItems: 'center', justifyContent: 'center', gap: 10, paddingVertical: 32, paddingHorizontal: 16 },
  bankStateText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, textAlign: 'center' },
  bankList: { flexGrow: 0 },
  bankItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bankMark: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  bankMarkText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9.5 },
  bankName: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14.5, flex: 1 },
  beneList: { borderWidth: 1, overflow: 'hidden' },
  beneItem: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  beneAvatar: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  beneName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  beneMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 24 },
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
export default function SendExternalScreenRoute() {
  return <SendExternalScreen key={useScreenInstance('/send-external')} />;
}
