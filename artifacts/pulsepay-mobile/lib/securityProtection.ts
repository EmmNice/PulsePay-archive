import { api } from '@/lib/api';

/*
 * Duress PIN, Emergency Lock and account recovery (api-server/src/security/).
 *
 * The server decides everything. Under duress it answers exactly as for an ordinary account, so
 * nothing here (or anywhere in the app) can show that a duress PIN was used.
 */

export type RecoveryStep = 'EMAIL' | 'PASSWORD' | 'FACE' | 'AWAITING_SUPPORT' | 'READY';

export interface RecoveryView {
  id: string;
  method: 'SELF_SERVICE' | 'SUPPORT_ASSISTED';
  status: string;
  nextStep: RecoveryStep;
  emailVerified: boolean;
  passwordVerified: boolean;
  faceVerified: boolean;
  faceCheckAvailable: boolean;
  /** LIVENESS: live selfie vs the face enrolled in Security (hosted capture). IDENTITY_PHOTO: selfie vs BVN/NIN photo. */
  faceCheckMethod: 'LIVENESS' | 'IDENTITY_PHOTO' | null;
  livenessUsableFrom: string | null;
  /** bytid: hosted liveness + match to the BVN/NIN photo. identity: enrolled-face check. 9psb: photo match. */
  faceCheckProvider: 'bytid' | 'identity' | '9psb' | null;
  expiresAt: string;
}

export interface Protection {
  duressPin: { set: boolean; setAt: string | null };
  transactionPinReady: boolean;
  emergencyLock: { active: boolean; since: string | null; message: string | null };
  recovery: RecoveryView | null;
}

export const PROTECTION_KEY = ['security-protection'] as const;

export const securityApi = {
  protection: () => api.get<Protection>('/api/security/protection'),
  setDuressPin: (body: { pin: string; currentPin: string; password: string }) =>
    api.post<{ success: boolean }>('/api/security/duress-pin', body),
  /** Without `code`: checks PIN + password and sends a code (202 CODE_SENT). With it: removes. */
  removeDuressPin: (body: { currentPin: string; password: string; via?: 'email' | 'sms'; code?: string }) =>
    api.delete<{
      success?: boolean;
      duressEnded?: boolean;
      message?: string;
      code?: 'CODE_SENT';
      via?: 'email' | 'sms';
      masked?: string;
      channels?: { email: boolean; sms: boolean };
    }>('/api/security/duress-pin', body),
  emergencyLock: () => api.post<{ locked: boolean; message: string }>('/api/security/emergency-lock', { confirm: true }),
  startRecovery: () =>
    api.post<{ recovery: RecoveryView; emailMasked?: string; emailSent?: boolean }>('/api/security/recovery/start', {}),
  resendEmail: (requestId: string) =>
    api.post<{ emailMasked: string }>('/api/security/recovery/resend-email', { requestId }),
  verifyEmail: (requestId: string, code: string) =>
    api.post<{ recovery: RecoveryView }>('/api/security/recovery/verify-email', { requestId, code }),
  verifyPassword: (requestId: string, password: string) =>
    api.post<{ recovery: RecoveryView }>('/api/security/recovery/verify-password', { requestId, password }),
  verifyFace: (requestId: string, image: string) =>
    api.post<{ recovery: RecoveryView }>('/api/security/recovery/verify-face', { requestId, image }),
  faceStart: (requestId: string) =>
    api.post<{ provider: 'bytid' | 'identity'; sessionId: string; captureUrl: string; expiresAt: string | null }>('/api/security/recovery/face/start', { requestId }),
  /** Sends a job pointer only; the server takes the verdict from the provider itself. */
  faceConfirm: (requestId: string, sessionId: string, jobId: string | null) =>
    api.post<{ recovery?: RecoveryView; code?: string }>('/api/security/recovery/face/confirm', { requestId, sessionId, jobId }),
  complete: (requestId: string) =>
    api.post<{ recovered: boolean; message: string }>('/api/security/recovery/complete', { requestId }),
};

/** Client-side checks before a duress PIN is sent. The server repeats every one of them. */
export function duressPinProblem(pin: string, confirm: string): string | null {
  if (!/^\d{4}$/.test(pin)) return 'Your duress PIN must be 4 digits.';
  if (pin !== confirm) return 'The two PINs do not match.';
  return null;
}
