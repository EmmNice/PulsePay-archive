import { api } from '@/lib/api';

export interface IdentityStatusResponse {
  identity: {
    kycTier: number;
    /** Latest submission in onboarding (PENDING while 9PSB decides). Not the vault. */
    submission: { status: 'NONE' | 'PENDING' | 'REJECTED' | 'VERIFIED'; rejectionReason: string | null };
    /** True only once 9PSB has confirmed an identity. Facial enrollment requires it. */
    vaultVerified: boolean;
    bvn: { status: string; verifiedAt: string | null; maskedNumber: string | null };
    nin: { status: string; verifiedAt: string | null; maskedNumber: string | null };
    facial: { status: string };
  };
  facial: {
    available: boolean;
    environment: 'SANDBOX' | 'LIVE' | 'SIMULATED' | null;
    enrollment: { status: string; enrolledAt: string | null; environment: string } | null;
    consent: { granted: boolean; grantedAt?: string; noticeVersion: string };
    lockedUntil: string | null;
  };
  noticeVersion: string;
}

export interface OpenedFacialSession {
  sessionId: string;
  kind: 'ENROLLMENT' | 'VERIFICATION';
  expiresAt: string;
  environment: string;
  captureUrl: string;
}

export interface FacialSessionView {
  sessionId: string;
  kind: string;
  status: string;
  resultCode: string | null;
  environment: string;
  decidedAt: string | null;
  expiresAt: string;
}

export const identityApi = {
  status: () => api.get<IdentityStatusResponse>('/api/identity/status'),
  startEnrollment: () =>
    api.post<OpenedFacialSession>('/api/identity/facial/enrollment/initiate', { consent: true }),
  /** Sends a job POINTER only. The server ignores any verdict a client might send. */
  complete: (sessionId: string, jobId: string | null) =>
    api.post<FacialSessionView>(`/api/identity/facial/sessions/${encodeURIComponent(sessionId)}/complete`, {
      jobId,
    }),
  session: (sessionId: string) =>
    api.get<FacialSessionView>(`/api/identity/facial/sessions/${encodeURIComponent(sessionId)}`),
  withdrawConsent: () => api.post<{ withdrawn: boolean }>('/api/identity/facial/consent/withdraw', {}),
};
