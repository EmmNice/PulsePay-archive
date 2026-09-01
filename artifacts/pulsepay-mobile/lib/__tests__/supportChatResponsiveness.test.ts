/**
 * The support chat must be usable the instant it opens.
 *
 * It used to gate the entire screen on `/api/ai/status`: `aiAvailable === null` painted a
 * full-screen spinner, so opening support meant watching a spinner until a network round
 * trip finished before the composer existed at all. On a slow connection that is seconds of
 * nothing, on a screen somebody has opened *because they already have a problem*.
 *
 * And the probe is not load-bearing. Nothing about typing a question requires knowing the
 * model's health in advance — the send finds out, and the handoff path needs no model at all.
 * Worse, when the probe came back negative the screen was REPLACED, which removed the
 * customer's ability to reach a person at the exact moment they most needed one.
 *
 * Asserted against the source because the property is structural: which branches exist, and
 * what they replace. Rendering the screen in a test harness would prove the spinner is
 * absent for one set of props; this proves the blocking branch is gone.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const CHAT = fs.readFileSync(
  path.join(__dirname, "..", "..", "app", "support", "chat.tsx"),
  "utf8",
);

describe("nothing blocks the first paint", () => {
  it("has no full-screen spinner branch on the status probe", () => {
    // The exact shape of the old bug.
    expect(CHAT).not.toMatch(/aiAvailable === null \?/);
    expect(CHAT).not.toMatch(/styles\.centered/);
  });

  it("does not replace the screen when the assistant is offline", () => {
    // The old branch rendered an "unavailable" page instead of the conversation.
    expect(CHAT).not.toMatch(/Support chat is unavailable/);
    expect(CHAT).not.toMatch(/styles\.unavailableTitle/);
  });

  it("renders the composer unconditionally", () => {
    /*
     * KeyboardAvoidingView holds the message list and the composer. It must not sit inside a
     * conditional, or some state can exist in which the customer cannot type.
     */
    const kav = CHAT.indexOf("<KeyboardAvoidingView");
    expect(kav).toBeGreaterThan(-1);
    // The 200 characters before it must not open a ternary branch.
    const before = CHAT.slice(Math.max(0, kav - 200), kav);
    expect(before).not.toMatch(/\?\s*\($/);
    expect(before).not.toMatch(/:\s*\($/);
  });
});

describe("offline degrades, it does not remove", () => {
  it("shows a banner rather than a page", () => {
    expect(CHAT).toMatch(/banner-assistant-offline/);
    expect(CHAT).toMatch(/aiAvailable === false && \(/);
  });

  it("keeps the escalation reachable from the banner", () => {
    // The assistant being down is the strongest possible reason to hand somebody to a
    // person, not a reason to make them go and find another way in.
    const banner = CHAT.slice(CHAT.indexOf("banner-assistant-offline"));
    expect(banner.slice(0, 700)).toMatch(/button-handoff-from-unavailable/);
    expect(banner.slice(0, 700)).toMatch(/Talk to a human/);
  });

  it("answers locally instead of spending a round trip it knows will fail", () => {
    const guard = CHAT.indexOf("if (aiAvailable === false)");
    expect(guard).toBeGreaterThan(-1);
    // And before setSending(true), or the customer watches a spinner for nothing.
    expect(guard).toBeLessThan(CHAT.indexOf("setSending(true)"));
  });

  it("leaves the text box editable while offline", () => {
    /*
     * `editable` is tied to `sending` only. A disabled composer gives the customer nothing to
     * do and no explanation — and the keyword path ("I want to speak to a human") still
     * works with no model at all, so disabling it would break a working feature.
     */
    expect(CHAT).toMatch(/editable=\{!sending\}/);
    expect(CHAT).not.toMatch(/editable=\{[^}]*aiAvailable/);
  });
});

describe("asking for a person still bypasses the model entirely", () => {
  it("checks the keyword before the offline short-circuit and before sending", () => {
    /*
     * Ordering matters and is easy to break. A request for a human must be intercepted
     * whatever the model's state — including when the assistant is offline, which is
     * precisely when it is most likely to be asked for.
     */
    const wantsHuman = CHAT.indexOf("if (wantsHuman(text))");
    const offline = CHAT.indexOf("if (aiAvailable === false)");
    const sending = CHAT.indexOf("setSending(true)");
    expect(wantsHuman).toBeGreaterThan(-1);
    expect(wantsHuman).toBeLessThan(offline);
    expect(offline).toBeLessThan(sending);
  });
});

describe("no dead styles left behind", () => {
  it("every style key defined is referenced", () => {
    /*
     * Removing the blocking states orphaned seven style definitions. Dead styles are the rot
     * that makes a codebase feel unmaintained, and one of them was the exact trap found in
     * settings.tsx — an unused rule carrying a hardcoded light-theme colour, waiting for
     * somebody to reach for it and get black text on a black card.
     */
    const block = CHAT.slice(CHAT.indexOf("StyleSheet.create({"));
    const defined = [...block.matchAll(/^\s{2}([A-Za-z][\w]*):\s/gm)].map((m) => m[1]);
    expect(defined.length).toBeGreaterThan(5);
    const unused = defined.filter((key) => !CHAT.includes(`styles.${key}`));
    expect(unused).toEqual([]);
  });
});
