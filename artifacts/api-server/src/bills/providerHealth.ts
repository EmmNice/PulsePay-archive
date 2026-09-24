const FAILURE_THRESHOLD = Number.parseInt(process.env.BILL_BREAKER_THRESHOLD ?? "2", 10);

const COOLDOWN_MS = Number.parseInt(process.env.BILL_BREAKER_COOLDOWN_MS ?? "600000", 10);

export type BillOutcomeStatus = "delivered" | "pending" | "refunded" | "unconfigured";

interface Health {
  consecutiveFailures: number;
  openedAt: number | null;
  probing: boolean;
  lastFailureMessage?: string;
  lastOutcomeAt?: number;
  lastDeclineActor?: string;
}

const health = new Map<string, Health>();

function scopeKey(provider: string, kind?: string): string {
  return kind ? `${provider}@${kind}` : provider;
}

function entry(provider: string, kind?: string): Health {
  const key = scopeKey(provider, kind);
  let h = health.get(key);
  if (!h) {
    h = { consecutiveFailures: 0, openedAt: null, probing: false };
    health.set(key, h);
  }
  return h;
}

function scopesOf(provider: string): Health[] {
  const out: Health[] = [];
  for (const [key, h] of health) {
    if (key === provider || key.startsWith(`${provider}@`)) out.push(h);
  }
  return out;
}

export function resetBillProviderHealth(): void {
  health.clear();
}

export function recordBillOutcome(
  provider: string,
  status: BillOutcomeStatus,
  message?: string,
  opts: {
    indeterminate?: boolean;
    kind?: string;
    actorKey?: string;
  } = {},
): void {
  const h = entry(provider, opts.kind);
  h.lastOutcomeAt = Date.now();
  h.probing = false;

  if (status === "unconfigured") return;

  if (status === "pending" && opts.indeterminate) {
    h.consecutiveFailures = Math.max(h.consecutiveFailures + 1, FAILURE_THRESHOLD);
    h.lastFailureMessage = message ?? "no response (timeout)";
    const reopening = h.openedAt !== null;
    h.openedAt = Date.now();
    if (!reopening) {
      console.warn(
        `[BillHealth] ${provider} did not answer a vend within its timeout — shunning it for ` +
          `${Math.round(COOLDOWN_MS / 1000)}s so the chain starts at the next provider. A timeout is ` +
          `never customer-specific, so there is nothing to gain from waiting for a second one.`,
      );
    }
    return;
  }

  if (status === "delivered" || status === "pending") {
    if (h.openedAt !== null) {
      console.log(`[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} recovered — breaker closed`);
    }
    h.consecutiveFailures = 0;
    h.openedAt = null;
    h.lastFailureMessage = undefined;
    h.lastDeclineActor = undefined;
    return;
  }

  if (opts.actorKey && h.lastDeclineActor === opts.actorKey) {
    h.lastFailureMessage = message;
    console.log(
      `[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} declined again for the same ` +
        `customer — not counted toward the breaker. A repeat from one customer is one data point, ` +
        `usually a detail they are getting wrong, not a provider fault. Last: ${message ?? "(none)"}`,
    );
    return;
  }

  h.consecutiveFailures += 1;
  h.lastFailureMessage = message;
  if (opts.actorKey) h.lastDeclineActor = opts.actorKey;
  if (h.consecutiveFailures >= FAILURE_THRESHOLD) {
    const reopening = h.openedAt !== null;
    h.openedAt = Date.now();
    if (reopening) return;
    console.warn(
      `[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} failed ${h.consecutiveFailures} ` +
        `vends in a row for different customers — shunning it for ` +
        `${Math.round(COOLDOWN_MS / 1000)}s so the chain starts at the next provider. ` +
        `Last failure: ${message ?? "(no message)"}`,
    );
  }
}

export function isBillProviderShunned(provider: string, kind?: string): boolean {
  const h = health.get(scopeKey(provider, kind));
  if (!h || h.openedAt === null) return false;

  if (Date.now() - h.openedAt >= COOLDOWN_MS) {
    if (!h.probing) {
      h.probing = true;
      console.log(`[BillHealth] ${provider} cooldown elapsed — allowing one probe vend`);
      return false;
    }
    return true;
  }
  return true;
}

export function isBillProviderUsable(
  provider: string,
  chain: readonly string[],
  credentialed: (name: string) => boolean,
  kind?: string,
): boolean {
  if (!credentialed(provider)) return false;
  if (!isBillProviderShunned(provider, kind)) return true;

  const alternative = chain.some(
    (other) => other !== provider && credentialed(other) && !isBillProviderShunned(other, kind),
  );
  if (!alternative) {
    console.warn(
      `[BillHealth] ${provider} is unhealthy but no alternative provider is usable — asking it ` +
        `anyway, because failing at a provider is better than refusing to try.`,
    );
    return true;
  }
  return false;
}

export function isBillProviderShunnedForAnyKind(provider: string): boolean {
  return scopesOf(provider).some(
    (h) => h.openedAt !== null && Date.now() - h.openedAt < COOLDOWN_MS,
  );
}

export function billProviderHealthSnapshot(): Record<
  string,
  { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
> {
  const out: Record<
    string,
    { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
  > = {};
  for (const [provider, h] of health) {
    out[provider] = {
      healthy: h.openedAt === null,
      consecutiveFailures: h.consecutiveFailures,
      shunnedForMs: h.openedAt === null ? null : Math.max(0, COOLDOWN_MS - (Date.now() - h.openedAt)),
      ...(h.lastFailureMessage ? { lastFailure: h.lastFailureMessage } : {}),
    };
  }
  return out;
}

export function buildBillsRoutingSnapshot(
  chain: readonly string[],
  credentialed: (name: string) => boolean,
): {
  chain: string[];
  configured: string[];
  health: ReturnType<typeof billProviderHealthSnapshot>;
  wouldRouteTo: string | null;
} {
  const usable = chain.filter(
    (p) => credentialed(p) && !isBillProviderShunnedForAnyKind(p),
  );
  return {
    chain: [...chain],
    configured: chain.filter(credentialed),
    health: billProviderHealthSnapshot(),
    wouldRouteTo: usable[0] ?? null,
  };
}
