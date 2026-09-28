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
    expect(fs.existsSync(path.resolve(__dirname, '../../components/HandoffForm.tsx'))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../../components/TalkToHumanSheet.tsx'))).toBe(false);
  });

  it('leaves no reference to it on the chat screen', () => {
    expect(chatCode).not.toMatch(/HandoffForm/);
    expect(chatCode).not.toMatch(/appendHandoffForm/);
    expect(chatCode).not.toMatch(/handoffResult/);
    expect(chatCode).not.toMatch(/buildTranscript/);
    expect(chatCode).not.toMatch(/handoffVisible/);
  });

  it('no longer builds a transcript to hand over', () => {
    expect(chatCode).not.toMatch(/Customer: /);
    expect(chatCode).not.toMatch(/PulsePay Support: /);
  });
});

describe('the customer cannot summon a person themselves', () => {
  // Escalation is the assistant's decision, made from the reply it returns server-side (the
  // [HANDOVER] sentinel). Every customer-initiated path is gone: no button, no typed-intent trigger.
  it('has no "Talk to a person" affordance anywhere on the screen', () => {
    expect(chat).not.toMatch(/button-request-agent/);
    expect(chat).not.toMatch(/button-handoff-from-unavailable/);
    expect(chat).not.toMatch(/Talk to a person/);
  });

  it('does not escalate based on what the customer typed', () => {
    expect(chatCode).not.toMatch(/wantsHuman/);
    expect(chatCode).not.toMatch(/requestAgent/);
  });

  it('the send handler only sends, and lets the server decide on a person', () => {
    expect(chatCode).toMatch(/await send\(text\);/);
    expect(chatCode).not.toMatch(/if \(wantsHuman/);
  });

  it('the hook exposes no requestAgent for the screen to call', () => {
    expect(hookCode).not.toMatch(/requestAgent/);
  });
});

describe('an agent is a distinct voice in the thread', () => {
  it('renders an agent turn differently from the assistant', () => {
    expect(chatCode).toMatch(/item\.author === 'agent'/);
    expect(chatCode).toMatch(/authorName/);
  });

  it('renders a system line as a state change, not as a participant', () => {
    expect(chatCode).toMatch(/item\.author === 'system'/);
    expect(chatCode).toMatch(/styles\.systemText/);
  });

  it('never shows the agent their real name from the server', () => {
    expect(chatCode).toMatch(/authorName \?\? 'PulsePay Support'/);
  });
});

describe('the conversation survives leaving the screen', () => {
  it('holds no message array of its own', () => {
    expect(chatCode).not.toMatch(/useState<ChatMessage\[\]>/);
    expect(chatCode).toMatch(/useLiveChat\(\)/);
  });

  it('keys rows by the server sequence, not a local timestamp', () => {
    expect(chatCode).toMatch(/keyExtractor=\{\(m\) => String\(m\.seq\)\}/);
    expect(chatCode).not.toMatch(/\$\{Date\.now\(\)\}/);
  });

  it('merges by seq so a duplicate delivery is not a duplicate bubble', () => {
    const absorb = hookCode.slice(hookCode.indexOf('const absorb'));
    expect(absorb.slice(0, 600)).toMatch(/new Map\(prev\.map\(\(m\) => \[m\.seq, m\]\)\)/);
    expect(absorb.slice(0, 600)).toMatch(/sort\(\(a, b\) => a\.seq - b\.seq\)/);
  });

  it('lists past conversations, including closed ones', () => {
    expect(chat).toMatch(/chat-history-panel/);
    expect(chatCode).toMatch(/openSession/);
    expect(hookCode).toMatch(/refreshSessions/);
  });
});

describe('closing is terminal', () => {
  it('removes the composer instead of disabling it', () => {
    expect(chat).toMatch(/chat-closed-bar/);
    expect(chat).toMatch(/button-start-new-chat/);
    const closedBranch = chatCode.slice(chatCode.indexOf('{closed ? ('));
    expect(closedBranch.slice(0, 900)).not.toMatch(/<TextInput/);
  });

  it('the send handler refuses on a closed thread even if a composer were rendered', () => {
    expect(chatCode).toMatch(/if \(!text \|\| sending \|\| closed\) return;/);
  });
});
