import { useState, useEffect } from "react";
import { useLocation, Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useToast } from "@/hooks/use-toast";
import { Eye, EyeOff, MessageCircle, ShieldCheck, ArrowLeft, Clock, Lock, Fingerprint, Building2 } from "lucide-react";
import { Logo } from "@/components/Logo";
import { motion } from "framer-motion";

const OTP_SECONDS = 5 * 60;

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

/** Trust badges shown below form on auth pages */
function TrustBadges() {
  const badges = [
    { icon: Building2, label: "CBN Licensed" },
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
        <Logo />
      </div>

      <div className="relative z-10 space-y-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.2 }}
        >
          <h2 className="text-3xl font-display font-bold text-primary-foreground leading-tight">
            Banking that moves<br />at the speed of life.
          </h2>
          <p className="text-primary-foreground/70 mt-4 text-base leading-relaxed max-w-sm">
            Trusted by thousands of Nigerians for instant transfers, bill payments, and secure savings.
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
              <ShieldCheck className="w-4 h-4 text-primary-foreground/80" />
            </div>
            <span className="text-sm text-primary-foreground/70 font-medium">NDIC Insured</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-full bg-primary-foreground/10 flex items-center justify-center">
              <Lock className="w-4 h-4 text-primary-foreground/80" />
            </div>
            <span className="text-sm text-primary-foreground/70 font-medium">PCI-DSS Compliant</span>
          </div>
        </motion.div>
      </div>

      <div className="relative z-10">
        <p className="text-xs text-primary-foreground/40">
          PulsePay is licensed by the Central Bank of Nigeria. All deposits are insured by the NDIC.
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
  const [loginBlocked, setLoginBlocked] = useState(false);
  const [reactivation, setReactivation] = useState<{ userId: string; maskedEmail: string } | null>(null);
  const [otpValue, setOtpValue] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpSecondsLeft, setOtpSecondsLeft] = useState(OTP_SECONDS);
  const [otpExpired, setOtpExpired] = useState(false);

  const [deviceId] = useState<string>(() => getOrCreateDeviceId());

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
      if (data?.code === "REQUIRES_REACTIVATION") {
        setReactivation({ userId: data.userId, maskedEmail: data.maskedEmail });
        setOtpSecondsLeft(OTP_SECONDS);
        setOtpExpired(false);
        return;
      }
      queryClient.setQueryData(["/api/auth/user"], data);
      navigate("/");
    },
    onError: (err: any) => {
      const message = err.message || "Invalid email or password";
      const code = (err as any).code;
      if (code === "LOGIN_BLOCKED") {
        setLoginBlocked(true);
      } else if (code === "EMAIL_NOT_VERIFIED") {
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
        toast({ title: "Login failed", description: message, variant: "destructive" });
      }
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
      try { localStorage.setItem("pulsepay_device_verified", "true"); } catch (_) {}
      queryClient.setQueryData(["/api/auth/user"], user);
      navigate("/");
      toast({
        title: "Device verified",
        description: "Logged in. A ₦20,000 daily limit applies for 24 hours (CBN regulation).",
      });
    },
    onError: (err: any) => {
      const code = (err as any).code;
      if (code === "INVALID_OTP") {
        setOtpError("Invalid or expired code. Please try again.");
      } else {
        setOtpError(err.message || "Verification failed. Please try again.");
      }
    },
  });

  // ── Screen: Device Reactivation OTP ─────────────────────────────────────────
  if (reactivation) {
    return (
      <div className="min-h-screen flex flex-col lg:flex-row">
        <BrandPanel />
        <div className="flex-1 flex flex-col bg-background">
          {/* Mobile header */}
          <header className="lg:hidden border-b border-border/40 bg-primary px-4 py-4">
            <div className="flex items-center justify-between">
              <Logo />
              <button
                className="w-9 h-9 rounded-full flex items-center justify-center bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors"
                onClick={() => navigate("/support")}
                aria-label="PulseAssist AI Chat"
                data-testid="button-pulseassist-login"
              >
                <MessageCircle className="w-4 h-4 text-primary-foreground/70" />
              </button>
            </div>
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
                <div className="bg-warning-surface border border-warning/20 rounded-lg p-4">
                  <p className="text-xs font-semibold text-warning mb-1">CBN Regulatory Notice</p>
                  <p className="text-xs text-warning/80 leading-relaxed">
                    After verifying your identity, a <strong>₦20,000 daily transaction limit</strong> will apply for 24 hours as required by CBN anti-fraud regulations.
                  </p>
                </div>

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

  // ── Screen: Standard Login ───────────────────────────────────────────────────
  return (
    <div className="min-h-screen flex flex-col lg:flex-row">
      <BrandPanel />

      <div className="flex-1 flex flex-col bg-background">
        {/* Mobile branded header */}
        <header className="lg:hidden bg-primary px-4 py-4">
          <div className="flex items-center justify-between">
            <Logo />
            <div className="flex items-center gap-2">
              <button
                className="w-9 h-9 rounded-full flex items-center justify-center bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors"
                onClick={() => navigate("/support")}
                aria-label="PulseAssist AI Chat"
                data-testid="button-pulseassist-login"
              >
                <MessageCircle className="w-4 h-4 text-primary-foreground/70" />
              </button>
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
            <button
              className="w-9 h-9 rounded-full flex items-center justify-center bg-muted hover:bg-muted/80 transition-colors"
              onClick={() => navigate("/support")}
              aria-label="PulseAssist AI Chat"
              data-testid="button-pulseassist-login-desktop"
            >
              <MessageCircle className="w-4 h-4 text-muted-foreground" />
            </button>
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
              {loginBlocked && (
                <div className="mb-5 p-4 rounded-lg bg-destructive-surface border border-destructive/20" role="alert">
                  <p className="text-sm font-semibold text-destructive mb-1">Login blocked</p>
                  <p className="text-xs text-destructive/80 mb-3">Your account has been blocked due to too many failed attempts. Contact support to restore access.</p>
                  <div className="flex gap-2 flex-wrap">
                    <Link href="/support">
                      <Button size="sm" variant="outline" className="rounded-lg text-xs h-7 px-3" data-testid="button-login-blocked-support">Contact Support</Button>
                    </Link>
                    <button
                      className="text-xs text-primary hover:underline flex items-center gap-1"
                      onClick={() => navigate("/support")}
                      data-testid="button-login-blocked-ai"
                    >
                      <MessageCircle className="w-3 h-3" />Ask PulseAssist
                    </button>
                  </div>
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
                            autoComplete="email"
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
