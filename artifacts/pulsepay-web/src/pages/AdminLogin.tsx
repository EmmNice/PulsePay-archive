import { useState, useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { API_BASE } from "@/lib/apiBase";
import { startAuthentication } from "@simplewebauthn/browser";

/*
 * The API origin comes from `API_BASE`, not from a second copy of the rule.
 *
 * This was its own `ADMIN_API` constant carrying the same intent as API_BASE and getting it
 * wrong in two ways: it carved out only `localhost` — not `127.0.0.1`, not `*.railway.app` —
 * so a Railway preview build talked to PRODUCTION instead of to itself; and it ignored
 * `VITE_API_BASE_URL`, so a staging deployment could not be pointed anywhere. Two
 * implementations of "where is the API" will always drift, and this is the one that decides
 * where an admin password is sent.
 */
const ADMIN_API = API_BASE;

/*
 * `X-Admin-Key` / `VITE_ADMIN_KEY` is gone.
 *
 * It looked like a shared-secret gate on the admin surface and was not one: the
 * server middleware that reads that header, `adminPortalKeyGuard`, is imported in
 * app.ts and never mounted — `/api/diag/readiness` says so in as many words
 * ("ADMIN_PORTAL_KEY is set but has NO effect"). So the header was shipped inside a
 * public JavaScript bundle, where anybody could read it, and checked by nothing.
 *
 * A secret embedded in a client bundle is not a secret, and a control that does not
 * run is worse than no control because it is counted as one. Hostname separation
 * (ADMIN_HOST, server-side) and the admin session cookie are the real boundaries.
 */
async function adminFetch(method: string, path: string, body?: object) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  return fetch(`${ADMIN_API}${path}`, {
    method,
    headers,
    credentials: "include",
    body: body ? JSON.stringify(body) : undefined,
  });
}
import { Loader2, Shield, Eye, EyeOff, ArrowLeft, MailCheck, KeyRound, ShieldCheck, Clock, Lock, Fingerprint } from "lucide-react";

type Screen = "login" | "otp" | "passkey" | "forgot" | "forgot-sent";

const OTP_SECONDS = 5 * 60; // 5 minutes — standard for 2FA

function OtpCountdown({ secondsLeft }: { secondsLeft: number }) {
  const pct = secondsLeft / OTP_SECONDS;
  const isAmber = secondsLeft <= 120 && secondsLeft > 60;
  const isRed = secondsLeft <= 60;
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");

  const color = isRed ? "#ef4444" : isAmber ? "#f59e0b" : "#60a5fa";

  return (
    <div className="flex flex-col items-center gap-2 my-1">
      <div className="relative w-16 h-16">
        <svg className="w-16 h-16 -rotate-90" viewBox="0 0 56 56">
          <circle cx="28" cy="28" r="24" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="4" />
          <circle
            cx="28" cy="28" r="24" fill="none"
            stroke={color}
            strokeWidth="4"
            strokeLinecap="round"
            strokeDasharray={`${2 * Math.PI * 24}`}
            strokeDashoffset={`${2 * Math.PI * 24 * (1 - pct)}`}
            style={{ transition: "stroke-dashoffset 1s linear, stroke 0.5s" }}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <Clock className="w-5 h-5" style={{ color }} />
        </div>
      </div>
      <span className="font-mono text-lg font-bold tabular-nums" style={{ color }}>
        {mm}:{ss}
      </span>
      <span className="text-slate-500 text-xs">
        {isRed ? "Code expiring soon!" : isAmber ? "Code expiring soon" : "Code expires in"}
      </span>
    </div>
  );
}

export default function AdminLogin() {
  const [, navigate] = useLocation();
  const [screen, setScreen] = useState<Screen>("login");

  // Login state
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  // OTP state — also store userId from login response for cross-origin session fallback
  const [adminUserId, setAdminUserId] = useState<string>("");
  const [adminChallenge, setAdminChallenge] = useState<string>("");
  const [otp, setOtp] = useState(["", "", "", "", "", ""]);
  const [otpLoading, setOtpLoading] = useState(false);
  const [otpError, setOtpError] = useState("");
  const [otpDevCode, setOtpDevCode] = useState<string | null>(null);
  // Passkey state. `passkeyBusy` gates the button while the browser's own modal is up,
  // because a second startAuthentication() call while one is pending throws.
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);
  const [otpSecondsLeft, setOtpSecondsLeft] = useState(OTP_SECONDS);
  const [otpExpired, setOtpExpired] = useState(false);
  const otpRefs = useRef<(HTMLInputElement | null)[]>([]);

  // Forgot password state
  const [forgotEmail, setForgotEmail] = useState("");
  const [forgotLoading, setForgotLoading] = useState(false);
  const [forgotError, setForgotError] = useState("");
  const [devResetLink, setDevResetLink] = useState<string | null>(null);

  // Resend cooldown ticker
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [resendCooldown]);

  // OTP expiry countdown — only runs on OTP screen
  useEffect(() => {
    if (screen !== "otp") return;
    if (otpSecondsLeft <= 0) { setOtpExpired(true); return; }
    const t = setInterval(() => {
      setOtpSecondsLeft((s) => {
        if (s <= 1) { setOtpExpired(true); return 0; }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [screen, otpSecondsLeft]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await adminFetch("POST", "/api/auth/login", { email, password });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Login failed");
      if (!data.isAdmin && !data.isSuperAdmin) {
        throw new Error("This account does not have admin privileges.");
      }
      /*
       * Hold the password-step proof for the OTP requests.
       *
       * The OTP routes used to accept a bare `userId`, so this only needed to
       * remember an identifier. That made the password step skippable by anyone who
       * knew an admin's id, so the server now requires a signed, 10-minute,
       * purpose-scoped challenge token issued by this login response.
       *
       * sessionStorage only: it is a credential, it is scoped to this tab, and it
       * does not outlive the browser session.
       */
      if (data.id) {
        setAdminUserId(data.id);
        try {
          sessionStorage.setItem("adminUserId", data.id);
        } catch (_) {}
      }
      if (data.adminChallengeToken) {
        setAdminChallenge(data.adminChallengeToken);
        try {
          sessionStorage.setItem("adminChallenge", data.adminChallengeToken);
        } catch (_) {}
      }
      /*
       * Ask the server which factor this administrator must use, rather than assuming
       * OTP. An admin who holds a passkey is refused by the OTP routes, so sending them
       * to the code screen would show them a box that cannot work.
       */
      const factorRes = await adminFetch("POST", "/api/admin/second-factor", {
        userId: data.id,
        challengeToken: data.adminChallengeToken,
      });
      const factorData = await factorRes.json().catch(() => ({}));
      if (factorRes.ok && factorData.factor === "passkey") {
        setScreen("passkey");
        setPasskeyError("");
        // Fired without waiting: the browser modal is the next thing the admin sees.
        void runPasskey(data.id, data.adminChallengeToken);
        return;
      }
      if (factorRes.ok && factorData.factor === "enrolment_required") {
        throw new Error("A passkey is required for admin access, and none is registered for this account. Ask a super-admin to enrol you.");
      }
      await sendOtp(data.id, data.adminChallengeToken);
    } catch (err: any) {
      setError(err.message || "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  /*
   * Everything that happens once a second factor has been accepted.
   *
   * Extracted because the passkey path has to do exactly the same work as the OTP path —
   * store the bearer token, wait for the session to be readable, then hard-navigate. Two
   * copies would drift, and the half that drifts is the half that silently stops storing
   * the token and leaves Safari unable to call the admin API at all.
   */
  async function finishAdminSignIn(data: any) {
    // Store the signed admin token. Required for cross-origin admin API calls
    // (Safari/iOS drop the third-party session cookie); the backend no longer
    // accepts a bare user ID as authentication.
    if (data.adminToken) {
      try {
        // sessionStorage only. This is an 8-hour bearer token for the admin API;
        // in localStorage it persisted across browser restarts and was readable
        // by any script on the origin for far longer than the console was in use.
        sessionStorage.setItem("adminToken", data.adminToken);
        sessionStorage.removeItem("adminChallenge");
      } catch (_) { /* storage disabled — same-origin cookie path still works */ }
    }
    
    // Poll /api/admin/session, presenting the signed bearer token so it works
    // cross-origin where the session cookie is dropped.
    // Use ADMIN_API (same origin as all other admin calls) not API_BASE.
    let sessionOk = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        // Identity comes from the session cookie or the signed bearer token.
        // The `?userId=` form this used is gone: unauthenticated, it let anyone
        // ask whether an arbitrary id was an admin.
        const checkUrl = `${ADMIN_API}/api/admin/session`;
        const check = await fetch(checkUrl, {
          credentials: "include",
          headers: data.adminToken ? { "X-Admin-Token": data.adminToken } : {},
        });
        const sd = await check.json();
        if (sd.ok) { sessionOk = true; break; }
      } catch { /* continue retrying */ }
    }
    
    if (!sessionOk) {
      console.warn("[AdminLogin] Session poll timed out — navigating anyway");
    }
    
    // Full page reload to /admin — forces fresh React tree and session read
    window.location.href = "/admin";
  }

  async function sendOtp(uid?: string, challenge?: string) {
    const userId = uid || adminUserId;
    const challengeToken = challenge || adminChallenge || sessionStorage.getItem("adminChallenge") || undefined;
    const res = await adminFetch("POST", "/api/admin/otp/send", { userId, challengeToken });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || "Failed to send OTP");
    setOtpDevCode(data.dev_code || null);
    setOtp(["", "", "", "", "", ""]);
    setOtpError("");
    setOtpExpired(false);
    setOtpSecondsLeft(OTP_SECONDS);
    setResendCooldown(60);
    setScreen("otp");
    setTimeout(() => otpRefs.current[0]?.focus(), 100);
  }

  async function runPasskey(uid?: string, challenge?: string) {
    const userId = uid || adminUserId || sessionStorage.getItem("adminUserId") || undefined;
    const challengeToken = challenge || adminChallenge || sessionStorage.getItem("adminChallenge") || undefined;
    setPasskeyBusy(true);
    setPasskeyError("");
    try {
      const optRes = await adminFetch("POST", "/api/admin/webauthn/login/options", { userId, challengeToken });
      const optData = await optRes.json();
      if (!optRes.ok) throw new Error(optData.message || "Could not start the passkey check.");
      // The browser signs the server's challenge with the registered key. Nothing here
      // is trusted: the assertion is verified server-side against the stored public key.
      const response = await startAuthentication({ optionsJSON: optData.options });
      const verifyRes = await adminFetch("POST", "/api/admin/webauthn/login/verify", { response, userId, challengeToken });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok) throw new Error(verifyData.message || "That passkey could not be verified.");
      await finishAdminSignIn(verifyData);
    } catch (err: any) {
      /*
       * A cancelled prompt and a rejected assertion arrive here identically, and that is
       * fine: the recovery is the same — try again. The challenge is single-use, so the
       * retry starts a fresh ceremony rather than replaying this one.
       */
      setPasskeyError(err?.name === "NotAllowedError"
        ? "The request was cancelled or timed out. Try again."
        : (err?.message || "Passkey verification failed."));
    } finally {
      setPasskeyBusy(false);
    }
  }

  function handleOtpChange(index: number, value: string) {
    if (!/^\d*$/.test(value)) return;
    const next = [...otp];
    next[index] = value.slice(-1);
    setOtp(next);
    if (value && index < 5) otpRefs.current[index + 1]?.focus();
  }

  function handleOtpKeyDown(index: number, e: React.KeyboardEvent) {
    if (e.key === "Backspace" && !otp[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    }
  }

  function handleOtpPaste(e: React.ClipboardEvent) {
    const text = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (text.length === 6) {
      setOtp(text.split(""));
      otpRefs.current[5]?.focus();
    }
  }

  async function handleOtpVerify(e: React.FormEvent) {
    e.preventDefault();
    const code = otp.join("");
    if (code.length < 6) { setOtpError("Please enter all 6 digits."); return; }
    setOtpError("");
    setOtpLoading(true);
    try {
      const challengeToken = adminChallenge || sessionStorage.getItem("adminChallenge") || undefined;
      const res = await adminFetch("POST", "/api/admin/otp/verify", { code, userId: adminUserId, challengeToken });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Verification failed");

      await finishAdminSignIn(data);
    } catch (err: any) {
      setOtpError(err.message || "Invalid code. Please check and try again.");
    } finally {
      setOtpLoading(false);
    }
  }

  async function handleResend() {
    if (resendCooldown > 0) return;
    setOtpError("");
    try {
      await sendOtp();
    } catch (err: any) {
      setOtpError(err.message || "Failed to resend OTP");
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault();
    setForgotError("");
    setForgotLoading(true);
    try {
      const res = await adminFetch("POST", "/api/auth/forgot-password", { email: forgotEmail });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Request failed");
      setDevResetLink(data.dev_link || null);
      setScreen("forgot-sent");
    } catch (err: any) {
      setForgotError(err.message || "Something went wrong. Please try again.");
    } finally {
      setForgotLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[hsl(222,34%,8%)] flex flex-col">
      {/* Background pattern overlay */}
      <div className="fixed inset-0 opacity-[0.03] pointer-events-none" style={{ backgroundImage: "url(\"data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='none' fill-rule='evenodd'%3E%3Cg fill='%23ffffff' fill-opacity='1'%3E%3Cpath d='M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E\")" }} />
      
      {/* Top security bar */}
      <div className="relative z-10 border-b border-slate-800/60 bg-[hsl(222,34%,6%)]/80 backdrop-blur-sm">
        <div className="max-w-screen-xl mx-auto px-4 py-2.5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-md bg-blue-600/20 flex items-center justify-center">
              <Shield className="w-3.5 h-3.5 text-blue-400" />
            </div>
            <span className="text-slate-400 text-xs font-medium">PulsePay Admin Portal</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Lock className="w-3 h-3 text-emerald-500" />
            <span className="text-emerald-500/80 text-xs font-medium">Secure Connection</span>
          </div>
        </div>
      </div>

      {/* Main content area */}
      <div className="relative z-10 flex-1 flex items-center justify-center p-4">
        <div className="w-full max-w-[420px]">

        {/* ── Login Screen ── */}
        {screen === "login" && (
          <>
            {/* Branding header */}
            <div className="flex flex-col items-center mb-8">
              <div className="relative mb-5">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-600 to-blue-700 flex items-center justify-center shadow-lg">
                  <Shield className="w-8 h-8 text-white" />
                </div>
                <div className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-emerald-500 flex items-center justify-center border-2 border-[hsl(222,34%,8%)]">
                  <Lock className="w-3 h-3 text-white" />
                </div>
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight font-[var(--font-display)]">Admin Command Center</h1>
              <p className="text-slate-500 text-sm mt-1.5">Restricted access - authorized personnel only</p>
            </div>

            {/* Login card */}
            <div className="bg-[hsl(222,28%,12%)] border border-slate-700/50 rounded-2xl p-6 shadow-xl shadow-black/20">
              <form onSubmit={handleLogin} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-slate-400 text-xs font-semibold uppercase tracking-wider">Email Address</label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="admin@pulsepay.com.ng"
                    className="w-full bg-[hsl(222,30%,8%)] border border-slate-700/60 rounded-xl px-4 py-3 text-white placeholder:text-slate-600 focus:outline-none focus:border-blue-500/60 focus:ring-1 focus:ring-blue-500/40 transition-all text-sm"
                    data-testid="input-admin-email"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-slate-400 text-xs font-semibold uppercase tracking-wider">Password</label>
                    <button
                      type="button"
                      onClick={() => { setForgotEmail(email); setForgotError(""); setScreen("forgot"); }}
                      className="text-blue-400 hover:text-blue-300 text-xs transition-colors"
                      data-testid="button-admin-forgot-password"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type={showPw ? "text" : "password"}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      className="w-full bg-[hsl(222,30%,8%)] border border-slate-700/60 rounded-xl px-4 py-3 pr-11 text-white placeholder:text-slate-600 focus:outline-none focus:border-blue-500/60 focus:ring-1 focus:ring-blue-500/40 transition-all text-sm"
                      data-testid="input-admin-password"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw(!showPw)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 transition-colors"
                    >
                      {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {error && (
                  <div className="px-4 py-3 rounded-xl bg-red-950/40 border border-red-800/40 text-red-300 text-sm flex items-start gap-2">
                    <Shield className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                    <span>{error}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading || !email || !password}
                  className="w-full py-3.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-all duration-150 shadow-lg hover:shadow-blue-900/40 mt-3"
                  data-testid="button-admin-login"
                >
                  {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Fingerprint className="w-4 h-4" />}
                  {loading ? "Authenticating..." : "Authenticate"}
                </button>
              </form>
            </div>

            {/* Security footer */}
            <div className="mt-6 flex items-center justify-center gap-4">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-slate-600" />
                <span className="text-slate-600 text-xs">2FA Protected</span>
              </div>
              <div className="w-px h-3 bg-slate-700" />
              <div className="flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-slate-600" />
                <span className="text-slate-600 text-xs">256-bit TLS</span>
              </div>
              <div className="w-px h-3 bg-slate-700" />
              <div className="flex items-center gap-1.5">
                <Fingerprint className="w-3.5 h-3.5 text-slate-600" />
                <span className="text-slate-600 text-xs">Audit Logged</span>
              </div>
            </div>
            <p className="text-center text-slate-700 text-xs mt-4">PulsePay Financial Services - Internal Systems</p>
          </>
        )}

        {/* ── Passkey Screen ── */}
        {/*
          Shown instead of the OTP box for administrators who hold a passkey. There is
          deliberately no "use a code instead" link: the server refuses OTP for these
          accounts, so offering it would be a button that returns an error, and if it DID
          work the hardware key would be optional and therefore pointless.
        */}
        {screen === "passkey" && (
          <>
            <div className="flex flex-col items-center mb-6">
              <div className="relative mb-5">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-600 to-blue-700 flex items-center justify-center shadow-lg">
                  <Fingerprint className="w-8 h-8 text-white" />
                </div>
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Confirm with your security key</h1>
              <p className="text-slate-500 text-sm mt-2 text-center leading-relaxed">
                Touch your security key or use this device's screen lock to finish signing in as<br />
                <span className="text-slate-300 font-medium">{email}</span>
              </p>
            </div>

            <div className="bg-[hsl(222,28%,12%)] border border-slate-700/50 rounded-2xl p-6 shadow-xl shadow-black/20 space-y-4">
              {passkeyBusy && (
                <div className="flex items-center justify-center gap-2 text-slate-400 text-sm py-2" data-testid="admin-passkey-waiting">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Waiting for your security key…
                </div>
              )}

              {passkeyError && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3">
                  <p className="text-red-300 text-xs leading-relaxed" data-testid="admin-passkey-error">{passkeyError}</p>
                </div>
              )}

              <button
                type="button"
                onClick={() => void runPasskey()}
                disabled={passkeyBusy}
                className="w-full h-12 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold text-sm transition-colors flex items-center justify-center gap-2"
                data-testid="admin-passkey-retry"
              >
                <KeyRound className="w-4 h-4" />
                {passkeyBusy ? "Waiting…" : passkeyError ? "Try again" : "Use my passkey"}
              </button>

              <p className="text-slate-500 text-micro text-center leading-relaxed">
                Lost your key? A super-admin can enrol a replacement device for you. Codes
                sent by email are not accepted for accounts with a registered key.
              </p>

              <button
                type="button"
                onClick={() => { setScreen("login"); setPasskeyError(""); }}
                className="w-full text-slate-500 hover:text-slate-300 text-xs transition-colors flex items-center justify-center gap-1"
              >
                <ArrowLeft className="w-3 h-3" /> Back to sign in
              </button>
            </div>
            <p className="text-center text-slate-700 text-xs mt-4">PulsePay Financial Services - Internal Systems</p>
          </>
        )}

        {/* ── OTP Screen ── */}
        {screen === "otp" && (
          <>
            <div className="flex flex-col items-center mb-6">
              <div className="relative mb-5">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-600 to-blue-700 flex items-center justify-center shadow-lg">
                  <ShieldCheck className="w-8 h-8 text-white" />
                </div>
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Two-Factor Verification</h1>
              <p className="text-slate-500 text-sm mt-2 text-center leading-relaxed">
                A 6-digit security code was sent to<br />
                <span className="text-slate-300 font-medium">{email}</span>
              </p>
            </div>

            <div className="bg-[hsl(222,28%,12%)] border border-slate-700/50 rounded-2xl p-6 shadow-xl shadow-black/20">
              {/* Countdown ring */}
              {!otpExpired && <OtpCountdown secondsLeft={otpSecondsLeft} />}

              {/* Expired state */}
              {otpExpired && (
                <div className="mb-5 px-4 py-4 rounded-xl bg-red-950/40 border border-red-800/40 text-center">
                  <p className="text-red-300 text-sm font-semibold mb-1">Security code expired</p>
                  <p className="text-red-400/60 text-xs">Request a new code below.</p>
                </div>
              )}

              {/* Dev mode badge */}
              {otpDevCode && !otpExpired && (
                <div className="mb-4 px-4 py-3 rounded-xl bg-amber-950/30 border border-amber-700/40">
                  <p className="text-amber-300 text-xs font-semibold mb-1">Development Mode</p>
                  <p className="text-slate-400 text-xs">Your OTP code is: <span className="font-mono text-white font-bold text-base tracking-widest ml-1">{otpDevCode}</span></p>
                </div>
              )}

              <form onSubmit={handleOtpVerify} className="space-y-4 mt-4">
                {/* 6-box OTP input */}
                <div className="flex gap-2 justify-center" onPaste={handleOtpPaste}>
                  {otp.map((digit, i) => (
                    <input
                      key={i}
                      ref={(el) => { otpRefs.current[i] = el; }}
                      type="text"
                      inputMode="numeric"
                      maxLength={1}
                      value={digit}
                      onChange={(e) => handleOtpChange(i, e.target.value)}
                      onKeyDown={(e) => handleOtpKeyDown(i, e)}
                      disabled={otpExpired}
                      className="w-12 h-14 text-center text-xl font-bold text-white bg-[hsl(222,30%,8%)] border border-slate-700/60 rounded-xl focus:outline-none focus:border-blue-500/60 focus:ring-1 focus:ring-blue-500/40 transition-all caret-blue-400 disabled:opacity-30"
                      data-testid={`input-otp-${i}`}
                    />
                  ))}
                </div>

                {otpError && (
                  <div className="px-4 py-3 rounded-xl bg-red-950/40 border border-red-800/40 text-red-300 text-sm text-center">
                    {otpError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={otpLoading || otp.join("").length < 6 || otpExpired}
                  className="w-full py-3.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-all shadow-lg"
                  data-testid="button-verify-otp"
                >
                  {otpLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                  {otpLoading ? "Verifying..." : "Verify & Enter Console"}
                </button>
              </form>

              <div className="mt-4 text-center space-y-2">
                <button
                  onClick={handleResend}
                  disabled={resendCooldown > 0}
                  className="text-blue-400 hover:text-blue-300 disabled:text-slate-600 disabled:cursor-not-allowed text-xs transition-colors"
                  data-testid="button-resend-otp"
                >
                  {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend security code"}
                </button>
                <div>
                  <button
                    onClick={() => { setScreen("login"); setError(""); setOtpExpired(false); }}
                    className="text-slate-500 hover:text-slate-300 text-xs transition-colors flex items-center gap-1 mx-auto"
                    data-testid="button-otp-back"
                  >
                    <ArrowLeft className="w-3 h-3" /> Back to Sign In
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ── Forgot Password Screen ── */}
        {screen === "forgot" && (
          <>
            <div className="flex flex-col items-center mb-8">
              <div className="relative mb-5">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-amber-600 to-amber-700 flex items-center justify-center shadow-lg">
                  <KeyRound className="w-8 h-8 text-white" />
                </div>
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Reset Password</h1>
              <p className="text-slate-500 text-sm mt-1 text-center">Enter your admin email and we will send a reset link</p>
            </div>

            <div className="bg-[hsl(222,28%,12%)] border border-slate-700/50 rounded-2xl p-6 shadow-xl shadow-black/20">
              <form onSubmit={handleForgot} className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-slate-400 text-xs font-semibold uppercase tracking-wider">Admin Email</label>
                  <input
                    type="email"
                    required
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                    placeholder="info@pulsepay.com.ng"
                    className="w-full bg-[hsl(222,30%,8%)] border border-slate-700/60 rounded-xl px-4 py-3 text-white placeholder:text-slate-600 focus:outline-none focus:border-amber-500/60 focus:ring-1 focus:ring-amber-500/40 transition-all text-sm"
                    data-testid="input-forgot-email"
                  />
                </div>

                {forgotError && (
                  <div className="px-4 py-3 rounded-xl bg-red-950/40 border border-red-800/40 text-red-300 text-sm">
                    {forgotError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={forgotLoading || !forgotEmail}
                  className="w-full py-3.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-all shadow-lg"
                  data-testid="button-send-reset"
                >
                  {forgotLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <MailCheck className="w-4 h-4" />}
                  {forgotLoading ? "Sending..." : "Send Reset Link"}
                </button>
              </form>

              <button
                onClick={() => setScreen("login")}
                className="w-full mt-4 flex items-center justify-center gap-2 text-slate-500 hover:text-slate-300 text-sm transition-colors py-2"
                data-testid="button-back-to-login"
              >
                <ArrowLeft className="w-4 h-4" /> Back to Sign In
              </button>
            </div>
          </>
        )}

        {/* ── Reset Link Sent Screen ── */}
        {screen === "forgot-sent" && (
          <>
            <div className="flex flex-col items-center mb-8">
              <div className="relative mb-5">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-emerald-600 to-emerald-700 flex items-center justify-center shadow-lg">
                  <MailCheck className="w-8 h-8 text-white" />
                </div>
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Check your inbox</h1>
              <p className="text-slate-500 text-sm mt-2 text-center leading-relaxed">
                If <span className="text-slate-300">{forgotEmail}</span> is registered, a password reset link has been sent.
              </p>
            </div>

            <div className="bg-[hsl(222,28%,12%)] border border-slate-700/50 rounded-2xl p-6 shadow-xl shadow-black/20">
              {devResetLink && (
                <div className="mb-5 p-4 rounded-xl bg-amber-950/30 border border-amber-700/40">
                  <p className="text-amber-300 text-xs font-semibold mb-2 uppercase tracking-wider">Development Mode</p>
                  <p className="text-slate-400 text-xs mb-3">Use this one-time link to reset the password:</p>
                  <a
                    href={devResetLink}
                    className="block w-full py-2.5 px-4 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold text-center transition-colors"
                    data-testid="link-dev-reset"
                  >
                    Open Reset Link
                  </a>
                </div>
              )}

              <div className="space-y-3">
                <p className="text-slate-500 text-xs text-center">The link expires in 1 hour. Check your spam folder if you do not see it.</p>
                <button
                  onClick={() => { setScreen("login"); setForgotEmail(""); setDevResetLink(null); }}
                  className="w-full flex items-center justify-center gap-2 text-blue-400 hover:text-blue-300 text-sm font-semibold transition-colors py-2"
                  data-testid="button-return-to-login"
                >
                  <ArrowLeft className="w-4 h-4" /> Return to Sign In
                </button>
              </div>
            </div>
          </>
        )}

        </div>
      </div>
    </div>
  );
}
