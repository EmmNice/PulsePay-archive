/**
 * Security-centre presentation + validation — pure, no React Native imports.
 *
 * Mirrors the web SecurityCenter: active sessions from GET /api/sessions
 * (revocable individually or in bulk), a change-password form validated the same
 * way the server validates it, and a posture summary built only from state the
 * backend actually reports (whether a transfer PIN is set + KYC tier).
 */

export interface SessionRow {
  id: number;
  deviceInfo: string | null;
  ipAddress: string | null;
  lastActive: string | null;
  createdAt: string | null;
  isCurrent: boolean;
  /**
   * The hardware model, once anything reports one. Absent from every response today.
   *
   * Optional rather than added to the server now, because turning it on needs a native
   * module the shipped binary does not contain AND a security decision that is not
   * this file's to make — see `sanitiseDeviceModel` below.
   */
  deviceModel?: string | null;
}

/** Coarse device class from the user-agent, for the row icon (Feather name). */
export function deviceIconName(ua: string | null): string {
  const s = (ua ?? '').toLowerCase();
  if (/iphone|android|mobile/.test(s)) return 'smartphone';
  if (/macintosh|mac os|windows|linux/.test(s)) return 'monitor';
  return 'hard-drive';
}

/**
 * The longest device model we will render, and the only characters allowed in one.
 *
 * ## Why this is written now, before anything produces a model name
 *
 * "Where you're signed in" is the screen whose entire job is "sign out anything you do
 * not recognise", so the label is the feature. Today an app session reads
 * "PulsePay app on Android" for every handset a customer owns, which is unusable if
 * they own two.
 *
 * Fixing it properly needs `expo-device` (a native module — see
 * DEFERRED_UNTIL_NATIVE_BUILD in lib/nativeBinaryContract.ts), and it also needs a
 * decision that is NOT this file's to make: `describeSessionDevice` in the api-server's
 * security.ts deliberately refuses to store a client-supplied model name, and says why —
 * "a client-supplied label would let a stolen session name itself 'iPhone 15 Pro' to
 * blend into the list". A model name can only come from the client, so shipping real
 * device names means reversing that refusal.
 *
 * So the sanitisation rule lives here, tested, and is applied by `deviceName` below the
 * moment a model appears in the payload. Whoever turns the feature on inherits a rule
 * that has already been thought about rather than writing one under deadline:
 *
 *   - a length cap, so a label cannot push the row layout around or hide its own tail;
 *   - letters, digits, spaces, hyphens, plus and full stops only — enough for every real
 *     model string ("Pixel 8 Pro", "iPhone 15 Pro Max", "SM-A546E") and not enough for
 *     punctuation that could imitate the separator the row uses;
 *   - collapsed whitespace, so a run of spaces cannot fake two columns;
 *   - and no leading/trailing padding, which is the cheapest way to make one label sort
 *     or read like another.
 */
export const MAX_DEVICE_MODEL_LENGTH = 32;

/**
 * Reduce a claimed device model to something safe to display, or null.
 *
 * Null means "do not render a model" rather than "render an empty one" — a caller that
 * treated a blank string as a name would produce a session row with no label at all,
 * which is worse than the generic one it replaced.
 */
export function sanitiseDeviceModel(claimed: unknown): string | null {
  if (typeof claimed !== 'string') return null;
  const cleaned = claimed
    .replace(/[^A-Za-z0-9 \-+.]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DEVICE_MODEL_LENGTH)
    .trim();
  return cleaned || null;
}

/**
 * A readable device name. Falls back to "Unknown device", never invents one.
 *
 * `model` is optional and absent today. When it arrives it is rendered ALONGSIDE the
 * server-derived platform label rather than instead of it — "Pixel 8 Pro · PulsePay app
 * on Android". That ordering is deliberate: the model is the part a customer recognises,
 * and the platform is the part the server derived and a client cannot choose, so keeping
 * both means a spoofed model cannot also misrepresent what kind of session it is.
 */
export function deviceName(ua: string | null, model?: string | null): string {
  const s = ua ?? '';
  const safeModel = sanitiseDeviceModel(model);
  if (safeModel) {
    const platform = s ? deviceName(s) : null;
    return platform && platform !== 'Unknown device' ? `${safeModel} · ${platform}` : safeModel;
  }
  if (!s) return 'Unknown device';

  /*
   * Already a label, not a user-agent.
   *
   * The server now stores "PulsePay app on Android" for app sessions, because a
   * React Native request's UA is `okhttp/4.x` — which contains none of the tokens
   * parsed below, so every phone rendered as "Unknown device" on the one screen
   * whose job is "sign out anything you do not recognise".
   *
   * Passed straight through. Running it through the OS/browser sniffing would find
   * "Android" inside it and downgrade a precise label to a vaguer one.
   */
  if (s.startsWith('PulsePay app')) return s;
  const os = /iPhone/i.test(s)
    ? 'iPhone'
    : /iPad/i.test(s)
      ? 'iPad'
      : /Android/i.test(s)
        ? 'Android'
        : /Macintosh|Mac OS/i.test(s)
          ? 'Mac'
          : /Windows/i.test(s)
            ? 'Windows'
            : /Linux/i.test(s)
              ? 'Linux'
              : null;
  const browser = /Edg\//i.test(s)
    ? 'Edge'
    : /Chrome\//i.test(s)
      ? 'Chrome'
      : /Firefox\//i.test(s)
        ? 'Firefox'
        : /Safari\//i.test(s)
          ? 'Safari'
          : null;
  if (os && browser) return `${browser} on ${os}`;
  return os ?? browser ?? 'Unknown device';
}

/** Split sessions into the current one and the rest, preserving order. */
export function partitionSessions(sessions: SessionRow[]): {
  current: SessionRow | null;
  others: SessionRow[];
} {
  let current: SessionRow | null = null;
  const others: SessionRow[] = [];
  for (const s of sessions) {
    if (s.isCurrent && !current) current = s;
    else others.push(s);
  }
  return { current, others };
}

export interface PasswordDraft {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export interface PasswordDraftValidation {
  valid: boolean;
  errors: { currentPassword?: string; newPassword?: string; confirmPassword?: string };
}

/**
 * Mirror of the server's change-password validation (PATCH /api/auth/password):
 * current password required, new password at least 8 characters, and — a client
 * nicety the server does not need but the customer does — the new password must
 * differ from the current one and the confirmation must match.
 */
export function validatePasswordChange(draft: PasswordDraft): PasswordDraftValidation {
  const errors: PasswordDraftValidation['errors'] = {};
  const current = draft.currentPassword ?? '';
  const next = draft.newPassword ?? '';
  const confirm = draft.confirmPassword ?? '';

  if (current.length < 1) errors.currentPassword = 'Enter your current password';
  if (next.length < 8) errors.newPassword = 'New password must be at least 8 characters';
  else if (next === current) errors.newPassword = 'Choose a password different from your current one';
  if (confirm !== next) errors.confirmPassword = 'Passwords do not match';

  return { valid: Object.keys(errors).length === 0, errors };
}

export interface SecurityPosture {
  secure: boolean;
  title: string;
  message: string;
}

/** Posture summary from the only two checks the backend actually reports. */
export function securityPosture(hasPin: boolean, kycTier: number): SecurityPosture {
  if (hasPin && kycTier > 0) {
    return {
      secure: true,
      title: 'Your account is protected',
      message: 'Your transfer PIN is set and your identity is verified.',
    };
  }
  if (!hasPin) {
    return {
      secure: false,
      title: 'Finish securing your account',
      message: 'Set a transfer PIN so nobody else can move your money.',
    };
  }
  return {
    secure: false,
    title: 'Finish securing your account',
    message: 'Verify your identity to protect your account and raise your limits.',
  };
}
