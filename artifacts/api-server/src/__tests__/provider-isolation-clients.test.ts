/**
 * Neither client can display, cache or resurrect a legacy-provider account.
 *
 * The server-side half of this is `legacy-provider-isolation.test.ts`, which runs real
 * queries against a database seeded with leftover Monnify/Wema rows. This file covers
 * the client half — the paths by which a stale or legacy account could reach a screen
 * even after the server stopped serving one:
 *
 *  - the mobile react-query cache surviving a sign-out (a confirmed cross-customer leak)
 *  - a screen fetching the account with its own divergent fetcher
 *  - a component reading a bank name and an account number from different objects
 *  - a client hardcoding or inferring a provider
 *
 * Source-level, matching this directory's convention. Comments are stripped before
 * asserting, so a note that quotes removed code cannot satisfy — or falsely fail — an
 * assertion about what the code now does.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");
const WEB = join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src");

const read = (...p: string[]) => readFileSync(join(...p), "utf8");
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const live = (...p: string[]) => stripComments(read(...p));

describe("mobile clears the query cache at every auth boundary", () => {
  it("the QueryClient is reachable from the auth layer", () => {
    /*
     * It used to be constructed inline in app/_layout.tsx, so nothing else could reach
     * it and AuthContext did not even import react-query. That is why logout never
     * cleared the cache.
     */
    const qc = live(MOBILE, "lib", "queryClient.ts");
    expect(qc).toContain("export const queryClient");
    expect(qc).toContain("export async function clearQueryCacheForAuthChange");
  });

  it("_layout.tsx uses the shared client rather than making its own", () => {
    const layout = live(MOBILE, "app", "_layout.tsx");
    expect(layout).toContain("from '@/lib/queryClient'");
    // A second QueryClient would defeat clearing the first.
    expect(layout).not.toMatch(/new QueryClient\(/);
  });

  it("logout clears it", () => {
    /*
     * The leak: the client is a module-level singleton that outlives auth transitions,
     * so customer A's account number, wallet and transactions stayed cached. With the
     * 5-minute default gcTime and a 10-minute staleTime on ['virtual-account'],
     * customer B signing in on the same handset saw A's account number from cache with
     * no refetch.
     */
    const auth = live(MOBILE, "context", "AuthContext.tsx");
    const logout = auth.slice(auth.indexOf("const logout = useCallback"));
    expect(logout).toContain("clearQueryCacheForAuthChange()");
  });

  it("and so do the sign-in paths", () => {
    // Sign-out is not the only way a session ends: a crash or a server-side expiry
    // leaves entries behind that the next sign-in would read.
    const auth = live(MOBILE, "context", "AuthContext.tsx");
    const loginBody = auth.slice(auth.indexOf("const login = useCallback"), auth.indexOf("const biometricLogin"));
    const bioBody = auth.slice(auth.indexOf("const biometricLogin = useCallback"), auth.indexOf("const signup = useCallback"));
    expect(loginBody).toContain("clearQueryCacheForAuthChange()");
    expect(bioBody).toContain("clearQueryCacheForAuthChange()");
  });

  it("clearing cancels in-flight queries too", () => {
    // A request started before logout would otherwise resolve afterwards and refill
    // the cache with the previous customer's data.
    const qc = live(MOBILE, "lib", "queryClient.ts");
    expect(qc).toContain("cancelQueries()");
    expect(qc).toContain("queryClient.clear()");
  });
});

describe("mobile has exactly one way to fetch the account", () => {
  it("useAccountNumber owns the virtual-account query key", () => {
    const hook = live(MOBILE, "hooks", "useAccountNumber.ts");
    expect(hook).toContain("VIRTUAL_ACCOUNT_KEY");
    expect(hook).toContain("'/api/virtual-account'");
  });

  it("add-money no longer declares a second query on the same key", () => {
    /*
     * It used to run `useQuery({ queryKey: ['virtual-account'] })` with a DIFFERENT
     * queryFn. Two fetchers sharing one cache entry meant whichever mounted first won,
     * and each screen then read the other's payload under its own staleTime/retry
     * settings depending on navigation order.
     */
    const addMoney = live(MOBILE, "app", "add-money.tsx");
    expect(addMoney).not.toMatch(/queryKey:\s*\['virtual-account'\]/);
    expect(addMoney).toContain("useAccountNumber()");
  });

  it("add-money does not provision an account as a side effect of being opened", () => {
    /*
     * The old queryFn was `try { GET } catch { POST /api/virtual-account/create }`. A
     * blanket catch, so ANY failure — 401, 500, dropped connection, or the 404 that
     * legitimately means "not provisioned yet" — silently opened a real bank account.
     * Reading a screen is not consent to provision, and it also wrote the create
     * response into the cache without the checks the hook applies.
     */
    const addMoney = live(MOBILE, "app", "add-money.tsx");
    expect(addMoney).not.toContain("/api/virtual-account/create");
  });
});

describe("no client reads an account number from a field the server does not send", () => {
  it("mobile's Wallet type no longer declares accountNumber or virtualAccount", () => {
    /*
     * GET /api/wallet returns the wallets row and joins nothing. Declaring these is
     * what let `walletQ.data?.virtualAccount?.accountNumber || user?.accountNumber`
     * typecheck while being undefined for every customer — which is why every customer
     * was told to "Verify to get your account number".
     */
    const types = live(MOBILE, "lib", "types.ts");
    const wallet = types.slice(types.indexOf("export interface Wallet"), types.indexOf("export interface VirtualAccount"));
    expect(wallet).not.toMatch(/accountNumber/);
    expect(wallet).not.toMatch(/virtualAccount/);
  });

  it("web's Account page no longer reads (user as any).accountNumber", () => {
    // `users` has no account_number column; the cast made a dead read typecheck.
    const account = live(WEB, "pages", "Account.tsx");
    expect(account).not.toMatch(/user as any\)\??\.accountNumber/);
  });
});

describe("bank name and account number always come from one record", () => {
  it("web FundWallet no longer renders the allAccounts blob", () => {
    /*
     * `all_accounts` is a Monnify-era column holding the several *collection* banks that
     * provider returned for one reference. It was JSON.parsed with no validation and
     * each element rendered as its own fundable account — so a legacy Wema row appeared
     * as a real, copyable account number. This was the last client surface where a
     * legacy row could reach a customer.
     */
    const fw = live(WEB, "pages", "FundWallet.tsx");
    expect(fw).not.toMatch(/JSON\.parse\(virtualAccount\.allAccounts\)/);
  });

  it("web AddFunds does not either", () => {
    const af = live(WEB, "pages", "AddFunds.tsx");
    expect(af).not.toMatch(/JSON\.parse\(va\.allAccounts\)/);
    // It also invented `bankCode: "primary"` — a fabricated routing identifier attached
    // to a real account number.
    expect(af).not.toMatch(/bankCode:\s*"primary"/);
  });

  it("mobile add-money takes all three fields from the same hook result", () => {
    const addMoney = live(MOBILE, "app", "add-money.tsx");
    expect(addMoney).toContain("account.bankName");
    expect(addMoney).toContain("account.accountName");
    expect(addMoney).toContain("account.accountNumber");
  });
});

describe("no client names or infers a provider", () => {
  it.each([
    ["mobile BalanceCard", [MOBILE, "components", "BalanceCard.tsx"]],
    ["mobile add-money", [MOBILE, "app", "add-money.tsx"]],
    ["mobile useAccountNumber", [MOBILE, "hooks", "useAccountNumber.ts"]],
    ["web FundWallet", [WEB, "pages", "FundWallet.tsx"]],
    ["web AddFunds", [WEB, "pages", "AddFunds.tsx"]],
    ["web AccountState", [WEB, "features", "onboarding", "AccountState.tsx"]],
    ["web Dashboard", [WEB, "pages", "Dashboard.tsx"]],
  ])("%s contains no legacy vendor name in renderable code", (_label, path) => {
    /*
     * A bank name must always be a value the server sent, never a literal in a
     * component. The hardcoded "Wema Bank" labels were removed once already
     * (docs/design/02-design-system.md §9) and came back as a filter; this stops the
     * class of defect rather than the instance.
     */
    const src = live(...(path as string[]));
    expect(src).not.toMatch(/["'>]\s*Wema/i);
    expect(src).not.toMatch(/monnify/i);
    // Nor may a client decide an account is approved by matching a bank name.
    expect(src).not.toMatch(/bankName[^\n]*(includes|match|test)\s*\(/);
    expect(src).not.toMatch(/bankCode\s*===\s*["']035["']/);
  });
});
