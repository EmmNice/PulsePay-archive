import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const read = (p: string) => readFileSync(p, "utf8");

const codeOnly = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

const MOBILE_SCREEN = codeOnly(read(join(MOBILE, "app", "notifications.tsx")));
const WEB_PAGE = codeOnly(read(join(WEB_SRC, "pages", "Notifications.tsx")));
const WEB_LAYOUT = codeOnly(read(join(WEB_SRC, "components", "Layout.tsx")));

const occurrences = (src: string, needle: string) => src.split(needle).length - 1;

describe("mobile: app/notifications.tsx", () => {
  it("takes the badge key from the dashboard spec rather than retyping the string", () => {
    expect(MOBILE_SCREEN).toContain("DASHBOARD_QUERIES.unreadCount.key");
  });

  it("has one helper that invalidates the list AND the badge", () => {
    expect(MOBILE_SCREEN).toContain("resettleFromServer");
    expect(MOBILE_SCREEN).toMatch(/invalidateQueries\(\{\s*queryKey:\s*NOTIFICATIONS_KEY\s*\}\)/);
    expect(MOBILE_SCREEN).toMatch(/invalidateQueries\(\{\s*queryKey:\s*UNREAD_COUNT_KEY\s*\}\)/);
  });

  it("invalidates nowhere except inside that helper", () => {
    expect(occurrences(MOBILE_SCREEN, "invalidateQueries")).toBe(2);
  });

  it.each(["markRead", "markAllRead", "dismiss"])(
    "%s settles both caches when it finishes",
    (mutation) => {
      const at = MOBILE_SCREEN.indexOf(`const ${mutation} = useMutation(`);
      expect(at, `${mutation} not found`).toBeGreaterThan(-1);
      const body = MOBILE_SCREEN.slice(at, at + 1600);
      expect(body).toContain("onSettled: resettleFromServer");
    },
  );

  it.each(["markRead", "dismiss"])(
    "%s only moves the badge for a row that was actually unread",
    (mutation) => {
      const at = MOBILE_SCREEN.indexOf(`const ${mutation} = useMutation(`);
      const body = MOBILE_SCREEN.slice(at, at + 1600);
      expect(body).toContain("wasUnread");
      expect(body).toContain("nudgeUnreadBadge");
    },
  );

  it("restores the previous count if the request fails", () => {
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
    expect(WEB_LAYOUT).toContain('setQueryData<any[]>(["/api/notifications", { limit: 15 }]');
  });
});
