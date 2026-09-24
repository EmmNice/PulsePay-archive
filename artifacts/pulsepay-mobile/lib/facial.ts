import { api } from '@/lib/api';

export interface FacialStatus {
  available: boolean;
  eligible: boolean;
  fallback: 'password_reset' | null;
}

export interface FacialVerifyResult {
  verified: boolean;
  message?: string;
  confidence?: number;
  method?: string;
}

export const facialApi = {
  status: (userId: string) =>
    api.get<FacialStatus>(
      `/api/auth/facial-verification/status?userId=${encodeURIComponent(userId)}`,
    ),

  verify: (userId: string, image: string) =>
    api.post<FacialVerifyResult>('/api/auth/facial-verification', {
      userId,
      image,
    }),
};

export {
  classifyFacialFailure,
  type FacialFailure,
} from '@/lib/facialLogic';
