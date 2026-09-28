// A changed name has to reach the Add money screen, not just the profile.
//
// The wallet account name comes from `/api/virtual-account`, which is cached for ten minutes AND
// restored from the on-disk query snapshot at launch. So after an approved rename the profile updated
// while Add money kept showing the old account name — the server was right and nothing told that
// query it was stale.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const auth = readFileSync(join(__dirname, "..", "..", "context", "AuthContext.tsx"), "utf8");
const hook = readFileSync(join(__dirname, "..", "..", "hooks", "useAccountNumber.ts"), "utf8");

describe("refreshing the profile invalidates the account it feeds", () => {
  it("drops the cached virtual account when the name actually changed", () => {
    expect(auth).toMatch(/invalidateQueries\(\{ queryKey: VIRTUAL_ACCOUNT_KEY \}\)/);
  });

  it("only invalidates on a real change, not on every refresh", () => {
    // This runs on every foreground. Invalidating unconditionally would refetch the account each time
    // the app is opened, for nothing.
    expect(auth).toMatch(/const nameChanged =/);
    expect(auth).toMatch(/before\.firstName !== me\.firstName/);
    expect(auth).toMatch(/before\.lastName !== me\.lastName/);
    expect(auth).toMatch(/if \(nameChanged\)/);
  });

  it("compares against a ref, not from inside a setState updater", () => {
    // A state updater must be pure; React may run it more than once, and an invalidation fired from
    // inside one would be a side effect running twice.
    expect(auth).toMatch(/const userRef = useRef<User \| null>\(null\)/);
    expect(auth).toMatch(/const before = userRef\.current/);
    expect(auth).not.toMatch(/setUser\(\(prev\) => \{[\s\S]{0,400}invalidateQueries/);
  });
});

describe("the account query is still cached, just no longer stuck", () => {
  it("keeps its long staleTime, because the account rarely changes", () => {
    // The fix is invalidation on a known change, not permanent polling.
    expect(hook).toMatch(/staleTime: 10 \* 60_000/);
    expect(hook).toMatch(/refetchInterval: false/);
  });

  it("exports the key the invalidation uses", () => {
    expect(hook).toMatch(/export const VIRTUAL_ACCOUNT_KEY/);
  });
});
