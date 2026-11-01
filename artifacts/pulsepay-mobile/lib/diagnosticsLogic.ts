export type ProbeOutcome =
  | { ok: true; status: number; ms: number }
  | { ok: false; ms: number; errorName: string; errorMessage: string };

export interface ProbeResult {
  label: string;
  url: string;
  isOurs: boolean;
  outcome: ProbeOutcome;
}

export type Verdict =
  | 'offline'
  | 'ours_blocked'
  | 'ours_erroring'
  /** PulsePay did not answer in time: the network is slow (2G/3G, weak signal), not blocked. */
  | 'slow'
  | 'healthy'
  | 'unknown';

export function classify(results: readonly ProbeResult[]): Verdict {
  if (results.length === 0) return 'unknown';

  const ours = results.filter((r) => r.isOurs);
  const neutral = results.filter((r) => !r.isOurs);
  if (ours.length === 0) return 'unknown';

  const oursReachable = ours.filter((r) => r.outcome.ok);
  const neutralReachable = neutral.filter((r) => r.outcome.ok);

  // Ran out of time rather than being refused: a slow network, which the app can wait out.
  if (oursReachable.length === 0 && ours.some((r) => isTimeout(r.outcome))) return 'slow';

  if (oursReachable.length === 0 && neutral.length > 0 && neutralReachable.length === 0) {
    return 'offline';
  }

  if (oursReachable.length === 0) return 'ours_blocked';

  if (oursReachable.every((r) => r.outcome.ok && (r.outcome.status < 200 || r.outcome.status >= 400))) {
    return 'ours_erroring';
  }

  return 'healthy';
}

export function isTimeout(outcome: ProbeOutcome): boolean {
  return !outcome.ok && (outcome.errorName === 'AbortError' || outcome.errorName === 'TimeoutError');
}

export function headlineFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
      return "You're offline";
    case 'ours_blocked':
      return "We can't connect right now";
    case 'ours_erroring':
      return 'PulsePay is having trouble';
    case 'slow':
      return 'Your connection is slow';
    case 'healthy':
      return 'Connection to PulsePay is working';
    case 'unknown':
      return 'Something is not quite right';
  }
}

export function sessionRecoveryHeadlineFor(verdict: Verdict): string {
  void verdict;
  return SESSION_RECOVERY_TITLE;
}

export const SESSION_RECOVERY_TITLE = 'Unable to load account';

export const SESSION_RECOVERY_BODY =
  "We couldn't reach your account just now. Check that you're connected to the internet, then tap Retry.";

export function sessionRecoveryBodyFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
    case 'unknown':
      return SESSION_RECOVERY_BODY;
    case 'ours_blocked':
      return 'Your internet is working, but this network can’t reach PulsePay. Try switching between Wi-Fi and mobile data.';
    case 'ours_erroring':
      return "Something went wrong on our side, not with your connection. Please try again in a moment.";
    case 'slow':
      return 'Your network is slow right now, so your account is taking longer to load. We will keep trying on our own.';
    case 'healthy':
      return "We're having trouble on our side loading your account. Please try again shortly.";
  }
}

export function sessionRecoveryIconFor(verdict: Verdict | null): 'wifi' | 'wifi-off' | 'cloud-off' | 'alert-circle' {
  if (verdict === 'offline') return 'wifi-off';
  if (verdict === 'slow') return 'wifi';
  if (verdict === 'healthy') return 'alert-circle';
  return 'cloud-off';
}

export function explanationFor(verdict: Verdict, pinningEnabled: boolean): string {
  switch (verdict) {
    case 'offline':
      return 'No endpoint responded, including one outside PulsePay. Check mobile data or Wi-Fi and try again.';
    case 'ours_blocked':
      return pinningEnabled
        ? 'Another site responded but PulsePay did not, and certificate pinning is ENABLED in this build. ' +
            'That is the most likely cause: pinning refuses the connection when the server\'s certificate ' +
            'changes, which happens without warning on managed hosting. Send this screen to support.'
        : 'Another site responded but PulsePay did not, and certificate pinning is off — so this is not ' +
            'pinning. It points at DNS for pulsepay.com.ng, a network that blocks it, or the API host ' +
            'below being wrong. Send this screen to support.';
    case 'ours_erroring':
      return 'The connection reached PulsePay, so this is not a network problem. The status code below is what to report.';
    case 'slow':
      return 'PulsePay did not answer within the time limit. The network is slow (weak signal, 2G/3G) rather than blocked.';
    case 'healthy':
      return 'The transport layer is fine. If the app still shows an error, the cause is above the network — send this screen to support.';
    case 'unknown':
      return 'The checks did not finish. Try again, and send this screen to support if it keeps happening.';
  }
}

export function describeProbe(r: ProbeResult): string {
  if (r.outcome.ok) return `${r.label}: HTTP ${r.outcome.status} in ${r.outcome.ms}ms`;
  return `${r.label}: FAILED in ${r.outcome.ms}ms — ${r.outcome.errorName}: ${r.outcome.errorMessage}`;
}

export function describeBundleAge(input: {
  updatesEnabled: boolean;
  runningEmbeddedBundle: boolean;
  updateChannel: string;
  bundleCreatedAt: string | null;
  now?: number;
}): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if (!input.updatesEnabled) {
    return {
      text: 'Over-the-air updates are off for this build (development). The code comes from the dev server, not from Expo.',
      tone: 'warn',
    };
  }

  if (input.runningEmbeddedBundle || !input.bundleCreatedAt) {
    return {
      text:
        `No over-the-air update has ever been applied — this is the code compiled into the app ` +
        `itself. If nothing has been published to the "${input.updateChannel}" channel, it will ` +
        `stay that way until a new app is installed.`,
      tone: 'bad',
    };
  }

  const created = Date.parse(input.bundleCreatedAt);
  if (!Number.isFinite(created)) {
    return { text: 'The running bundle does not report a publish date.', tone: 'warn' };
  }

  const ageMs = (input.now ?? Date.now()) - created;
  const hours = Math.floor(ageMs / 3_600_000);
  const days = Math.floor(hours / 24);

  if (days >= 1) {
    return {
      text:
        `This app is running JavaScript published ${days} day${days === 1 ? '' : 's'} ago, on the ` +
        `"${input.updateChannel}" channel. Anything fixed since then is not in it. Close the app ` +
        `completely and reopen it twice to pick up a newer version.`,
      tone: 'bad',
    };
  }
  if (hours >= 2) {
    return {
      text:
        `Running JavaScript published ${hours} hours ago on the "${input.updateChannel}" channel. ` +
        `Close and reopen the app twice if a fix was shipped more recently than that.`,
      tone: 'warn',
    };
  }
  return {
    text: `Up to date — running JavaScript published less than 2 hours ago on "${input.updateChannel}".`,
    tone: 'ok',
  };
}
