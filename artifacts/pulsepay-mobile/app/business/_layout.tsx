import React, { createContext, useContext, useMemo, useState } from 'react';
import { Stack } from 'expo-router';
import { type BusinessDraft, emptyBusinessDraft } from '@/lib/business';

interface DraftContext {
  draft: BusinessDraft;
  update: (patch: Partial<BusinessDraft>) => void;
  reset: () => void;
}

const BusinessDraftContext = createContext<DraftContext | null>(null);

export function useBusinessDraft(): DraftContext {
  const ctx = useContext(BusinessDraftContext);
  if (!ctx) throw new Error('useBusinessDraft must be used inside the business stack');
  return ctx;
}

export default function BusinessLayout() {
  const [draft, setDraft] = useState<BusinessDraft>(emptyBusinessDraft);

  const value = useMemo<DraftContext>(
    () => ({
      draft,
      update: (patch) => setDraft((d) => ({ ...d, ...patch })),
      reset: () => setDraft(emptyBusinessDraft()),
    }),
    [draft],
  );

  return (
    <BusinessDraftContext.Provider value={value}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="details" />
        <Stack.Screen name="directors" />
        <Stack.Screen name="review" />
        <Stack.Screen name="documents" />
        {}
        <Stack.Screen name="success" options={{ gestureEnabled: false }} />
      </Stack>
    </BusinessDraftContext.Provider>
  );
}
