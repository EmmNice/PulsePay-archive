import React, { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  type TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Logo } from '@/components/Logo';
import { LaunchEmergence } from '@/components/LaunchEmergence';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { ApiError } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import {
  fieldError,
  normaliseSignupPhone,
  passwordChecks,
  placeServerError,
  SIGNUP_STEPS,
  stepErrors,
  type SignupDraft,
  type SignupErrors,
  type SignupField,
} from '@/lib/signupValidation';

const EMPTY: SignupDraft = {
  firstName: '',
  middleName: '',
  lastName: '',
  email: '',
  phone: '',
  password: '',
  confirmPassword: '',
  termsAccepted: false,
};

/*
 * Sign-up in three short steps: name, contact, password. Each step checks its own fields and shows
 * the problem under the field. Nothing is sent until the last step; a refusal from the server goes
 * back to the step and field it is about.
 */
export default function SignupScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { signup } = useAuth();
  const { ref } = useLocalSearchParams<{ ref?: string }>();

  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<SignupDraft>(EMPTY);
  const [errors, setErrors] = useState<SignupErrors>({});
  const [touched, setTouched] = useState<Partial<Record<SignupField, boolean>>>({});
  const [referralCode, setReferralCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [formError, setFormError] = useState('');
  const [emailTaken, setEmailTaken] = useState(false);
  const scrollRef = useRef<ScrollView>(null);

  const middleRef = useRef<TextInput>(null);
  const lastRef = useRef<TextInput>(null);
  const phoneRef = useRef<TextInput>(null);
  const confirmRef = useRef<TextInput>(null);
  const referralRef = useRef<TextInput>(null);

  useEffect(() => {
    if (!ref) return;
    const normalised = ref.trim().toUpperCase().slice(0, 20);
    if (normalised) setReferralCode(normalised);
  }, [ref]);

  const set = <K extends SignupField>(field: K, value: SignupDraft[K]) => {
    const next = { ...draft, [field]: value };
    setDraft(next);
    if (field === 'email') setEmailTaken(false);
    // Once a field has been checked, keep its message in step with what is typed.
    if (touched[field] || errors[field]) {
      setErrors((e) => ({ ...e, [field]: fieldError(field, next) }));
    }
    if (field === 'password' && (touched.confirmPassword || errors.confirmPassword)) {
      setErrors((e) => ({ ...e, confirmPassword: fieldError('confirmPassword', next) }));
    }
  };

  const blur = (field: SignupField) => {
    setTouched((t) => ({ ...t, [field]: true }));
    setErrors((e) => ({ ...e, [field]: fieldError(field, draft) }));
  };

  const goBack = () => {
    setFormError('');
    if (step === 0) router.back();
    else setStep((s) => s - 1);
  };

  const next = () => {
    const found = stepErrors(step, draft);
    const fields = SIGNUP_STEPS[step].fields;
    setTouched((t) => ({ ...t, ...Object.fromEntries(fields.map((f) => [f, true])) }));
    setErrors((e) => ({ ...e, ...Object.fromEntries(fields.map((f) => [f, found[f]])) }));
    if (Object.keys(found).length > 0) return;
    setFormError('');
    if (step < SIGNUP_STEPS.length - 1) {
      setStep((s) => s + 1);
      scrollRef.current?.scrollTo({ y: 0, animated: false });
      return;
    }
    void submit();
  };

  const submit = async () => {
    setLoading(true);
    const normalisedEmail = draft.email.trim().toLowerCase();
    try {
      const result = await signup({
        firstName: draft.firstName.trim(),
        middleName: draft.middleName.trim() || undefined,
        lastName: draft.lastName.trim(),
        email: normalisedEmail,
        phone: normaliseSignupPhone(draft.phone) ?? draft.phone.trim(),
        password: draft.password,
        termsAccepted: draft.termsAccepted,
        ...(referralCode.trim() ? { referralCode: referralCode.trim() } : {}),
      });

      router.replace({
        pathname: '/(auth)/otp',
        params: {
          email: normalisedEmail,
          channel: 'email',
          masked: result.verification?.email?.masked ?? '',
        },
      });
    } catch (err) {
      const message = toUserMessage(err, 'auth');
      if (err instanceof ApiError) {
        const placed = placeServerError(err.code, err.status, err.message || message);
        setStep(placed.step);
        if (placed.field) {
          setErrors((e) => ({ ...e, [placed.field!]: placed.message }));
          setEmailTaken(!!placed.emailTaken);
          setFormError('');
        } else {
          setFormError(message);
        }
      } else {
        setFormError(message);
      }
    } finally {
      setLoading(false);
    }
  };

  const current = SIGNUP_STEPS[step];
  const last = step === SIGNUP_STEPS.length - 1;
  const checks = passwordChecks(draft.password);
  const icon = (name: React.ComponentProps<typeof Feather>['name']) => (
    <Feather name={name} size={16} color={colors.mutedForeground} />
  );

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[
          styles.container,
          { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 32 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topBar}>
          <TouchableOpacity
            onPress={goBack}
            style={styles.back}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={step === 0 ? 'Go back' : 'Previous step'}
            testID="signup-back"
          >
            <Feather name="arrow-left" size={22} color={colors.foreground} />
          </TouchableOpacity>
          <Text style={[styles.stepCount, { color: colors.mutedForeground }]} testID="signup-step-count">
            Step {step + 1} of {SIGNUP_STEPS.length}
          </Text>
        </View>

        <View
          style={styles.progress}
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 1, max: SIGNUP_STEPS.length, now: step + 1 }}
        >
          {SIGNUP_STEPS.map((s, i) => (
            <View
              key={s.title}
              style={[styles.progressBar, { backgroundColor: i <= step ? colors.primary : colors.border }]}
            />
          ))}
        </View>

        <LaunchEmergence style={styles.header}>
          {step === 0 && <Logo size="sm" />}
          <Text style={[styles.title, { color: colors.foreground }]} accessibilityRole="header">
            {step === 0 ? 'Create your account' : current.title}
          </Text>
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{current.subtitle}</Text>
        </LaunchEmergence>

        <View style={styles.form}>
          {step === 0 && (
            <>
              <FormInput
                label="First name"
                value={draft.firstName}
                onChangeText={(t) => set('firstName', t)}
                onBlur={() => blur('firstName')}
                error={errors.firstName}
                autoCapitalize="words"
                autoComplete="given-name"
                textContentType="givenName"
                returnKeyType="next"
                onSubmitEditing={() => middleRef.current?.focus()}
                submitBehavior="submit"
                autoFocus
                testID="input-first-name"
              />
              <FormInput
                ref={middleRef}
                label="Middle name (optional)"
                value={draft.middleName}
                onChangeText={(t) => set('middleName', t)}
                onBlur={() => blur('middleName')}
                error={errors.middleName}
                autoCapitalize="words"
                autoComplete="name-middle"
                textContentType="middleName"
                returnKeyType="next"
                onSubmitEditing={() => lastRef.current?.focus()}
                submitBehavior="submit"
                testID="input-middle-name"
              />
              <FormInput
                ref={lastRef}
                label="Last name"
                value={draft.lastName}
                onChangeText={(t) => set('lastName', t)}
                onBlur={() => blur('lastName')}
                error={errors.lastName}
                autoCapitalize="words"
                autoComplete="family-name"
                textContentType="familyName"
                returnKeyType="next"
                onSubmitEditing={next}
                testID="input-last-name"
              />
            </>
          )}

          {step === 1 && (
            <>
              <FormInput
                label="Email address"
                value={draft.email}
                onChangeText={(t) => set('email', t)}
                onBlur={() => blur('email')}
                error={errors.email}
                keyboardType="email-address"
                autoComplete="email"
                textContentType="emailAddress"
                autoCorrect={false}
                returnKeyType="next"
                onSubmitEditing={() => phoneRef.current?.focus()}
                submitBehavior="submit"
                autoFocus
                leftIcon={icon('mail')}
                testID="input-email"
              />
              {emailTaken && (
                <TouchableOpacity
                  onPress={() => router.replace('/(auth)/login')}
                  accessibilityRole="link"
                  testID="signup-email-taken-signin"
                >
                  <Text style={[styles.inlineLink, { color: colors.primary }]}>Sign in with this email</Text>
                </TouchableOpacity>
              )}
              <FormInput
                ref={phoneRef}
                label="Phone number"
                value={draft.phone}
                onChangeText={(t) => set('phone', t)}
                onBlur={() => blur('phone')}
                error={errors.phone}
                help="Your Nigerian mobile number. We'll use it for account alerts."
                keyboardType="phone-pad"
                autoComplete="tel"
                textContentType="telephoneNumber"
                returnKeyType="done"
                onSubmitEditing={next}
                leftIcon={icon('phone')}
                testID="input-phone"
              />
            </>
          )}

          {step === 2 && (
            <>
              <FormInput
                label="Password"
                value={draft.password}
                onChangeText={(t) => set('password', t)}
                onBlur={() => blur('password')}
                error={errors.password}
                secureTextEntry
                autoComplete="new-password"
                textContentType="newPassword"
                passwordRules="minlength: 8; required: lower, upper; required: digit;"
                returnKeyType="next"
                onSubmitEditing={() => confirmRef.current?.focus()}
                submitBehavior="submit"
                autoFocus
                leftIcon={icon('lock')}
                testID="input-password"
              />
              <View style={styles.checklist} testID="password-checklist">
                {checks.map((c) => (
                  <View
                    key={c.key}
                    style={styles.checkRow}
                    accessibilityLabel={`${c.label}, ${c.met ? 'done' : 'not yet'}`}
                  >
                    <Feather
                      name={c.met ? 'check-circle' : 'circle'}
                      size={14}
                      color={c.met ? colors.success : colors.mutedForeground}
                    />
                    <Text style={[styles.checkText, { color: c.met ? colors.foreground : colors.mutedForeground }]}>
                      {c.label}
                    </Text>
                  </View>
                ))}
              </View>
              <FormInput
                ref={confirmRef}
                label="Confirm password"
                value={draft.confirmPassword}
                onChangeText={(t) => set('confirmPassword', t)}
                onBlur={() => blur('confirmPassword')}
                error={errors.confirmPassword}
                secureTextEntry
                autoComplete="new-password"
                textContentType="newPassword"
                returnKeyType="next"
                onSubmitEditing={() => referralRef.current?.focus()}
                submitBehavior="submit"
                leftIcon={icon('lock')}
                testID="input-confirm-password"
              />
              <FormInput
                ref={referralRef}
                label="Referral code (optional)"
                placeholder="Who invited you?"
                value={referralCode}
                onChangeText={(t) => setReferralCode(t.toUpperCase())}
                autoCapitalize="characters"
                autoCorrect={false}
                returnKeyType="done"
                leftIcon={icon('gift')}
                testID="input-referral-code"
              />

              <TouchableOpacity
                style={styles.termsRow}
                onPress={() => set('termsAccepted', !draft.termsAccepted)}
                activeOpacity={0.7}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: draft.termsAccepted }}
                accessibilityLabel="I agree to the Terms of Service and Privacy Policy"
                testID="signup-terms"
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: errors.termsAccepted
                        ? colors.destructive
                        : draft.termsAccepted
                          ? colors.primary
                          : colors.border,
                      backgroundColor: draft.termsAccepted ? colors.primary : 'transparent',
                    },
                  ]}
                >
                  {draft.termsAccepted && <Feather name="check" size={12} color={colors.primaryForeground} />}
                </View>
                <Text style={[styles.termsText, { color: colors.mutedForeground }]}>
                  I agree to the{' '}
                  <Text
                    style={[styles.termsLink, { color: colors.primary }]}
                    onPress={() => Linking.openURL('https://pulsepay.com.ng/terms')}
                    accessibilityRole="link"
                  >
                    Terms of Service
                  </Text>
                  {' '}and{' '}
                  <Text
                    style={[styles.termsLink, { color: colors.primary }]}
                    onPress={() => Linking.openURL('https://pulsepay.com.ng/privacy')}
                    accessibilityRole="link"
                  >
                    Privacy Policy
                  </Text>
                </Text>
              </TouchableOpacity>
              {errors.termsAccepted ? (
                <Text style={[styles.fieldError, { color: colors.destructive }]}>{errors.termsAccepted}</Text>
              ) : null}
            </>
          )}

          {formError ? (
            <View
              style={[styles.errorBox, { backgroundColor: `${colors.destructive}15`, borderRadius: colors.radius }]}
              accessibilityLiveRegion="polite"
            >
              <Feather name="alert-circle" size={14} color={colors.destructive} />
              <Text style={[styles.errorText, { color: colors.destructive }]}>{formError}</Text>
            </View>
          ) : null}

          <Button
            title={last ? 'Create account' : 'Continue'}
            onPress={next}
            loading={loading}
            size="lg"
            style={styles.btn}
            testID={last ? 'btn-create-account' : 'btn-signup-continue'}
          />
        </View>

        <View style={styles.footer}>
          <Text style={[styles.footerText, { color: colors.mutedForeground }]}>Already have an account? </Text>
          <TouchableOpacity onPress={() => router.push('/(auth)/login')} accessibilityRole="link">
            <Text style={[styles.link, { color: colors.primary }]}>Sign in</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.trust}>
          <Feather name="shield" size={12} color={colors.mutedForeground} />
          <Text style={[styles.trustText, { color: colors.mutedForeground }]}>
            Your details are encrypted. We never share them without your consent.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { paddingHorizontal: 24, gap: 20, flexGrow: 1 },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  back: { alignSelf: 'flex-start', padding: 4 },
  stepCount: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  progress: { flexDirection: 'row', gap: 6 },
  progressBar: { flex: 1, height: 4, borderRadius: 2 },
  header: { gap: 8 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0 },
  subtitle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14.5, lineHeight: 21 },
  form: { gap: 14 },
  inlineLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: -6 },
  checklist: { gap: 6, marginTop: -4 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  checkText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  termsRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 2 },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
    flexShrink: 0,
  },
  termsText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 20, flex: 1 },
  termsLink: { fontFamily: 'PlusJakartaSans_600SemiBold' },
  fieldError: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: -6 },
  errorBox: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1 },
  btn: { marginTop: 4 },
  footer: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  footerText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  link: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  trust: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  trustText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center', flexShrink: 1 },
});
