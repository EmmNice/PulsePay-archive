import { useState, useEffect } from "react";
import { useLocation, Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { API_BASE } from "@/lib/apiBase";
import { announceAuthTransition } from "@/lib/authEpoch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useToast } from "@/hooks/use-toast";
import { Eye, EyeOff, ShieldCheck, ArrowLeft, Clock, Lock, ScanFace } from "lucide-react";
import { Logo } from "@/components/Logo";
import { TrustBadges } from "@/components/TrustBadges";
import { BRAND_TAGLINE, BRAND_TAGLINE_LEAD, BRAND_TAGLINE_TAIL } from "@/lib/brand";
import { CBN_REACTIVATION_DAILY_LIMIT_LABEL, CBN_REACTIVATION_HOURS } from "@workspace/nigeria";
import { SelfieCapture } from "@/components/SelfieCapture";
import { motion } from "framer-motion";

const OTP_SECONDS = 5 * 60;

/**
 * The tail of the lock sentence, such as " for about 3h 20m", with a leading space.
 *
 * Returns an empty string once the lock has expired. Uses `retryAfterSeconds` because the server
 * sends it whether or not the account exists; `lockedUntil` would reveal registered emails.
 */
function formatLockWindow(retryAfterSeconds: number | null): string {
  if (retryAfterSeconds === null || !Number.isFinite(retryAfterSeconds)) {
    return " for the next 24 hours";
  }
  if (retryAfterSeconds <= 0) return "";
  const hours = Math.floor(retryAfterSeconds / 3_600);
  const minutes = Math.floor((retryAfterSeconds % 3_600) / 60);
  if (hours > 0) return ` for about ${hours}h ${minutes}m`;
  return ` for about ${Math.max(1, minutes)} more minute${minutes === 1 ? "" : "s"}`;
}

function OtpCountdown({ secondsLeft }: { secondsLeft: number }) {
  const pct = secondsLeft / OTP_SECONDS;
  const isAmber = secondsLeft <= 120 && secondsLeft > 60;
  const isRed = secondsLeft <= 60;
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");
  const color = isRed ? "hsl(var(--destructive))" : isAmber ? "hsl(var(--warning))" : "hsl(var(--primary))";

  return (
    <div className="flex items-center gap-3 py-2 px-4 rounded-xl bg-muted/50 border border-border/50">
      <div className="relative w-10 h-10 shrink-0">
        <svg className="w-10 h-10 -rotate-90" viewBox="0 0 40 40">
          <circle cx="20" cy="20" r="16" fill="none" stroke="currentColor" strokeWidth="3" className="text-muted" />
          <circle
            cx="20" cy="20" r="16" fill="none"
            stroke={color}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={`${2 * Math.PI * 16}`}
            strokeDashoffset={`${2 * Math.PI * 16 * (1 - pct)}`}
            style={{ transition: "stroke-dashoffset 1s linear, stroke 0.5s" }}
          />
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <Clock className="w-3.5 h-3.5" style={{ color }} />
        </div>
      </div>
      <div>
        <p className="font-mono text-base font-bold tabular-nums" style={{ color }}>{mm}:{ss}</p>
        <p className="text-xs text-muted-foreground">
          {isRed ? "Code expiring now!" : isAmber ? "Code expiring soon" : "Code expires in"}
        </p>
      </div>
    </div>
  );
}

const loginSchema = z.object({
  email: z.string().email("Enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

type LoginForm = z.infer<typeof loginSchema>;

function getOrCreateDeviceId(): string {
  const KEY = "pulsepay_device_id";
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem(KEY, id);
  }
  return id;
}

/** Brand panel for desktop split layout */
function BrandPanel() {
  return (
    <div className="hidden lg:flex lg:w-1/2 relative bg-primary overflow-hidden flex-col justify-between p-10">
      {/* Decorative shapes */}
      <div className="absolute top-0 left-0 w-full h-full overflow-hidden pointer-events-none">
        <div className="absolute -top-20 -right-20 w-80 h-80 rounded-full bg-primary-foreground/5" />
        <div className="absolute top-1/3 -left-16 w-64 h-64 rounded-full bg-primary-foreground/5" />
        <div className="absolute bottom-10 right-10 w-40 h-40 rounded-full bg-primary-foreground/5" />
        <div className="absolute bottom-1/4 left-1/3 w-24 h-24 rounded-full bg-primary-foreground/3" />
      </div>

      <div className="relative z-10">
        <Logo tone="onPrimary" />
      </div>

      <div className="relative z-10 space-y-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.2 }}
        >
          <h2 className="text-3xl font-display font-bold text-primary-foreground leading-tight">
            {BRAND_TAGLINE_LEAD}<br />{BRAND_TAGLINE_TAIL}
          </h2>
          <p className="text-primary-foreground/70 mt-4 text-base leading-relaxed max-w-sm">
            Instant transfers, bill payments, airtime and data — and a vault that keeps money
            out of reach until you want it back.
          </p>
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.4 }}
          className="flex items-center gap-6"
        >
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-full bg-primary-foreground/10 flex items-center justify-center">
              <Lock className="w-4 h-4 text-primary-foreground/80" />
            </div>
            {/*
              Not a compliance badge: PulsePay holds no PCI-DSS attestation. The PAN is stored
              AES-256-GCM encrypted and the CVV is not retained (`migrate_card_pci.ts`).
            */}
            <span className="text-sm text-primary-foreground/70 font-medium">Card details encrypted</span>
          </div>
        </motion.div>
      </div>

      <div className="relative z-10">
        <p className="text-xs text-primary-foreground/40">
          {BRAND_TAGLINE}
        </p>
      </div>
    </div>
  );
}

export default function Login() {
  const [, navigate] = useLocation();
  const [location] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [showPassword, setShowPassword] = useState(false);
  /**
   * The 24-hour sign-in lock, and whether recovery is a password reset or support.
   */
  const [loginBlock, setLoginBlock] = useState<{
    retryAfterSeconds: number | null;
    recovery: "facial_verification" | "password_reset" | "support";
  } | null>(null);
  /**
   * Attempts left before the lock, from the server.
   *
   * Safe to show because the server counts failures for every address, registered or not (see loginAttempts.ts).
   */
  const [attemptsRemaining, setAttemptsRemaining] = useState<number | null>(null);
  /** Set when the server requires a face check before the password will work again. */
  const [facialUnlock, setFacialUnlock] = useState<{ userId: string; maskedEmail: string } | null>(null);
  const [facialError, setFacialError] = useState<string | null>(null);
  /*
   * `cbnCeiling` says whether verifying will apply the CBN ₦20,000 / 24-hour limit, so the notice
   * is only shown when it applies.
   */
  const [reactivation, setReactivation] = useState<{ userId: string; maskedEmail: string; cbnCeiling: boolean } | null>(null);
  const [otpValue, setOtpValue] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpSecondsLeft, setOtpSecondsLeft] = useState(OTP_SECONDS);
  const [otpExpired, setOtpExpired] = useState(false);

  const [deviceId] = useState<string>(() => getOrCreateDeviceId());
  /*
   * Emergency Lock: after the right password the server asks for a live selfie (bytID, in a new
   * tab) compared with the BVN/NIN photo. A pass unlocks the account and we sign in again with the
   * details still in the form. No face reference: PulsePay support confirms identity instead.
   */
  const [lockFace, setLockFace] = useState<{ attemptsLeft: number; waiting: boolean; error: string | null } | null>(null);
  const [lockSupport, setLockSupport] = useState<string | null>(null);
  // Support has opened an unlock: the customer confirms the emailed code; staff then finish it.
  const [lockSupportCode, setLockSupportCode] = useState<{ message: string; code: string; error: string | null; done: string | null; busy: boolean } | null>(null);

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: "", password: "" },
  });

  // OTP expiry countdown
  useEffect(() => {
    if (!reactivation) return;
    if (otpSecondsLeft <= 0) { setOtpExpired(true); return; }
    const t = setInterval(() => {
      setOtpSecondsLeft((s) => {
        if (s <= 1) { setOtpExpired(true); return 0; }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [reactivation, otpSecondsLeft]);

  useEffect(() => {
    const params = new URLSearchParams(location.split("?")[1]);
    if (params.get("error") === "suspended") {
      toast({
        title: "Account suspended",
        description: "Your account has been suspended. Please contact support.",
        variant: "destructive",
      });
    }
  }, [location, toast]);

  const loginMutation = useMutation({
    mutationFn: async (data: LoginForm) => {
      const res = await apiRequest("POST", "/api/auth/login", { ...data, deviceId });
      return res.json();
    },
    onSuccess: (data) => {
      if (data?.code === "EMERGENCY_LOCK_SUPPORT_VERIFY") {
        setLockSupportCode({ message: data.message ?? "Enter the 6-digit code we just emailed you.", code: "", error: null, done: null, busy: false });
        return;
      }
      if (data?.code === "EMERGENCY_LOCK_FACE_REQUIRED") {
        setLockSupport(null);
        setLockFace({ attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : 3, waiting: false, error: null });
        return;
      }
      if (data?.code === "REQUIRES_REACTIVATION") {
        setReactivation({
          userId: data.userId,
          maskedEmail: data.maskedEmail,
          // Older servers omit it; treat that as "limit applies", matching the server default.
          cbnCeiling: data.cbnCeiling !== false,
        });
        setOtpSecondsLeft(OTP_SECONDS);
        setOtpExpired(false);
        return;
      }
      /*
       * Full document load, not a client-side navigate, so no data from a previous session can show.
       * `queryClient.clear()` handles the `staleTime` cache hit but not the other leak: mounted observers
       * keep their last result, and the global `placeholderData` default carries it through the next
       * fetch (see `src/__tests__/query-cache-leak.test.ts`). Logout in `use-auth.ts` does the same.
       * `replace` keeps the login screen out of history.
       */
      queryClient.setQueryData(["/api/auth/user"], data);
      announceAuthTransition();
      window.location.replace("/");
    },
    onError: (err: any) => {
      const message = err.message || "Invalid email or password";
      const code = (err as any).code;
      const data = (err as any).data ?? {};

      if (code === "LOGIN_BLOCKED") {
        setAttemptsRemaining(null);
        /*
         * The server no longer sends `requiresFacialVerification` or `lockedUntil`, which would reveal
         * registered emails. A face check is signalled by `FACIAL_VERIFICATION_REQUIRED` below,
         * sent only after a correct password.
         */
        setLoginBlock({
          retryAfterSeconds:
            typeof data.retryAfterSeconds === "number" ? data.retryAfterSeconds : null,
          recovery: data.recovery === "support" ? "support" : "password_reset",
        });
        return;
      }

      if (code === "EMERGENCY_LOCK_SUPPORT_REQUIRED") {
        setLockFace(null);
        setLockSupport(message);
        return;
      }

      if (code === "FACIAL_VERIFICATION_REQUIRED") {
        /*
         * The lock has expired but access needs a face check; go straight to it rather than showing an error.
         */
        setLoginBlock(null);
        setAttemptsRemaining(null);
        setFacialError(null);
        setFacialUnlock({ userId: data.userId, maskedEmail: data.maskedEmail ?? "" });
        return;
      }

      if (code === "INVALID_CREDENTIALS") {
        // The message carries the countdown; the number sets the banner colour.
        setAttemptsRemaining(typeof data.attemptsRemaining === "number" ? data.attemptsRemaining : null);
        toast({ title: "Sign-in failed", description: message, variant: "destructive" });
        return;
      }

      if (code === "EMAIL_NOT_VERIFIED") {
        navigate("/signup");
        toast({
          title: "Email not verified",
          description: "Please complete email verification to access your account.",
          variant: "destructive",
        });
      } else if (message.includes("suspended")) {
        toast({
          title: "Account suspended",
          description: "Your account has been suspended. Please contact support.",
          variant: "destructive",
        });
      } else {
        toast({ title: "Sign-in failed", description: message, variant: "destructive" });
      }
    },
  });

  /**
   * Restore access with a face check after a lockout has expired.
   *
   * A pass clears the gate but does not sign the customer in; they still enter their password.
   */
  const facialUnlockMutation = useMutation({
    mutationFn: async (image: string) => {
      const res = await apiRequest("POST", "/api/auth/facial-verification", {
        userId: facialUnlock!.userId,
        image,
      });
      return res.json();
    },
    onSuccess: () => {
      setFacialUnlock(null);
      setFacialError(null);
      setAttemptsRemaining(null);
      setLoginBlock(null);
      form.setValue("password", "");
      toast({
        title: "Face verified",
        description: "Enter your password to finish signing in.",
      });
    },
    onError: (err: any) => {
      const data = (err as any).data ?? {};
      const attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      setFacialError(
        attemptsLeft && attemptsLeft > 0
          ? `${err.message} ${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} remaining.`
          : err.message || "We could not verify your face. Please try again.",
      );
    },
  });

  const reactivateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/auth/reactivate", {
        userId: reactivation!.userId,
        otp: otpValue.trim(),
        deviceId,
      });
      return res.json();
    },
    onSuccess: (user) => {
      // Captured before `setReactivation(null)` can run anywhere downstream.
      const capped = reactivation?.cbnCeiling !== false;
      try { localStorage.setItem("pulsepay_device_verified", "true"); } catch (_) {}
      queryClient.setQueryData(["/api/auth/user"], user);
      /*
       * Pass the toast to the next document, since this auth boundary replaces the document and a
       * reload drops pending toasts. Only mention the ₦20,000 daily limit when a cap is in force.
       * `sessionStorage`, not a query param, so it is read once and cannot be replayed from the URL.
       */
      try {
        sessionStorage.setItem(
          "pulsepay_pending_toast",
          JSON.stringify({
            title: "Device verified",
            description: capped
              ? `Logged in. A ${CBN_REACTIVATION_DAILY_LIMIT_LABEL} daily limit applies for ${CBN_REACTIVATION_HOURS} hours (CBN regulation).`
              : "Logged in. Your usual transaction limits still apply.",
          }),
        );
      } catch (_) {
        /* Storage disabled, for example in private mode; still reload. */
      }
      announceAuthTransition();
      window.location.replace("/");
    },
    onError: (err: any) => {
      const code = (err as any).code;
      if (code === "REACTIVATION_NOT_STARTED") {
        // The server identifies the account from the session set when the password was accepted.
        // If that session has gone, return to the password form.
        setReactivation(null);
        setOtpValue("");
        setOtpError("");
        toast({
          title: "Please sign in again",
          description: err.message || "Your verification session expired. Sign in to get a new code.",
          variant: "destructive",
        });
        return;
      }
      if (code === "INVALID_OTP") {
        setOtpError("Invalid or expired code. Please try again.");
      } else {
        setOtpError(err.message || "Verification failed. Please try again.");
      }
    },
  });

  // Screen: facial verification to restore access after a lockout.
  async function lockedPost(path: string): Promise<{ status: number; body: any }> {
    const r = await fetch(`${API_BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", credentials: "include" });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }

  async function startLockFace() {
    if (!lockFace) return;
    const tab = window.open("about:blank", "_blank");
    setLockFace({ ...lockFace, waiting: true, error: null });
    const start = await lockedPost("/api/auth/locked/face/start").catch(() => ({ status: 0, body: {} as any }));
    if (start.status !== 201 || typeof start.body.captureUrl !== "string") {
      tab?.close();
      if (start.body?.code === "SIGN_IN_AGAIN") { setLockFace(null); toast({ title: "Sign in again", description: start.body.message }); return; }
      setLockFace((f) => f && { ...f, waiting: false, error: start.body?.message ?? "The selfie check is unavailable right now. Please try again shortly." });
      return;
    }
    if (tab) tab.location.href = start.body.captureUrl; else window.open(start.body.captureUrl, "_blank");
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const c = await lockedPost("/api/auth/locked/face/confirm").catch(() => ({ status: 0, body: {} as any }));
      if (c.status === 202 || c.status === 0) continue;
      if (c.status === 200 && c.body.unlocked) {
        setLockFace(null);
        loginMutation.mutate(form.getValues());
        return;
      }
      if (c.body?.code === "FACE_CHECK_FAILED_FINAL" || c.body?.code === "SIGN_IN_AGAIN") {
        setLockFace(null);
        toast({ title: "Account still locked", description: c.body.message, variant: "destructive" });
        return;
      }
      setLockFace((f) => f && { attemptsLeft: typeof c.body.attemptsLeft === "number" ? c.body.attemptsLeft : f.attemptsLeft, waiting: false, error: c.body?.message ?? "We couldn't confirm it was you." });
      return;
    }
    setLockFace((f) => f && { ...f, waiting: false, error: "We didn't get a result. Try the selfie again." });
  }

  async function submitLockSupportCode() {
    if (!lockSupportCode || lockSupportCode.code.length !== 6) return;
    setLockSupportCode({ ...lockSupportCode, busy: true, error: null });
    const r = await fetch(`${API_BASE}/api/auth/locked/email/verify`, {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
      body: JSON.stringify({ code: lockSupportCode.code }),
    }).catch(() => null);
    const body = r ? await r.json().catch(() => ({})) : {};
    if (r?.ok) { setLockSupportCode((x) => x && { ...x, busy: false, done: body.message ?? "PulsePay support will finish unlocking your account." }); return; }
    setLockSupportCode((x) => x && { ...x, busy: false, error: body.message ?? "That code is incorrect or has expired." });
  }

  if (lockSupportCode) {
    return (
      <div className="min-h-screen flex flex-col lg:flex-row">
        <BrandPanel />
        <div className="flex-1 flex items-center justify-center bg-background px-4 py-12">
          <div className="w-full max-w-md space-y-5" data-testid="panel-lock-support">
            <div className="text-center space-y-2">
              <Lock className="w-10 h-10 text-primary mx-auto" aria-hidden="true" />
              <h1 className="text-2xl font-display font-bold text-foreground">Unlocking with PulsePay support</h1>
              <p className="text-sm text-muted-foreground">{lockSupportCode.done ?? lockSupportCode.message}</p>
            </div>
            {!lockSupportCode.done && (
              <div className="bg-card border border-border/50 rounded-2xl p-6 shadow-e1 space-y-4">
                <Input
                  inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="Enter 6-digit code"
                  value={lockSupportCode.code}
                  onChange={(e) => setLockSupportCode({ ...lockSupportCode, code: e.target.value.replace(/\D/g, "").slice(0, 6), error: null })}
                  className="text-center text-2xl tracking-[0.5em] font-mono h-14"
                  data-testid="input-lock-support-code"
                />
                {lockSupportCode.error && <p className="text-xs text-destructive" role="alert">{lockSupportCode.error}</p>}
                <Button className="w-full h-12 rounded-lg font-semibold" disabled={lockSupportCode.busy || lockSupportCode.code.length !== 6} onClick={() => void submitLockSupportCode()}>
                  {lockSupportCode.busy ? "Checking..." : "Confirm"}
                </Button>
              </div>
            )}
            <button onClick={() => setLockSupportCode(null)} className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mx-auto">
              <ArrowLeft className="w-3.5 h-3.5" /> Back to login
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (lockFace) {
    return (
      <div className="min-h-screen flex flex-col lg:flex-row">
        <BrandPanel />
        <div className="flex-1 flex items-center justify-center bg-background px-4 py-12">
          <div className="w-full max-w-md space-y-5" data-testid="panel-lock-face">
            <div className="text-center space-y-2">
              <Lock className="w-10 h-10 text-primary mx-auto" aria-hidden="true" />
              <h1 className="text-2xl font-display font-bold text-foreground">Your account is locked</h1>
              <p className="text-sm text-muted-foreground">
                Take a quick live selfie. We compare it with the photo on your BVN/NIN record, then unlock your account and sign you in.
              </p>
            </div>
            <div className="bg-card border border-border/50 rounded-2xl p-6 shadow-e1 space-y-4">
              <p className="text-xs text-muted-foreground">
                The selfie opens in a new tab. {lockFace.attemptsLeft} {lockFace.attemptsLeft === 1 ? "try" : "tries"} left for this sign-in.
                After unlocking, a {CBN_REACTIVATION_DAILY_LIMIT_LABEL} limit applies for {CBN_REACTIVATION_HOURS} hours and you'll set a new transaction PIN.
              </p>
              {lockFace.error && (
                <div className="rounded-lg bg-destructive-surface border border-destructive/20 px-4 py-3" role="alert">
                  <p className="text-sm text-destructive" data-testid="text-lock-face-error">{lockFace.error}</p>
                </div>
              )}
              <Button className="w-full h-12 rounded-lg font-semibold" disabled={lockFace.waiting || loginMutation.isPending} onClick={() => void startLockFace()} data-testid="button-lock-face-start">
                <ScanFace className="w-4 h-4 mr-2" />
                {lockFace.waiting ? "Finish the selfie in the new tab…" : "Start face check"}
              </Button>
              <button onClick={() => setLockFace(null)} className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mx-auto" data-testid="button-lock-face-back">
                <ArrowLeft className="w-3.5 h-3.5" /> Back to login
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (facialUnlock) {
    return (
      <div className="min-h-screen flex flex-col lg:flex-row">
        <BrandPanel />
        <div className="flex-1 flex flex-col bg-background">
          <header className="lg:hidden border-b border-border/40 bg-primary px-4 py-4">
            <Logo tone="onPrimary" />
          </header>

          <main className="flex-1 flex items-center justify-center px-4 py-12">
            <motion.div
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4 }}
              className="w-full max-w-md"
            >
              <div className="text-center mb-8">
                <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
                  <ScanFace className="w-8 h-8 text-primary" />
                </div>
                <h1 className="text-2xl font-display font-bold text-foreground">Verify your face</h1>
                <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
                  Your account was locked after several failed sign-in attempts. A quick face check confirms it is you.
                </p>
              </div>

              <div className="bg-card border border-border/50 rounded-2xl p-6 shadow-e1 space-y-5">
                <div className="bg-info-surface border border-info/20 rounded-lg p-4">
                  <p className="text-xs text-info/90 leading-relaxed">
                    We compare your photo against the identity you verified when you opened your account. Your photo is
                    used for this check only.
                  </p>
                </div>

                {facialError && (
                  <div className="rounded-lg bg-destructive-surface border border-destructive/20 px-4 py-3" role="alert">
                    <p className="text-sm text-destructive">{facialError}</p>
                  </div>
                )}

                <SelfieCapture
                  submitting={facialUnlockMutation.isPending}
                  confirmLabel="Verify my face"
                  onCapture={(image) => facialUnlockMutation.mutate(image)}
                />

                {/*
                  Always offer a way out that does not depend on the camera or the biometric provider.
                */}
                <div className="pt-2 border-t border-border/50 space-y-2">
                  <button
                    type="button"
                    className="w-full text-caption text-primary font-medium min-h-tap"
                    onClick={() => navigate("/forgot-password")}
                    data-testid="link-facial-reset-password"
                  >
                    Reset my password instead
                  </button>
                  <button
                    type="button"
                    className="w-full text-caption text-muted-foreground min-h-tap"
                    onClick={() => {
                      setFacialUnlock(null);
                      setFacialError(null);
                    }}
                    data-testid="button-facial-back"
                  >
                    Back to sign in
                  </button>
                </div>
              </div>
            </motion.div>
          </main>
        </div>
      </div>
    );
  }

  // Screen: device reactivation OTP.
  if (reactivation) {
    return (
      <div className="min-h-screen flex flex-col lg:flex-row">
        <BrandPanel />
        <div className="flex-1 flex flex-col bg-background">
          {/* Mobile header */}
          <header className="lg:hidden border-b border-border/40 bg-primary px-4 py-4">
            <Logo tone="onPrimary" />
          </header>

          <main className="flex-1 flex items-center justify-center px-4 py-12">
            <motion.div
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4 }}
              className="w-full max-w-md"
            >
              <div className="text-center mb-8">
                <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
                  <ShieldCheck className="w-8 h-8 text-primary" />
                </div>
                <h1 className="text-2xl font-display font-bold text-foreground">New Device Verification</h1>
                <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
                  We sent a 6-digit code to <span className="font-semibold text-foreground">{reactivation.maskedEmail}</span>
                </p>
              </div>

              <div className="bg-card border border-border/50 rounded-2xl p-6 shadow-e1 space-y-5">
                {reactivation.cbnCeiling ? (
                  <div className="bg-warning-surface border border-warning/20 rounded-lg p-4">
                    <p className="text-xs font-semibold text-warning mb-1">CBN Regulatory Notice</p>
                    <p className="text-xs text-warning/80 leading-relaxed">
                      Because this changes the device registered to your account, a <strong>{CBN_REACTIVATION_DAILY_LIMIT_LABEL} daily transaction limit</strong> will apply for {CBN_REACTIVATION_HOURS} hours as required by CBN anti-fraud regulations.
                    </p>
                  </div>
                ) : (
                  <div className="bg-muted/50 border border-border/50 rounded-lg p-4">
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      We just need to confirm it is you. Your usual transaction limits are unaffected.
                    </p>
                  </div>
                )}

                {/* Countdown timer */}
                {!otpExpired && <OtpCountdown secondsLeft={otpSecondsLeft} />}

                {/* Expired state */}
                {otpExpired && (
                  <div className="rounded-lg bg-destructive-surface border border-destructive/20 px-4 py-3 text-center" role="alert">
                    <p className="text-sm font-semibold text-destructive">Code expired</p>
                    <p className="text-xs text-destructive/80 mt-0.5">Go back and log in again to receive a new code.</p>
                  </div>
                )}

                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">Verification Code</label>
                  <Input
                    data-testid="input-otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="Enter 6-digit code"
                    value={otpValue}
                    disabled={otpExpired}
                    onChange={(e) => {
                      setOtpValue(e.target.value.replace(/\D/g, "").slice(0, 6));
                      setOtpError("");
                    }}
                    className={`text-center text-2xl tracking-[0.5em] font-mono h-14 ${otpError ? "border-destructive" : ""} ${otpExpired ? "opacity-40" : ""}`}
                  />
                  {otpError && <p className="text-xs text-destructive" role="alert">{otpError}</p>}
                  {!otpExpired && <p className="text-xs text-muted-foreground">Check your spam folder if you don't see it.</p>}
                </div>

                <Button
                  data-testid="button-verify-otp"
                  className="w-full rounded-lg font-semibold h-12"
                  disabled={otpValue.length < 6 || reactivateMutation.isPending || otpExpired}
                  onClick={() => reactivateMutation.mutate()}
                >
                  {reactivateMutation.isPending ? "Verifying..." : "Verify & Log In"}
                </Button>

                <div className="text-center">
                  <button
                    onClick={() => { setReactivation(null); setOtpValue(""); setOtpError(""); setOtpExpired(false); form.reset(); }}
                    className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mx-auto transition-colors"
                    data-testid="button-otp-back"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" /> Back to login
                  </button>
                </div>
              </div>

              <TrustBadges />
            </motion.div>
          </main>
        </div>
      </div>
    );
  }

  // Screen: standard login.
  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      <BrandPanel />

      <div className="flex-1 flex flex-col bg-background">
        {/* Mobile branded header */}
        <header className="lg:hidden bg-primary px-4 py-4">
          <div className="flex items-center justify-between">
            <Logo tone="onPrimary" />
            <div className="flex items-center gap-2">
              <Link href="/signup">
                <Button size="sm" className="rounded-lg bg-primary-foreground/10 text-primary-foreground hover:bg-primary-foreground/20 border-0 font-semibold text-sm" data-testid="link-signup-nav">
                  Sign up
                </Button>
              </Link>
            </div>
          </div>
        </header>

        {/* Desktop header (right side) */}
        <header className="hidden lg:flex items-center justify-end px-8 pt-8">
          <div className="flex items-center gap-3">
            <Link href="/signup">
              <Button variant="outline" className="rounded-lg font-semibold" data-testid="link-signup-nav">Sign up</Button>
            </Link>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="w-full max-w-md"
          >
            <div className="mb-8">
              <h1 className="text-3xl font-display font-bold text-foreground">Welcome back</h1>
              <p className="text-muted-foreground mt-2">Sign in to access your PulsePay account</p>
            </div>

            <div className="bg-card border border-border/50 rounded-2xl p-6 shadow-e1">
              {/*
                Lock banner, with one action per recovery path and the time remaining.
              */}
              {lockSupport && (
                <div className="mb-5 p-4 rounded-lg bg-warning-surface border border-warning/30" role="alert" data-testid="banner-lock-support">
                  <p className="text-sm font-semibold text-warning mb-1">Account locked</p>
                  <p className="text-xs text-warning/80">{lockSupport}</p>
                </div>
              )}
              {loginBlock && (
                <div className="mb-5 p-4 rounded-lg bg-warning-surface border border-warning/30" role="alert">
                  <p className="text-sm font-semibold text-warning mb-1">Sign-in locked</p>
                  <p className="text-xs text-warning/80 mb-3">
                    Too many failed attempts. Sign-in is locked{formatLockWindow(loginBlock.retryAfterSeconds)}.
                  </p>
                  {loginBlock.recovery === "password_reset" && (
                    <Link href="/forgot-password">
                      <Button size="sm" variant="outline" className="rounded-lg" data-testid="button-login-blocked-reset">
                        Reset my password to get back in
                      </Button>
                    </Link>
                  )}
                  {loginBlock.recovery === "support" && (
                    <p className="text-xs text-warning/80">
                      Email{" "}
                      <a
                        href="mailto:support@pulsepay.com.ng"
                        className="font-medium underline"
                        data-testid="link-login-blocked-email"
                      >
                        support@pulsepay.com.ng
                      </a>{" "}
                      from your registered address and we will restore access.
                    </p>
                  )}
                </div>
              )}

              {/*
                Remaining attempts, inline so it stays after the toast. Amber at two or fewer, when the
                next mistake triggers the 24-hour lock.
              */}
              {loginBlock === null && attemptsRemaining !== null && attemptsRemaining > 0 && (
                <div
                  className={`mb-5 p-3 rounded-lg border ${
                    attemptsRemaining <= 2
                      ? "bg-warning-surface border-warning/30"
                      : "bg-muted border-border/50"
                  }`}
                  role="status"
                  data-testid="text-login-attempts-remaining"
                >
                  <p className={`text-xs ${attemptsRemaining <= 2 ? "text-warning" : "text-muted-foreground"}`}>
                    {attemptsRemaining === 1
                      ? "1 attempt remaining before sign-in is locked for 24 hours."
                      : `${attemptsRemaining} attempts remaining before sign-in is locked.`}
                  </p>
                </div>
              )}
              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => loginMutation.mutate(d))} className="space-y-5">
                  <FormField
                    control={form.control}
                    name="email"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-sm font-medium">Email address</FormLabel>
                        <FormControl>
                          <Input
                            data-testid="input-email"
                            type="email"
                            placeholder="you@example.com"
                            autoComplete="username"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            inputMode="email"
                            className="h-12 rounded-lg"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="password"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-sm font-medium">Password</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <Input
                              data-testid="input-password"
                              type={showPassword ? "text" : "password"}
                              placeholder="Enter your password"
                              autoComplete="current-password"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              className="h-12 rounded-lg"
                              {...field}
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword(!showPassword)}
                              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                              aria-label={showPassword ? "Hide password" : "Show password"}
                            >
                              {showPassword ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
                            </button>
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <div className="flex justify-end -mt-2">
                    <Link href="/forgot-password" className="text-sm text-primary hover:underline font-medium" data-testid="link-forgot-password">
                      Forgot password?
                    </Link>
                  </div>

                  <Button
                    data-testid="button-login"
                    type="submit"
                    className="w-full rounded-lg font-semibold h-12 text-base"
                    disabled={loginMutation.isPending}
                  >
                    {loginMutation.isPending ? "Signing in..." : "Sign in"}
                  </Button>
                </form>
              </Form>

              <div className="mt-5 pt-4 border-t border-border/30 text-center">
                <p className="text-sm text-muted-foreground">
                  Don't have an account?{" "}
                  <Link href="/signup" className="text-primary font-semibold hover:underline">
                    Create one free
                  </Link>
                </p>
              </div>
            </div>

            <TrustBadges />
          </motion.div>
        </main>
      </div>
    </div>
  );
}
