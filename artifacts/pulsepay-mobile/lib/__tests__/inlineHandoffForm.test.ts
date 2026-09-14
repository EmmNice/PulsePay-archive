/**
 * Reaching a person is a change of author in the same thread, not a form and not an email.
 *
 * ## What this file used to say, and why it changed
 *
 * It used to assert that the handoff form was a message in the chat rather than a modal over it.
 * That was a real improvement at the time — the modal covered the message that had just asked the
 * customer to confirm their details, and took the case reference away with it on dismiss.
 *
 * But the form was solving the wrong problem. Submitting it opened a CASE, and an agent replying to
 * that case replied by EMAIL. So a customer sitting in a support chat, having just asked to speak to
 * somebody, was told to go and answer an email in order to carry on the same conversation. Moving
 * the form from a modal into the stream made that journey prettier without making it shorter.
 *
 * The conversation is now server-held with a per-message `seq`, and a person takes it over in place:
 * the assistant's turns, the customer's, and an agent's are one thread in one order. Asking for a
 * human flips the session to `WAITING_AGENT` and an agent claims it. There is nothing to fill in,
 * because the customer is already authenticated and the agent can see their record.
 *
 * Asserted against the source, which is this package's idiom for structural properties — what
 * matters is which paths exist and what they replaced, not pixels.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const chat = read('app/support/chat.tsx');
const chatCode = strip(chat);
const hook = read('lib/liveChat.ts');
const hookCode = strip(hook);

describe('the form and the sheet before it are both gone', () => {
  it('deletes the form rather than leaving it unused', () => {
    /*
     * The same rule that removed `TalkToHumanSheet.tsx` when the form replaced it: dead code that
     * still looks live is how the old path gets resurrected. Its own test asserted exactly this
     * about its predecessor.
     */
    expect(fs.existsSync(path.resolve(__dirname, '../../components/HandoffForm.tsx'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../../components/TalkToHumanSheet.tsx'))).toBe(false);
  });

  it('leaves no reference to it on the chat screen', () => {
    expect(chatCode).not.toMatch(/HandoffForm/);
    expect(chatCode).not.toMatch(/appendHandoffForm/);
    expect(chatCode).not.toMatch(/handoffResult/);
    expect(chatCode).not.toMatch(/buildTranscript/);
    // Nor the modal state that predated it.
    expect(chatCode).not.toMatch(/handoffVisible/);
  });

  it('no longer builds a transcript to hand over', () => {
    /*
     * There is nothing to hand over. The thread IS the transcript, and the agent reads the same
     * rows the customer is looking at — which is why a takeover no longer requires the customer to
     * explain everything a second time.
     */
    expect(chatCode).not.toMatch(/Customer: /);
    expect(chatCode).not.toMatch(/PulsePay Support: /);
  });
});

describe('asking for a person', () => {
  it('flips the conversation rather than opening a case', () => {
    expect(chatCode).toMatch(/requestAgent/);
    // A case is a separate thing a customer can still raise. It is not what this does.
    expect(chatCode).not.toMatch(/ticketReference/);
    expect(chatCode).not.toMatch(/support\/handoff/);
  });

  it('sends what the customer typed before escalating', () => {
    /*
     * The old path intercepted the keyword and never sent the message, so the words that triggered
     * the escalation were absent from the thread the agent then read. Sent first now, so the agent
     * sees the request in context.
     */
    const send = chatCode.indexOf('await send(text)');
    const escalate = chatCode.indexOf('if (wantsHuman(text)) await requestAgent()');
    expect(send).toBeGreaterThan(-1);
    expect(escalate).toBeGreaterThan(send);
  });

  it('is reachable by tapping as well as by typing', () => {
    // Typing is not discoverable on its own, and the old standing pill was removed as clutter.
    expect(chat).toMatch(/button-request-agent/);
    expect(chat).toMatch(/Talk to a person/);
  });
});

describe('an agent is a distinct voice in the thread', () => {
  it('renders an agent turn differently from the assistant', () => {
    // Using the assistant's mark for a human reply would tell the customer a person was a model.
    expect(chatCode).toMatch(/item\.author === 'agent'/);
    expect(chatCode).toMatch(/authorName/);
  });

  it('renders a system line as a state change, not as a participant', () => {
    expect(chatCode).toMatch(/item\.author === 'system'/);
    expect(chatCode).toMatch(/styles\.systemText/);
  });

  it('never shows the agent their real name from the server', () => {
    /*
     * The server masks it to "PulsePay Support" so staff identities are not handed out. The client
     * falls back to the same string, so a missing name cannot leak through as blank either.
     */
    expect(chatCode).toMatch(/authorName \?\? 'PulsePay Support'/);
  });
});

describe('the conversation survives leaving the screen', () => {
  it('holds no message array of its own', () => {
    /*
     * The whole regression class. Messages in component state meant the thread was gone on
     * unmount, so "what did support tell me" had no answer and an agent's reply could not arrive
     * at all.
     */
    expect(chatCode).not.toMatch(/useState<ChatMessage\[\]>/);
    expect(chatCode).toMatch(/useLiveChat\(\)/);
  });

  it('keys rows by the server sequence, not a local timestamp', () => {
    /*
     * `id-${Date.now()}` was fine for append-only local state and is wrong for a merged thread: the
     * same message legitimately arrives twice, once from the POST and once from the socket.
     */
    expect(chatCode).toMatch(/keyExtractor=\{\(m\) => String\(m\.seq\)\}/);
    expect(chatCode).not.toMatch(/\$\{Date\.now\(\)\}/);
  });

  it('merges by seq so a duplicate delivery is not a duplicate bubble', () => {
    const absorb = hookCode.slice(hookCode.indexOf('const absorb'));
    expect(absorb.slice(0, 600)).toMatch(/new Map\(prev\.map\(\(m\) => \[m\.seq, m\]\)\)/);
    expect(absorb.slice(0, 600)).toMatch(/sort\(\(a, b\) => a\.seq - b\.seq\)/);
  });

  it('lists past conversations, including closed ones', () => {
    // A closed chat is the record of what was agreed. Losing it would make the customer re-explain.
    expect(chat).toMatch(/chat-history-panel/);
    expect(chatCode).toMatch(/openSession/);
    expect(hookCode).toMatch(/refreshSessions/);
  });
});

describe('closing is terminal', () => {
  it('removes the composer instead of disabling it', () => {
    /*
     * A reopen would put an agent who has finished and moved on silently back on the hook for a
     * thread nobody is watching. The customer starts a new chat; this one stays readable.
     */
    expect(chat).toMatch(/chat-closed-bar/);
    expect(chat).toMatch(/button-start-new-chat/);
    const closedBranch = chatCode.slice(chatCode.indexOf('{closed ? ('));
    expect(closedBranch.slice(0, 900)).not.toMatch(/<TextInput/);
  });

  it('the send handler refuses on a closed thread even if a composer were rendered', () => {
    // Defence in depth: the guard does not rely on the branch above staying correct.
    expect(chatCode).toMatch(/if \(!text \|\| sending \|\| closed\) return;/);
  });
});
