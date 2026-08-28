/**
 * The cross-account data leak, DEMONSTRATED rather than argued.
 *
 * ## Why this file exists
 *
 * The reported defect — "log out from my other account and login to a new my old
 * account flash before my new one show this is security concern" — was fixed with a
 * full `window.location.replace("/")` on sign-in rather than a client-side
 * navigation. Everything in `auth-cache-isolation.test.ts` is a source-level
 * assertion: it proves the code says `window.location.replace`, not that the reload
 * was NECESSARY. If a `queryClient.clear()` in the logout handler had been
 * sufficient, the honest fix would have been three lines and no page reload.
 *
 * So the behaviour is executed here against the real library, using the app's real
 * global defaults. `QueryObserver` is the headless equivalent of a mounted
 * `useQuery`, which is why this needs no DOM and fits the existing
 * `environment: "node"` setup.
 *
 * ## What running it actually established
 *
 * Writing these tests corrected the diagnosis. There are TWO independent
 * mechanisms, not one, and the one that dominates is not the one the original
 * commentary emphasised:
 *
 *   1. STALE CACHE SERVED AS FRESH — a component mounting in the NEW session reads
 *      the previous session's entry with `status: "success"`, `isStale: false`,
 *      `isPlaceholderData: false`, and issues NO REFETCH. This is worse than a
 *      flash: nothing corrects it. `clear()` DOES fix this one.
 *
 *   2. A MOUNTED OBSERVER RETAINS ITS LAST RESULT — surviving `clear()` entirely,
 *      and `resetQueries()` too. `placeholderData` then extends that stale value
 *      across the whole of the next fetch. `clear()` does NOT fix this one.
 *
 * Both are covered below, including a control proving `clear()` is a PARTIAL fix
 * rather than a sufficient one. That partiality is the justification for the
 * reload, and it is now measured instead of asserted.
 */

import { describe, it, expect } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

/** The app's real global defaults — see src/lib/queryClient.ts. */
function appLikeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000,
        gcTime: 30 * 60 * 1000,
        placeholderData: (previousData: any) => previousData,
      },
    },
  });
}

const WALLET_A = { owner: "USER_A", balance: "19000.00" };
const WALLET_B = { owner: "USER_B", balance: "50.00" };

/** A mounted component reading /api/wallet. `subscribe` is what makes it active. */
function mount(qc: QueryClient, whose: () => any) {
  const observer = new QueryObserver(qc, {
    queryKey: ["/api/wallet"],
    queryFn: async () => whose(),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { observer, unsubscribe };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mechanism 1 — the dominant one. A new session reads the old session's cache.
// ─────────────────────────────────────────────────────────────────────────────

describe("mechanism 1: the new session is served the old session's cached data", () => {
  /** Session A loads, logs out (component unmounts), session B mounts fresh. */
  async function signOutAndBackIn(clearOnSignIn: boolean) {
    const qc = appLikeClient();
    let current: any = WALLET_A;

    const a = mount(qc, () => current);
    await a.observer.refetch();
    a.unsubscribe(); // logout navigates away, component unmounts

    if (clearOnSignIn) qc.clear();

    current = WALLET_B;
    // A brand-new component in the new session.
    const b = new QueryObserver(qc, {
      queryKey: ["/api/wallet"],
      queryFn: async () => current,
    });
    return { qc, observerB: b };
  }

  it("renders the previous customer's balance to the new customer", async () => {
    // THE LEAK, in its most direct form.
    const { qc, observerB } = await signOutAndBackIn(false);
    expect(observerB.getCurrentResult().data).toEqual(WALLET_A);
    qc.clear();
  });

  it("presents it as fresh, successful, non-stale data — so nothing corrects it", async () => {
    /*
     * This is why it is worse than the word "flash" suggests. There is no loading
     * state, no placeholder flag a component could defend against, and no refetch
     * queued: within `staleTime` the wrong customer's balance simply sits there.
     */
    const { qc, observerB } = await signOutAndBackIn(false);
    const r = observerB.getCurrentResult();
    expect(r.status).toBe("success");
    expect(r.isStale).toBe(false);
    expect(r.isPlaceholderData).toBe(false);
    qc.clear();
  });

  it("issues no refetch at all, so it does not self-correct", async () => {
    const { qc, observerB } = await signOutAndBackIn(false);
    const states: string[] = [];
    const unsub = observerB.subscribe((r: any) => states.push(r.data?.owner));
    await new Promise((r) => setTimeout(r, 30));
    // Never fetched, therefore never learned it was showing the wrong account.
    expect(observerB.getCurrentResult().data).toEqual(WALLET_A);
    expect(states).not.toContain("USER_B");
    unsub();
    qc.clear();
  });

  it("clearing the cache DOES fix this mechanism", async () => {
    // Recorded plainly, because it is the part the original commentary got wrong:
    // clear() is not useless here, it is simply not sufficient. See mechanism 2.
    const { qc, observerB } = await signOutAndBackIn(true);
    const r = observerB.getCurrentResult();
    expect(r.data).toBeUndefined();
    expect(r.status).toBe("pending");
    qc.clear();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Mechanism 2 — what clear() cannot reach.
// ─────────────────────────────────────────────────────────────────────────────

describe("mechanism 2: a mounted observer survives queryClient.clear()", () => {
  it("still reports the previous customer's balance after the cache is emptied", async () => {
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);

    await observer.refetch();
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    qc.clear();

    // The cache is empty; the mounted observer hands out user A's balance anyway.
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    unsubscribe();
    qc.clear();
  });

  it("is not fixed by waiting — it survives the notification flush too", async () => {
    // Ruling out "it resets on the next tick", which would have made this a
    // non-issue in a real render loop.
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.clear();
    await new Promise((r) => setTimeout(r, 20));
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);
    unsubscribe();
    qc.clear();
  });

  it("presents that stale balance as genuine current data, not a placeholder", async () => {
    /*
     * A component cannot defend itself here either: immediately after `clear()` the
     * previous customer's balance is reported as a successful, current read for a
     * session that has just been logged out.
     */
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.clear();

    const r = observer.getCurrentResult();
    expect(r.data).toEqual(WALLET_A);
    expect(r.isPlaceholderData).toBe(false);
    expect(r.status).toBe("success");

    unsubscribe();
    qc.clear();
  });

  it("is not fixed by resetQueries() either", async () => {
    // Documented so the next person does not spend an afternoon on it.
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.resetQueries();
    await new Promise((r) => setTimeout(r, 20));
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);
    unsubscribe();
    qc.clear();
  });

  it("placeholderData then extends the leak across the whole next fetch", async () => {
    // The visible "flash": user B's load renders user A's numbers throughout.
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.clear();

    current = WALLET_B;
    const settled = observer.refetch();

    const during = observer.getCurrentResult();
    expect(during.data).toEqual(WALLET_A);
    expect(during.isPlaceholderData).toBe(true);

    await settled;
    expect(observer.getCurrentResult().data).toEqual(WALLET_B);

    unsubscribe();
    qc.clear();
  });

  it("CONTROL: without the global default, the gap shows no data instead", async () => {
    /*
     * Isolates placeholderData's specific contribution: it is what fills the fetch
     * window with the old customer's numbers rather than with a loading state. Note
     * the observer STILL retains the stale value after clear() — that part is not
     * caused by placeholderData, which is the correction this file exists to record.
     *
     * Removing the default globally would shrink mechanism 2 and would also make
     * every metric card blink to zero on every routine background refetch, since
     * that flicker is the exact problem the default was added to solve. The trade
     * was never "reload vs. remove the default"; it was "reload vs. a visible
     * regression on every screen".
     */
    let current: any = WALLET_A;
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: 5 * 60 * 1000, gcTime: 30 * 60 * 1000 } },
    });
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.clear();

    // Retained even here — clear() does not reset a mounted observer.
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    current = WALLET_B;
    const settled = observer.refetch();
    // ...but the fetch window is empty rather than showing user A.
    expect(observer.getCurrentResult().data).toBeUndefined();
    await settled;
    expect(observer.getCurrentResult().data).toEqual(WALLET_B);

    unsubscribe();
    qc.clear();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Why the reload is the fix.
// ─────────────────────────────────────────────────────────────────────────────

describe("a fresh heap is the only thing that closes both mechanisms", () => {
  it("a new client and a new observer inherit nothing", async () => {
    /*
     * `window.location.replace("/")` discards the entire JS heap: every observer,
     * the cache, and any module-level state. This models the essential property —
     * the new page begins with a QueryClient that has never seen the old customer.
     *
     * It is the only option that covers mechanism 2, which no amount of clearing
     * reaches while a component is mounted.
     */
    let current: any = WALLET_A;
    const before = appLikeClient();
    const a = mount(before, () => current);
    await a.observer.refetch();
    expect(a.observer.getCurrentResult().data).toEqual(WALLET_A);

    // The reload: everything above ceases to exist.
    a.unsubscribe();
    before.clear();

    const after = appLikeClient();
    current = WALLET_B;
    const b = new QueryObserver(after, {
      queryKey: ["/api/wallet"],
      queryFn: async () => current,
    });

    const r = b.getCurrentResult();
    expect(r.data).toBeUndefined();
    expect(r.status).toBe("pending");

    const unsub = b.subscribe(() => {});
    await b.refetch();
    expect(b.getCurrentResult().data).toEqual(WALLET_B);

    unsub();
    after.clear();
  });
});
