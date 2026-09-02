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
}

/** Coarse device class from the user-agent, for the row icon (Feather name). */
export function deviceIconName(ua: string | null): string {
  const s = (ua ?? '').toLowerCase();
  if (/iphone|android|mobile/.test(s)) return 'smartphone';
  if (/macintosh|mac os|windows|linux/.test(s)) return 'monitor';
  return 'hard-drive';
}

/** A readable device name. Falls back to "Unknown device", never invents one. */
export function deviceName(ua: string | null): string {
  const s = ua ?? '';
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
