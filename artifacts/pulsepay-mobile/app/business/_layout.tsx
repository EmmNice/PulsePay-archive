import React, { createContext, useContext, useMemo, useState } from 'react';
import { Stack } from 'expo-router';
import { type BusinessDraft, emptyBusinessDraft } from '@/lib/business';

/**
 * The business (KYB) stack, and the in-memory draft it carries.
 *
 * ## Why a draft exists here at all, when the KYC flow has none
 *
 * The individual KYC flow has one endpoint per step, so each screen can POST on
 * its own and progress is read back from the server. KYB is a SINGLE submission —
 * the server creates one application row from one request — so the parts have to
 * be collected before anything is sent.
 *
 * ## Why it is memory and not AsyncStorage
 *
 * Directors carry BVNs. `app/kyc/bvn.tsx` is explicit that identity numbers are
 * not held on the device, so a resumed verification never re-sends them; a KYB
 * draft on disk would be a worse version of that — several other people's BVNs,
 * at rest, indefinitely, for people who never signed up here and cannot consent.
 *
 * The cost is real and accepted: leaving the flow loses a half-filled form. That
 * is a smaller harm than storing a stranger's identity number on a phone, and the
 * form is short enough to redo.
 */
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
        {/*
          No swiping back off the outcome screen. The same reason the KYC stack
          pins it: returning to the form you just submitted invites a duplicate
          application, which the server answers with a 409 the customer cannot
          interpret.
        */}
        <Stack.Screen name="success" options={{ gestureEnabled: false }} />
      </Stack>
    </BusinessDraftContext.Provider>
  );
}
