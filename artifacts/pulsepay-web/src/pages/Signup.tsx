import { useState, useEffect, useRef } from "react";
import { useLocation, Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Eye, EyeOff, CheckCircle2, Sparkles, ArrowRight, Zap, Smartphone, Wifi, MailCheck, RefreshCw, Lock, Fingerprint, CreditCard, ArrowLeftRight, ShieldCheck } from "lucide-react";
import { Logo } from "@/components/Logo";
import { StepRail } from "@/features/onboarding/StepRail";
import { motion, AnimatePresence } from "framer-motion";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";

const signupSchema = z.object({
  lastName: z.string().min(1, "Surname is required").max(50),
  firstName: z.string().min(1, "First name is required").max(50),
  middleName: z.string().max(50).optional().or(z.literal("")),
  email: z.string().email("Enter a valid email address"),
  phone: z.string().min(10, "Enter a valid phone number").max(15, "Phone number too long"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  confirmPassword: z.string(),
  termsAccepted: z.boolean().refine((v) => v === true, {
    message: "You must accept the Terms of Service and Privacy Policy to continue.",
  }),
}).refine((d) => d.password === d.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});

type SignupForm = z.infer<typeof signupSchema>;

/** Trust badges shown below form on auth pages */
function TrustBadges() {
  const badges = [
    { icon: ShieldCheck, label: "Powered by Licensed Banks" },
    { icon: Lock, label: "256-bit Encryption" },
    { icon: Fingerprint, label: "Bank-grade Security" },
  ];
  return (
    <div className="flex items-center justify-center gap-4 flex-wrap mt-6">
      {badges.map((b) => (
        <div key={b.label} className="flex items-center gap-1.5 text-muted-foreground">
          <b.icon className="w-3.5 h-3.5 opacity-60" />
          <span className="text-xs font-medium">{b.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Brand panel for signup with value propositions */
function SignupBrandPanel() {
  const perks = [
    { icon: ArrowLeftRight, title: "Free Instant Transfers", desc: "Send money to any bank, zero fees" },
    { icon: CreditCard, title: "Virtual Cards", desc: "Shop online globally with naira or dollar cards" },
    { icon: Zap, title: "Instant Bill Payments", desc: "Airtime, data, electricity in seconds" },
    { icon: ShieldCheck, title: "Vault Savings", desc: "Earn competitive returns on your savings" },
  ];

  return (
    <div className="hidden lg:flex lg:w-1/2 relative bg-primary overflow-hidden flex-col justify-between p-10">
      {/* Decorative shapes */}
      <div className="absolute top-0 left-0 w-full h-full overflow-hidden pointer-events-none">
        <div className="absolute -top-20 -right-20 w-80 h-80 rounded-full bg-primary-foreground/5" />
        <div className="absolute top-1/3 -left-16 w-64 h-64 rounded-full bg-primary-foreground/5" />
        <div className="absolute bottom-10 right-10 w-40 h-40 rounded-full bg-primary-foreground/5" />
      </div>

      <div className="relative z-10">
        <Logo tone="onPrimary" />
      </div>

      <div className="relative z-10 space-y-8">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.2 }}
        >
          <h2 className="text-3xl font-display font-bold text-primary-foreground leading-tight">
            Your money deserves<br />a better home.
          </h2>
          <p className="text-primary-foreground/70 mt-3 text-base leading-relaxed max-w-sm">
            Join thousands who trust PulsePay for their daily banking needs.
          </p>
        </motion.div>

        <div className="space-y-4">
          {perks.map((perk, i) => (
            <motion.div
              key={perk.title}
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.4, delay: 0.3 + i * 0.1 }}
              className="flex items-start gap-3"
            >
              <div className="w-9 h-9 rounded-lg bg-primary-foreground/10 flex items-center justify-center shrink-0 mt-0.5">
                <perk.icon className="w-4 h-4 text-primary-foreground/80" />
              </div>
              <div>
                <p className="text-sm font-semibold text-primary-foreground">{perk.title}</p>
                <p className="text-xs text-primary-foreground/60 mt-0.5">{perk.desc}</p>
              </div>
            </motion.div>
          ))}
        </div>
      </div>

      <div className="relative z-10">
        <p className="text-xs text-primary-foreground/40">
          Smart Payments. Seamless Life.
        </p>
      </div>
    </div>
  );
}

// ── OTP Verification Screen ───────────────────────────────────────────────────
function OtpVerificationScreen({
  email,
  firstName,
  onSuccess,
  channel = "email",
  sandboxCode = null,
  maskedDestination,
  undeliverable = false,
}: {
  email: string;
  firstName: string;
  onSuccess: () => void;
  /**
   * Which contact is being proven.
   *
   * One screen for both, rather than a near-identical copy: signup used to email a
   * code and text THE SAME code, so verifying by email marked the account verified
   * and the phone was never proven at all. Two channels now means two codes and
   * two verifications, but only one keypad.
   */
  channel?: "email" | "phone";
  /** Fixed sandbox code, when the server says it is accepting one. */
  sandboxCode?: string | null;
  /** Server-supplied mask, e.g. `080•••5678`. Never the full number. */
  maskedDestination?: string;
  /** True when SMS has no configured provider, so no code was actually sent. */
  undeliverable?: boolean;
}) {
  const { toast } = useToast();
  const [otp, setOtp] = useState(["", "", "", "", "", ""]);
  const [timeLeft, setTimeLeft] = useState(10 * 60);
  const [isExpired, setIsExpired] = useState(false);
  const [verifyError, setVerifyError] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);

  // 5-minute countdown
  useEffect(() => {
    const t = setInterval(() => {
      setTimeLeft((s) => {
        if (s <= 1) { setIsExpired(true); clearInterval(t); return 0; }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, []);

  const mm = String(Math.floor(timeLeft / 60)).padStart(2, "0");
  const ss = String(timeLeft % 60).padStart(2, "0");

  const handleChange = (i: number, value: string) => {
    if (!/^\d?$/.test(value)) return;
    const next = [...otp];
    next[i] = value;
    setOtp(next);
    setVerifyError("");
    if (value && i < 5) inputRefs.current[i + 1]?.focus();
    if (value && next.every((c) => c !== "") && i === 5) {
      submitOtp(next.join(""));
    }
  };

  const handleKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !otp[i] && i > 0) {
      inputRefs.current[i - 1]?.focus();
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!text.length) return;
    const next = [...otp];
    for (let i = 0; i < text.length; i++) next[i] = text[i];
    setOtp(next);
    const focus = Math.min(text.length, 5);
    inputRefs.current[focus]?.focus();
    if (text.length === 6) submitOtp(text);
  };

  const submitOtp = async (code: string) => {
    if (isVerifying) return;
    setIsVerifying(true);
    setVerifyError("");
    try {
      const res = await apiRequest(
        "POST",
        channel === "phone" ? "/api/auth/verify-phone" : "/api/auth/verify-otp",
        { email, code },
      );
      const data = await res.json();
      if (!res.ok) {
        if (data.code === "OTP_EXPIRED") {
          setIsExpired(true);
          setVerifyError("Code expired. Please request a new one.");
        } else {
          setVerifyError(data.message || "Invalid code. Please try again.");
        }
        setOtp(["", "", "", "", "", ""]);
        inputRefs.current[0]?.focus();
        return;
      }
      onSuccess();
    } catch {
      setVerifyError("Network error. Please try again.");
    } finally {
      setIsVerifying(false);
    }
  };

  const handleResend = async () => {
    if (!isExpired || isResending) return;
    setIsResending(true);
    try {
      const res = await apiRequest("POST", "/api/auth/resend-otp", { email, channel });
      if (res.ok) {
        setTimeLeft(10 * 60);
        setIsExpired(false);
        setOtp(["", "", "", "", "", ""]);
        setVerifyError("");
        inputRefs.current[0]?.focus();
        toast({
          title: "Code resent",
          description:
            channel === "phone"
              ? `A new 6-digit code was sent to ${maskedDestination ?? "your phone"}.`
              : "A new 6-digit code has been sent to your email.",
        });
      } else {
        const d = await res.json();
        toast({ title: "Could not resend", description: toUserMessage(d, "auth"), variant: "destructive" });
      }
    } catch {
      toast({ title: "Network error", description: "Please check your connection.", variant: "destructive" });
    } finally {
      setIsResending(false);
    }
  };

  const maskedEmail = email.replace(/(.{2}).+(@.+)/, "$1***$2");
  const destination = channel === "phone" ? (maskedDestination ?? "your phone") : maskedEmail;

  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      <SignupBrandPanel />
      <div className="flex-1 flex flex-col bg-background">
        {/* Mobile header */}
        <header className="lg:hidden bg-primary px-4 py-4">
          <Logo tone="onPrimary" />
        </header>

        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="w-full max-w-sm"
          >
            <div className="text-center mb-8">
              <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto mb-4">
                {channel === "phone"
                  ? <Smartphone className="w-8 h-8 text-primary" />
                  : <MailCheck className="w-8 h-8 text-primary" />}
              </div>
              <h1 className="text-2xl font-display font-bold text-foreground select-none">
                {channel === "phone" ? "Check your phone" : "Check your email"}
              </h1>
              <p className="text-muted-foreground mt-2 text-sm select-none">
                {sandboxCode ? (
                  /*
                   * Sandbox mode: no SMS provider, but phone verification is
                   * mandatory, so the server accepts a fixed code. Telling the
                   * tester to "check your phone" would leave them waiting for a
                   * message that was never sent.
                   */
                  <>Enter the sandbox test code for <span className="font-semibold text-foreground">{destination}</span></>
                ) : undeliverable ? (
                  <>We could not send an SMS right now. Please try again shortly, or contact support.</>
                ) : (
                  <>We sent a 6-digit code to <span className="font-semibold text-foreground">{destination}</span></>
                )}
              </p>
            </div>

            {/*
              * The sandbox code, stated plainly.
              *
              * Deliberately not disguised: its entire purpose is to be known, and
              * hiding it would be theatre over a bypass while making the flow
              * untestable. It vanishes the moment TERMII_API_KEY is configured,
              * because the server stops returning it.
              */}
            {sandboxCode && (
              <div className="mb-6 rounded-xl border border-warning/40 bg-warning/5 px-4 py-3 text-center">
                <p className="text-micro font-bold uppercase tracking-wide text-warning">Sandbox mode</p>
                <p className="mt-1 text-sm text-foreground">
                  SMS is not live yet. Use code{" "}
                  <span className="font-mono text-base font-bold tracking-widest">{sandboxCode}</span>
                </p>
              </div>
            )}

            <div className="mb-6">
              <StepRail current="VERIFY" />
            </div>

            <div className="bg-card border border-border/50 rounded-2xl shadow-e1 p-6 space-y-6">
              {/* 6-box OTP input */}
              <div className="flex gap-2 justify-center" onPaste={handlePaste}>
                {otp.map((digit, i) => (
                  <input
                    key={i}
                    ref={(el) => { inputRefs.current[i] = el; }}
                    type="text"
                    inputMode="numeric"
                    maxLength={1}
                    value={digit}
                    onChange={(e) => handleChange(i, e.target.value)}
                    onKeyDown={(e) => handleKeyDown(i, e)}
                    disabled={isVerifying}
                    autoFocus={i === 0}
                    aria-label={`Digit ${i + 1} of 6`}
                    className="w-11 h-13 text-center text-xl font-bold border-2 rounded-lg bg-background border-border focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition-all disabled:opacity-50"
                    style={{ height: "52px" }}
                    data-testid={`input-otp-${i}`}
                  />
                ))}
              </div>

              {/* Error message */}
              {verifyError && (
                <p className="text-destructive text-sm text-center font-medium" role="alert">{verifyError}</p>
              )}

              {/* Countdown timer */}
              <div className="flex items-center justify-center gap-2 select-none">
                {isExpired ? (
                  <span className="text-sm text-destructive font-medium">Code expired</span>
                ) : (
                  <>
                    <div className="w-2 h-2 rounded-full bg-primary animate-pulse" />
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {mm}:{ss}
                    </span>
                    <span className="text-sm text-muted-foreground select-none">remaining</span>
                  </>
                )}
              </div>

              {/* Submit button */}
              <Button
                className="w-full h-12 font-semibold rounded-lg"
                onClick={() => submitOtp(otp.join(""))}
                disabled={isVerifying || otp.some((c) => !c)}
                data-testid="button-verify-otp"
              >
                {isVerifying ? "Verifying..." : "Verify Email"}
              </Button>

              {/* Resend */}
              <div className="text-center select-none">
                <button
                  onClick={handleResend}
                  disabled={!isExpired || isResending}
                  className="text-sm text-primary font-semibold disabled:text-muted-foreground disabled:cursor-not-allowed flex items-center gap-1.5 mx-auto transition-colors hover:opacity-80 disabled:hover:opacity-100"
                  data-testid="button-resend-otp"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isResending ? "animate-spin" : ""}`} />
                  {isResending ? "Resending..." : isExpired ? "Resend code" : "Resend available after timer expires"}
                </button>
              </div>
            </div>

            <p className="text-center text-xs text-muted-foreground mt-4 select-none">
              Wrong email?{" "}
              <Link href="/signup" className="text-primary font-semibold hover:underline">Start over</Link>
            </p>

            <TrustBadges />
          </motion.div>
        </main>
      </div>
    </div>
  );
}

// ── Welcome Screen (after OTP verified) ──────────────────────────────────────
function WelcomeScreen({ firstName }: { firstName: string }) {
  const [, navigate] = useLocation();
  const [countdown, setCountdown] = useState(2);

  useEffect(() => {
    const timer = setInterval(() => {
      setCountdown((c) => {
        if (c <= 1) { clearInterval(timer); navigate("/onboarding"); return 0; }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [navigate]);

  const perks = [
    { icon: Smartphone, text: "Buy airtime with 5% discount" },
    { icon: Wifi, text: "Instant data bundles for all networks" },
    { icon: Zap, text: "Pay electricity & cable bills in seconds" },
  ];

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 overflow-hidden relative">
      <div className="absolute top-0 left-0 w-full h-full bg-primary/3 pointer-events-none" />

      <motion.div
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.5, ease: "easeOut" }}
        className="w-full max-w-md text-center relative z-10"
      >
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ delay: 0.2, duration: 0.5, type: "spring", stiffness: 200 }}
          className="w-24 h-24 rounded-full bg-primary flex items-center justify-center mx-auto mb-6 shadow-e3"
        >
          <CheckCircle2 className="w-12 h-12 text-primary-foreground" />
        </motion.div>

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4, duration: 0.5 }}
        >
          <div className="flex items-center justify-center gap-2 mb-3">
            <Sparkles className="w-5 h-5 text-primary" />
            <span className="text-sm font-semibold text-primary uppercase tracking-widest">Account Created</span>
            <Sparkles className="w-5 h-5 text-primary" />
          </div>

          <h1 className="text-4xl font-display font-bold text-foreground mb-2">
            Welcome, {firstName}!
          </h1>
          <p className="text-muted-foreground text-lg mb-8">
            Your PulsePay wallet is ready. Here's what you can do right away:
          </p>

          <div className="bg-card border border-border/50 rounded-2xl shadow-e1 p-5 mb-8 text-left space-y-3">
            {perks.map((perk, i) => (
              <motion.div
                key={perk.text}
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.6 + i * 0.15, duration: 0.4 }}
                className="flex items-center gap-3"
              >
                <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                  <perk.icon className="w-4 h-4 text-primary" />
                </div>
                <span className="text-sm font-medium text-foreground">{perk.text}</span>
                <CheckCircle2 className="w-4 h-4 text-success ml-auto shrink-0" />
              </motion.div>
            ))}
          </div>

          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 1.1, duration: 0.4 }}
          >
            <Button
              onClick={() => navigate("/onboarding")}
              className="w-full h-12 rounded-lg text-base font-semibold shadow-e2 mb-4"
            >
              Go to my Dashboard
              <ArrowRight className="ml-2 w-4 h-4" />
            </Button>

            <p className="text-xs text-muted-foreground">
              Redirecting automatically in{" "}
              <span className="font-bold text-primary">{countdown}</span>{" "}
              second{countdown !== 1 ? "s" : ""}...
            </p>
          </motion.div>
        </motion.div>
      </motion.div>
    </div>
  );
}

// ── Main Signup Page ──────────────────────────────────────────────────────────
export default function Signup() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  /**
   * Signup covers only what happens BEFORE a session exists: the form, then one
   * verification screen per contact channel. Steps 3 and 4 (personal details,
   * address) are authenticated and live on /onboarding, driven by the server's
   * recorded step so they survive a refresh or a change of device.
   */
  const [step, setStep] = useState<"form" | "otp" | "phone" | "welcome">("form");
  const [pendingEmail, setPendingEmail] = useState("");
  const [pendingFirstName, setPendingFirstName] = useState("");
  /** Server-supplied phone verification state from the signup response. */
  const [phoneState, setPhoneState] = useState<{
    required: boolean;
    masked: string;
    undeliverable: boolean;
    /**
     * The fixed code the server is accepting while no SMS provider is configured.
     *
     * Shown to the tester because phone verification is mandatory and the real code
     * cannot be delivered — without it they are asked for something that never
     * arrived. Null the moment TERMII_API_KEY is set, at which point real codes are
     * sent and this disappears from the response entirely.
     */
    sandboxCode: string | null;
  }>({ required: false, masked: "", undeliverable: false, sandboxCode: null });

  const form = useForm<SignupForm>({
    resolver: zodResolver(signupSchema),
    defaultValues: { lastName: "", firstName: "", middleName: "", email: "", phone: "", password: "", confirmPassword: "", termsAccepted: false },
  });

  const signupMutation = useMutation({
    mutationFn: async (data: SignupForm) => {
      /*
       * `termsAccepted` is SENT now.
       *
       * It used to be destructured out here alongside confirmPassword, so the
       * required checkbox was theatre: the server never learned whether the
       * customer had agreed and no record of consent existed anywhere. The server
       * now rejects a signup without it and records the timestamp, version and IP.
       */
      const { confirmPassword: _, ...body } = data;
      const res = await apiRequest("POST", "/api/auth/signup", body);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "Could not create your account.");
      }
      return res.json();
    },
    onSuccess: (data) => {
      setPendingEmail(data.email);
      setPendingFirstName(data.firstName || form.getValues("firstName"));
      setPhoneState({
        // Always binding now. It used to be skipped when no SMS provider was
        // configured; the delivery problem is solved by the sandbox code below
        // instead of by relaxing the requirement.
        required: !!data.verification?.phone?.required,
        masked: data.verification?.phone?.masked ?? "",
        undeliverable: !!data.verification?.phone?.undeliverable,
        sandboxCode: data.verification?.phone?.sandboxCode ?? null,
      });
      setStep("otp");
    },
    onError: (err: any) => {
      form.setError("root", { message: err.message || "Could not create your account. Please try again." });
    },
  });

  const handleOtpSuccess = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
    // Both contacts are proven before onboarding continues.
    setStep(phoneState.required ? "phone" : "welcome");
  };

  const handlePhoneSuccess = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
    setStep("welcome");
  };

  if (step === "otp") {
    return (
      <OtpVerificationScreen
        email={pendingEmail}
        firstName={pendingFirstName}
        onSuccess={handleOtpSuccess}
      />
    );
  }

  if (step === "phone") {
    return (
      <OtpVerificationScreen
        email={pendingEmail}
        firstName={pendingFirstName}
        channel="phone"
        maskedDestination={phoneState.masked}
        undeliverable={phoneState.undeliverable}
        sandboxCode={phoneState.sandboxCode}
        onSuccess={handlePhoneSuccess}
      />
    );
  }

  if (step === "welcome") {
    return <WelcomeScreen firstName={pendingFirstName} />;
  }

  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      <SignupBrandPanel />

      <div className="flex-1 flex flex-col bg-background">
        {/* Mobile branded header */}
        <header className="lg:hidden bg-primary px-4 py-4">
          <div className="flex items-center justify-between">
            <Logo tone="onPrimary" />
            <Link href="/login">
              <Button size="sm" className="rounded-lg bg-primary-foreground/10 text-primary-foreground hover:bg-primary-foreground/20 border-0 font-medium text-sm" data-testid="link-login-nav">
                Sign in
              </Button>
            </Link>
          </div>
        </header>

        {/* Desktop header */}
        <header className="hidden lg:flex items-center justify-end px-8 pt-8">
          <Link href="/login">
            <Button variant="ghost" className="font-medium" data-testid="link-login-nav">Sign in</Button>
          </Link>
        </header>

        <main className="flex-1 flex items-center justify-center px-4 py-8">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="w-full max-w-md"
          >
            <div className="mb-6">
              <h1 className="text-3xl font-display font-bold text-foreground">Create your account</h1>
              <p className="text-muted-foreground mt-2">Get started with PulsePay in minutes</p>
            </div>

            <div className="mb-6">
              <StepRail current="ACCOUNT" />
            </div>

            <div className="bg-card border border-border/50 rounded-2xl shadow-e1 p-6">
              <AnimatePresence>
                {form.formState.errors.root && (
                  <motion.div
                    initial={{ opacity: 0, y: -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    className="mb-4 p-3 rounded-lg bg-destructive-surface border border-destructive/20 text-sm text-destructive font-medium"
                    role="alert"
                  >
                    {form.formState.errors.root.message}
                  </motion.div>
                )}
              </AnimatePresence>

              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => signupMutation.mutate(d))} className="space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    <FormField
                      control={form.control}
                      name="lastName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel className="text-sm font-medium">Surname</FormLabel>
                          <FormControl>
                            <Input data-testid="input-last-name" placeholder="" autoCapitalize="words" className="h-11 rounded-lg" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="firstName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel className="text-sm font-medium">First name</FormLabel>
                          <FormControl>
                            <Input data-testid="input-first-name" placeholder="" autoCapitalize="words" className="h-11 rounded-lg" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>

                  <FormField
                    control={form.control}
                    name="middleName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-sm font-medium">
                          Middle name{" "}
                          <span className="text-muted-foreground font-normal text-xs">(optional)</span>
                        </FormLabel>
                        <FormControl>
                          <Input data-testid="input-middle-name" placeholder="" autoCapitalize="words" className="h-11 rounded-lg" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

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
                            placeholder=""
                            autoComplete="email"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            inputMode="email"
                            className="h-11 rounded-lg"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="phone"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-sm font-medium">Phone number</FormLabel>
                        <FormControl>
                          <Input
                            data-testid="input-phone"
                            type="tel"
                            placeholder=""
                            autoComplete="tel"
                            className="h-11 rounded-lg"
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
                              placeholder="Min. 8 characters"
                              autoComplete="new-password"
                              className="h-11 rounded-lg"
                              {...field}
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword((p) => !p)}
                              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                              tabIndex={-1}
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

                  <FormField
                    control={form.control}
                    name="confirmPassword"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-sm font-medium">Confirm password</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <Input
                              data-testid="input-confirm-password"
                              type={showConfirm ? "text" : "password"}
                              placeholder="Repeat your password"
                              autoComplete="new-password"
                              className="h-11 rounded-lg"
                              {...field}
                            />
                            <button
                              type="button"
                              onClick={() => setShowConfirm((p) => !p)}
                              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                              tabIndex={-1}
                              aria-label={showConfirm ? "Hide password confirmation" : "Show password confirmation"}
                            >
                              {showConfirm ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
                            </button>
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="termsAccepted"
                    render={({ field }) => (
                      <FormItem className="flex flex-row items-start space-x-3 space-y-0 rounded-lg border border-border/50 p-4">
                        <FormControl>
                          <Checkbox
                            data-testid="checkbox-terms"
                            checked={field.value}
                            onCheckedChange={field.onChange}
                          />
                        </FormControl>
                        <div className="space-y-1 leading-none">
                          <FormLabel className="text-sm cursor-pointer font-normal">
                            I agree to the{" "}
                            <a href="/terms" className="text-primary font-semibold hover:underline" target="_blank" rel="noopener noreferrer">
                              Terms of Service
                            </a>{" "}
                            and{" "}
                            <a href="/privacy" className="text-primary font-semibold hover:underline" target="_blank" rel="noopener noreferrer">
                              Privacy Policy
                            </a>
                          </FormLabel>
                          <FormMessage />
                        </div>
                      </FormItem>
                    )}
                  />

                  <Button
                    type="submit"
                    className="w-full h-12 rounded-lg text-base font-semibold shadow-e2"
                    disabled={signupMutation.isPending}
                    data-testid="button-signup-submit"
                  >
                    {signupMutation.isPending ? "Creating account..." : "Create account"}
                    {!signupMutation.isPending && <ArrowRight className="ml-2 w-4 h-4" />}
                  </Button>

                  <p className="text-center text-sm text-muted-foreground">
                    Already have an account?{" "}
                    <Link href="/login" className="text-primary font-semibold hover:underline">
                      Sign in
                    </Link>
                  </p>
                </form>
              </Form>
            </div>

            <TrustBadges />
          </motion.div>
        </main>
      </div>
    </div>
  );
}
