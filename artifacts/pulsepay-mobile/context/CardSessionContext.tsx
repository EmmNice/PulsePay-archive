import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { usePathname } from 'expo-router';

const CARD_SECTION_PREFIXES = ['/cards', '/card-detail', '/create-card', '/card-usd-verify'] as const;
export const CARD_SECTION_ROUTES = CARD_SECTION_PREFIXES;

export function isCardSectionRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return CARD_SECTION_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

interface CardSession {
  unlocked: boolean;
  unlock: () => void;
  lock: () => void;
  insideSection: boolean;
}

const CardSessionContext = createContext<CardSession | null>(null);

export function CardSessionProvider({ children }: { children: React.ReactNode }) {
  const [unlocked, setUnlocked] = useState(false);

  const unlock = useCallback(() => setUnlocked(true), []);
  const lock = useCallback(() => setUnlocked(false), []);

  const pathname = usePathname();

  const insideSection = isCardSectionRoute(pathname);

  useEffect(() => {
    if (!insideSection) lock();
  }, [insideSection, lock]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') lock();
    });
    return () => sub.remove();
  }, [lock]);

  return (
    <CardSessionContext.Provider value={{ unlocked, unlock, lock, insideSection }}>
      {children}
    </CardSessionContext.Provider>
  );
}

export function useCardSession(): CardSession {
  const ctx = useContext(CardSessionContext);
  if (!ctx) {
    throw new Error('useCardSession must be used within a CardSessionProvider');
  }
  return ctx;
}
