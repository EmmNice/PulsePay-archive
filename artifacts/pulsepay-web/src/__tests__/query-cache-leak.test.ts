import { describe, it, expect } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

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

function mount(qc: QueryClient, whose: () => any) {
  const observer = new QueryObserver(qc, {
    queryKey: ["/api/wallet"],
    queryFn: async () => whose(),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { observer, unsubscribe };
}

describe("mechanism 1: the new session is served the old session's cached data", () => {
  async function signOutAndBackIn(clearOnSignIn: boolean) {
    const qc = appLikeClient();
    let current: any = WALLET_A;

    const a = mount(qc, () => current);
    await a.observer.refetch();
    a.unsubscribe();

    if (clearOnSignIn) qc.clear();

    current = WALLET_B;
    const b = new QueryObserver(qc, {
      queryKey: ["/api/wallet"],
      queryFn: async () => current,
    });
    return { qc, observerB: b };
  }

  it("renders the previous customer's balance to the new customer", async () => {
    const { qc, observerB } = await signOutAndBackIn(false);
    expect(observerB.getCurrentResult().data).toEqual(WALLET_A);
    qc.clear();
  });

  it("presents it as fresh, successful, non-stale data — so nothing corrects it", async () => {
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
    expect(observerB.getCurrentResult().data).toEqual(WALLET_A);
    expect(states).not.toContain("USER_B");
    unsub();
    qc.clear();
  });

  it("clearing the cache DOES fix this mechanism", async () => {
    const { qc, observerB } = await signOutAndBackIn(true);
    const r = observerB.getCurrentResult();
    expect(r.data).toBeUndefined();
    expect(r.status).toBe("pending");
    qc.clear();
  });
});

describe("mechanism 2: a mounted observer survives queryClient.clear()", () => {
  it("still reports the previous customer's balance after the cache is emptied", async () => {
    let current: any = WALLET_A;
    const qc = appLikeClient();
    const { observer, unsubscribe } = mount(qc, () => current);

    await observer.refetch();
    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    qc.clear();

    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    unsubscribe();
    qc.clear();
  });

  it("is not fixed by waiting — it survives the notification flush too", async () => {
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
    let current: any = WALLET_A;
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: 5 * 60 * 1000, gcTime: 30 * 60 * 1000 } },
    });
    const { observer, unsubscribe } = mount(qc, () => current);
    await observer.refetch();
    qc.clear();

    expect(observer.getCurrentResult().data).toEqual(WALLET_A);

    current = WALLET_B;
    const settled = observer.refetch();
    expect(observer.getCurrentResult().data).toBeUndefined();
    await settled;
    expect(observer.getCurrentResult().data).toEqual(WALLET_B);

    unsubscribe();
    qc.clear();
  });
});

describe("a fresh heap is the only thing that closes both mechanisms", () => {
  it("a new client and a new observer inherit nothing", async () => {
    let current: any = WALLET_A;
    const before = appLikeClient();
    const a = mount(before, () => current);
    await a.observer.refetch();
    expect(a.observer.getCurrentResult().data).toEqual(WALLET_A);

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
