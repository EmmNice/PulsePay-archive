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
    const qc = live(MOBILE, "lib", "queryClient.ts");
    expect(qc).toContain("export const queryClient");
    expect(qc).toContain("export async function clearQueryCacheForAuthChange");
  });

  it("_layout.tsx uses the shared client rather than making its own", () => {
    const layout = live(MOBILE, "app", "_layout.tsx");
    expect(layout).toContain("from '@/lib/queryClient'");
    expect(layout).not.toMatch(/new QueryClient\(/);
  });

  it("logout clears it", () => {
    const auth = live(MOBILE, "context", "AuthContext.tsx");
    const logout = auth.slice(auth.indexOf("const logout = useCallback"));
    expect(logout).toContain("clearQueryCacheForAuthChange()");
  });

  it("and so do the sign-in paths", () => {
    const auth = live(MOBILE, "context", "AuthContext.tsx");
    const loginBody = auth.slice(auth.indexOf("const login = useCallback"), auth.indexOf("const biometricLogin"));
    const bioBody = auth.slice(auth.indexOf("const biometricLogin = useCallback"), auth.indexOf("const signup = useCallback"));
    expect(loginBody).toContain("clearQueryCacheForAuthChange()");
    expect(bioBody).toContain("clearQueryCacheForAuthChange()");
  });

  it("clearing cancels in-flight queries too", () => {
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
    const addMoney = live(MOBILE, "app", "add-money.tsx");
    expect(addMoney).not.toMatch(/queryKey:\s*\['virtual-account'\]/);
    expect(addMoney).toContain("useAccountNumber()");
  });

  it("add-money does not provision an account as a side effect of being opened", () => {
    const addMoney = live(MOBILE, "app", "add-money.tsx");
    expect(addMoney).not.toContain("/api/virtual-account/create");
  });
});

describe("no client reads an account number from a field the server does not send", () => {
  it("mobile's Wallet type no longer declares accountNumber or virtualAccount", () => {
    const types = live(MOBILE, "lib", "types.ts");
    const wallet = types.slice(types.indexOf("export interface Wallet"), types.indexOf("export interface VirtualAccount"));
    expect(wallet).not.toMatch(/accountNumber/);
    expect(wallet).not.toMatch(/virtualAccount/);
  });

  it("web's Account page no longer reads (user as any).accountNumber", () => {
    const account = live(WEB, "pages", "Account.tsx");
    expect(account).not.toMatch(/user as any\)\??\.accountNumber/);
  });
});

describe("bank name and account number always come from one record", () => {
  it("web FundWallet no longer renders the allAccounts blob", () => {
    const fw = live(WEB, "pages", "FundWallet.tsx");
    expect(fw).not.toMatch(/JSON\.parse\(virtualAccount\.allAccounts\)/);
  });

  it("web AddFunds does not either", () => {
    const af = live(WEB, "pages", "AddFunds.tsx");
    expect(af).not.toMatch(/JSON\.parse\(va\.allAccounts\)/);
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
    const src = live(...(path as string[]));
    expect(src).not.toMatch(/["'>]\s*Wema/i);
    expect(src).not.toMatch(/monnify/i);
    expect(src).not.toMatch(/bankName[^\n]*(includes|match|test)\s*\(/);
    expect(src).not.toMatch(/bankCode\s*===\s*["']035["']/);
  });
});
