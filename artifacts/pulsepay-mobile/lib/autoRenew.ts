export const AUTO_RENEW_FREQUENCIES = ['weekly', 'every_2_weeks', 'every_3_weeks', 'monthly'] as const;

export type AutoRenewFrequency = (typeof AUTO_RENEW_FREQUENCIES)[number];

const INTERVAL_DAYS: Partial<Record<AutoRenewFrequency, number>> = {
  weekly: 7,
  every_2_weeks: 14,
  every_3_weeks: 21,
};

export type AutoRenewStartMode = 'now' | 'later';

export const AUTO_RENEW_SCHEDULABLE_KINDS = ['cable', 'electricity'] as const;

export type AutoRenewKind = (typeof AUTO_RENEW_SCHEDULABLE_KINDS)[number];

export interface AutoRenewPayload {
  name: string;
  amount: string;
  frequency: AutoRenewFrequency;
  nextPaymentDate: string;
  billerKind: AutoRenewKind;
  billerParams: Record<string, string>;
}

export function cadencePhrase(frequency: AutoRenewFrequency): string {
  switch (frequency) {
    case 'weekly':
      return 'every week';
    case 'every_2_weeks':
      return 'every 2 weeks';
    case 'every_3_weeks':
      return 'every 3 weeks';
    case 'monthly':
    default:
      return 'every month';
  }
}

export function cadenceShort(frequency: AutoRenewFrequency): string {
  return frequency === 'monthly' ? 'monthly' : cadencePhrase(frequency).replace('every week', 'weekly');
}

export function firstRenewalDate(from: Date, frequency: AutoRenewFrequency): Date {
  const d = new Date(from.getTime());

  const days = INTERVAL_DAYS[frequency];
  if (days !== undefined) {
    d.setDate(d.getDate() + days);
    return d;
  }
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + 1);
  const lastDayOfTargetMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDayOfTargetMonth));
  return d;
}

export function buildAutoRenewPayload(input: {
  billerKind: AutoRenewKind;
  name: string;
  amount: number;
  frequency: AutoRenewFrequency;
  params: Record<string, string | null | undefined>;
  purchasedAt?: Date;
  firstPaymentAt?: Date | null;
}): AutoRenewPayload | null {
  if (!Number.isFinite(input.amount) || input.amount <= 0) return null;
  const name = input.name.trim();
  if (!name) return null;

  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.params)) {
    const s = String(v ?? '').trim();
    if (s) params[k] = s;
  }

  if (!(AUTO_RENEW_SCHEDULABLE_KINDS as readonly string[]).includes(input.billerKind)) {
    return null;
  }

  const required: Record<AutoRenewKind, string[]> = {
    cable: ['provider', 'planName', 'smartcardNumber'],
    electricity: ['provider', 'meterNumber', 'meterType'],
  };
  for (const key of required[input.billerKind]) {
    if (!params[key]) return null;
  }

  return {
    name: name.slice(0, 120),
    amount: input.amount.toFixed(2),
    frequency: input.frequency,
    nextPaymentDate: (
      input.firstPaymentAt ?? firstRenewalDate(input.purchasedAt ?? new Date(), input.frequency)
    ).toISOString(),
    billerKind: input.billerKind,
    billerParams: params,
  };
}

export function describeFirstRenewal(from: Date, frequency: AutoRenewFrequency): string {
  const d = firstRenewalDate(from, frequency);
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'long',
    timeZone: 'Africa/Lagos',
  });
}

export function describeDate(date: Date): string {
  return date.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', timeZone: 'Africa/Lagos' });
}

export type AutoRenewSetupResult =
  | { ok: true }
  | { ok: false; reason: string };

export async function createAutoRenewSubscription(input: {
  payload: AutoRenewPayload;
  pin?: string;
  biometricAuthorization?: string;
  mintGrant: (amount: number, prompt: string) => Promise<string | null>;
  post: (body: Record<string, unknown>) => Promise<unknown>;
}): Promise<AutoRenewSetupResult> {
  const { payload, pin, mintGrant, post } = input;
  const amount = parseFloat(payload.amount);

  let biometricAuthorization: string | null = input.biometricAuthorization ?? null;
  if (!pin && !biometricAuthorization) {
    biometricAuthorization = await mintGrant(
      amount,
      'Confirm the repeating payment you just set up',
    );
    if (!biometricAuthorization) {
      return {
        ok: false,
        reason:
          'Your payment went through, but the repeat was not set up because it was not confirmed.',
      };
    }
  }

  try {
    await post({
      ...payload,
      ...(pin ? { pin } : {}),
      ...(biometricAuthorization ? { biometricAuthorization } : {}),
    });
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: 'Your payment went through, but we could not set up the repeat.',
    };
  }
}
