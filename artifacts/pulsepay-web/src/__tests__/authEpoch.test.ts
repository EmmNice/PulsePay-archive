import { describe, expect, it, vi } from "vitest";
import { announceAuthTransition, AUTH_EPOCH_KEY, onForeignAuthTransition } from "@/lib/authEpoch";

describe("cross-tab account transitions", () => {
  it("publishes a new epoch for every A to B to A transition", () => {
    const a1 = announceAuthTransition();
    const b = announceAuthTransition();
    const a2 = announceAuthTransition();
    expect(new Set([a1, b, a2]).size).toBe(3);
    expect(localStorage.getItem(AUTH_EPOCH_KEY)).toBe(a2);
  });

  it("forces another tab to dispose its principal when the epoch changes", () => {
    const listener = vi.fn();
    let handler: EventListener | null = null;
    const target = {
      addEventListener: (_type: string, next: EventListener) => { handler = next; },
      removeEventListener: vi.fn(),
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;
    const stop = onForeignAuthTransition(listener, target);
    handler?.({ key: AUTH_EPOCH_KEY, newValue: "B" } as unknown as StorageEvent);
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });
});
