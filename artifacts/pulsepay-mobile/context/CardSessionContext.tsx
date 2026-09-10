import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { usePathname } from 'expo-router';

/**
 * The unlock a customer earns by entering their transaction PIN at the door of the card
 * section, held for exactly as long as they stay inside it.
 *
 * ## The defect this exists to fix
 *
 * `SectionPinGate` used to own the unlock as its own `useState`, and re-lock on every focus
 * loss via `useFocusEffect`. That reads as correct until you notice how the card section is
 * actually laid out: `card-detail` and `create-card` are **root-stack modals, siblings of the
 * `(tabs)` navigator** — not children of the Cards tab. So tapping a card pushes `/card-detail`,
 * which *blurs* the Cards tab, which fires the gate's cleanup, which sets `unlocked = false`.
 * Dismissing the modal returns focus to a tab that is locked again.
 *
 * The result, reported directly: the PIN is demanded again every time the customer opens a
 * card, comes back to the list, or moves between cards — i.e. constantly, for movement that
 * never left the card section at all.
 *
 * ## Why the unlock cannot live in the gate
 *
 * The gate unmounts from focus and re-locks on blur; a value that must OUTLIVE those events
 * cannot be stored in the thing that experiences them. So it lives here, above the navigator,
 * where a modal push over the Cards tab does not touch it.
 *
 * ## What still ends the session — the exact contract asked for
 *
 * 1. **Entering the section prompts once.** The session starts locked, so the first arrival on
 *    any card route asks for the PIN.
 * 2. **Moving within the section does not re-prompt.** List → detail → back → another card are
 *    all card routes, so `unlocked` is never cleared while navigating among them.
 * 3. **Leaving the section entirely re-locks.** The moment the current route is not a card
 *    route — a different tab, a settings screen, a transaction detail — the session clears, so
 *    returning later asks again.
 * 4. **Backgrounding or closing the app re-locks.** An `AppState` transition out of `active`
 *    clears it, and because the state is in memory only, a cold start begins locked regardless.
 *
 * ## Why in-memory, and never persisted
 *
 * A durable store — `AsyncStorage`, `SecureStore` — would turn "unlocked for this visit" into
 * "unlocked until someone clears it", surviving the app being closed, which is precisely what
 * requirement 4 forbids. In-memory React state is the correct lifetime: it is exactly as
 * durable as the running process, so "the app was closed" and "the session ended" are the same
 * event and cannot drift apart. This also keeps the whole thing what it has always been — a
 * privacy screen over a live session, not a security boundary. The server gates on `/reveal`,
 * `/fund`, `/withdraw` and terminate remain the real controls and are untouched.
 */

/**
 * The pathname prefixes that make up the card management section.
 *
 * Exported as `CARD_SECTION_ROUTES` so the three card screens can pass the SAME list to
 * `useScreenInstance` when deciding whether the customer has left. That matters: those screens are
 * remounted on departure to clear stale state, and if their idea of "the section" ever differed from
 * this one, opening a card would look like leaving the list — which is precisely the defect this
 * context was created to fix. One list, two consumers, no possibility of drift.
 */
const CARD_SECTION_PREFIXES = ['/cards', '/card-detail', '/create-card'] as const;
export const CARD_SECTION_ROUTES = CARD_SECTION_PREFIXES;

/**
 * Whether a route belongs to the card section.
 *
 * `expo-router`'s `usePathname` strips the `(tabs)` group, so the Cards tab reads as `/cards`
 * and the two modals as `/card-detail` and `/create-card`. Matched by prefix so that any query
 * string or nested segment on those routes still counts as "inside" — the test is "did the
 * customer leave the section", and a param on `/card-detail` has not left it.
 *
 * Exported so the contract is testable directly rather than only through the provider's effects.
 */
export function isCardSectionRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return CARD_SECTION_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

interface CardSession {
  /** True once the PIN has been entered this visit, until the session ends. */
  unlocked: boolean;
  /** Called by the gate after the server confirms the PIN. */
  unlock: () => void;
  /** End the session. Called on leaving the section and on the app backgrounding. */
  lock: () => void;
  /**
   * Whether the CURRENT route is inside the card section.
   *
   * Added to fix a reported bug: the biometric sheet appeared on Home after leaving Cards. The
   * Cards tab never unmounts, so its gate stays mounted behind Home; when the route leaves the
   * section this provider re-locks (below) AND `useScreenInstance` remounts the gate, and the
   * fresh gate would auto-fire the sheet even though no card screen is on screen. The gate now
   * gates that prompt on this flag, so it only fires while the section is actually the route —
   * and re-fires when the customer genuinely returns. Derived from the pathname, so it is exactly
   * as current as the route.
   */
  insideSection: boolean;
}

const CardSessionContext = createContext<CardSession | null>(null);

export function CardSessionProvider({ children }: { children: React.ReactNode }) {
  const [unlocked, setUnlocked] = useState(false);

  const unlock = useCallback(() => setUnlocked(true), []);
  const lock = useCallback(() => setUnlocked(false), []);

  const pathname = usePathname();

  /*
   * Re-lock the instant the customer is no longer on a card route.
   *
   * This is the whole difference from the old behaviour. The gate re-locked on the tab losing
   * FOCUS, which a modal push over it triggers — so it fired while the customer was going
   * DEEPER into the section. This fires on the ROUTE leaving the section, which a push to
   * `/card-detail` does not do. Calling `lock()` while already locked is a no-op: React bails
   * out of a `setState` to the same value, so there is no render cost to the common case of
   * simply being somewhere else in the app.
   */
  const insideSection = isCardSectionRoute(pathname);

  useEffect(() => {
    if (!insideSection) lock();
  }, [insideSection, lock]);

  /*
   * Re-lock when the app leaves the foreground.
   *
   * `active` is the only state in which the customer is looking at the app; `background` (home
   * button, app switched away) and `inactive` (iOS transition, incoming call, app switcher)
   * both mean the phone may be about to change hands. The in-memory state also drops on a full
   * close, so this listener only has to cover the case where the process survives in the
   * background — a resume from there finds the section locked, as requirement 4 asks.
   */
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

/**
 * Read the card session.
 *
 * Throws if used outside the provider rather than returning a default: a gate that silently
 * got a stand-in `unlocked: false` it could never change would demand a PIN that no successful
 * entry could clear, and a stand-in `true` would open the section with no prompt at all. Both
 * are worse than a loud failure during development.
 */
export function useCardSession(): CardSession {
  const ctx = useContext(CardSessionContext);
  if (!ctx) {
    throw new Error('useCardSession must be used within a CardSessionProvider');
  }
  return ctx;
}
