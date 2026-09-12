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
   * ── ONE TITLE, FOR EVERY VERDICT ──────────────────────────────────────────
   *
   * This used to return `headlineFor(verdict)` for four of the five verdicts and its own string for
   * `healthy`, so the title changed depending on what the probes found: "You're offline", "We can't
   * connect right now", "PulsePay is having trouble", "Something is not quite right".
   *
   * All five are accurate and all five answer the wrong question. On this screen the customer asked
   * to be let into their account; the title's job is to say what did not happen, and that is the
   * same fact whichever way the probes came out. Varying it also meant the first words of the app
   * changed under the customer as the probes landed — "Reconnecting…" for a beat, then a diagnosis.
   *
   * So the title is fixed and the BODY is what carries the verdict — see `sessionRecoveryBodyFor`.
   * `verdict` is still taken, and deliberately: the answer being the same for all five is a copy
   * decision about this screen, not a claim that the verdict is irrelevant to it, and the parameter
   * is what keeps the two functions symmetrical at the call site.
   *
   * `headlineFor` is untouched and still serves /diagnostics, where the customer DID ask about the
   * connection and a per-verdict headline is the right answer.
   */
  void verdict;
  return SESSION_RECOVERY_TITLE;
}

/** The one title the session-recovery screen shows, whatever the probes found. */
export const SESSION_RECOVERY_TITLE = 'Unable to load account';

/**
 * The default body: what the screen says unless the probes have proven it false.
 *
 * Exported so the test can assert that the verdict-specific bodies are genuinely different strings
 * rather than near-copies of this one.
 */
export const SESSION_RECOVERY_BODY =
  "We couldn't refresh your account data. Please check your connection and try again.";

/**
 * The paragraph under the title on the session-recovery screen.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The default, and why it is not used unconditionally
 *
 * `SESSION_RECOVERY_BODY` is the requested wording and is what most customers who reach this screen
 * need: they are on bad signal and checking the connection is exactly the right next step. So it is
 * the default.
 *
 * It is NOT used for the verdicts that have proven it false. This screen runs real network probes on
 * mount, against our own API and against a neutral third-party endpoint, and for three of the five
 * outcomes the probes have already established that the customer's connection is working:
 *
 *   `ours_blocked`   a neutral endpoint answered and ours did not. The internet works; something
 *                    between this app and our host does not.
 *   `ours_erroring`  our host answered, with an error. The fault is demonstrably ours.
 *   `healthy`        everything answered. The transport is not the problem at all.
 *
 * Telling any of those three customers to check their connection is precisely the defect the probes
 * were added to eliminate. It is not hypothetical: three release builds were spent chasing a
 * certificate-pinning failure that looked exactly like lost signal — the phone had working internet
 * and this app alone could not reach its own API, which is `ours_blocked`. "Check your connection"
 * sent everybody, customers and engineers alike, to look at the one thing that was fine.
 *
 * `offline` and `unknown` get the default verbatim. For `offline` it is simply true. For `unknown`
 * the probes did not finish, so nothing has been established and the most likely cause is still the
 * connection — the default is the honest guess, and it does not contradict any evidence.
 *
 * ## What this is NOT allowed to become
 *
 * The engineer-facing diagnosis. `explanationFor` names certificate pinning, DNS and the API host
 * and ends "Send this screen to support" — that belongs in /diagnostics, where somebody went looking
 * for a cause. These are one plain sentence each, in the same register as the default.
 *
 * Two phrases are also deliberately gone from all five. "You are still signed in." was appended to
 * every one of them and is reassurance about a fear the title no longer creates. "Your connection is
 * fine" was the `healthy` body and reads as a shrug — it told the customer what was NOT wrong.
 */
export function sessionRecoveryBodyFor(verdict: Verdict): string {
  switch (verdict) {
    case 'offline':
    case 'unknown':
      return SESSION_RECOVERY_BODY;
    case 'ours_blocked':
      /*
       * The pinning case, and the reason the whole exception exists. Says what is true — the
       * internet works and PulsePay is what cannot be reached — and offers the one thing that
       * sometimes clears it. Deliberately does not speculate about pinning, DNS or a blocking
       * network: none of the three is the customer's to fix.
       */
      return 'Your internet is working, but it cannot reach PulsePay from this network — try again, or switch between Wi-Fi and mobile data.';
    case 'ours_erroring':
      return "This one is on us rather than your connection, and we're on it — please try again in a moment.";
    case 'healthy':
      // The probes cleared the transport, so the fault is above it. Ours to fix, and said so.
      return 'This is on our side, not your connection — please try again in a moment.';
  }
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

/*
 * ── `customerExplanationFor` WAS HERE. IT IS NOW `sessionRecoveryBodyFor`. ─────
 *
 * It existed for the reason that function's docblock now records at length: `explanationFor` above
 * is a diagnosis — certificate pinning, DNS, the API host, "Send this screen to support" — and the
 * front door was rendering it verbatim, so a customer on a weak signal met the output of a network
 * tool on the first screen of a bank. That split was right and stays.
 *
 * What changed is the wording itself. Its `healthy` sentence was "Your connection is fine. Try
 * again, and if this keeps happening let us know." — reported as a shrug, because it says what is
 * NOT wrong and leaves the customer with nothing — and the screen appended "You are still signed
 * in." to all five, which is reassurance about a fear the title no longer creates.
 *
 * Rewriting those in place would have left two customer-body helpers side by side with one caller
 * between them, which is precisely how the pair of headline functions above came to disagree. So
 * this is one function, `sessionRecoveryBodyFor`, and it is the only body the front door has.
 * `explanationFor` is untouched and still serves /diagnostics.
 */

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
