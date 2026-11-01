import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const HUB = read('app/support/index.tsx');
const MESSAGES = read('app/support/messages.tsx');
const CREATE = read('app/support/create.tsx');
const LAYOUT = read('app/support/_layout.tsx');

describe('the support hub is laid out like Kuda', () => {
  it('greets the customer and asks how we can help', () => {
    expect(HUB).toContain('How can we help?');
    expect(HUB).toContain("user?.firstName || 'there'");
  });
  it('offers Messages, Cases, FAQs, a message to us and help links with a search', () => {
    for (const id of ['help-messages', 'help-cases', 'help-faqs', 'help-chat', 'help-search']) expect(HUB).toContain(`testID="${id}"`);
    expect(HUB).toContain("router.push('/support/messages')");
    expect(HUB).toContain("router.push('/support/tickets')");
    expect(HUB).toContain("router.push('/support/faqs')");
    expect(HUB).toContain("router.push('/support/chat')");
  });
  it('reports a payment from the payment itself', () => {
    expect(HUB).toContain("title: 'Report a transaction', route: '/transactions'");
  });
  it('puts Cases between Messages and FAQs', () => {
    const messages = HUB.indexOf('testID="help-messages"');
    const cases = HUB.indexOf('testID="help-cases"');
    const faqs = HUB.indexOf('testID="help-faqs"');
    expect(messages).toBeLessThan(cases);
    expect(cases).toBeLessThan(faqs);
  });
  it('shows the open-case count on Cases from the shared tickets cache', () => {
    expect(HUB).toContain("queryKey: ['support', 'tickets']");
    expect(HUB).toContain('partitionTickets(');
  });
  it('only offers Call us when a support number is configured', () => {
    expect(HUB).toMatch(/SUPPORT_PHONE \? \(/);
  });
  it('no longer carries the old support centre', () => {
    for (const gone of ['support-topic-', 'My feedback', 'Help you may need', 'support-live-chat']) expect(HUB).not.toContain(gone);
  });
});

describe('Messages lists chats only, newest first', () => {
  it('reads chats and opens each one, leaving cases to their own list', () => {
    expect(MESSAGES).toContain("'/api/support/chat/sessions'");
    expect(MESSAGES).not.toContain("'/api/support/tickets'");
    expect(MESSAGES).toContain("pathname: '/support/chat', params: { session: String(s.id) }");
    expect(MESSAGES).not.toContain("pathname: '/support/[reference]'");
  });
  it('has a button to start a new chat', () => {
    expect(MESSAGES).toContain('testID="messages-new-chat"');
  });
});

describe('the report form', () => {
  it('honours a preset category and the transaction it came from', () => {
    expect(CREATE).toContain('category: presetCategory');
    expect(CREATE).toContain('transactionId');
  });
});

describe('every support screen is registered', () => {
  for (const name of ['index', 'faqs', 'messages', 'chat', 'create', 'tickets', '[reference]']) {
    it(name, () => expect(LAYOUT).toContain(`name="${name}"`));
  }
});
