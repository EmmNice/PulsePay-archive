/**
 * Marking a notification read must refresh the unread BADGE, not just the list.
 *
 * ## The bug this exists to prevent
 *
 * Reported as "I tap a notification, or press Mark all, and it still looks like I have
 * notifications". Everything on the notifications screen was correct — the dot went, the header
 * flipped to "All caught up", the Mark all button disappeared. The thing that kept its number
 * was the bell badge, which is a **different query**:
 *
 * | Surface | Reads | Mutations invalidated |
 * | --- | --- | --- |
 * | mobile list | `['notifications']` | `['notifications']` |
 * | mobile badge (Home header) | `['notifications-unread-count']` | nothing, ever |
 * | web dropdown | `["/api/notifications", { limit: 15 }]` | `["/api/notifications"]` |
 * | web badge (every page) | `["/api/notifications/unread-count"]` | nothing, ever |
 *
 * `invalidateQueries` matches by array PREFIX. `['notifications']` is not a prefix of
 * `['notifications-unread-count']` — they are two different first elements, not a parent and a
 * child. So the badge was never invalidated by any action, and corrected itself only when its own
 * poll fired: 30 s on mobile, 60 s on web. On mobile that poll is
 * `refetchIntervalInBackground: false`, so backgrounding the app froze the stale number for as
 * long as the customer was away.
 *
 * Three separate ways in, all of which were broken:
 *
 *   1. tapping a row — `markRead` had NO invalidation at all, only an optimistic list write;
 *   2. "Mark all read";
 *   3. dismissing a row — a hard DELETE, so dismissing an UNREAD row lowers the count too. Easy
 *      to miss, because the row leaves the list either way.
 *
 * Web had a fourth: `openNotifications` wrote `setQueryData(["/api/notifications"], …)` under a
 * comment claiming it made "the badge clear instantly". `setQueryData` is an EXACT-key write, so
 * it created an unused cache entry instead of updating the dropdown's
 * `["/api/notifications", { limit: 15 }]` — and the badge does not read that key at all. The one
 * thing the comment promised was the one thing it could not do.
 *
 * ## Why the count cannot just be derived from the list
 *
 * Tempting, and wrong. The list endpoint is capped at 50 rows (`storage.getNotifications`), while
 * the badge is a full `COUNT(*) WHERE is_read = false`. A customer with 73 unread would have the
 * list confidently report 50. The two queries exist separately on purpose, so the fix is to keep
 * them in step rather than to collapse them.
 *
 * ## Why these are source assertions
 *
 * What regressed is which cache keys a mutation touches. Proving that through a render would need
 * a live QueryClient, a mounted screen and a mocked transport on two different platforms, and
 * would still be asserting the same one line. So each file must route its invalidation through a
 * single named helper that hits BOTH keys — and the tests below fail if a bare list-only
 * invalidation reappears anywhere in these files, which is the exact shape of the regression.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const read = (p: string) => readFileSync(p, "utf8");

/** Comments stripped: a docblock naming a key must not satisfy an assertion about code. */
const codeOnly = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

const MOBILE_SCREEN = codeOnly(read(join(MOBILE, "app", "notifications.tsx")));
const WEB_PAGE = codeOnly(read(join(WEB_SRC, "pages", "Notifications.tsx")));
const WEB_LAYOUT = codeOnly(read(join(WEB_SRC, "components", "Layout.tsx")));

const occurrences = (src: string, needle: string) => src.split(needle).length - 1;

describe("mobile: app/notifications.tsx", () => {
  it("takes the badge key from the dashboard spec rather than retyping the string", () => {
    // Retyping it is how the screen and the badge would drift apart again.
    expect(MOBILE_SCREEN).toContain("DASHBOARD_QUERIES.unreadCount.key");
  });

  it("has one helper that invalidates the list AND the badge", () => {
    expect(MOBILE_SCREEN).toContain("resettleFromServer");
    expect(MOBILE_SCREEN).toMatch(/invalidateQueries\(\{\s*queryKey:\s*NOTIFICATIONS_KEY\s*\}\)/);
    expect(MOBILE_SCREEN).toMatch(/invalidateQueries\(\{\s*queryKey:\s*UNREAD_COUNT_KEY\s*\}\)/);
  });

  it("invalidates nowhere except inside that helper", () => {
    /*
     * Exactly two calls, the pair inside `resettleFromServer`. A third would mean somebody
     * added a bare list-only invalidation next to it — the original bug, reintroduced.
     */
    expect(occurrences(MOBILE_SCREEN, "invalidateQueries")).toBe(2);
  });

  it.each(["markRead", "markAllRead", "dismiss"])(
    "%s settles both caches when it finishes",
    (mutation) => {
      const at = MOBILE_SCREEN.indexOf(`const ${mutation} = useMutation(`);
      expect(at, `${mutation} not found`).toBeGreaterThan(-1);
      // The mutation object ends at the next `});` at this nesting; a generous window is enough.
      const body = MOBILE_SCREEN.slice(at, at + 1600);
      expect(body).toContain("onSettled: resettleFromServer");
    },
  );

  it.each(["markRead", "dismiss"])(
    "%s only moves the badge for a row that was actually unread",
    (mutation) => {
      const at = MOBILE_SCREEN.indexOf(`const ${mutation} = useMutation(`);
      const body = MOBILE_SCREEN.slice(at, at + 1600);
      // Decrementing for an already-read row would drive the badge below the true count.
      expect(body).toContain("wasUnread");
      expect(body).toContain("nudgeUnreadBadge");
    },
  );

  it("restores the previous count if the request fails", () => {
    // Without this an optimistic decrement outlives a failed PATCH and under-reports unread.
    expect(MOBILE_SCREEN).toContain("prevCount");
    expect(MOBILE_SCREEN).toMatch(/qc\.setQueryData\(UNREAD_COUNT_KEY,\s*ctx\.prevCount\)/);
  });

  it("clamps the optimistic count at zero", () => {
    expect(MOBILE_SCREEN).toMatch(/Math\.max\(0,/);
  });
});

describe.each([
  { name: "web: pages/Notifications.tsx", src: WEB_PAGE },
  { name: "web: components/Layout.tsx", src: WEB_LAYOUT },
])("$name", ({ src }) => {
  it("has one helper that invalidates the list AND the badge", () => {
    expect(src).toContain("refreshNotifications");
    expect(src).toContain('invalidateQueries({ queryKey: ["/api/notifications"] })');
    expect(src).toContain('invalidateQueries({ queryKey: ["/api/notifications/unread-count"] })');
  });

  it("invalidates nowhere except inside that helper", () => {
    expect(occurrences(src, "invalidateQueries")).toBe(2);
  });

  it("routes every notification mutation through it", () => {
    // `onSuccess: () => queryClient.invalidateQueries(...)` inline is the shape that regressed.
    const inlineListOnly = /onSuccess:\s*\(\)\s*=>\s*queryClient\.invalidateQueries/;
    expect(src).not.toMatch(inlineListOnly);
  });
});

describe("web: the optimistic badge clear writes the key the badge reads", () => {
  it("sets the unread-count cache, not just the list", () => {
    expect(WEB_LAYOUT).toMatch(
      /setQueryData<\{\s*count:\s*number\s*\}>\(\["\/api\/notifications\/unread-count"\],\s*\{\s*count:\s*0\s*\}\)/,
    );
  });

  it("writes the dropdown's real key, including its params object", () => {
    /*
     * `setQueryData` is exact-key. Writing `["/api/notifications"]` when the dropdown is
     * mounted under `["/api/notifications", { limit: 15 }]` updates nothing the UI reads.
     */
    expect(WEB_LAYOUT).toContain('setQueryData<any[]>(["/api/notifications", { limit: 15 }]');
  });
});
