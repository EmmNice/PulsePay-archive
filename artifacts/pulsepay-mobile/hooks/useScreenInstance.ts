import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'expo-router';
import { hasLeftScreen, isInsideScreen } from '@/lib/screenInstanceLogic';

/*
 * Re-exported so callers have one import, while the DECISION lives in a module with no imports at all.
 * Importing `expo-router` into a test pulls `Stack.tsx` through a transform that rejects JSX, so a
 * hook and its logic cannot share a file if the logic is to be tested. Same split, same reason, as
 * `lib/finThreadPolicy.ts` against `lib/finThreadReset.ts`.
 */
export { hasLeftScreen, isInsideScreen };

/**
 * A key that changes when the customer LEAVES a screen, so re-entering it mounts a fresh one.
 *
 * ## The problem this solves
 *
 * Nothing in this app reset screen state. Two facts combined to make that worse than it sounds:
 *
 *   1. **Tab screens never unmount.** `(tabs)/_layout.tsx` sets no `unmountOnBlur` and no `lazy`, so
 *      Home, Money, Fin, Cards and Services hold every `useState` for the life of the app.
 *   2. **A pushed screen you navigate away from and back to is not remounted either** — the codebase
 *      already documents this at `app/support/index.tsx`, which uses `useFocusEffect` instead of a
 *      mount effect precisely because a mount effect does not fire on the return trip.
 *
 * So a customer who mistyped a PIN on Electricity, backed out, and came back found the error still
 * there. Same for half-filled amounts, an open review sheet, a `verifyState` of `not_found`, a
 * spinner left mid-flight, and — on `card-detail` — a **decrypted card PAN** still sitting in
 * `reveal`.
 *
 * ## Why a remount key and not a reset function
 *
 * The obvious alternative is `useResetOnLeave(() => { setError(''); setStep('form'); … })`. It was
 * rejected: `electricity.tsx` has 27 pieces of state, and a reset function is a hand-maintained list
 * of them. The day somebody adds a 28th and forgets the list is the day the bug comes back, and
 * nothing fails in between. There is no test that can catch a field nobody wrote down.
 *
 * A key resets state **by construction**. React discards the component instance and every hook in it,
 * so a field added tomorrow is covered by code written today. The screen author cannot forget,
 * because there is nothing to remember.
 *
 * ## Why route departure and not blur
 *
 * This is the part that has already been got wrong once in this codebase, and the bug is instructive.
 *
 * `blur` fires when a screen is *covered*, not only when it is left. `card-detail` and `create-card`
 * are root-stack modals — siblings of the `(tabs)` navigator — so opening a card **blurs the Cards
 * tab**. `SectionPinGate` used to re-lock on that blur, which meant the PIN was demanded again on
 * every card opened and every return to the list. `CardSessionContext` was written to fix it, and it
 * fixed it by keying on `usePathname()` rather than on focus.
 *
 * This hook uses the same signal for the same reason. Navigating *deeper* inside a section is not
 * leaving it, and a reset that fired on blur would destroy a flow mid-way — exactly the regression
 * `lib/__tests__/cardSectionPinGate.test.ts` guards against.
 *
 * ## What it deliberately does NOT touch
 *
 * Only component state dies. Nothing here goes near:
 *
 *   - **The react-query cache.** Balances, transactions, beneficiaries, cards and the virtual account
 *     are shared, disk-persisted, and cleared only at an auth boundary (`clearQueryCacheForAuthChange`).
 *     A remounted screen re-reads them from cache — `staleTime` decides whether to refetch — so
 *     re-entering a screen is fast and shows the same figures, not a loading spinner.
 *   - **`AuthContext`**, **`ThemeContext`**, **`CardSessionContext`**: all mounted above the navigator.
 *   - **`BusinessDraftContext`**, which spans the KYB steps by design.
 *
 * That division is the whole requirement: transient UI state is discarded, saved data survives.
 */

/**
 * The instance key for a screen.
 *
 * Pass every route that counts as "still inside". For a plain screen that is one path; for the card
 * section it is three, mirroring `CARD_SECTION_PREFIXES` in `CardSessionContext` — and for the same
 * reason, so opening a card is not treated as leaving the list.
 *
 * Usage is two lines at the bottom of a screen file:
 *
 *     function BillScreen() { …existing component, unchanged… }
 *
 *     export default function BillRoute() {
 *       return <BillScreen key={useScreenInstance('/electricity')} />;
 *     }
 *
 * The existing component is not modified at all — it stops being the default export and gains a
 * wrapper. That keeps the diff honest: this cannot have changed any screen's behaviour while it is
 * mounted, only how long it stays mounted.
 */
export function useScreenInstance(prefixes: string | readonly string[]): number {
  const pathname = usePathname();
  const list = typeof prefixes === 'string' ? [prefixes] : prefixes;

  const [instance, setInstance] = useState(0);
  const previous = useRef<string | null>(null);

  useEffect(() => {
    /*
     * Compared against the PREVIOUS pathname, held in a ref rather than state, so observing the
     * change does not itself cause a render. The increment does — once, on departure — and that
     * render is the one that discards the old instance.
     */
    if (hasLeftScreen(list, previous.current, pathname)) {
      setInstance((n) => n + 1);
    }
    previous.current = pathname;
    /*
     * `list` is intentionally not a dependency. It is a literal at every call site, so a new array
     * identity on each render would re-run this effect constantly; the pathname is the only thing
     * that can actually change the answer. Joined into the dependency instead, so a genuinely
     * different set of prefixes is still noticed.
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, list.join('|')]);

  return instance;
}
