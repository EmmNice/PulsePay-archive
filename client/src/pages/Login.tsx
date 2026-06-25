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
import { Eye, EyeOff, MessageCircle, Smartphone, AlertTriangle, ShieldCheck, ArrowLeft } from "lucide-react";
import { Logo } from "@/components/Logo";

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

export default function Login() {
  const [, navigate] = useLocation();
  const [location] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [showPassword, setShowPassword] = useState(false);
  const [loginBlocked, setLoginBlocked] = useState(false);
  const [deviceConflict, setDeviceConflict] = useState(false);
  const [reactivation, setReactivation] = useState<{ userId: string; maskedEmail: string } | null>(null);
  const [otpValue, setOtpValue] = useState("");
  const [otpError, setOtpError] = useState("");

  const [deviceId] = useState<string>(() => getOrCreateDeviceId());

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: "", password: "" },
  });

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
      } else if (code === "DEVICE_CONFLICT") {
        setDeviceConflict(true);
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

  const sharedHeader = (
    <header className="border-b border-border/40 backdrop-blur-md bg-background/70 sticky top-0 z-50">
      <div className="container mx-auto px-4 h-16 flex items-center justify-between">
        <Logo />
        <div className="flex items-center gap-2 sm:gap-3">
          <button
            className="w-9 h-9 rounded-full flex items-center justify-center bg-muted hover:bg-muted/80 transition-colors"
            onClick={() => navigate("/support")}
            aria-label="PulseAssist AI Chat"
            data-testid="button-pulseassist-login"
          >
            <MessageCircle className="w-4 h-4 text-muted-foreground" />
          </button>
          <Link href="/signup">
            <Button className="rounded-full px-5 sm:px-6 font-semibold" data-testid="link-signup-nav">Sign up</Button>
          </Link>
        </div>
      </div>
    </header>
  );

  const sharedBg = (
    <>
      <div className="fixed top-0 right-0 -mr-40 -mt-40 w-[500px] h-[500px] bg-primary/10 rounded-full blur-3xl pointer-events-none" />
      <div className="fixed bottom-0 left-0 -ml-40 -mb-40 w-[400px] h-[400px] bg-accent/10 rounded-full blur-3xl pointer-events-none" />
    </>
  );

  // ── Screen: Device Conflict ────────────────────────────────────────────────
  if (deviceConflict) {
    return (
      <div className="min-h-screen bg-background flex flex-col overflow-x-hidden">
        {sharedBg}
        {sharedHeader}
        <main className="flex-1 flex items-center justify-center px-4 py-16 relative z-10">
          <div className="w-full max-w-md">
            <div className="glass-card p-8 text-center space-y-5">
              <div className="w-16 h-16 bg-red-100 dark:bg-red-900/30 rounded-full flex items-center justify-center mx-auto">
                <Smartphone className="w-8 h-8 text-red-500" />
              </div>
              <div>
                <h2 className="text-xl font-bold text-foreground mb-2">Account Locked to Another Device</h2>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Account active on another device. Please log out from your previous device or contact support to transfer your account to this device.
                </p>
              </div>
              <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4 text-left">
                <div className="flex gap-2 items-start">
                  <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
                  <div>
                    <p className="text-xs font-semibold text-amber-700 dark:text-amber-400 mb-1">CBN Compliance Notice</p>
                    <p className="text-xs text-amber-600 dark:text-amber-500 leading-relaxed">
                      PulsePay enforces a strict one-account-one-device policy as required by the Central Bank of Nigeria to protect your funds.
                    </p>
                  </div>
                </div>
              </div>
              <div className="space-y-3 pt-2">
                <Link href="/support">
                  <Button className="w-full rounded-full font-semibold" data-testid="button-device-conflict-support">
                    Contact Support to Transfer Device
                  </Button>
                </Link>
                <button
                  onClick={() => setDeviceConflict(false)}
                  className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mx-auto transition-colors"
                  data-testid="button-device-conflict-back"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back to login
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── Screen: Device Reactivation OTP ─────────────────────────────────────────
  if (reactivation) {
    return (
      <div className="min-h-screen bg-background flex flex-col overflow-x-hidden">
        {sharedBg}
        {sharedHeader}
        <main className="flex-1 flex items-center justify-center px-4 py-16 relative z-10">
          <div className="w-full max-w-md">
            <div className="text-center mb-8">
              <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
                <ShieldCheck className="w-8 h-8 text-primary" />
              </div>
              <h1 className="text-2xl font-display font-bold text-foreground">New Device Verification</h1>
              <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
                We sent a 6-digit code to <span className="font-semibold text-foreground">{reactivation.maskedEmail}</span>
              </p>
            </div>

            <div className="glass-card p-8 space-y-5">
              <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4">
                <p className="text-xs font-semibold text-amber-700 dark:text-amber-400 mb-1">⚠ CBN Regulatory Notice</p>
                <p className="text-xs text-amber-600 dark:text-amber-500 leading-relaxed">
                  After verifying your identity, a <strong>₦20,000 daily transaction limit</strong> will apply for 24 hours as required by CBN anti-fraud regulations.
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">Verification Code</label>
                <Input
                  data-testid="input-otp"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="Enter 6-digit code"
                  value={otpValue}
                  onChange={(e) => {
                    setOtpValue(e.target.value.replace(/\D/g, "").slice(0, 6));
                    setOtpError("");
                  }}
                  className={`text-center text-2xl tracking-[0.5em] font-mono h-14 ${otpError ? "border-red-500" : ""}`}
                />
                {otpError && <p className="text-xs text-red-500">{otpError}</p>}
                <p className="text-xs text-muted-foreground">Code expires in 10 minutes. Check your spam folder if you don't see it.</p>
              </div>

              <Button
                data-testid="button-verify-otp"
                className="w-full rounded-full font-semibold"
                disabled={otpValue.length < 6 || reactivateMutation.isPending}
                onClick={() => reactivateMutation.mutate()}
              >
                {reactivateMutation.isPending ? "Verifying..." : "Verify & Log In"}
              </Button>

              <div className="text-center">
                <button
                  onClick={() => { setReactivation(null); setOtpValue(""); setOtpError(""); form.reset(); }}
                  className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1 mx-auto transition-colors"
                  data-testid="button-otp-back"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Back to login
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── Screen: Standard Login ───────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-background flex flex-col overflow-x-hidden">
      {sharedBg}
      {sharedHeader}

      <main className="flex-1 flex items-center justify-center px-4 py-16 relative z-10">
        <div className="w-full max-w-md">
          <div className="text-center mb-8">
            <h1 className="text-3xl font-display font-bold text-foreground">Welcome back</h1>
            <p className="text-muted-foreground mt-2">Sign in to your PulsePay account</p>
          </div>

          <div className="glass-card p-8">
            {loginBlocked && (
              <div className="mb-5 p-4 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
                <p className="text-sm font-semibold text-red-700 dark:text-red-400 mb-1">Login blocked</p>
                <p className="text-xs text-red-600 dark:text-red-400 mb-3">Your account has been blocked due to too many failed attempts. Contact support to restore access.</p>
                <div className="flex gap-2 flex-wrap">
                  <Link href="/support">
                    <Button size="sm" variant="outline" className="rounded-full text-xs h-7 px-3" data-testid="button-login-blocked-support">Contact Support</Button>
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
                      <FormLabel>Email address</FormLabel>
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
                      <FormLabel>Password</FormLabel>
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
                            {...field}
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword(!showPassword)}
                            className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                          >
                            {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="flex justify-end -mt-2">
                  <Link href="/forgot-password" className="text-sm text-primary hover:underline" data-testid="link-forgot-password">
                    Forgot password?
                  </Link>
                </div>

                <Button
                  data-testid="button-login"
                  type="submit"
                  className="w-full rounded-full font-semibold"
                  disabled={loginMutation.isPending}
                >
                  {loginMutation.isPending ? "Signing in..." : "Sign in"}
                </Button>
              </form>
            </Form>

            <div className="mt-5 relative">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-border" />
              </div>
              <div className="relative flex justify-center text-xs text-muted-foreground">
                <span className="bg-card px-3">or continue with</span>
              </div>
            </div>

            <Button
              data-testid="button-replit-login"
              variant="outline"
              className="w-full mt-4 rounded-full font-semibold"
              onClick={() => { window.location.href = "/api/login"; }}
            >
              <svg className="w-4 h-4 mr-2" viewBox="0 0 24 24" fill="currentColor">
                <path d="M11.464 0H7.167A1.17 1.17 0 0 0 6 1.167v4.666a1.17 1.17 0 0 0 1.167 1.167h4.297V0zm1.072 0v7h4.297A1.17 1.17 0 0 0 18 5.833V1.167A1.17 1.17 0 0 0 16.833 0H12.536zM6 8v8h5.464V8H6zm6.536 0v8H18V8h-5.464zM6 17.167V22.8a1.2 1.2 0 0 0 1.2 1.2h4.264v-6.833H6zm6.536 0V24h4.264A1.2 1.2 0 0 0 18 22.8v-5.633h-5.464z"/>
              </svg>
              Continue with Replit
            </Button>

            <div className="mt-5 pt-4 border-t border-border/30 flex items-center justify-between">
              <p className="text-sm text-muted-foreground">
                Don't have an account?{" "}
                <Link href="/signup" className="text-primary font-semibold hover:underline">
                  Create one free
                </Link>
              </p>
              <Link href="/admin-login">
                <button className="inline-flex items-center gap-1 text-xs text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0 ml-3" data-testid="link-admin-portal">
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>
                  Admin
                </button>
              </Link>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
