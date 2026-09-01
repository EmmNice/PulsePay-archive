/**
 * App-hardening: certificate pinning and compromised-device detection.
 *
 * Two independent defences, both aimed at the same threat model — a device or
 * network PulsePay does not control sitting between the app and its own API:
 *
 *   1. **SSL public-key pinning.** The app will only complete a TLS handshake
 *      with pulsepay.com.ng if the certificate chain contains one of a small,
 *      hard-coded set of public keys. A corporate proxy, a rooted-device MitM
 *      tool, or a malicious Wi-Fi hotspot presenting a certificate from ANY
 *      publicly trusted CA — which is exactly what those tools do, and exactly
 *      what defeats plain HTTPS — is refused, because that certificate's public
 *      key is not one of ours.
 *   2. **Root/jailbreak detection.** A rooted Android device or a jailbroken
 *      iPhone has removed the OS sandboxing that everything else in this app
 *      relies on — the Keychain / Android Keystore promises `secureStorage.ts`
 *      and `biometricPinAuth.ts` make, the assumption that this app's memory is
 *      not another app's to read, the assumption that the OS biometric prompt
 *      cannot be faked from outside the app. None of those promises hold on a
 *      compromised device, so the app refuses to run rather than pretend they do.
 *
 * ## Why pin the intermediate CA, not the leaf certificate
 *
 * The leaf certificate for pulsepay.com.ng is issued by Let's Encrypt and
 * renews automatically roughly every 60–90 days, with a NEW key each time.
 * Pinning it would mean the app breaks itself on every renewal until an app
 * store update ships — bricking the banking app on a schedule the certificate
 * authority controls, not us.
 *
 * The intermediate CA that signs it changes far less often (years, not months),
 * so that is what is pinned, with the root CA's key pinned too as the required
 * second pin (iOS refuses a single-pin configuration) and as a backstop if the
 * intermediate itself is ever rotated by the CA. `EXPIRES` is set so pinning
 * safely disables itself — falling back to ordinary certificate validation,
 * never to "trust anything" — well before the pinned intermediate's own
 * certificate expires, rather than pinning silently outliving its own basis.
 *
 * ## What this is NOT
 *
 * Not a substitute for the transaction-PIN gate or biometric payment
 * authorisation. Pinning stops an attacker from reading or altering traffic in
 * transit; it says nothing about whether a request is one the account holder
 * intended. Root detection stops the app running on a device whose OS
 * guarantees are already broken; it is not itself an authorisation check.
 * Both are refusals to operate under conditions the rest of the security model
 * assumes away — they narrow the cases the other controls have to reason about.
 */
import { Platform } from "react-native";

/**
 * SHA-256 hash of the Subject Public Key Info, base64-encoded, for the
 * certificates in pulsepay.com.ng's chain — extracted from a live TLS
 * handshake against the production host, not invented.
 *
 * Two entries because iOS's TrustKit backend requires at least two pins per
 * domain (a single pin with no fallback is refused outright), and because a
 * second pin is what makes an intermediate ROTATION survivable: if Let's
 * Encrypt reissues under a different intermediate whose root is still ISRG
 * Root X1, the root pin still matches and the app keeps working without an
 * emergency release.
 */
const PULSEPAY_PUBLIC_KEY_HASHES = [
  // ── Google Trust Services, the chain served from 2026-09-01 ──────────────────
  /** Issuing intermediate, CN "WE1" (EC P-256), expires 2029-02-20. */
  "kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=",
  /** CN "GTS Root R4" (EC P-384), expires 2028-01-28. */
  "mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=",

  // ── Let's Encrypt, the chain served until 2026-09-01 ────────────────────────
  // Retained so a device that reaches an edge still serving the previous
  // certificate is not locked out during a staggered rollout.
  /** CN "YR2". */
  "nWN7PSep5XDQdge5zK24CnCRXHr3KvzhKEGxsdqCX9E=",
  /** CN "Root YR". */
  "fk6IOKit1ild5647BH06ujSIq5XbCgqlbYl6ANhhi88=",
  /** ISRG Root X1. */
  "C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=",
] as const;

/**
 * Is pinning ENFORCED? Off unless explicitly switched on. This is the important part.
 *
 * ## Why a banking app ships with certificate pinning disabled
 *
 * Not because pinning is worthless. Because pinning a certificate we do not control is a
 * scheduled outage, and this has now been demonstrated twice on this app inside one day:
 *
 * 1. The pin set was wrong from the start — the "issuing intermediate" constant matched no
 *    certificate in the chain at all, leaving the app effectively single-pinned on a root
 *    that newer Android trust stores never reach.
 * 2. Then, on 2026-09-01 at 06:42 UTC, the certificate for pulsepay.com.ng was reissued by
 *    a DIFFERENT CERTIFICATE AUTHORITY. It went from Let's Encrypt
 *    (leaf → YR2 → Root YR → ISRG Root X1, RSA) to Google Trust Services
 *    (leaf → WE1 → GTS Root R4, EC P-256). Not one pinned key survived. Every HTTPS
 *    request from the app failed instantly, and customers could not sign in — including,
 *    by definition, the crash report that would have explained it, because that travels
 *    over the same pinned host.
 *
 * `pulsepay.com.ng` is served by Railway, which provisions and renews its certificate
 * automatically. We do not choose the CA, are not notified of a change, and cannot pin a
 * key we will not be told about. A hard-coded pin set against that host is a device that
 * bricks the app whenever the platform decides to rotate — and recovery requires shipping
 * a new binary to every handset, which for a sideloaded APK means every customer manually
 * reinstalling. The file's own header warned about "bricking the banking app on a schedule
 * the certificate authority controls, not us". That is exactly what happened.
 *
 * ## What still protects the connection
 *
 * Ordinary certificate validation, which is real TLS and is what every bank's web app
 * relies on. On top of that this app already has HMAC request signing, so a party who
 * broke TLS still could not forge or tamper with a request; session cookies are
 * `Secure`/`HttpOnly`; and money movement additionally requires the transaction PIN or a
 * biometric grant. Pinning hardened an already-authenticated, already-encrypted,
 * already-signed channel. Losing it narrows defence in depth; losing the ability to sign
 * in loses the product.
 *
 * ## What it would take to turn this back on
 *
 * Own the certificate lifecycle, then pin deliberately:
 *   - terminate TLS somewhere PulsePay controls, or use a CA PulsePay chooses; and
 *   - pin the ROOT (they rotate in years, not weeks), with at least one backup pin; and
 *   - hold a written rotation procedure that re-derives pins BEFORE a certificate changes,
 *     via `scripts/print-pins.mjs`, and ships the new build first.
 *
 * Until all three exist, this stays off. Set `EXPO_PUBLIC_SSL_PINNING=1` at build time to
 * enable it, and re-verify the pins above against a live handshake first.
 */
const SSL_PINNING_ENABLED = ["1", "true", "on"].includes(
  (process.env.EXPO_PUBLIC_SSL_PINNING ?? "").trim().toLowerCase(),
);

/**
 * Is pinning switched on in THIS build?
 *
 * Exported for the on-device diagnostics screen. Whether pinning is enforced is the single
 * most useful fact when an app cannot reach its own API and everything else on the phone
 * works — and it was previously impossible to determine from a handset, which is why the
 * same failure was diagnosed twice from the outside and wrongly the first time.
 */
export function isPinningEnabled(): boolean {
  return SSL_PINNING_ENABLED;
}

/*
 * ## The two failures that put the flag above there, in order
 *
 * **First, the pin set was simply wrong.** The list used to be
 * `LoMHBotttiDko50Gi13uXW71eIy7LAttI+rYT8wXF4w=` plus ISRG Root X1, and this file described
 * the first value as the issuing intermediate "extracted from a live TLS handshake against
 * the production host, not invented". It matched no certificate in the chain at all. Only
 * the ISRG Root X1 entry ever matched, so the app was effectively pinned on a SINGLE
 * certificate — precisely the configuration the header says a second pin exists to avoid.
 *
 * **Then the certificate authority changed.** On 2026-09-01 at 06:42 UTC the certificate for
 * pulsepay.com.ng was reissued, and not merely renewed — it moved CA:
 *
 *   before   leaf → YR2 → Root YR → ISRG Root X1        (Let's Encrypt, RSA)
 *   after    leaf → WE1 → GTS Root R4 → GlobalSign      (Google Trust Services, EC P-256)
 *
 * Every pinned key became invalid at once. `initializeSslPinning` still reported success,
 * because it validates nothing against the live chain, so the app believed it was healthy
 * and then failed every request with a pinning error. Customers saw "Network request
 * failed" on the sign-in screen and "Can't reach PulsePay" on the session check.
 *
 * The second failure is the instructive one. The first was a mistake and could be corrected;
 * the second cannot be, because nothing about it was in our control. Railway provisions the
 * certificate, chose the new CA, and told us nothing. Correcting the pins would have fixed
 * that morning and guaranteed the same outage on whatever morning it rotates next — and a
 * pinned build that locks customers out cannot be recovered remotely, only by every
 * customer reinstalling an APK.
 *
 * The pins above are kept, current, and covering BOTH chains so a staggered rollout cannot
 * strand anyone — but they are not enforced. `scripts/print-pins.mjs` re-derives them from a
 * live handshake; that script is the only trustworthy source, because a comment claiming
 * where a value came from is what produced the first failure.
 */

/**
 * When this pin set stops being enforced.
 *
 * Chosen to fall before the pinned intermediate certificate's own expiry
 * (2028-09-02), so pinning switches itself off — reverting to ordinary system
 * certificate validation, which is still real TLS — well ahead of a date the
 * pins would fail regardless. A hard-coded pin set with no expiry is how an
 * app gets bricked by its own security feature after being abandoned; an
 * expiry is what makes "we forgot to ship an update" fail safe rather than
 * fail permanently-broken.
 *
 * Reviewed and moved forward at each renewal of this cert chain.
 */
const PIN_EXPIRATION_DATE = "2027-06-01";

/** The hostname actually pinned. Matches `API_BASE`'s default in `lib/api.ts`. */
const PULSEPAY_HOST = "pulsepay.com.ng";

/**
 * How long the native pinning call gets before the app stops waiting for it.
 *
 * ## Why a timeout is not paranoia here
 *
 * `DeviceIntegrityGate` awaits this function before it will render anything, and it is
 * mounted above the error boundary. A promise from a native module that never settles is
 * therefore not a slow launch, it is a permanent one: the gate keeps returning its blank
 * placeholder, the splash has already been handed over, and the customer holds a phone
 * showing a solid colour with no error, no branding and nothing to report beyond "it does
 * not open". No `try`/`catch` and no error boundary can see that, because nothing threw.
 *
 * That failure mode is reachable. `react-native-ssl-public-key-pinning@1.2.6` decides
 * whether it is on the New Architecture by reading `global.__turboModuleProxy`, a global
 * React Native removed; on RN 0.81 bridgeless it is always absent, so the library always
 * takes its legacy `NativeModules` path and reaches the native module through the interop
 * layer. That path works, but it is precisely where a promise's settlement semantics are
 * most likely to differ from what the JS side expects.
 *
 * Four seconds because this is a local call that configures an OkHttp/TrustKit client — it
 * completes in milliseconds on a working device, so any value large enough to avoid a false
 * positive on a cold start is fine, and anything a customer would notice is already far too
 * long to make them wait for a defence-in-depth layer.
 */
const PIN_INIT_TIMEOUT_MS = 4_000;

let pinningInitialized = false;

/**
 * Reject if `work` has not settled within `ms`.
 *
 * Deliberately declared outside `initializeAppTransportSecurity` so its `throw` is nowhere
 * near that function's `catch` — the rule this file is built on is that pinning failures are
 * swallowed and reported, never propagated, and the tests assert that by reading the source.
 *
 * The timer is cleared on both outcomes: a pending `setTimeout` holding a reference into
 * this closure would keep it alive for the timeout's duration on every successful launch.
 */
async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not settle within ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Did this error come from `withTimeout` rather than from the native module? */
function isPinInitTimeout(error: unknown): boolean {
  return error instanceof Error && / did not settle within \d+ms$/.test(error.message);
}

export type SslPinningInitResult =
  | { enabled: true }
  | {
      enabled: false;
      reason:
        | "disabled"
        | "unsupported_platform"
        | "native_module_unavailable"
        | "timeout"
        | "error";
      error?: unknown;
    };

/**
 * Turn on certificate pinning for the production API host. Call once, as early
 * as possible in the app's lifecycle — before the first network request, or
 * that request goes out unpinned.
 *
 * Idempotent: calling it more than once (a remount during development, a fast
 * refresh) does not re-initialise or throw.
 */
export async function initializeAppTransportSecurity(): Promise<SslPinningInitResult> {
  /*
   * FIRST, before the native module is even imported.
   *
   * When pinning is off, nothing here should touch the transport layer at all — the point
   * is that the OkHttp/TrustKit client is left exactly as React Native configured it. An
   * "initialise, then decide" ordering would still have replaced the client factory, which
   * is the thing that broke every request when the pins stopped matching.
   *
   * See SSL_PINNING_ENABLED for why this is off by default on a host whose certificate is
   * provisioned by the hosting platform.
   */
  if (!SSL_PINNING_ENABLED) {
    return { enabled: false, reason: "disabled" };
  }

  if (Platform.OS === "web") {
    // No native TLS stack to pin on web; the browser's own certificate
    // validation is what web relies on, same as any other web page.
    return { enabled: false, reason: "unsupported_platform" };
  }
  if (pinningInitialized) return { enabled: true };

  try {
    const { isSslPinningAvailable, initializeSslPinning } = await import(
      "react-native-ssl-public-key-pinning"
    );

    /*
     * `isSslPinningAvailable()` is false in Expo Go, which has no room for a
     * third-party native module. Refusing to initialise there is correct: Expo
     * Go is a development tool, never the production install, so "pinning is
     * off in Expo Go" carries no risk — nobody's real funds move through it.
     */
    if (!isSslPinningAvailable()) {
      return { enabled: false, reason: "native_module_unavailable" };
    }

    /*
     * Bounded, because the caller cannot render until this resolves. See
     * PIN_INIT_TIMEOUT_MS: an unbounded await here is one dropped native promise away from
     * an app that never opens and cannot say why.
     *
     * A timeout is reported as its own reason rather than folded into "error" so the two
     * are distinguishable in a report: "the native module rejected" and "the native module
     * never answered" have different causes and different fixes.
     */
    await withTimeout(
      initializeSslPinning({
        [PULSEPAY_HOST]: {
          includeSubdomains: true,
          publicKeyHashes: [...PULSEPAY_PUBLIC_KEY_HASHES],
          expirationDate: PIN_EXPIRATION_DATE,
        },
      }),
      PIN_INIT_TIMEOUT_MS,
      "initializeSslPinning",
    );
    pinningInitialized = true;
    return { enabled: true };
  } catch (error) {
    /*
     * Fails OPEN, deliberately, and that asymmetry needs stating plainly: a
     * device that cannot initialise pinning still gets ordinary HTTPS, which is
     * real transport security, not none. The alternative — refusing to let the
     * app start at all because a defence-in-depth layer failed to install — is
     * disproportionate for a control that hardens an already-secure channel
     * rather than being the only thing securing it.
     */
    if (isPinInitTimeout(error)) {
      // Reported separately from a rejection: "never answered" and "said no" have
      // different causes, and only the first indicates the native bridge itself.
      return { enabled: false, reason: "timeout", error };
    }
    return { enabled: false, reason: "error", error };
  }
}

export type CompromisedDeviceCheck =
  | { compromised: false }
  | { compromised: true; reason: string };

/**
 * Is this device rooted or jailbroken?
 *
 * ## Why this is `isJailBroken()` and no longer `trustFall()`
 *
 * `trustFall()` is `isJailBroken() || canMockLocation()`, and on Android 6 and above
 * jail-monkey implements `canMockLocation()` by walking EVERY installed application and
 * returning true if any of them has been granted
 * `android.permission.ACCESS_MOCK_LOCATION` — excluding only this app and the two
 * calendar packages (see MockLocationCheck.java in the jail-monkey source).
 *
 * That is a property of somebody ELSE's app, not of this device's integrity. Several OEM
 * Android builds ship a system app holding that permission, and any developer tool the
 * customer has installed can too. On such a phone PulsePay refused to run at all and told
 * the customer their device was compromised — a bank that will not open, because an
 * unrelated app can fake its GPS.
 *
 * The reasoning for including it was that mock-location capability implies the same
 * device-level access root does. It does not: `ACCESS_MOCK_LOCATION` is granted per app by
 * the OS, which is the sandbox working as designed. Root is the case where the sandbox
 * itself is gone, and root is what every guarantee this app documents actually rests on —
 * `secureStorage.ts`'s hardware-backed keystore, the transaction PIN, the app lock.
 *
 * So the block is now scoped to what it can honestly justify. Mock-location capability is
 * still REPORTED (`canMockLocation` below) so it can be used as a risk signal if PulsePay
 * ever makes a decision based on location — it just no longer denies access to the app.
 *
 * Web has no concept of "rooted" and is excluded — it is a development target, never the
 * production install (see `README`/`eas.json`: web has no build profile at all).
 */
export function checkCompromisedDevice(): CompromisedDeviceCheck {
  if (Platform.OS === "web") return { compromised: false };

  try {
    // Static import at module scope, NOT dynamic: jail-monkey has no web build
    // and this module is native-only by contract (see the Platform.OS guard
    // above and in every caller), so requiring it eagerly is fine and lets the
    // native-module-missing case below be caught precisely.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const JailMonkey = require("jail-monkey").default;

    if (JailMonkey.isJailBroken()) {
      return {
        compromised: true,
        reason:
          Platform.OS === "ios"
            ? "This device appears to be jailbroken."
            : "This device appears to be rooted.",
      };
    }
    return { compromised: false };
  } catch {
    /*
     * The native module did not link (Expo Go, or a build that predates this
     * change). Reported as NOT compromised rather than thrown, for the same
     * reason SSL pinning fails open: a missing defence-in-depth layer must not
     * itself crash the app. `initializeAppTransportSecurity`'s Expo Go case is
     * the same trade — a development tool is not where real funds are at risk.
     */
    return { compromised: false };
  }
}
