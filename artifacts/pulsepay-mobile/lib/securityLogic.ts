export interface SessionRow {
  id: number;
  deviceInfo: string | null;
  ipAddress: string | null;
  lastActive: string | null;
  createdAt: string | null;
  isCurrent: boolean;
  deviceModel?: string | null;
}

export function deviceIconName(ua: string | null): string {
  const s = (ua ?? '').toLowerCase();
  if (/iphone|android|mobile/.test(s)) return 'smartphone';
  if (/macintosh|mac os|windows|linux/.test(s)) return 'monitor';
  return 'hard-drive';
}

export const MAX_DEVICE_MODEL_LENGTH = 32;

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

export function deviceName(ua: string | null, model?: string | null): string {
  const s = ua ?? '';
  const safeModel = sanitiseDeviceModel(model);
  if (safeModel) {
    const platform = s ? deviceName(s) : null;
    return platform && platform !== 'Unknown device' ? `${safeModel} · ${platform}` : safeModel;
  }
  if (!s) return 'Unknown device';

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
