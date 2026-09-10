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
/**
 * The headline a CUSTOMER reads, on the screen that greets them when the app cannot start.
 *
 * ## Why these were rewritten
 *
 * They used to be the diagnosis itself — "This device has no internet connection", "The internet
 * works, but this app cannot reach PulsePay", "PulsePay answered, but with an error". Each is
 * accurate, and each reads like the output of a network tool rather than the front door of a bank.
 * A customer opening their wallet on a weak signal met a warning triangle and a sentence about
 * their device, which is not the tone anything else in the app takes.
 *
 * So the headline is now human and the DIAGNOSIS keeps its precision one line down, in
 * `explanationFor`, which is where somebody actually looking for a cause will read it. Nothing was
 * made vaguer to achieve that: the two strings together say exactly what the one string said.
 *
 * `healthy` keeps a plain confirmation, because that one is read inside /diagnostics by someone
 * who asked a direct question and wants a direct answer.
 *
 * ## Do not use this for the front door's `healthy` case
 *
 * The previous version of this note claimed `healthy` was "only ever read inside /diagnostics".
 * It was not — `app/index.tsx` called this for every verdict, which put "Connection to PulsePay
 * is working" at the top of a screen that was refusing to let the customer in. Use
 * `sessionRecoveryHeadlineFor` there; see its docblock.
 */
export function headlineFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
      return "You're offline";
    case 'ours_blocked':
      return "We can't connect right now";
    case 'ours_erroring':
      return 'PulsePay is having trouble';
    case 'healthy':
      return 'Connection to PulsePay is working';
    case 'unknown':
      return 'Something is not quite right';
  }
}

/**
 * The headline for the SESSION-RECOVERY screen — the front door, `app/index.tsx`.
 *
 * ## Why this exists at all
 *
 * `headlineFor` above says, of the `healthy` verdict: *"only ever read inside /diagnostics by
 * someone who asked a direct question"*. That was not true. `app/index.tsx` called `headlineFor`
 * for every verdict, so a customer whose transport was fine but whose session could not be
 * confirmed was shown an error screen — a cloud-off icon, a Try again button, a Sign in instead
 * link — under the words **"Connection to PulsePay is working"**, with "Your connection is fine"
 * underneath.
 *
 * Reported exactly as it reads: a screen announcing success while refusing to let anybody in. The
 * comment and its test both asserted the assumption rather than the behaviour, which is why no
 * assertion caught it.
 *
 * ## Why a separate function and not a rewritten string
 *
 * Because both headlines are correct, for different screens. Inside `/diagnostics` the customer
 * asked "is the connection working?" and "yes" is the answer. On the front door they asked to be
 * let into their account, and the connection is not the subject — it is the one thing that has
 * been ruled out. A single string cannot serve both without lying to one of them.
 *
 * Only `healthy` diverges. The other four verdicts describe a transport failure, which is the same
 * fact wherever it is read, so they delegate rather than being restated — a second copy of those
 * four is how the two screens would drift apart.
 */
export function sessionRecoveryHeadlineFor(verdict: Verdict): string {
  /*
   * Names what actually failed — loading the account — and leaves the cause to the line below,
   * which already says the connection is fine. Deliberately not "Something went wrong": the
   * probes DID find something out, and discarding it would waste the only evidence this screen
   * has. Deliberately not blaming the network either, because the network is the one thing the
   * probes just cleared.
   */
  if (verdict === 'healthy') return "We couldn't load your account";
  return headlineFor(verdict);
}

/**
 * Whether the front door may draw a "no connection" icon.
 *
 * The icon was `wifi-off` for `offline` and `cloud-off` for everything else, so the `healthy`
 * verdict — transport confirmed working — was illustrated with a crossed-out cloud. The picture
 * made the same claim the headline did, and was wrong in the same way.
 */
export function sessionRecoveryIconFor(verdict: Verdict | null): 'wifi-off' | 'cloud-off' | 'alert-circle' {
  if (verdict === 'offline') return 'wifi-off';
  if (verdict === 'healthy') return 'alert-circle';
  return 'cloud-off';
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

/**
 * What a CUSTOMER reads under the headline, as opposed to what an engineer reads.
 *
 * ## Why this is separate from `explanationFor`
 *
 * `explanationFor` is a diagnosis, and a good one: it names certificate pinning, DNS for the
 * domain, the API host, and it ends "Send this screen to support." That belongs on
 * /diagnostics — a screen somebody opens when they want a cause.
 *
 * It was also being shown on the front door. A customer who opened their wallet on a weak signal
 * was met with "Another site responded but PulsePay did not, and certificate pinning is ENABLED in
 * this build" — the output of a network tool, on the first screen of a bank. The headline had
 * already been made human; the paragraph under it had not, which is what was still being reported
 * as "not standard".
 *
 * So the customer gets one short sentence about what to do, the full diagnosis stays one tap away
 * behind "Why can't it connect?", and nothing is lost — the technical text is not softened, it is
 * moved to where it is useful.
 */
export function customerExplanationFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
      return 'Your phone has no internet connection at the moment. Turn mobile data or Wi-Fi on and try again.';
    case 'ours_blocked':
      // Deliberately does not speculate. From the customer's side "your network cannot reach us"
      // covers pinning, DNS and a blocking network alike, and none of the three is theirs to fix.
      return 'Your internet is working, but it cannot reach PulsePay from this network. Trying again usually clears it, or switch between Wi-Fi and mobile data.';
    case 'ours_erroring':
      return "This one is on us, not your connection. We're on it — please try again in a moment.";
    case 'healthy':
      return 'Your connection is fine. Try again, and if this keeps happening let us know.';
    case 'unknown':
      return 'We could not finish checking. Please try again.';
  }
}

/** One line per probe, for display and for pasting into a report. */
export function describeProbe(r: ProbeResult): string {
  if (r.outcome.ok) return `${r.label}: HTTP ${r.outcome.status} in ${r.outcome.ms}ms`;
  return `${r.label}: FAILED in ${r.outcome.ms}ms — ${r.outcome.errorName}: ${r.outcome.errorMessage}`;
}


/**
 * How old is the JavaScript this phone is running, in words.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this sentence exists
 *
 * A failure was chased for days from the wrong end. Backend deploys were verified from outside the
 * container; provider vends were verified directly against VTpass and all returned TRANSACTION
 * SUCCESSFUL. The app still did not work, so the reasonable conclusion was that the server was
 * lying about something.
 *
 * It was not. The phone was running JavaScript published the previous evening, and nothing in the
 * app could say so. `version` and `buildNumber` cannot: both come from the update manifest, so an
 * OTA replaces them — they describe the bundle's opinion of itself, not its age.
 *
 * Two independent ways to be frozen, neither of which reports an error anywhere:
 *
 *   - a build only receives updates published to ITS channel, and the `production` channel has
 *     never had one published to it, so a store build is stuck for ever on what it shipped with;
 *   - `runtimeVersion` is `nativeVersion`, so an update only reaches builds from the same version
 *     and versionCode.
 *
 * So this turns those facts into one line somebody can read without knowing what a channel is. It
 * is a verdict, not a data dump — the raw fields are on the screen underneath it.
 */
export function describeBundleAge(input: {
  updatesEnabled: boolean;
  runningEmbeddedBundle: boolean;
  updateChannel: string;
  bundleCreatedAt: string | null;
  now?: number;
}): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if (!input.updatesEnabled) {
    /*
     * A development client or Expo Go. Not a problem — but it must not read as "up to date", because
     * in this mode the JavaScript comes from whatever the developer is serving.
     */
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

  /*
   * Thresholds chosen from how this product actually ships rather than from a round number. Fixes
   * are published the same day they are merged, so anything over a day old means the phone is
   * definitely behind the server it is talking to — which is precisely the state that made a
   * backend look broken when it was not.
   */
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
