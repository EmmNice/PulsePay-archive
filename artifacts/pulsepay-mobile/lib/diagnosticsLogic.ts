/**
 * lib/diagnosticsLogic.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Turning a set of connectivity probes into one sentence a person can act on.
 *
 * ## Why this exists
 *
 * Three builds were shipped chasing a launch failure that the app could see and we could
 * not. Each round cost a 15-minute build, a 66 MB download over mobile data, an uninstall
 * and a reinstall — and produced one screenshot saying "Network request failed", which is
 * the same message for a dozen unrelated causes: no signal, DNS, a certificate the app
 * refuses, a wrong API host, a captive portal, a server that is genuinely down.
 *
 * The device is the only place that knows which one it is. So it should say so, on screen,
 * where somebody can photograph it — rather than requiring a laptop, a USB cable and
 * `adb logcat`, which a customer will never have.
 *
 * ## The distinction that actually matters
 *
 * "The phone has no internet" and "the phone has internet but cannot reach PulsePay
 * specifically" look identical to a customer and mean completely different things to us.
 * The second one is the shape of every failure we have hit today: certificate pinning
 * rejecting a rotated CA, and before that a first-frame crash. Separating them is the
 * single most useful thing this module does, and it is why a neutral third-party endpoint
 * is probed alongside our own.
 */

export type ProbeOutcome =
  | { ok: true; status: number; ms: number }
  | { ok: false; ms: number; errorName: string; errorMessage: string };

export interface ProbeResult {
  label: string;
  url: string;
  /** True when this target is PulsePay's own API rather than a neutral reference. */
  isOurs: boolean;
  outcome: ProbeOutcome;
}

export type Verdict =
  /** Nothing reachable — the device has no working internet connection. */
  | 'offline'
  /** The internet works, but our host does not. This is the interesting one. */
  | 'ours_blocked'
  /** Our host answered but with an error status. */
  | 'ours_erroring'
  /** Everything answered. The failure is above the transport layer. */
  | 'healthy'
  /** Not enough probes completed to say anything. */
  | 'unknown';

/**
 * Classify a set of probe results.
 *
 * Deliberately conservative about `healthy`: it requires our own host to have answered
 * with a 2xx. A diagnostic that says "everything is fine" while the customer is staring at
 * an error screen is worse than one that admits it does not know.
 */
export function classify(results: readonly ProbeResult[]): Verdict {
  if (results.length === 0) return 'unknown';

  const ours = results.filter((r) => r.isOurs);
  const neutral = results.filter((r) => !r.isOurs);
  if (ours.length === 0) return 'unknown';

  const oursReachable = ours.filter((r) => r.outcome.ok);
  const neutralReachable = neutral.filter((r) => r.outcome.ok);

  // Nothing at all answered, including a neutral endpoint: the device is offline.
  if (oursReachable.length === 0 && neutral.length > 0 && neutralReachable.length === 0) {
    return 'offline';
  }

  /*
   * Our host did not answer while something else did. The transport to US specifically is
   * broken — which is what certificate pinning, a wrong API host, or DNS for our domain
   * looks like, and what a general loss of signal does NOT look like.
   */
  if (oursReachable.length === 0) return 'ours_blocked';

  // Answered, but not with a success status.
  if (oursReachable.every((r) => r.outcome.ok && (r.outcome.status < 200 || r.outcome.status >= 400))) {
    return 'ours_erroring';
  }

  return 'healthy';
}

/** The headline a person reads, matched to the verdict. */
export function headlineFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
      return 'This device has no internet connection';
    case 'ours_blocked':
      return 'The internet works, but this app cannot reach PulsePay';
    case 'ours_erroring':
      return 'PulsePay answered, but with an error';
    case 'healthy':
      return 'Connection to PulsePay is working';
    case 'unknown':
      return 'Could not complete the checks';
  }
}

/**
 * What to do about it, in plain words.
 *
 * `ours_blocked` names certificate pinning first, because it is the cause that has actually
 * occurred here and the one a customer can neither see nor work around.
 */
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
    case 'healthy':
      return 'The transport layer is fine. If the app still shows an error, the cause is above the network — send this screen to support.';
    case 'unknown':
      return 'The checks did not finish. Try again, and send this screen to support if it keeps happening.';
  }
}

/** One line per probe, for display and for pasting into a report. */
export function describeProbe(r: ProbeResult): string {
  if (r.outcome.ok) return `${r.label}: HTTP ${r.outcome.status} in ${r.outcome.ms}ms`;
  return `${r.label}: FAILED in ${r.outcome.ms}ms — ${r.outcome.errorName}: ${r.outcome.errorMessage}`;
}
