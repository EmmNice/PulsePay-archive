import { useState, useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";

// Always talk directly to Railway — no cross-origin session ambiguity
const ADMIN_API = typeof window !== "undefined" && window.location.hostname !== "localhost"
  ? "https://pulsepay.com.ng"
  : "";

// Read admin key from env (injected at build time by Vite)
const ADMIN_KEY = (import.meta as any).env?.VITE_ADMIN_KEY ?? "";

async function adminFetch(method: string, path: string, body?: object) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ADMIN_KEY) headers["X-Admin-Key"] = ADMIN_KEY;
  return fetch(`${ADMIN_API}${path}`, {
    method,
    headers,
    credentials: "include",
    body: body ? JSON.stringify(body) : undefined,
  });
}
import { Loader2, Shield, Eye, EyeOff, ArrowLeft, MailCheck, KeyRound, ShieldCheck, Clock } from "lucide-react";

type Screen = "login" | "otp" | "forgot" | "forgot-sent";

const OTP_SECONDS = 5 * 60; // 5 minutes — standard for 2FA

function OtpCountdown({ secondsLeft }: { secondsLeft: number }) {
  const pct = secondsLeft / OTP_SECONDS;
  const isAmber = secondsLeft <= 120 && secondsLeft > 60;
  const isRed = secondsLeft <= 60;
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");

  const color = isRed ? "#ef4444" : isAmber ? "#f59e0b" : "#818cf8";

  return (
    <div className="flex flex-col items-center gap-2 my-1">
      <div className="relative w-16 h-16">
        <svg className="w-16 h-16 -rotate-90" viewBox="0 0 56 56">
          <circle cx="28" cy="28" r="24" fill="none" stroke="rgba(255,255,255,0.07)" strokeWidth="4" />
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
      <span className="text-white/30 text-xs">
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
  const [otp, setOtp] = useState(["", "", "", "", "", ""]);
  const [otpLoading, setOtpLoading] = useState(false);
  const [otpError, setOtpError] = useState("");
  const [otpDevCode, setOtpDevCode] = useState<string | null>(null);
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
      // Store userId — needed for cross-origin OTP calls where session cookie
      // may not carry between requests (Vercel → Railway)
      if (data.id) {
        setAdminUserId(data.id);
        try {
          sessionStorage.setItem("adminUserId", data.id);
          localStorage.setItem("adminUserId", data.id);
        } catch (_) {}
      }
      await sendOtp(data.id);
    } catch (err: any) {
      setError(err.message || "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  async function sendOtp(uid?: string) {
    const userId = uid || adminUserId;
    const res = await adminFetch("POST", "/api/admin/otp/send", { userId });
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
      const res = await adminFetch("POST", "/api/admin/otp/verify", { code, userId: adminUserId });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Verification failed");

      // Store the signed admin token. Required for cross-origin admin API calls
      // (Safari/iOS drop the third-party session cookie); the backend no longer
      // accepts a bare user ID as authentication.
      if (data.adminToken) {
        try {
          sessionStorage.setItem("adminToken", data.adminToken);
          localStorage.setItem("adminToken", data.adminToken);
        } catch (_) { /* storage disabled — same-origin cookie path still works */ }
      }
      
      // Poll /api/admin/session — pass userId as query param so the backend
      // can verify via the in-memory adminVerifiedMap (independent of session cookies).
      // Use ADMIN_API (same origin as all other admin calls) not API_BASE.
      let sessionOk = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          const checkUrl = `${ADMIN_API}/api/admin/session?userId=${encodeURIComponent(data.userId || adminUserId)}`;
          const check = await fetch(checkUrl, { credentials: "include" });
          const sd = await check.json();
          if (sd.ok) { sessionOk = true; break; }
        } catch { /* continue retrying */ }
      }
      
      if (!sessionOk) {
        console.warn("[AdminLogin] Session poll timed out — navigating anyway");
      }
      
      // Full page reload to /admin — forces fresh React tree and session read
      window.location.href = "/admin";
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
    <div className="min-h-screen bg-[#0a0a12] flex items-center justify-center p-4">
      <div className="w-full max-w-sm">

        {/* ── Login Screen ── */}
        {screen === "login" && (
          <>
            <div className="flex flex-col items-center mb-10">
              <div className="w-14 h-14 rounded-2xl bg-indigo-600 flex items-center justify-center mb-4 shadow-lg shadow-indigo-900/40">
                <Shield className="w-7 h-7 text-white" />
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">PulsePay Admin</h1>
              <p className="text-white/40 text-sm mt-1">Authorized personnel only</p>
            </div>

            <form onSubmit={handleLogin} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="admin@pulsepay.com.ng"
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder:text-white/20 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm"
                  data-testid="input-admin-email"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Password</label>
                  <button
                    type="button"
                    onClick={() => { setForgotEmail(email); setForgotError(""); setScreen("forgot"); }}
                    className="text-indigo-400 hover:text-indigo-300 text-xs transition-colors"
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
                    placeholder="••••••••"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 pr-11 text-white placeholder:text-white/20 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all text-sm"
                    data-testid="input-admin-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPw(!showPw)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-white/30 hover:text-white/60 transition-colors"
                  >
                    {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {error && (
                <div className="px-4 py-3 rounded-xl bg-red-900/30 border border-red-800/50 text-red-300 text-sm">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading || !email || !password}
                className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors mt-2"
                data-testid="button-admin-login"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Shield className="w-4 h-4" />}
                {loading ? "Verifying credentials…" : "Continue"}
              </button>
            </form>

            <p className="text-center text-white/20 text-xs mt-8">PulsePay Admin Console · Restricted Access</p>
          </>
        )}

        {/* ── OTP Screen ── */}
        {screen === "otp" && (
          <>
            <div className="flex flex-col items-center mb-6">
              <div className="w-14 h-14 rounded-2xl bg-indigo-600 flex items-center justify-center mb-4 shadow-lg shadow-indigo-900/40">
                <ShieldCheck className="w-7 h-7 text-white" />
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Two-Factor Check</h1>
              <p className="text-white/40 text-sm mt-2 text-center leading-relaxed">
                A 6-digit code was sent to<br />
                <span className="text-white/70">{email}</span>
              </p>
            </div>

            {/* Countdown ring */}
            {!otpExpired && <OtpCountdown secondsLeft={otpSecondsLeft} />}

            {/* Expired state */}
            {otpExpired && (
              <div className="mb-5 px-4 py-4 rounded-xl bg-red-900/30 border border-red-800/50 text-center">
                <p className="text-red-300 text-sm font-semibold mb-1">Code expired</p>
                <p className="text-red-400/70 text-xs">Request a new code below.</p>
              </div>
            )}

            {/* Dev mode badge */}
            {otpDevCode && !otpExpired && (
              <div className="mb-4 px-4 py-3 rounded-xl bg-amber-900/30 border border-amber-700/50">
                <p className="text-amber-300 text-xs font-semibold mb-1">⚠ Dev Mode — Email not configured</p>
                <p className="text-white/60 text-xs">Your OTP code is: <span className="font-mono text-white font-bold text-base tracking-widest ml-1">{otpDevCode}</span></p>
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
                    className="w-11 h-14 text-center text-xl font-bold text-white bg-white/5 border border-white/10 rounded-xl focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-all caret-indigo-400 disabled:opacity-30"
                    data-testid={`input-otp-${i}`}
                  />
                ))}
              </div>

              {otpError && (
                <div className="px-4 py-3 rounded-xl bg-red-900/30 border border-red-800/50 text-red-300 text-sm text-center">
                  {otpError}
                </div>
              )}

              <button
                type="submit"
                disabled={otpLoading || otp.join("").length < 6 || otpExpired}
                className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
                data-testid="button-verify-otp"
              >
                {otpLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                {otpLoading ? "Verifying…" : "Verify & Enter Console"}
              </button>
            </form>

            <div className="mt-4 text-center space-y-2">
              <button
                onClick={handleResend}
                disabled={resendCooldown > 0}
                className="text-indigo-400 hover:text-indigo-300 disabled:text-white/20 disabled:cursor-not-allowed text-xs transition-colors"
                data-testid="button-resend-otp"
              >
                {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend code"}
              </button>
              <div>
                <button
                  onClick={() => { setScreen("login"); setError(""); setOtpExpired(false); }}
                  className="text-white/30 hover:text-white/60 text-xs transition-colors flex items-center gap-1 mx-auto"
                  data-testid="button-otp-back"
                >
                  <ArrowLeft className="w-3 h-3" /> Back to Sign In
                </button>
              </div>
            </div>
          </>
        )}

        {/* ── Forgot Password Screen ── */}
        {screen === "forgot" && (
          <>
            <div className="flex flex-col items-center mb-10">
              <div className="w-14 h-14 rounded-2xl bg-amber-600/80 flex items-center justify-center mb-4 shadow-lg shadow-amber-900/40">
                <KeyRound className="w-7 h-7 text-white" />
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Reset Password</h1>
              <p className="text-white/40 text-sm mt-1 text-center">Enter your admin email and we'll send a reset link</p>
            </div>

            <form onSubmit={handleForgot} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Admin Email</label>
                <input
                  type="email"
                  required
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  placeholder="info@pulsepay.com.ng"
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder:text-white/20 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all text-sm"
                  data-testid="input-forgot-email"
                />
              </div>

              {forgotError && (
                <div className="px-4 py-3 rounded-xl bg-red-900/30 border border-red-800/50 text-red-300 text-sm">
                  {forgotError}
                </div>
              )}

              <button
                type="submit"
                disabled={forgotLoading || !forgotEmail}
                className="w-full py-3 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
                data-testid="button-send-reset"
              >
                {forgotLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <MailCheck className="w-4 h-4" />}
                {forgotLoading ? "Sending…" : "Send Reset Link"}
              </button>
            </form>

            <button
              onClick={() => setScreen("login")}
              className="w-full mt-4 flex items-center justify-center gap-2 text-white/30 hover:text-white/60 text-sm transition-colors py-2"
              data-testid="button-back-to-login"
            >
              <ArrowLeft className="w-4 h-4" /> Back to Sign In
            </button>
          </>
        )}

        {/* ── Reset Link Sent Screen ── */}
        {screen === "forgot-sent" && (
          <>
            <div className="flex flex-col items-center mb-8">
              <div className="w-14 h-14 rounded-2xl bg-green-700/70 flex items-center justify-center mb-4 shadow-lg shadow-green-900/40">
                <MailCheck className="w-7 h-7 text-white" />
              </div>
              <h1 className="text-white text-xl font-bold tracking-tight">Check your inbox</h1>
              <p className="text-white/40 text-sm mt-2 text-center leading-relaxed">
                If <span className="text-white/70">{forgotEmail}</span> is registered, a password reset link has been sent.
              </p>
            </div>

            {devResetLink && (
              <div className="mb-5 p-4 rounded-xl bg-amber-900/30 border border-amber-700/50">
                <p className="text-amber-300 text-xs font-semibold mb-2 uppercase tracking-wider">⚠ Dev Mode — No Email Service</p>
                <p className="text-white/50 text-xs mb-3">Use this one-time link to reset the password:</p>
                <a
                  href={devResetLink}
                  className="block w-full py-2.5 px-4 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold text-center transition-colors"
                  data-testid="link-dev-reset"
                >
                  Open Reset Link →
                </a>
              </div>
            )}

            <div className="space-y-3">
              <p className="text-white/30 text-xs text-center">The link expires in 1 hour. Check your spam folder if you don't see it.</p>
              <button
                onClick={() => { setScreen("login"); setForgotEmail(""); setDevResetLink(null); }}
                className="w-full flex items-center justify-center gap-2 text-indigo-400 hover:text-indigo-300 text-sm font-semibold transition-colors py-2"
                data-testid="button-return-to-login"
              >
                <ArrowLeft className="w-4 h-4" /> Return to Sign In
              </button>
            </div>
          </>
        )}

      </div>
    </div>
  );
}
