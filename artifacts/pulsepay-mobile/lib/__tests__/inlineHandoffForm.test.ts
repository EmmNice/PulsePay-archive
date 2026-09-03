/**
 * The handoff form is a message in the chat, not a modal over it.
 *
 * Asserted against the source, which is this package's established idiom for
 * structural properties (see `supportChatResponsiveness.test.ts`, which explains why:
 * what matters here is *which branches exist and what they replaced*, not pixels).
 *
 * Two of these assertions guard against a crash rather than a regression in taste — a
 * `ScrollView` nested inside the chat's `FlatList` on the same axis is a React Native
 * error, and it is the single easiest thing to reintroduce by copying the old sheet
 * back in.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const chat = read('app/support/chat.tsx');
const chatCode = strip(chat);
const form = read('components/HandoffForm.tsx');
const formCode = strip(form);

describe('the form renders inline', () => {
  it('is not a Modal, anywhere', () => {
    /*
     * The whole point of the change. A modal covered the message that had just asked the
     * customer to confirm their details, and took the reference away with it on dismiss.
     */
    expect(formCode).not.toMatch(/\bModal\b/);
    expect(formCode).not.toMatch(/accessibilityViewIsModal/);
    expect(formCode).not.toMatch(/animationType/);
  });

  it('contains no ScrollView', () => {
    /*
     * NOT a style preference. This renders inside a FlatList; a ScrollView nested in a
     * VirtualizedList on the same axis throws. The old sheet had one.
     */
    expect(formCode).not.toMatch(/ScrollView/);
  });

  it('contains no KeyboardAvoidingView', () => {
    // The chat screen already has one. Two nested handlers fight over the same inset.
    expect(formCode).not.toMatch(/KeyboardAvoidingView/);
  });

  it('is rendered from renderMessage, not beside the FlatList', () => {
    const render = chatCode.slice(chatCode.indexOf('const renderMessage'));
    const body = render.slice(0, render.indexOf('[colors,'));
    expect(body).toMatch(/item\.kind === 'handoff'/);
    expect(body).toMatch(/<HandoffForm/);
  });

  it('has no modal visibility state left behind', () => {
    // Dead state that still looks live is how a modal gets resurrected.
    expect(chatCode).not.toMatch(/handoffVisible/);
    expect(chatCode).not.toMatch(/setHandoffVisible/);
    expect(chatCode).not.toMatch(/TalkToHumanSheet/);
  });

  it('deletes the old sheet rather than leaving it unused', () => {
    const sheet = path.resolve(__dirname, '../../components/TalkToHumanSheet.tsx');
    expect(fs.existsSync(sheet)).toBe(false);
  });
});

describe('both entry points put the form in the stream', () => {
  it('the keyword path appends the form instead of opening a sheet', () => {
    const send = chatCode.slice(chatCode.indexOf('const send = useCallback'));
    const body = send.slice(0, send.indexOf('const renderMessage'));
    expect(body).toMatch(/if \(wantsHuman\(text\)\)/);
    expect(body).toMatch(/appendHandoffForm\(text\)/);
  });

  it('the offline banner appends it (the standing pill was removed)', () => {
    // The always-visible "Talk to a human" pill was removed as clutter on an
    // assistant-first screen, leaving exactly one no-argument call site: the banner
    // shown when the assistant is offline. The typed-request path uses the argument
    // form `appendHandoffForm(text)` and so is not counted here.
    const calls = chatCode.match(/appendHandoffForm\(\)/g) ?? [];
    expect(calls.length).toBe(1);
  });

  it('still keeps the escalation reachable when the assistant is offline', () => {
    const at = chat.indexOf('banner-assistant-offline');
    expect(at).toBeGreaterThan(-1);
    const after = chat.slice(at, at + 700);
    expect(after).toMatch(/button-handoff-from-unavailable/);
    expect(after).toMatch(/Talk to a human/);
  });
});

describe('the transcript an agent receives', () => {
  it('excludes the form row from the transcript', () => {
    /*
     * A handoff row has no text. Without this filter the agent's transcript carries a
     * blank "PulsePay Support:" line where the form sits.
     */
    const fn = chatCode.slice(chatCode.indexOf('const buildTranscript'));
    const body = fn.slice(0, fn.indexOf('const appendHandoffForm'));
    expect(body).toMatch(/m\.id !== 'welcome' && m\.kind !== 'handoff'/);
  });

  it('excludes the form row from the AI history too', () => {
    // Sending an empty assistant turn to the model is noise it may try to explain.
    const fn = chatCode.slice(chatCode.indexOf('const history = messages'));
    const body = fn.slice(0, fn.indexOf('api.post'));
    expect(body).toMatch(/m\.id !== 'welcome' && m\.kind !== 'handoff'/);
  });

  it('freezes the transcript when the form appears, not when it is submitted', () => {
    /*
     * Otherwise anything typed into the chat while the form was open would be spliced
     * into the agent's history out of order.
     */
    const fn = chatCode.slice(chatCode.indexOf('const appendHandoffForm'));
    const body = fn.slice(0, fn.indexOf('const completeHandoff'));
    expect(body).toMatch(/const transcript = buildTranscript\(reason\)/);
    expect(body).toMatch(/transcript,/);
  });
});

describe('the reference survives', () => {
  it('stores the result on the message, not in the form component', () => {
    /*
     * FlatList unmounts rows that scroll out of view. A reference held only in the
     * form's own state would vanish from a long conversation — which is precisely the
     * failure that moving off the modal was supposed to fix.
     */
    expect(chatCode).toMatch(/handoffResult/);
    const fn = chatCode.slice(chatCode.indexOf('const completeHandoff'));
    const body = fn.slice(0, fn.indexOf('const dismissHandoff'));
    expect(body).toMatch(/setMessages/);
    expect(body).toMatch(/handoffResult: result/);
  });

  it('renders a receipt rather than a dismiss button once submitted', () => {
    expect(formCode).toMatch(/if \(result\)/);
    expect(formCode).toMatch(/text-handoff-reference/);
    expect(formCode).toMatch(/inline-handoff-receipt/);
    // No "Done" that throws the reference away.
    expect(formCode).not.toMatch(/button-handoff-done/);
  });

  it('keeps only one open form at a time', () => {
    // Tapping "Talk to a human" twice should not stack two forms.
    const fn = chatCode.slice(chatCode.indexOf('const appendHandoffForm'));
    const body = fn.slice(0, fn.indexOf('const completeHandoff'));
    expect(body).toMatch(/prev\.some\(\(m\) => m\.kind === 'handoff' && !m\.handoffResult\)/);
  });
});

describe('what the form still asks for', () => {
  it('collects the account number and email rather than reading the session', () => {
    /*
     * Preserved deliberately from the sheet. A mismatch between what somebody believes
     * their details are and what is on the account is the most useful diagnostic an
     * agent can be handed, and prefilling erases it.
     */
    expect(formCode).toMatch(/input-handoff-account-number/);
    expect(formCode).toMatch(/input-handoff-email/);
    expect(formCode).not.toMatch(/useAuth\(\)/);
  });

  it('validates both fields before spending a round trip', () => {
    expect(formCode).toMatch(/digits\.length !== 10/);
    expect(formCode).toMatch(/\^\[\^@\\s\]\+@/);
  });

  it('maps the server error codes onto the field they concern', () => {
    // A validation failure shown as a banner makes the customer re-read every field.
    expect(formCode).toMatch(/ACCOUNT_NUMBER_INVALID/);
    expect(formCode).toMatch(/EMAIL_INVALID/);
  });
});
