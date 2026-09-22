import { useState, useEffect, useRef } from "react";
import { useLocation, Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Eye, EyeOff, CheckCircle2, ArrowRight, Zap, Smartphone, MailCheck, RefreshCw, Lock, CreditCard, ArrowLeftRight } from "lucide-react";
import { Logo } from "@/components/Logo";
import { TrustBadges } from "@/components/TrustBadges";
import { BRAND_TAGLINE } from "@/lib/brand";
import { StepRail } from "@/features/onboarding/StepRail";
import { motion, AnimatePresence } from "framer-motion";
import { useToast } from "@/hooks/use-toast";
import { reportError } from "@/lib/errors";

const signupSchema = z.object({
  lastName: z.string().min(1, "Surname is required").max(50),
  firstName: z.string().min(1, "First name is required").max(50),
  middleName: z.string().max(50).optional().or(z.literal("")),
  email: z.string().email("Enter a valid email address"),
  phone: z.string().min(10, "Enter a valid phone number").max(15, "Phone number too long"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  confirmPassword: z.string(),
  /*
   * OPTIONAL referral code.
   *
   * Deliberately not validated against a format beyond a length ceiling: an
   * unknown or malformed code must never fail the signup. The server looks it up
   * and ignores it if it does not resolve (registerReferral logs and returns), so
   * a customer who mistypes a friend's code still gets an account.
   */
  referralCode: z.string().max(20, "Referral code is too long").optional().or(z.literal("")),
  termsAccepted: z.boolean().refine((v) => v === true, {
    message: "You must accept the Terms of Service and Privacy Policy to continue.",
  }),
}).refine((d) => d.password === d.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});

type SignupForm = z.infer<typeof signupSchema>;

/** Per-channel verification state carried from the signup response. */
interface ChannelState {
  masked: string;
  undeliverable: boolean;
  /** Fixed code the server accepts while no provider is configured; null in prod. */
  sandboxCode: string | null;
}

/** Brand panel for signup with value propositions */
function SignupBrandPanel() {
  /*
   * Every line here is a promise made to somebody who has not signed up yet, so each one
   * has to match what the product does. Four did not:
   *
   *   - "Free Instant Transfers / zero fees to any bank" — only PulsePay-to-PulsePay is
   *     free. An external transfer charges `outbound_fee_flat_rate`, ₦50 by default
   *     (`controls.ts`), which `FAQ.tsx` has always said and this panel contradicted.
   *   - "Shop online globally with naira or dollar cards" — naira cards are Verve, and
   *     `ngn_card_money_movement_enabled` defaults to false, so a naira card cannot even
   *     be funded as shipped. The dollar card is the one that works internationally.
   *   - "Vault Savings / Earn competitive returns on your savings" — the Vault pays no
   *     interest and returns nothing. It is a lock, not a savings product, and every
   *     other surface says so ("no interest, no returns, just control").
   *   - "Join thousands who trust PulsePay" — a headcount nobody counted.
   */
  const perks = [
    { icon: ArrowLeftRight, title: "Instant Transfers", desc: "Free between PulsePay wallets, a flat fee to any other bank" },
    { icon: CreditCard, title: "Virtual Dollar Card", desc: "Shop and pay for subscriptions on international sites" },
    { icon: Zap, title: "Instant Bill Payments", desc: "Airtime, data, electricity in seconds" },
    { icon: Lock, title: "Discipline Vault", desc: "Lock money away until you choose to release it" },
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
            One app for transfers, bills, airtime and a dollar card — with your money held
            at a licensed financial institution.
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
          {BRAND_TAGLINE}
        </p>
      </div>
    </div>
  );
}

// ── One verification channel (email OR phone), rendered as a card section ─────
/**
 * A single contact-verification section: a 6-digit code entry for one channel.
 *
 * Both channels are shown on the SAME screen (see ContactVerificationScreen) — the
 * enterprise-standard pattern — so this is a self-contained section rather than a
 * whole page. Once its channel is proven it collapses to a green "verified" row,
 * so the customer can see at a glance which contacts are done.
 *
 * Email and phone are independent server calls (`/api/auth/verify-otp` and
 * `/api/auth/verify-phone`), and the server only advances onboarding once BOTH are
 * proven — so the order the customer completes them in does not matter.
 */
function OtpSection({
  email,
  channel,
  state,
  verified,
  onVerified,
}: {
  email: string;
  channel: "email" | "phone";
  state: ChannelState;
  verified: boolean;
  onVerified: () => void;
}) {
  const { toast } = useToast();
  const [otp, setOtp] = useState(["", "", "", "", "", ""]);
  const [timeLeft, setTimeLeft] = useState(10 * 60);
  const [isExpired, setIsExpired] = useState(false);
  const [verifyError, setVerifyError] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    if (verified) return;
    const t = setInterval(() => {
      setTimeLeft((s) => {
        if (s <= 1) { setIsExpired(true); clearInterval(t); return 0; }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [verified]);

  const mm = String(Math.floor(timeLeft / 60)).padStart(2, "0");
  const ss = String(timeLeft % 60).padStart(2, "0");

  const isEmail = channel === "email";
  const label = isEmail ? "Email address" : "Phone number";
  const maskedEmail = email.replace(/(.{2}).+(@.+)/, "$1***$2");
  const destination = isEmail ? maskedEmail : (state.masked || "your phone");

  const handleChange = (i: number, value: string) => {
    if (!/^\d?$/.test(value)) return;
    const next = [...otp];
    next[i] = value;
    setOtp(next);
    setVerifyError("");
    if (value && i < 5) inputRefs.current[i + 1]?.focus();
    if (value && next.every((c) => c !== "") && i === 5) submitOtp(next.join(""));
  };

  const handleKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !otp[i] && i > 0) inputRefs.current[i - 1]?.focus();
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!text.length) return;
    const next = [...otp];
    for (let i = 0; i < text.length; i++) next[i] = text[i];
    setOtp(next);
    inputRefs.current[Math.min(text.length, 5)]?.focus();
    if (text.length === 6) submitOtp(text);
  };

  const submitOtp = async (code: string) => {
    if (isVerifying) return;
    setIsVerifying(true);
    setVerifyError("");
    try {
      /*
       * `apiRequest` THROWS on a non-2xx — it calls `throwIfResNotOk` before returning.
       *
       * This used to be written as `const res = await apiRequest(...)` followed by
       * `if (!res.ok) { ... }`, which cannot run: a 400 never reaches it. Every
       * verification failure therefore fell into the catch below and was reported as
       * "Network error. Please try again." A wrong code, an expired code, an exhausted
       * code and a genuinely dropped connection were indistinguishable — and the one
       * message shown was the only one of the four that was not true, which sent the
       * customer (and us) looking at their signal instead of their code.
       */
      await apiRequest(
        "POST",
        isEmail ? "/api/auth/verify-otp" : "/api/auth/verify-phone",
        { email, code },
      );
      onVerified();
    } catch (err) {
      const apiCode = err instanceof ApiError ? err.code : undefined;
      if (apiCode === "OTP_EXPIRED") {
        setIsExpired(true);
        setVerifyError("Code expired. Please request a new one.");
      } else if (!(err instanceof ApiError)) {
        // No response at all — the only case that really is the network.
        setVerifyError("Network error. Please try again.");
      } else {
        // The server's own wording, via the shared mapper: it says "Incorrect code" and
        // carries the remaining-attempts count, which is the thing a customer can act on.
        setVerifyError(reportError(err, "auth", "Signup.submitOtp"));
      }
      setOtp(["", "", "", "", "", ""]);
      inputRefs.current[0]?.focus();
    } finally {
      setIsVerifying(false);
    }
  };

  const handleResend = async () => {
    if (!isExpired || isResending) return;
    setIsResending(true);
    try {
      // Same dead-`else` bug as submitOtp: `apiRequest` throws on non-2xx, so the
      // "Could not resend" branch was unreachable and a throttled resend (the OTP
      // limiter answers 429) was reported as a connection problem.
      await apiRequest("POST", "/api/auth/resend-otp", { email, channel });
      setTimeLeft(10 * 60);
      setIsExpired(false);
      setOtp(["", "", "", "", "", ""]);
      setVerifyError("");
      inputRefs.current[0]?.focus();
      toast({
        title: "Code resent",
        description: isEmail
          ? "A new 6-digit code has been sent to your email."
          : `A new 6-digit code was sent to ${destination}.`,
      });
    } catch (err) {
      toast({
        title: err instanceof ApiError ? "Could not resend" : "Network error",
        description: reportError(err, "auth", "Signup.handleResend"),
        variant: "destructive",
      });
    } finally {
      setIsResending(false);
    }
  };

  // Collapsed, done state.
  if (verified) {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-success/30 bg-success-surface px-4 py-3.5" data-testid={`verified-${channel}`}>
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-success/15">
          <CheckCircle2 className="h-5 w-5 text-success" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{label} verified</p>
          <p className="truncate text-xs text-muted-foreground">{destination}</p>
        </div>
        <CheckCircle2 className="ml-auto h-4 w-4 shrink-0 text-success" />
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-border/60 bg-card p-5" data-testid={`otp-section-${channel}`}>
      <div className="flex items-center gap-3 mb-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
          {isEmail ? <MailCheck className="h-5 w-5 text-primary" /> : <Smartphone className="h-5 w-5 text-primary" />}
        </div>
        <div className="min-w-0">
          <p className="text-sm font-bold text-foreground">Verify your {isEmail ? "email" : "phone"}</p>
          <p className="truncate text-xs text-muted-foreground">
            {state.undeliverable && !state.sandboxCode
              ? "We could not send a code right now — try resend shortly."
              : <>Code sent to <span className="font-semibold text-foreground">{destination}</span></>}
          </p>
        </div>
      </div>

      {state.sandboxCode && (
        <div className="mb-4 rounded-xl border border-warning/40 bg-warning/5 px-4 py-2.5 text-center">
          <p className="text-micro font-bold uppercase tracking-wide text-warning">Sandbox mode</p>
          <p className="mt-0.5 text-sm text-foreground">
            Use code <span className="font-mono text-base font-bold tracking-widest">{state.sandboxCode}</span>
          </p>
        </div>
      )}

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
            aria-label={`${label} code digit ${i + 1} of 6`}
            className="w-10 text-center text-xl font-bold border-2 rounded-lg bg-background border-border focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition-all disabled:opacity-50"
            style={{ height: "52px" }}
            data-testid={`input-otp-${channel}-${i}`}
          />
        ))}
      </div>

      {verifyError && (
        <p className="mt-3 text-destructive text-sm text-center font-medium" role="alert">{verifyError}</p>
      )}

      <div className="mt-4 flex items-center justify-center gap-2 select-none">
        {isExpired ? (
          <span className="text-sm text-destructive font-medium">Code expired</span>
        ) : (
          <>
            <div className="w-2 h-2 rounded-full bg-primary animate-pulse" />
            <span className="font-mono text-sm font-semibold tabular-nums text-foreground">{mm}:{ss}</span>
            <span className="text-sm text-muted-foreground">remaining</span>
          </>
        )}
      </div>

      <Button
        className="mt-4 w-full h-11 font-semibold rounded-lg"
        onClick={() => submitOtp(otp.join(""))}
        disabled={isVerifying || otp.some((c) => !c)}
        data-testid={`button-verify-${channel}`}
      >
        {isVerifying ? "Verifying..." : `Verify ${isEmail ? "email" : "phone"}`}
      </Button>

      <div className="mt-3 text-center select-none">
        <button
          onClick={handleResend}
          disabled={!isExpired || isResending}
          className="text-sm text-primary font-semibold disabled:text-muted-foreground disabled:cursor-not-allowed inline-flex items-center gap-1.5 transition-colors hover:opacity-80 disabled:hover:opacity-100"
          data-testid={`button-resend-${channel}`}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isResending ? "animate-spin" : ""}`} />
          {isResending ? "Resending..." : isExpired ? "Resend code" : "Resend after timer expires"}
        </button>
      </div>
    </div>
  );
}

// ── Combined email + phone verification (one screen) ─────────────────────────
/**
 * Both contacts, verified on a single screen.
 *
 * Previously email and phone were two consecutive full-page screens, and a
 * separate "Account Created" screen followed — four screens for what is one step.
 * The bank-standard pattern is one "verify your contacts" page with both codes,
 * and no premature success screen: when both are proven the customer goes straight
 * to the profile step. The account is not "created" until onboarding completes, so
 * nothing here claims that it is.
 */
function ContactVerificationScreen({
  email,
  emailState,
  phoneRequired,
  phoneState,
  onDone,
}: {
  email: string;
  emailState: ChannelState;
  phoneRequired: boolean;
  phoneState: ChannelState;
  onDone: () => void;
}) {
  const [emailVerified, setEmailVerified] = useState(false);
  const [phoneVerified, setPhoneVerified] = useState(false);
  const allDone = emailVerified && (phoneVerified || !phoneRequired);

  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      <SignupBrandPanel />
      <div className="flex-1 flex flex-col bg-background">
        <header className="lg:hidden bg-primary px-4 py-4">
          <Logo tone="onPrimary" />
        </header>

        <main className="flex-1 flex items-center justify-center px-4 py-10">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4 }}
            className="w-full max-w-md"
          >
            <div className="text-center mb-6">
              <h1 className="text-2xl font-display font-bold text-foreground">Verify it's you</h1>
              <p className="text-muted-foreground mt-2 text-sm">
                {phoneRequired
                  ? "Confirm your email and phone with the codes we sent."
                  : "Confirm your email with the code we sent."}
              </p>
            </div>

            <div className="mb-6">
              <StepRail current="VERIFY" />
            </div>

            <div className="space-y-4">
              <OtpSection
                email={email}
                channel="email"
                state={emailState}
                verified={emailVerified}
                onVerified={() => setEmailVerified(true)}
              />
              {phoneRequired && (
                <OtpSection
                  email={email}
                  channel="phone"
                  state={phoneState}
                  verified={phoneVerified}
                  onVerified={() => setPhoneVerified(true)}
                />
              )}
            </div>

            <Button
              className="mt-6 w-full h-12 rounded-lg text-base font-semibold shadow-e2"
              onClick={onDone}
              disabled={!allDone}
              data-testid="button-verify-continue"
            >
              Continue
              <ArrowRight className="ml-2 w-4 h-4" />
            </Button>

            <p className="text-center text-xs text-muted-foreground mt-4 select-none">
              Wrong details?{" "}
              <Link href="/signup" className="text-primary font-semibold hover:underline">Start over</Link>
            </p>

            <TrustBadges />
          </motion.div>
        </main>
      </div>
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
   * Signup covers only what happens BEFORE a session exists: the form, then a
   * single verification screen that proves both contacts. The profile step (date
   * of birth + address) is authenticated and lives on /onboarding, driven by the
   * server's recorded step so it survives a refresh or a change of device. There
   * is deliberately no "account created" screen — the account is not complete
   * until /onboarding is done.
   */
  const [step, setStep] = useState<"form" | "verify">("form");
  const [pendingEmail, setPendingEmail] = useState("");
  const [emailState, setEmailState] = useState<ChannelState>({ masked: "", undeliverable: false, sandboxCode: null });
  const [phoneRequired, setPhoneRequired] = useState(false);
  const [phoneState, setPhoneState] = useState<ChannelState>({ masked: "", undeliverable: false, sandboxCode: null });

  const form = useForm<SignupForm>({
    resolver: zodResolver(signupSchema),
    defaultValues: { lastName: "", firstName: "", middleName: "", email: "", phone: "", password: "", confirmPassword: "", referralCode: "", termsAccepted: false },
  });

  /*
   * Prefill the referral code from `?ref=CODE`.
   *
   * Every share link this app produces points at /signup?ref=CODE, and the code
   * was being dropped on the floor: the field did not exist, so a customer who
   * followed a friend's link had to know to type the code in anyway and neither
   * side got paid. It stays editable — the customer can clear or change it.
   */
  useEffect(() => {
    const ref = new URLSearchParams(window.location.search).get("ref");
    if (!ref) return;
    const normalised = ref.trim().toUpperCase().slice(0, 20);
    if (normalised) form.setValue("referralCode", normalised);
  }, [form]);

  const signupMutation = useMutation({
    mutationFn: async (data: SignupForm) => {
      /*
       * `termsAccepted` is SENT: the server records the consent timestamp, version
       * and IP, and rejects a signup without it.
       *
       * An empty referral code is omitted entirely rather than sent as "", so the
       * server stores NULL for `referredBy` instead of an empty string that would
       * later be looked up as a code.
       */
      const { confirmPassword: _, referralCode, ...rest } = data;
      const trimmedReferral = (referralCode ?? "").trim().toUpperCase();
      const body = { ...rest, ...(trimmedReferral ? { referralCode: trimmedReferral } : {}) };
      const res = await apiRequest("POST", "/api/auth/signup", body);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "Could not create your account.");
      }
      return res.json();
    },
    onSuccess: (data) => {
      setPendingEmail(data.email);
      setEmailState({
        masked: data.verification?.email?.masked ?? "",
        undeliverable: !!data.verification?.email?.undeliverable,
        sandboxCode: data.verification?.email?.sandboxCode ?? null,
      });
      setPhoneRequired(!!data.verification?.phone?.required);
      setPhoneState({
        masked: data.verification?.phone?.masked ?? "",
        undeliverable: !!data.verification?.phone?.undeliverable,
        sandboxCode: data.verification?.phone?.sandboxCode ?? null,
      });
      setStep("verify");
    },
    onError: (err: any) => {
      form.setError("root", { message: err.message || "Could not create your account. Please try again." });
    },
  });

  const handleVerificationDone = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
    // Straight to the profile step — no interstitial "account created" screen.
    navigate("/onboarding");
  };

  if (step === "verify") {
    return (
      <ContactVerificationScreen
        email={pendingEmail}
        emailState={emailState}
        phoneRequired={phoneRequired}
        phoneState={phoneState}
        onDone={handleVerificationDone}
      />
    );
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

                  {/*
                    * Optional referral code. Prefilled from ?ref= when the customer
                    * arrived from a share link, and upper-cased as they type to match
                    * how codes are generated and looked up server-side.
                    */}
                  <FormField
                    control={form.control}
                    name="referralCode"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Referral code (optional)</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            value={field.value ?? ""}
                            onChange={(e) => field.onChange(e.target.value.toUpperCase())}
                            placeholder="Who invited you?"
                            autoCapitalize="characters"
                            autoComplete="off"
                            className="h-12 rounded-lg font-mono tracking-widest"
                            data-testid="input-referral-code"
                          />
                        </FormControl>
                        <p className="text-xs text-muted-foreground">
                          Have a friend's code? You'll both get a cash reward once you verify your BVN and fund your wallet.
                        </p>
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
