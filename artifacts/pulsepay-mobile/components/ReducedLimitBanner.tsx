import React from 'react';
import { View } from 'react-native';
import { useAuth } from '@/context/AuthContext';
import { Banner } from '@/components/StateViews';

/**
 * The ₦20,000 / 24-hour limit after a phone-number change or a new device, while it applies.
 * The text comes from the server (limits.ts `effectiveLimitsPayload`), the same limit the
 * transfer, bill and card routes enforce, so what the customer reads is what they get.
 */
export function ReducedLimitBanner() {
  const { user } = useAuth();
  const reduced = user?.effectiveLimits?.reducedLimit;
  if (!reduced || new Date(reduced.until).getTime() <= Date.now()) return null;
  return (
    <View testID="reduced-limit-banner" style={{ marginBottom: 12 }}>
      <Banner
        tone="info"
        title={
          reduced.reason === 'PHONE_CHANGE'
            ? 'New phone number: lower limit for 24 hours'
            : 'New device: lower limit for 24 hours'
        }
        message={reduced.message}
      />
    </View>
  );
}
