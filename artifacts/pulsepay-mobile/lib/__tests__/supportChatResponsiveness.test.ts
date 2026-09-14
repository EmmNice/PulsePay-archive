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
    /*
     * Also hidden once a person is on the chat, and on a closed thread. "The assistant is offline"
     * is irrelevant when a human is already answering, and on a closed chat it offers an
     * escalation that cannot happen.
     */
    expect(CHAT).toMatch(/aiAvailable === false && !withAgent && !closed && \(/);
  });

  it("keeps the escalation reachable from the banner", () => {
    // The assistant being down is the strongest possible reason to hand somebody to a
    // person, not a reason to make them go and find another way in.
    const banner = CHAT.slice(CHAT.indexOf("banner-assistant-offline"));
    expect(banner.slice(0, 700)).toMatch(/button-handoff-from-unavailable/);
    expect(banner.slice(0, 700)).toMatch(/Talk to a person/);
    // And it escalates the real conversation rather than raising a form.
    expect(banner.slice(0, 700)).toMatch(/onRequestAgent/);
  });

  it("never fabricates a turn nobody said", () => {
    /*
     * Reversed deliberately. The screen used to answer locally when it knew the assistant was
     * down — appending "I'm offline at the moment…" as an assistant message — to save a round
     * trip.
     *
     * That was fine while the transcript was local component state. It is not fine now: the thread
     * is held server-side and read by whoever takes the chat over, so a locally invented assistant
     * turn puts words in the transcript that no participant said and that the agent then has to
     * read past. The same applies to the old error bubble.
     *
     * The send goes to the server, which is also the only thing that can tell us the truth about
     * the model's state at that moment.
     */
    expect(CHAT).not.toMatch(/if \(aiAvailable === false\)/);
    expect(CHAT).not.toMatch(/I'm offline at the moment/);
    expect(CHAT).not.toMatch(/Sorry, I'm having trouble right now/);
    // The probe now only drives the banner.
    expect([...CHAT.matchAll(/aiAvailable/g)].length).toBeLessThan(8);
  });

  it("leaves the text box usable at all times", () => {
    /*
     * Stronger than before: `editable` is gone entirely rather than being tied to `sending`.
     *
     * A disabled composer gives the customer nothing to do and no explanation. Sending is an
     * ordinary POST and does not depend on the socket — only receiving does — so there is no state
     * in which typing should be refused. The send handler guards on `sending` and `closed`.
     */
    expect(CHAT).not.toMatch(/editable=\{/);
  });
});

describe("asking for a person fetches a person", () => {
  it("sends the message first, then escalates directly", () => {
    /*
     * Ordering reversed on purpose, and the mechanism changed.
     *
     * Before: the keyword was intercepted BEFORE sending, and the message was never sent — it
     * raised a form that opened a case and replied by email. So the thing the customer actually
     * typed was not in the transcript, and the conversation moved to a different surface.
     *
     * Now the message is sent first so it is on the record either way, and `requestAgent` is
     * called straight afterwards rather than hoping the model emits a handover marker. It is
     * idempotent server-side, so it is safe alongside the assistant escalating the same turn.
     */
    const send = CHAT.indexOf("await send(text)");
    const keyword = CHAT.indexOf("if (wantsHuman(text)) await requestAgent()");
    expect(send).toBeGreaterThan(-1);
    expect(keyword).toBeGreaterThan(send);
  });

  it("does not raise a form or open a case", () => {
    /*
     * The handoff form and its case are gone from this screen. A live chat that answers by email
     * is not a live chat — see inlineHandoffForm.test.ts for the full reasoning.
     */
    expect(CHAT).not.toContain("HandoffForm");
    expect(CHAT).not.toContain("ticketReference");
  });

  it("offers an explicit way through while the assistant is handling it", () => {
    // Present but quiet, and gone the moment it is redundant.
    expect(CHAT).toMatch(/button-request-agent/);
    expect(CHAT).toMatch(/withAssistant && \(/);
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
