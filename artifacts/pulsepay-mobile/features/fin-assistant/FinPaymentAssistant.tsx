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
import { Feather } from '@expo/vector-icons';
import { parseFinPaymentCommand } from './commandParser';
import type {
  FinAssistantBank,
  FinAssistantBiller,
  FinAssistantOption,
  FinAssistantPalette,
  FinAssistantPaymentResult,
  FinAssistantPlanCatalogue,
  FinAssistantQuote,
  FinAssistantRecipient,
  FinAssistantRecipientResolution,
  FinPaymentAdapter,
  FinPaymentAssistantProps,
  FinPaymentDraft,
  FinPaymentKind,
  FinPinStepProps,
} from './types';

type Stage = 'home' | 'details' | 'review' | 'pin' | 'result';
type VerificationState = 'idle' | 'checking' | 'ok' | 'not_found' | 'unavailable';

const PAYMENTS: Array<{ kind: FinPaymentKind; label: string; icon: keyof typeof Feather.glyphMap }> = [
  { kind: 'transfer', label: 'Transfer', icon: 'send' },
  { kind: 'airtime', label: 'Airtime', icon: 'smartphone' },
  { kind: 'data', label: 'Data', icon: 'wifi' },
  { kind: 'electricity', label: 'Electricity', icon: 'zap' },
  { kind: 'cable', label: 'Cable TV', icon: 'tv' },
];

function cleanDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function ngPhone(value: string): string {
  const digits = cleanDigits(value);
  if (digits.length === 13 && digits.startsWith('234')) return `0${digits.slice(3)}`;
  return digits;
}

function validPhone(value: string): boolean {
  return /^0\d{10}$/.test(ngPhone(value));
}

function parseAmount(value: string): number {
  const amount = Number(value.replace(/,/g, '').trim());
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function money(value: number): string {
  return `₦${value.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function recipientTitle(recipient: FinAssistantRecipient | null): string {
  return recipient ? `${recipient.accountName} · ${recipient.bankName}` : '';
}

function summaryFor(draft: FinPaymentDraft, quote: FinAssistantQuote | null): string {
  const total = quote?.total ?? draft.amount;
  switch (draft.kind) {
    case 'transfer':
      return `Send ${money(total)} to ${draft.recipient?.accountName ?? 'recipient'} at ${draft.recipient?.bankName ?? 'their bank'}`;
    case 'airtime':
      return `Buy ${money(total)} ${draft.network} airtime for ${draft.phoneNumber}`;
    case 'data':
      return `Buy ${draft.planName} for ${draft.phoneNumber} · ${money(total)}`;
    case 'electricity':
      return `Pay ${money(total)} to ${draft.provider} (${draft.meterType})`;
    case 'cable':
      return `Pay ${money(total)} for ${draft.provider} ${draft.planName}`;
  }
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = String((error as { message?: unknown }).message ?? '').trim();
    if (message) return message;
  }
  return 'We could not complete that. Please try again.';
}

function attemptsLeftFrom(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('data' in error)) return undefined;
  const { data } = error;
  if (!data || typeof data !== 'object' || !('attemptsLeft' in data)) return undefined;
  const attemptsLeft = data.attemptsLeft;
  return typeof attemptsLeft === 'number' && Number.isFinite(attemptsLeft)
    ? attemptsLeft
    : undefined;
}

function Field({
  label,
  value,
  onChangeText,
  placeholder,
  palette,
  keyboardType = 'default',
  maxLength,
  autoCapitalize = 'none',
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  palette: FinAssistantPalette;
  keyboardType?: 'default' | 'number-pad' | 'decimal-pad';
  maxLength?: number;
  autoCapitalize?: 'none' | 'words' | 'characters' | 'sentences';
}) {
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={palette.mutedForeground}
        keyboardType={keyboardType}
        maxLength={maxLength}
        autoCapitalize={autoCapitalize}
        autoCorrect={false}
        style={[
          styles.input,
          { color: palette.foreground, backgroundColor: palette.card, borderColor: palette.border },
        ]}
      />
    </View>
  );
}

function ChoiceRow({
  options,
  selected,
  onSelect,
  palette,
}: {
  options: FinAssistantOption[];
  selected: string;
  onSelect: (id: string) => void;
  palette: FinAssistantPalette;
}) {
  return (
    <View style={styles.choices}>
      {options.map((option) => {
        const active = selected === option.id;
        return (
          <TouchableOpacity
            key={option.id}
            onPress={() => onSelect(option.id)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            style={[
              styles.choice,
              {
                backgroundColor: active ? `${palette.primary}18` : palette.card,
                borderColor: active ? palette.primary : palette.border,
              },
            ]}
          >
            <Text style={[styles.choiceText, { color: active ? palette.primary : palette.foreground }]}>
              {option.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

export function FinPaymentAssistant({
  adapter,
  palette,
  renderPinStep,
  onPaymentComplete,
}: FinPaymentAssistantProps) {
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<Stage>('home');
  const [kind, setKind] = useState<FinPaymentKind | null>(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [network, setNetwork] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [dataCatalogue, setDataCatalogue] = useState<FinAssistantPlanCatalogue | null>(null);
  const [dataPlanId, setDataPlanId] = useState('');
  const [dataLoading, setDataLoading] = useState(false);
  const [billers, setBillers] = useState<FinAssistantBiller[]>([]);
  const [billersLoading, setBillersLoading] = useState(false);
  const [provider, setProvider] = useState('');
  const [planName, setPlanName] = useState('');
  const [itemId, setItemId] = useState<string | undefined>();
  const [meterType, setMeterType] = useState<'prepaid' | 'postpaid'>('prepaid');
  const [meterNumber, setMeterNumber] = useState('');
  const [smartcardNumber, setSmartcardNumber] = useState('');
  const [verification, setVerification] = useState<VerificationState>('idle');
  const [verifiedCustomer, setVerifiedCustomer] = useState('');
  const [verificationMessage, setVerificationMessage] = useState('');
  const [banks, setBanks] = useState<FinAssistantBank[]>([]);
  const [banksLoading, setBanksLoading] = useState(false);
  const [bankSearch, setBankSearch] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [recipient, setRecipient] = useState<FinAssistantRecipient | null>(null);
  const [recipientStatus, setRecipientStatus] = useState<'idle' | 'checking' | 'needs_bank' | 'error'>('idle');
  const [recipientMessage, setRecipientMessage] = useState('');
  const [draft, setDraft] = useState<FinPaymentDraft | null>(null);
  const [quote, setQuote] = useState<FinAssistantQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [paymentResult, setPaymentResult] = useState<FinAssistantPaymentResult | null>(null);
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [pinError, setPinError] = useState('');
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [formError, setFormError] = useState('');
  const [commandText, setCommandText] = useState('');
  const [commandError, setCommandError] = useState('');
  const [commandSummary, setCommandSummary] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const resolveSequence = useRef(0);
  const verificationSequence = useRef(0);
  const dataSequence = useRef(0);

  const reset = () => {
    setStage('home');
    setKind(null);
    setAmount('');
    setNote('');
    setNetwork('');
    setPhoneNumber('');
    setDataCatalogue(null);
    setDataPlanId('');
    setBillers([]);
    setProvider('');
    setPlanName('');
    setItemId(undefined);
    setMeterNumber('');
    setSmartcardNumber('');
    setVerification('idle');
    setVerifiedCustomer('');
    setVerificationMessage('');
    setBanks([]);
    setBankSearch('');
    setBankCode('');
    setAccountNumber('');
    setRecipient(null);
    setRecipientStatus('idle');
    setRecipientMessage('');
    setDraft(null);
    setQuote(null);
    setPaymentResult(null);
    setPinError('');
    setPinAttemptsLeft(null);
    setFormError('');
    setCommandText('');
    setCommandError('');
    setCommandSummary('');
    setIdempotencyKey('');
  };

  const close = () => {
    if (paymentLoading || quoteLoading) return;
    setOpen(false);
    reset();
  };

  const selectedBiller = useMemo(
    () => billers.find((biller) => biller.id === provider) ?? null,
    [billers, provider],
  );
  const selectedPackage = useMemo(
    () => selectedBiller?.packages.find((pkg) => pkg.id === planName && pkg.purchasable !== false) ?? null,
    [selectedBiller, planName],
  );
  const selectedDataPlan = useMemo(
    () => dataCatalogue?.plans.find((plan) => plan.id === dataPlanId) ?? null,
    [dataCatalogue, dataPlanId],
  );
  const filteredBanks = useMemo(() => {
    const query = bankSearch.trim().toLowerCase();
    return query ? banks.filter((bank) => bank.label.toLowerCase().includes(query)) : banks;
  }, [banks, bankSearch]);

  useEffect(() => {
    if (!open || kind !== 'data' || !validPhone(phoneNumber)) {
      setDataCatalogue(null);
      setDataPlanId('');
      setDataLoading(false);
      return;
    }

    const sequence = ++dataSequence.current;
    setDataLoading(true);
    const timer = setTimeout(() => {
      void adapter.getDataPlans(ngPhone(phoneNumber))
        .then((catalogue) => {
          if (dataSequence.current === sequence) {
            setDataCatalogue(catalogue);
            setDataPlanId('');
            if (catalogue.network) setNetwork(catalogue.network);
          }
        })
        .catch((error: unknown) => {
          if (dataSequence.current === sequence) {
            setDataCatalogue({ available: false, network: null, plans: [], reason: errorText(error) });
          }
        })
        .finally(() => {
          if (dataSequence.current === sequence) setDataLoading(false);
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [adapter, kind, open, phoneNumber]);

  useEffect(() => {
    if (!open || (kind !== 'cable' && kind !== 'electricity')) {
      setBillers([]);
      setBillersLoading(false);
      return;
    }
    let active = true;
    setBillersLoading(true);
    void adapter.getBillers(kind)
      .then((result) => {
        if (active) setBillers(result);
      })
      .catch((error: unknown) => {
        if (active) setFormError(errorText(error));
      })
      .finally(() => {
        if (active) setBillersLoading(false);
      });
    return () => {
      active = false;
    };
  }, [adapter, kind, open]);

  useEffect(() => {
    if (!open || kind !== 'transfer' || cleanDigits(accountNumber).length !== 10) {
      resolveSequence.current += 1;
      setRecipient(null);
      setRecipientStatus('idle');
      setRecipientMessage('');
      return;
    }
    const sequence = ++resolveSequence.current;
    const timer = setTimeout(() => {
      setRecipientStatus('checking');
      setRecipientMessage('');
      void adapter.resolveRecipient(cleanDigits(accountNumber), bankCode || undefined)
        .then((result: FinAssistantRecipientResolution) => {
          if (resolveSequence.current !== sequence) return;
          if (result.status === 'resolved') {
            setRecipient(result.recipient);
            setRecipientStatus('idle');
            setRecipientMessage('');
            return;
          }
          setRecipient(null);
          if (result.status === 'needs_bank') {
            setRecipientStatus('needs_bank');
            if (!banks.length && !banksLoading) {
              setBanksLoading(true);
              void adapter.getBanks()
                .then((items) => setBanks(items))
                .catch((error: unknown) => setRecipientMessage(errorText(error)))
                .finally(() => setBanksLoading(false));
            }
            return;
          }
          setRecipientStatus('error');
          setRecipientMessage(result.message);
        })
        .catch((error: unknown) => {
          if (resolveSequence.current !== sequence) return;
          setRecipient(null);
          setRecipientStatus('error');
          setRecipientMessage(errorText(error));
        });
    }, 450);
    return () => clearTimeout(timer);
  }, [accountNumber, adapter, bankCode, banks.length, banksLoading, kind, open]);

  const billerProductKey = kind === 'electricity'
    ? (provider ? `${provider}:${meterType}` : '')
    : kind === 'cable'
      ? (provider ? `${provider}:${planName || ''}` : '')
      : '';
  const billerCustomerId = kind === 'electricity' ? cleanDigits(meterNumber) : cleanDigits(smartcardNumber);

  const verifyBiller = async () => {
    if ((kind !== 'electricity' && kind !== 'cable') || !billerProductKey || billerCustomerId.length < 10) {
      setFormError('Choose a provider and enter a complete customer number first.');
      return;
    }
    const sequence = ++verificationSequence.current;
    setVerification('checking');
    setVerifiedCustomer('');
    setVerificationMessage('');
    setFormError('');
    try {
      const result = await adapter.verifyBiller({
        kind,
        productKey: billerProductKey,
        customerId: billerCustomerId,
        ...(kind === 'cable' && selectedPackage?.itemId ? { itemId: selectedPackage.itemId } : {}),
      });
      if (verificationSequence.current !== sequence) return;
      if (result.status === 'ok' && result.customerName) {
        setVerification('ok');
        setVerifiedCustomer(result.customerName);
        return;
      }
      setVerification(result.status === 'not_found' ? 'not_found' : 'unavailable');
      setVerificationMessage(result.message ?? 'We could not verify this customer.');
    } catch (error) {
      if (verificationSequence.current !== sequence) return;
      setVerification('unavailable');
      setVerificationMessage(errorText(error));
    }
  };

  const buildDraft = (): FinPaymentDraft | null => {
    const baseAmount = parseAmount(amount);
    if (!kind) return null;
    if (kind === 'transfer') {
      if (!recipient) {
        setFormError('Enter an account number and wait for the account name to be verified.');
        return null;
      }
      if (!baseAmount) {
        setFormError('Enter a valid amount to transfer.');
        return null;
      }
      return { kind, amount: baseAmount, recipient, note: note.trim() };
    }
    if (kind === 'airtime') {
      if (!network) { setFormError('Choose the mobile network.'); return null; }
      if (!validPhone(phoneNumber)) { setFormError('Enter a valid Nigerian phone number starting with 0.'); return null; }
      if (!baseAmount) { setFormError('Enter an airtime amount.'); return null; }
      return { kind, amount: baseAmount, network, phoneNumber: ngPhone(phoneNumber) };
    }
    if (kind === 'data') {
      if (!validPhone(phoneNumber)) { setFormError('Enter a valid Nigerian phone number starting with 0.'); return null; }
      if (!selectedDataPlan || !dataCatalogue?.available) { setFormError('Choose an available data plan.'); return null; }
      return {
        kind,
        amount: selectedDataPlan.payable ?? selectedDataPlan.price,
        network: dataCatalogue.network ?? network,
        phoneNumber: ngPhone(phoneNumber),
        planId: selectedDataPlan.id,
        planName: selectedDataPlan.label,
      };
    }
    if (!provider) { setFormError('Choose a provider.'); return null; }
    if (kind === 'electricity') {
      if (cleanDigits(meterNumber).length < 10) { setFormError('Enter the complete meter number.'); return null; }
      if (baseAmount < 500) { setFormError('The minimum electricity payment is ₦500.'); return null; }
      if (verification !== 'ok') { setFormError('Verify the meter before continuing.'); return null; }
      return {
        kind,
        amount: baseAmount,
        provider,
        meterNumber: cleanDigits(meterNumber),
        meterType,
      };
    }
    if (!selectedPackage) { setFormError('Choose an available TV package.'); return null; }
    if (cleanDigits(smartcardNumber).length < 10) { setFormError('Enter the complete smartcard number.'); return null; }
    if (verification !== 'ok') { setFormError('Verify the smartcard before continuing.'); return null; }
    return {
      kind,
      amount: selectedPackage.price,
      provider,
      smartcardNumber: cleanDigits(smartcardNumber),
      planName: selectedPackage.id,
      itemId: selectedPackage.itemId,
    };
  };

  const prepareReview = async () => {
    setFormError('');
    const nextDraft = buildDraft();
    if (!nextDraft) return;
    setQuoteLoading(true);
    try {
      const nextQuote = await adapter.quote({
        kind: nextDraft.kind,
        amount: nextDraft.amount,
        ...(nextDraft.kind === 'transfer'
          ? { billerId: nextDraft.recipient?.kind === 'internal' ? 'pulsepay' : nextDraft.recipient?.bankCode }
          : nextDraft.provider ? { billerId: nextDraft.provider } : {}),
      });
      if (!Number.isFinite(nextQuote.total) || nextQuote.total < nextDraft.amount) {
        throw new Error('We could not confirm the total amount. Please try again.');
      }
      setDraft(nextDraft);
      setQuote(nextQuote);
      setIdempotencyKey(adapter.newIdempotencyKey());
      setStage('review');
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setQuoteLoading(false);
    }
  };

  const submitWithPin = async (pin: string) => {
    if (!draft || !idempotencyKey) {
      setPinError('This payment request expired. Please review it again.');
      return;
    }
    setPaymentLoading(true);
    setPinError('');
    setPinAttemptsLeft(null);
    try {
      const result = await adapter.submitPayment({ draft, pin, idempotencyKey });
      setPaymentResult(result);
      setStage('result');
      onPaymentComplete?.();
    } catch (error) {
      const status = error && typeof error === 'object' ? Number((error as { status?: unknown }).status) : 0;
      if (status === 401 || status === 403) {
        setPinAttemptsLeft(attemptsLeftFrom(error) ?? null);
        setPinError(errorText(error));
      } else {
        setPaymentResult({ status: 'unknown', message: errorText(error) });
        setStage('result');
        onPaymentComplete?.();
      }
    } finally {
      setPaymentLoading(false);
    }
  };

  const startPayment = (selected: FinPaymentKind) => {
    reset();
    setKind(selected);
    setStage('details');
    setFormError('');
  };

  const startPaymentFromCommand = () => {
    const parsed = parseFinPaymentCommand(commandText, adapter.options);
    if (!parsed) {
      setCommandError(
        'I could not tell which payment you want. Try mentioning transfer, airtime, data, electricity, or cable TV.',
      );
      return;
    }

    reset();
    setKind(parsed.kind);
    if (parsed.amount !== undefined) setAmount(String(parsed.amount));
    if (parsed.accountNumber) setAccountNumber(parsed.accountNumber);
    if (parsed.bankSearch) setBankSearch(parsed.bankSearch);
    if (parsed.phoneNumber) setPhoneNumber(parsed.phoneNumber);
    if (parsed.network) setNetwork(parsed.network);
    if (parsed.provider) setProvider(parsed.provider);
    if (parsed.meterNumber) setMeterNumber(parsed.meterNumber);
    if (parsed.meterType) setMeterType(parsed.meterType);
    if (parsed.smartcardNumber) setSmartcardNumber(parsed.smartcardNumber);

    const paymentLabel = PAYMENTS.find((payment) => payment.kind === parsed.kind)?.label.toLowerCase();
    setCommandSummary(
      `I understood this as a ${paymentLabel ?? 'payment'} request. Check the details below and fill in anything missing.`,
    );
    setStage('details');
  };

  const renderPin = () => {
    if (!draft) return null;
    const props: FinPinStepProps = {
      summary: summaryFor(draft, quote),
      loading: paymentLoading,
      error: pinError || undefined,
      attemptsLeft: pinAttemptsLeft,
      onComplete: (pin) => void submitWithPin(pin),
      onBack: () => {
        if (!paymentLoading) {
          setPinError('');
          setStage('review');
        }
      },
    };
    return renderPinStep(props);
  };

  const heading = stage === 'home'
    ? 'What would you like to do?'
    : stage === 'details'
      ? PAYMENTS.find((payment) => payment.kind === kind)?.label ?? 'Payment details'
      : stage === 'review'
        ? 'Review payment'
        : stage === 'pin'
          ? 'Approve payment'
          : paymentResult?.status === 'completed'
            ? 'Payment complete'
            : paymentResult?.status === 'pending'
              ? 'Payment processing'
              : paymentResult?.status === 'refunded'
                ? 'Payment not completed'
                : 'Check transaction status';

  const availableProviders = kind === 'cable'
    ? adapter.options.cableProviders
    : adapter.options.electricityProviders;

  return (
    <>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="Open Fin payment assistant"
        onPress={() => setOpen(true)}
        style={[styles.fab, { backgroundColor: palette.primary }]}
        testID="global-fin-payment-launcher"
      >
        <Feather name="message-circle" size={19} color={palette.primaryForeground} />
        <Text style={[styles.fabText, { color: palette.primaryForeground }]}>Fin</Text>
      </TouchableOpacity>

      <Modal
        visible={open}
        transparent
        animationType="slide"
        onRequestClose={close}
        statusBarTranslucent
      >
        <View style={styles.backdrop}>
          <Pressable
            style={styles.scrim}
            onPress={close}
            accessibilityRole="button"
            accessibilityLabel="Close Fin"
          />
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={styles.modalFrame}
          >
            <View
              style={[
                styles.panel,
                { backgroundColor: palette.background, borderColor: palette.border },
              ]}
              accessibilityViewIsModal
            >
              {stage === 'pin' ? (
                renderPin()
              ) : (
                <>
                  <View style={[styles.header, { borderBottomColor: palette.border }]}>
                    <View style={styles.headerText}>
                      {stage !== 'home' && stage !== 'result' ? (
                        <TouchableOpacity
                          onPress={() => {
                            setFormError('');
                            setStage(stage === 'review' ? 'details' : 'home');
                          }}
                          accessibilityRole="button"
                          accessibilityLabel="Back"
                          style={styles.backButton}
                        >
                          <Feather name="arrow-left" size={19} color={palette.foreground} />
                        </TouchableOpacity>
                      ) : null}
                      <View style={styles.titleStack}>
                        <Text style={[styles.title, { color: palette.foreground }]}>{heading}</Text>
                        <Text style={[styles.subtitle, { color: palette.mutedForeground }]}>
                          {stage === 'home'
                            ? 'Your payment details stay in this secure flow.'
                            : stage === 'review'
                              ? 'Nothing is sent until you approve with your transaction PIN.'
                              : stage === 'result'
                                ? 'You can close Fin and keep using the app.'
                                : 'Review each detail carefully before approval.'}
                        </Text>
                      </View>
                    </View>
                    <TouchableOpacity
                      onPress={close}
                      disabled={paymentLoading || quoteLoading}
                      accessibilityRole="button"
                      accessibilityLabel="Close Fin"
                      style={styles.closeButton}
                    >
                      <Feather name="x" size={21} color={palette.mutedForeground} />
                    </TouchableOpacity>
                  </View>

                  <ScrollView
                    style={styles.scroll}
                    contentContainerStyle={styles.content}
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                  >
                    {stage === 'home' ? (
                      <>
                        <View style={[styles.notice, { backgroundColor: palette.card, borderColor: palette.border }]}>
                          <Feather name="shield" size={18} color={palette.primary} />
                          <Text style={[styles.noticeText, { color: palette.mutedForeground }]}>
                            Fin prepares the payment. You review the details and enter your PIN before anything is sent.
                          </Text>
                        </View>
                        <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>
                          Tell Fin what you need
                        </Text>
                        <TextInput
                          value={commandText}
                          onChangeText={(value) => {
                            setCommandText(value);
                            setCommandError('');
                          }}
                          placeholder="For example: Send ₦5,000 to account 0123456789"
                          placeholderTextColor={palette.mutedForeground}
                          multiline
                          maxLength={280}
                          autoCapitalize="sentences"
                          autoCorrect
                          textAlignVertical="top"
                          accessibilityLabel="Describe your payment"
                          testID="global-fin-payment-command"
                          style={[
                            styles.input,
                            styles.commandInput,
                            { color: palette.foreground, backgroundColor: palette.card, borderColor: palette.border },
                          ]}
                        />
                        {commandError ? (
                          <Text style={[styles.error, { color: palette.destructive }]}>{commandError}</Text>
                        ) : null}
                        <TouchableOpacity
                          onPress={startPaymentFromCommand}
                          accessibilityRole="button"
                          style={[styles.primaryButton, { backgroundColor: palette.primary }]}
                          testID="global-fin-payment-command-submit"
                        >
                          <Text style={[styles.primaryButtonText, { color: palette.primaryForeground }]}>
                            Continue with Fin
                          </Text>
                        </TouchableOpacity>
                        <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>
                          Or choose a payment
                        </Text>
                        {PAYMENTS.map((payment) => (
                          <TouchableOpacity
                            key={payment.kind}
                            onPress={() => startPayment(payment.kind)}
                            accessibilityRole="button"
                            style={[styles.paymentOption, { backgroundColor: palette.card, borderColor: palette.border }]}
                            testID={`global-fin-payment-${payment.kind}`}
                          >
                            <View style={[styles.paymentIcon, { backgroundColor: `${palette.primary}18` }]}>
                              <Feather name={payment.icon} size={19} color={palette.primary} />
                            </View>
                            <Text style={[styles.paymentLabel, { color: palette.foreground }]}>{payment.label}</Text>
                            <Feather name="chevron-right" size={18} color={palette.mutedForeground} />
                          </TouchableOpacity>
                        ))}
                      </>
                    ) : null}

                    {stage === 'details' && kind ? (
                      <>
                        {commandSummary ? (
                          <View style={[styles.notice, { backgroundColor: palette.card, borderColor: palette.border }]}>
                            <Feather name="message-circle" size={18} color={palette.primary} />
                            <Text style={[styles.noticeText, { color: palette.mutedForeground }]}>
                              {commandSummary}
                            </Text>
                          </View>
                        ) : null}
                        {kind === 'transfer' ? (
                          <>
                            <Field
                              label="Recipient account number"
                              value={accountNumber}
                              onChangeText={(value) => {
                                setAccountNumber(cleanDigits(value).slice(0, 10));
                                setRecipient(null);
                                setBankCode('');
                                setFormError('');
                              }}
                              placeholder="10-digit account number"
                              palette={palette}
                              keyboardType="number-pad"
                              maxLength={10}
                            />
                            {recipientStatus === 'checking' ? (
                              <View style={styles.inlineStatus}>
                                <ActivityIndicator size="small" color={palette.primary} />
                                <Text style={[styles.statusText, { color: palette.mutedForeground }]}>
                                  Checking account details…
                                </Text>
                              </View>
                            ) : null}
                            {recipient ? (
                              <View style={[styles.verified, { backgroundColor: `${palette.success}18`, borderColor: palette.success }]}>
                                <Feather name="check-circle" size={17} color={palette.success} />
                                <Text style={[styles.verifiedText, { color: palette.foreground }]}>
                                  {recipientTitle(recipient)}
                                </Text>
                              </View>
                            ) : null}
                            {recipientStatus === 'needs_bank' ? (
                              <>
                                <Field
                                  label="Find recipient's bank"
                                  value={bankSearch}
                                  onChangeText={setBankSearch}
                                  placeholder="Search bank name"
                                  palette={palette}
                                  autoCapitalize="words"
                                />
                                {banksLoading ? <ActivityIndicator color={palette.primary} /> : null}
                                <View style={styles.bankList}>
                                  {filteredBanks.slice(0, 8).map((bank) => (
                                    <TouchableOpacity
                                      key={bank.code}
                                      onPress={() => {
                                        setBankCode(bank.code);
                                        setBankSearch(bank.label);
                                        setRecipientStatus('checking');
                                      }}
                                      style={[styles.bankOption, { borderColor: palette.border }]}
                                    >
                                      <Text style={[styles.bankName, { color: palette.foreground }]}>{bank.label}</Text>
                                      {bankCode === bank.code ? <Feather name="check" size={16} color={palette.primary} /> : null}
                                    </TouchableOpacity>
                                  ))}
                                </View>
                              </>
                            ) : null}
                            {recipientStatus === 'error' && recipientMessage ? (
                              <Text style={[styles.error, { color: palette.destructive }]}>{recipientMessage}</Text>
                            ) : null}
                            <Field
                              label="Amount"
                              value={amount}
                              onChangeText={(value) => { setAmount(value); setFormError(''); }}
                              placeholder="0.00"
                              palette={palette}
                              keyboardType="decimal-pad"
                            />
                            <Field
                              label="Note (optional)"
                              value={note}
                              onChangeText={setNote}
                              placeholder="What is this transfer for?"
                              palette={palette}
                              autoCapitalize="sentences"
                              maxLength={80}
                            />
                          </>
                        ) : null}

                        {kind === 'airtime' ? (
                          <>
                            <Field
                              label="Phone number"
                              value={phoneNumber}
                              onChangeText={(value) => { setPhoneNumber(value); setFormError(''); }}
                              placeholder="08012345678"
                              palette={palette}
                              keyboardType="number-pad"
                              maxLength={14}
                            />
                            <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>Network</Text>
                            <ChoiceRow
                              options={adapter.options.networks}
                              selected={network}
                              onSelect={setNetwork}
                              palette={palette}
                            />
                            <Field
                              label="Airtime amount"
                              value={amount}
                              onChangeText={(value) => { setAmount(value); setFormError(''); }}
                              placeholder="0.00"
                              palette={palette}
                              keyboardType="decimal-pad"
                            />
                          </>
                        ) : null}

                        {kind === 'data' ? (
                          <>
                            <Field
                              label="Phone number"
                              value={phoneNumber}
                              onChangeText={(value) => { setPhoneNumber(value); setFormError(''); }}
                              placeholder="08012345678"
                              palette={palette}
                              keyboardType="number-pad"
                              maxLength={14}
                            />
                            {dataLoading ? (
                              <View style={styles.inlineStatus}>
                                <ActivityIndicator size="small" color={palette.primary} />
                                <Text style={[styles.statusText, { color: palette.mutedForeground }]}>Loading current plans…</Text>
                              </View>
                            ) : null}
                            {dataCatalogue && !dataCatalogue.available ? (
                              <Text style={[styles.error, { color: palette.destructive }]}>
                                {dataCatalogue.reason ?? 'Data plans are unavailable right now.'}
                              </Text>
                            ) : null}
                            {dataCatalogue?.available ? (
                              <>
                                <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>
                                  {dataCatalogue.network ? `${dataCatalogue.network} plans` : 'Choose a plan'}
                                </Text>
                                <View style={styles.planList}>
                                  {dataCatalogue.plans.filter((plan) => plan.purchasable !== false).map((plan) => (
                                    <TouchableOpacity
                                      key={plan.id}
                                      onPress={() => setDataPlanId(plan.id)}
                                      style={[
                                        styles.planOption,
                                        {
                                          backgroundColor: dataPlanId === plan.id ? `${palette.primary}18` : palette.card,
                                          borderColor: dataPlanId === plan.id ? palette.primary : palette.border,
                                        },
                                      ]}
                                    >
                                      <Text style={[styles.planLabel, { color: palette.foreground }]}>{plan.label}</Text>
                                      <Feather
                                        name={dataPlanId === plan.id ? 'check-circle' : 'circle'}
                                        size={17}
                                        color={dataPlanId === plan.id ? palette.primary : palette.mutedForeground}
                                      />
                                    </TouchableOpacity>
                                  ))}
                                </View>
                              </>
                            ) : null}
                          </>
                        ) : null}

                        {(kind === 'electricity' || kind === 'cable') ? (
                          <>
                            {billersLoading ? <ActivityIndicator color={palette.primary} /> : null}
                            <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>
                              {kind === 'electricity' ? 'Electricity provider' : 'TV provider'}
                            </Text>
                            <ChoiceRow
                              options={availableProviders}
                              selected={provider}
                              onSelect={(value) => {
                                setProvider(value);
                                setPlanName('');
                                setItemId(undefined);
                                setVerification('idle');
                                setVerifiedCustomer('');
                              }}
                              palette={palette}
                            />
                            {kind === 'electricity' ? (
                              <>
                                <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>Meter type</Text>
                                <ChoiceRow
                                  options={[{ id: 'prepaid', label: 'Prepaid' }, { id: 'postpaid', label: 'Postpaid' }]}
                                  selected={meterType}
                                  onSelect={(value) => {
                                    setMeterType(value as 'prepaid' | 'postpaid');
                                    setVerification('idle');
                                    setVerifiedCustomer('');
                                  }}
                                  palette={palette}
                                />
                                <Field
                                  label="Meter number"
                                  value={meterNumber}
                                  onChangeText={(value) => {
                                    setMeterNumber(cleanDigits(value).slice(0, 20));
                                    setVerification('idle');
                                    setVerifiedCustomer('');
                                  }}
                                  placeholder="Enter meter number"
                                  palette={palette}
                                  keyboardType="number-pad"
                                  maxLength={20}
                                />
                                <Field
                                  label="Amount"
                                  value={amount}
                                  onChangeText={(value) => { setAmount(value); setFormError(''); }}
                                  placeholder="Minimum ₦500"
                                  palette={palette}
                                  keyboardType="decimal-pad"
                                />
                              </>
                            ) : (
                              <>
                                <Text style={[styles.fieldLabel, { color: palette.mutedForeground }]}>Available package</Text>
                                {selectedBiller?.packages.filter((pkg) => pkg.purchasable !== false).map((pkg) => (
                                  <TouchableOpacity
                                    key={pkg.id}
                                    onPress={() => {
                                      setPlanName(pkg.id);
                                      setItemId(pkg.itemId);
                                      setVerification('idle');
                                      setVerifiedCustomer('');
                                    }}
                                    style={[
                                      styles.planOption,
                                      {
                                        backgroundColor: planName === pkg.id ? `${palette.primary}18` : palette.card,
                                        borderColor: planName === pkg.id ? palette.primary : palette.border,
                                      },
                                    ]}
                                  >
                                    <Text style={[styles.planLabel, { color: palette.foreground }]}>
                                      {pkg.label} · {money(pkg.price)}
                                    </Text>
                                    <Feather
                                      name={planName === pkg.id ? 'check-circle' : 'circle'}
                                      size={17}
                                      color={planName === pkg.id ? palette.primary : palette.mutedForeground}
                                    />
                                  </TouchableOpacity>
                                ))}
                                <Field
                                  label="Smartcard / IUC number"
                                  value={smartcardNumber}
                                  onChangeText={(value) => {
                                    setSmartcardNumber(cleanDigits(value).slice(0, 20));
                                    setVerification('idle');
                                    setVerifiedCustomer('');
                                  }}
                                  placeholder="Enter smartcard number"
                                  palette={palette}
                                  keyboardType="number-pad"
                                  maxLength={20}
                                />
                              </>
                            )}
                            {(provider && (kind === 'electricity' ? meterNumber.length >= 10 : !!planName && smartcardNumber.length >= 10)) ? (
                              <TouchableOpacity
                                onPress={() => void verifyBiller()}
                                disabled={verification === 'checking'}
                                style={[styles.verifyButton, { borderColor: palette.primary }]}
                              >
                                {verification === 'checking' ? <ActivityIndicator size="small" color={palette.primary} /> : null}
                                <Text style={[styles.verifyButtonText, { color: palette.primary }]}>
                                  {verification === 'ok' ? 'Verify again' : 'Verify customer'}
                                </Text>
                              </TouchableOpacity>
                            ) : null}
                            {verification === 'ok' ? (
                              <View style={[styles.verified, { backgroundColor: `${palette.success}18`, borderColor: palette.success }]}>
                                <Feather name="check-circle" size={17} color={palette.success} />
                                <Text style={[styles.verifiedText, { color: palette.foreground }]}>{verifiedCustomer}</Text>
                              </View>
                            ) : null}
                            {(verification === 'not_found' || verification === 'unavailable') && verificationMessage ? (
                              <Text style={[styles.error, { color: palette.destructive }]}>{verificationMessage}</Text>
                            ) : null}
                          </>
                        ) : null}

                        {formError ? <Text style={[styles.error, { color: palette.destructive }]}>{formError}</Text> : null}
                        <TouchableOpacity
                          onPress={() => void prepareReview()}
                          disabled={quoteLoading || dataLoading || billersLoading || recipientStatus === 'checking'}
                          accessibilityRole="button"
                          style={[styles.primaryButton, { backgroundColor: palette.primary }]}
                          testID="global-fin-payment-review"
                        >
                          {quoteLoading ? <ActivityIndicator size="small" color={palette.primaryForeground} /> : null}
                          <Text style={[styles.primaryButtonText, { color: palette.primaryForeground }]}>
                            {quoteLoading ? 'Checking total…' : 'Review payment'}
                          </Text>
                        </TouchableOpacity>
                      </>
                    ) : null}

                    {stage === 'review' && draft ? (
                      <>
                        <View style={[styles.reviewCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
                          <ReviewRow label="Payment" value={PAYMENTS.find((payment) => payment.kind === draft.kind)?.label ?? 'Payment'} palette={palette} />
                          {draft.kind === 'transfer' ? (
                            <>
                              <ReviewRow label="Recipient" value={draft.recipient?.accountName ?? ''} palette={palette} />
                              <ReviewRow label="Account" value={`${draft.recipient?.accountNumber ?? ''} · ${draft.recipient?.bankName ?? ''}`} palette={palette} />
                              {draft.note ? <ReviewRow label="Note" value={draft.note} palette={palette} /> : null}
                            </>
                          ) : draft.kind === 'airtime' || draft.kind === 'data' ? (
                            <>
                              <ReviewRow label="Phone" value={draft.phoneNumber ?? ''} palette={palette} />
                              <ReviewRow label="Network" value={draft.network ?? ''} palette={palette} />
                              {draft.kind === 'data' ? <ReviewRow label="Plan" value={draft.planName ?? ''} palette={palette} /> : null}
                            </>
                          ) : draft.kind === 'electricity' ? (
                            <>
                              <ReviewRow label="Provider" value={draft.provider ?? ''} palette={palette} />
                              <ReviewRow label="Meter" value={`${draft.meterNumber ?? ''} · ${draft.meterType}`} palette={palette} />
                              <ReviewRow label="Verified customer" value={verifiedCustomer} palette={palette} />
                            </>
                          ) : (
                            <>
                              <ReviewRow label="Provider" value={draft.provider ?? ''} palette={palette} />
                              <ReviewRow label="Package" value={draft.planName ?? ''} palette={palette} />
                              <ReviewRow label="Smartcard" value={draft.smartcardNumber ?? ''} palette={palette} />
                              <ReviewRow label="Verified customer" value={verifiedCustomer} palette={palette} />
                            </>
                          )}
                          <View style={[styles.totalRow, { borderTopColor: palette.border }]}>
                            <Text style={[styles.totalLabel, { color: palette.foreground }]}>Total</Text>
                            <Text style={[styles.totalAmount, { color: palette.foreground }]}>{money(quote?.total ?? draft.amount)}</Text>
                          </View>
                          {quote?.fee ? (
                            <Text style={[styles.feeCaption, { color: palette.mutedForeground }]}>
                              Includes {money(quote.fee)} fee
                            </Text>
                          ) : quote?.note ? (
                            <Text style={[styles.feeCaption, { color: palette.mutedForeground }]}>{quote.note}</Text>
                          ) : null}
                        </View>
                        <View style={[styles.notice, { backgroundColor: palette.card, borderColor: palette.border }]}>
                          <Feather name="lock" size={17} color={palette.primary} />
                          <Text style={[styles.noticeText, { color: palette.mutedForeground }]}>
                            The payment will only be sent after you approve it with your transaction PIN.
                          </Text>
                        </View>
                        <TouchableOpacity
                          onPress={() => { setPinError(''); setStage('pin'); }}
                          accessibilityRole="button"
                          style={[styles.primaryButton, { backgroundColor: palette.primary }]}
                          testID="global-fin-payment-approve"
                        >
                          <Text style={[styles.primaryButtonText, { color: palette.primaryForeground }]}>
                            Continue to PIN
                          </Text>
                        </TouchableOpacity>
                      </>
                    ) : null}

                    {stage === 'result' && paymentResult ? (
                      <View style={styles.resultBlock}>
                        <View
                          style={[
                            styles.resultIcon,
                            {
                              backgroundColor: paymentResult.status === 'completed'
                                ? `${palette.success}18`
                                : `${palette.primary}18`,
                            },
                          ]}
                        >
                          <Feather
                            name={paymentResult.status === 'completed' ? 'check' : paymentResult.status === 'refunded' ? 'x' : 'clock'}
                            size={26}
                            color={paymentResult.status === 'completed' ? palette.success : palette.primary}
                          />
                        </View>
                        <Text style={[styles.resultTitle, { color: palette.foreground }]}>{heading}</Text>
                        <Text style={[styles.resultMessage, { color: palette.mutedForeground }]}>{paymentResult.message}</Text>
                        {paymentResult.status === 'unknown' || paymentResult.status === 'pending' ? (
                          <Text style={[styles.resultWarning, { color: palette.destructive }]}>
                            Do not submit it again until you have checked your transaction history.
                          </Text>
                        ) : null}
                        <TouchableOpacity
                          onPress={close}
                          style={[styles.primaryButton, { backgroundColor: palette.primary }]}
                        >
                          <Text style={[styles.primaryButtonText, { color: palette.primaryForeground }]}>Done</Text>
                        </TouchableOpacity>
                      </View>
                    ) : null}
                  </ScrollView>
                </>
              )}
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>
    </>
  );
}

function ReviewRow({
  label,
  value,
  palette,
}: {
  label: string;
  value: string;
  palette: FinAssistantPalette;
}) {
  return (
    <View style={styles.reviewRow}>
      <Text style={[styles.reviewLabel, { color: palette.mutedForeground }]}>{label}</Text>
      <Text style={[styles.reviewValue, { color: palette.foreground }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fab: {
    position: 'absolute',
    right: 18,
    bottom: 102,
    height: 48,
    minWidth: 82,
    borderRadius: 24,
    paddingHorizontal: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
    zIndex: 100,
  },
  fabText: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  scrim: { ...StyleSheet.absoluteFillObject },
  modalFrame: { maxHeight: '94%', minHeight: '70%' },
  panel: {
    flex: 1,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    minHeight: 76,
    paddingHorizontal: 18,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerText: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  titleStack: { flex: 1, gap: 2 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16 },
  backButton: { width: 32, height: 36, alignItems: 'center', justifyContent: 'center' },
  closeButton: { width: 34, height: 36, alignItems: 'center', justifyContent: 'center', marginLeft: 8 },
  scroll: { flex: 1 },
  content: { padding: 18, gap: 12, paddingBottom: 32 },
  notice: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'flex-start',
    padding: 13,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  paymentOption: {
    minHeight: 62,
    paddingHorizontal: 13,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
  },
  paymentIcon: { height: 36, width: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 12 },
  paymentLabel: { flex: 1, fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  field: { gap: 5 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, marginTop: 2 },
  input: {
    height: 48,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 13,
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 14,
  },
  commandInput: {
    minHeight: 76,
    maxHeight: 116,
    paddingTop: 12,
  },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  choiceText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  inlineStatus: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 5 },
  statusText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  bankList: { maxHeight: 190, borderRadius: 12, overflow: 'hidden' },
  bankOption: {
    minHeight: 42,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 11,
  },
  bankName: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  verified: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  verifiedText: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18 },
  planList: { gap: 7 },
  planOption: {
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  planLabel: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  verifyButton: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  verifyButtonText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13 },
  primaryButton: {
    minHeight: 50,
    borderRadius: 14,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 4,
  },
  primaryButtonText: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  reviewCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 14, gap: 12 },
  reviewRow: { gap: 3 },
  reviewLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
  reviewValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  totalRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    marginTop: 2,
    paddingTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  totalLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  totalAmount: { fontFamily: 'Outfit_700Bold', fontSize: 20 },
  feeCaption: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: -7 },
  resultBlock: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, paddingVertical: 32 },
  resultIcon: { width: 58, height: 58, borderRadius: 29, alignItems: 'center', justifyContent: 'center' },
  resultTitle: { fontFamily: 'Outfit_700Bold', fontSize: 20, textAlign: 'center' },
  resultMessage: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20, textAlign: 'center' },
  resultWarning: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, lineHeight: 18, textAlign: 'center' },
});
