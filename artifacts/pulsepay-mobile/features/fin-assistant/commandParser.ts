import type { FinAssistantOption, FinPaymentKind } from './types';

export interface FinPaymentCommandOptions {
  networks: FinAssistantOption[];
  cableProviders: FinAssistantOption[];
  electricityProviders: FinAssistantOption[];
}

export interface ParsedFinPaymentCommand {
  kind: FinPaymentKind;
  amount?: number;
  accountNumber?: string;
  bankSearch?: string;
  phoneNumber?: string;
  network?: string;
  provider?: string;
  meterNumber?: string;
  meterType?: 'prepaid' | 'postpaid';
  smartcardNumber?: string;
}

const AMOUNT_TOKEN = String.raw`([\d,]+(?:\.\d{1,2})?\s*k?)`;

function normalise(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function findOption(text: string, options: FinAssistantOption[]): FinAssistantOption | undefined {
  const normalisedText = normalise(text);
  return [...options]
    .sort((left, right) => right.label.length - left.label.length)
    .find((option) => {
      const label = normalise(option.label);
      const id = normalise(option.id);
      return (label.length > 0 && normalisedText.includes(label)) ||
        (id.length > 0 && normalisedText.includes(id));
    });
}

function amountValue(value: string): number | undefined {
  const compact = value.replace(/,/g, '').trim();
  const multiplier = /k$/i.test(compact) ? 1000 : 1;
  const amount = Number(compact.replace(/k$/i, '')) * multiplier;
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
}

function findAmount(text: string, kind: FinPaymentKind): number | undefined {
  const markedAmount =
    text.match(new RegExp(`₦\\s*${AMOUNT_TOKEN}`, 'i')) ??
    text.match(new RegExp(`(?:^|\\s)(?:NGN|N)\\s*${AMOUNT_TOKEN}`, 'i')) ??
    text.match(new RegExp(`${AMOUNT_TOKEN}\\s*(?:naira|NGN)\\b`, 'i')) ??
    text.match(new RegExp(`\\bamount\\s*(?::|is|of)?\\s*(?:₦|NGN|N)?\\s*${AMOUNT_TOKEN}`, 'i'));
  if (markedAmount) {
    const value = markedAmount[1] ?? markedAmount[2];
    if (value) return amountValue(value);
  }

  if (kind === 'data') return undefined;

  const actionAmount = kind === 'transfer'
    ? text.match(new RegExp(`\\b(?:send|transfer)\\s+(?:me\\s+)?(?:₦\\s*)?${AMOUNT_TOKEN}\\b`, 'i'))
    : kind === 'airtime'
      ? text.match(new RegExp(`\\b(?:airtime|recharge|top\\s*-?\\s*up)(?:\\s+of)?\\s+(?:₦\\s*)?${AMOUNT_TOKEN}\\b`, 'i'))
      : text.match(new RegExp(`\\b(?:pay|buy|subscribe|renew)\\s+(?:₦\\s*)?${AMOUNT_TOKEN}\\s+(?:for\\s+)?(?:electricity|power|cable|tv|dstv|gotv|startimes)\\b`, 'i'));

  return actionAmount?.[1] ? amountValue(actionAmount[1]) : undefined;
}

function findPhoneNumber(text: string): string | undefined {
  const match = text.match(/(?:\+?234[\s()-]?\d{3}[\s()-]?\d{3}[\s()-]?\d{4}|0\d{3}[\s()-]?\d{3}[\s()-]?\d{4})/);
  if (!match) return undefined;
  const digits = match[0].replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('234')) return `0${digits.slice(3)}`;
  return digits.length === 11 && digits.startsWith('0') ? digits : undefined;
}

function findLabeledNumber(text: string, label: string): string | undefined {
  const match = text.match(
    new RegExp(`\\b(?:${label})\\s*(?:(?:number|no\\.?)\\s*)?(?:is\\s*)?[:#-]?\\s*(\\d[\\d\\s-]{8,24}\\d)\\b`, 'i'),
  );
  const digits = match?.[1]?.replace(/\D/g, '');
  return digits && digits.length >= 10 && digits.length <= 20 ? digits : undefined;
}

function findAccountNumber(text: string): string | undefined {
  const labeled = text.match(/\b(?:account|acct)(?:\s*(?:number|no\.?))?\s*[:#-]?\s*(\d{10})\b/i);
  return labeled?.[1] ?? text.match(/\bto\s+(\d{10})\b/i)?.[1];
}

function findBankSearch(text: string): string | undefined {
  const match = text.match(
    /\b(?:at|via|through)\s+(.+?)(?=\s+(?:account|acct|for|amount|on|to|and|with)\b|[₦\d]|$)/i,
  );
  const bank = match?.[1]?.replace(/[.,;:]+$/, '').trim();
  return bank && bank.length <= 40 ? bank : undefined;
}

export function parseFinPaymentCommand(
  input: string,
  options: FinPaymentCommandOptions,
): ParsedFinPaymentCommand | null {
  const text = input.trim();
  if (!text) return null;

  const cableProvider = findOption(text, options.cableProviders);
  const electricityProvider = findOption(text, options.electricityProviders);
  const network = findOption(text, options.networks);
  const normalisedText = normalise(text);

  let kind: FinPaymentKind | undefined;
  if (
    cableProvider ||
    /\b(cable|dstv|gotv|startimes|television|tv subscription)\b/i.test(text)
  ) {
    kind = 'cable';
  } else if (
    electricityProvider ||
    /\b(electricity|electric|meter|disco|prepaid|postpaid|power bill)\b/i.test(text)
  ) {
    kind = 'electricity';
  } else if (/\b(data|bundle|gb|mb)\b/i.test(text)) {
    kind = 'data';
  } else if (network || /\b(airtime|recharge|top\s*-?\s*up)\b/i.test(text)) {
    kind = 'airtime';
  } else if (/\b(transfer|send)\b/i.test(text)) {
    kind = 'transfer';
  }

  if (!kind) return null;

  const command: ParsedFinPaymentCommand = { kind };
  const amount = findAmount(text, kind);
  if (amount !== undefined) command.amount = amount;

  if (kind === 'transfer') {
    const accountNumber = findAccountNumber(text);
    if (accountNumber) command.accountNumber = accountNumber;
    const bankSearch = findBankSearch(text);
    if (bankSearch) command.bankSearch = bankSearch;
  } else if (kind === 'airtime' || kind === 'data') {
    const phoneNumber = findPhoneNumber(text);
    if (phoneNumber) command.phoneNumber = phoneNumber;
    if (network) command.network = network.id;
  } else if (kind === 'electricity') {
    if (electricityProvider) command.provider = electricityProvider.id;
    const meterNumber = findLabeledNumber(text, 'meter');
    if (meterNumber) command.meterNumber = meterNumber;
    const meterType = normalisedText.match(/\b(prepaid|postpaid)\b/)?.[1];
    if (meterType) command.meterType = meterType as 'prepaid' | 'postpaid';
  } else {
    if (cableProvider) command.provider = cableProvider.id;
    const smartcardNumber = findLabeledNumber(text, 'smart\\s*card|iuc');
    if (smartcardNumber) command.smartcardNumber = smartcardNumber;
  }

  return command;
}
