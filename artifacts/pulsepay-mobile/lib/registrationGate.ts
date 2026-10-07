import type { Href } from 'expo-router';

export type OnboardingStep = 'ACCOUNT' | 'VERIFY' | 'PROFILE' | 'COMPLETE';

/** Normalise any stored step value, current or legacy, to a current one. Mirrors the server. */
export function normaliseOnboardingStep(value: unknown): OnboardingStep {
  switch (value) {
    case 'VERIFY':
      return 'VERIFY';
    case 'PERSONAL':
    case 'ADDRESS':
    case 'PROFILE':
      return 'PROFILE';
    case 'COMPLETE':
      return 'COMPLETE';
    default:
      return 'ACCOUNT';
  }
}

/**
 * Where a signed-in customer stopped registering, or null when they may use the app.
 *
 * Reported: "I stopped during registration, left, and could still open the app." The app
 * routed every signed-in customer to the home tabs and never looked at `onboardingStep`, so a
 * customer who verified their email and quit at the phone code landed on the dashboard after
 * their next sign-in. The server now refuses everything but the registration endpoints for
 * such an account (onboardingGateBlocks in the api-server); this sends the customer back to
 * the exact step they left instead of to screens that would only be refused.
 *
 * Read from the server's own record, so progress survives the app being closed, a lost
 * connection, a reinstall or a different phone — nothing is guessed from local state.
 *
 * Order matters: email, then phone, then the "About you" details. A transaction PIN is created
 * only when the customer first attempts a transaction; it is not part of registration.
 * A user object from an older server without `onboardingStep` is not trapped; the server
 * gate still applies to it.
 */
export type RegistrationStop = 'email' | 'phone' | 'profile';

export function registrationStop(
  user:
    | {
        isVerified?: boolean | null;
        onboardingStep?: string | null;
        /** Accepted for compatibility but deliberately ignored by registration routing. */
        pinReady?: boolean | null;
        hasPin?: boolean | null;
      }
    | null
    | undefined,
): RegistrationStop | null {
  if (!user) return null;
  if (user.isVerified === false) return 'email';
  if (typeof user.onboardingStep === 'string') {
    const step = normaliseOnboardingStep(user.onboardingStep);
    if (step === 'ACCOUNT' || step === 'VERIFY') return user.isVerified === true ? 'phone' : 'email';
    if (step === 'PROFILE') return 'profile';
  }
  return null;
}

/** The screen that resumes a stop. `resume=1` asks the code screen to send a fresh code. */
export function registrationHref(stop: RegistrationStop, email: string): Href {
  switch (stop) {
    case 'email':
      return {
        pathname: '/(auth)/otp',
        params: { email, channel: 'email', resume: '1' },
      } as unknown as Href;
    case 'phone':
      return {
        pathname: '/(auth)/otp',
        params: { email, channel: 'phone', resume: '1' },
      } as unknown as Href;
    case 'profile':
      return '/onboarding/profile' as Href;
  }
}

/**
 * Route groups a customer who has not finished registering may be on.
 *
 * `(auth)` holds the code and PIN screens, `onboarding` the details step, `support` help.
 * Anything else — the tabs, a deep link to a payment screen, a notification tap — is sent
 * back to the step they stopped at.
 */
export const OPEN_DURING_REGISTRATION = ['(auth)', 'onboarding', 'support'] as const;

export function mustLeaveForRegistration(
  stop: RegistrationStop | null,
  firstSegment: string | undefined,
): boolean {
  if (!stop) return false;
  const segment = firstSegment ?? '';
  /*
   * BVN verification (`kyc`) is NOT open here. It is a tier upgrade done after registration and
   * sign-in, never a step of creating the account.
   */
  return !(OPEN_DURING_REGISTRATION as readonly string[]).includes(segment);
}
