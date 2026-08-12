import React from 'react';
import { useState, useEffect, useRef, useCallback } from "react";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { Link } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useTheme } from "@/hooks/use-theme";
import {
  Shield, ChevronRight, ChevronDown, Lock, KeyRound, Moon, Sun, Globe,
  Bell, HelpCircle, FileText, ScrollText, LogOut, ShieldCheck, Fingerprint,
  X, Trash2, AlertTriangle, Eye, EyeOff, Loader2, ArrowLeft, Delete,
  Smartphone, RefreshCw, Gift, Copy, Check, Users,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";

// ── PIN screen helpers ──────────────────────────────────────────────────────

function PinDots({ filled, total = 4 }: { filled: number; total?: number }) {
  return (
    <div className="flex gap-5 justify-center my-10 select-none" aria-hidden>
      {Array.from({ length: total }).map((_, i) => (
        <motion.div
          key={i}
          animate={i === filled - 1 ? { scale: [1, 1.35, 1] } : { scale: 1 }}
          transition={{ duration: 0.18 }}
          className={`w-4 h-4 rounded-full border-2 transition-colors duration-150 ${
            i < filled ? "bg-primary border-primary" : "border-border bg-transparent"
          }`}
        />
      ))}
    </div>
  );
}

function OtpDots({ filled, total = 6 }: { filled: number; total?: number }) {
  return (
    <div className="flex gap-3 justify-center my-10 select-none" aria-hidden>
      {Array.from({ length: total }).map((_, i) => (
        <motion.div
          key={i}
          animate={i === filled - 1 ? { scale: [1, 1.25, 1] } : { scale: 1 }}
          transition={{ duration: 0.15 }}
          className={`w-3.5 h-3.5 rounded-full border-2 transition-colors duration-150 ${
            i < filled ? "bg-primary border-primary" : "border-border bg-transparent"
          }`}
        />
      ))}
    </div>
  );
}

function NumKeypad({ onDigit, onDelete, disabled }: {
  onDigit: (d: string) => void;
  onDelete: () => void;
  disabled?: boolean;
}) {
  const rows = [["1","2","3"],["4","5","6"],["7","8","9"],["","0","⌫"]];
  return (
    <div className="w-full max-w-[300px] mx-auto space-y-3 select-none">
      {rows.map((row, ri) => (
        <div key={ri} className="grid grid-cols-3 gap-3">
          {row.map((k, ki) => {
            if (k === "") return <div key={ki} />;
            if (k === "⌫") return (
              <button
                key={ki}
                onClick={onDelete}
                disabled={disabled}
                data-testid="keypad-delete"
                className="h-16 rounded-2xl bg-muted/60 flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-all disabled:opacity-40"
              >
                <Delete className="w-5 h-5" />
              </button>
            );
            return (
              <button
                key={ki}
                onClick={() => onDigit(k)}
                disabled={disabled}
                data-testid={`keypad-${k}`}
                className="h-16 rounded-2xl bg-muted/40 hover:bg-muted active:scale-95 transition-all text-xl font-semibold text-foreground disabled:opacity-40"
              >
                {k}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ── PIN Management Screen ───────────────────────────────────────────────────

type PinPhase =
  | "enter-new"
  | "confirm-new"
  | "enter-old"
  | "enter-change-new"
  | "confirm-change-new"
  | "enter-otp"
  | "enter-reset-new"
  | "confirm-reset-new";

const PIN_META: Record<PinPhase, { title: string; sub: string }> = {
  "enter-new":          { title: "Set Transfer PIN",   sub: "Choose a secure 4-digit PIN for all transfers" },
  "confirm-new":        { title: "Confirm Your PIN",   sub: "Re-enter the same 4 digits to confirm" },
  "enter-old":          { title: "Change Transfer PIN", sub: "Enter your current PIN to continue" },
  "enter-change-new":   { title: "New Transfer PIN",   sub: "Choose a new 4-digit PIN" },
  "confirm-change-new": { title: "Confirm New PIN",    sub: "Re-enter your new PIN to confirm" },
  "enter-otp":          { title: "Enter Reset Code",   sub: "Enter the 6-digit code sent to your email" },
  "enter-reset-new":    { title: "Create New PIN",     sub: "Enter your new 4-digit transfer PIN" },
  "confirm-reset-new":  { title: "Confirm New PIN",    sub: "Re-enter the PIN to confirm" },
};

function PinScreen({ onBack, user }: { onBack: () => void; user: any }) {
  const { toast } = useToast();

  const hasPin = !!(user?.hasPin);
  const forceReset = !!(user?.forcesPinReset);

  const [phase, setPhase] = useState<PinPhase>(!forceReset && hasPin ? "enter-old" : "enter-new");
  const [entry, setEntry] = useState("");
  const [firstEntry, setFirstEntry] = useState("");
  const [oldPin, setOldPin] = useState("");
  const [savedOtp, setSavedOtp] = useState("");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [otpSending, setOtpSending] = useState(false);

  const isOtpPhase = phase === "enter-otp";
  const maxLen = isOtpPhase ? 6 : 4;
  const meta = PIN_META[phase];

  // Ref snapshot so async callbacks always get latest state
  const snap = useRef({ phase, entry, firstEntry, oldPin, savedOtp });
  snap.current = { phase, entry, firstEntry, oldPin, savedOtp };

  function addDigit(d: string) {
    if (isLoading) return;
    setEntry(prev => {
      if (prev.length >= maxLen) return prev;
      setError("");
      return prev + d;
    });
  }

  function delDigit() {
    if (isLoading) return;
    setEntry(prev => prev.slice(0, -1));
    setError("");
  }

  const advance = useCallback(async (currentEntry: string) => {
    const { phase, firstEntry, oldPin, savedOtp } = snap.current;
    setError("");

    switch (phase) {
      case "enter-new":
        setFirstEntry(currentEntry);
        setEntry("");
        setPhase("confirm-new");
        break;

      case "confirm-new":
        if (currentEntry !== firstEntry) {
          setError("PINs don't match. Try again.");
          setEntry("");
          return;
        }
        await submitSet(firstEntry, undefined);
        break;

      case "enter-old":
        setOldPin(currentEntry);
        setEntry("");
        setPhase("enter-change-new");
        break;

      case "enter-change-new":
        setFirstEntry(currentEntry);
        setEntry("");
        setPhase("confirm-change-new");
        break;

      case "confirm-change-new":
        if (currentEntry !== firstEntry) {
          setError("PINs don't match. Try again.");
          setEntry("");
          return;
        }
        await submitSet(firstEntry, oldPin);
        break;

      case "enter-otp":
        setSavedOtp(currentEntry);
        setEntry("");
        setPhase("enter-reset-new");
        break;

      case "enter-reset-new":
        setFirstEntry(currentEntry);
        setEntry("");
        setPhase("confirm-reset-new");
        break;

      case "confirm-reset-new":
        if (currentEntry !== firstEntry) {
          setError("PINs don't match. Try again.");
          setEntry("");
          return;
        }
        await submitReset(savedOtp, firstEntry);
        break;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-advance when entry reaches required length
  useEffect(() => {
    if (entry.length === maxLen && !isLoading) {
      const t = setTimeout(() => advance(entry), 220);
      return () => clearTimeout(t);
    }
    // No timer scheduled on this path — return an explicit no-cleanup value so
    // every branch returns consistently (noImplicitReturns).
    return undefined;
  }, [entry, maxLen, isLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submitSet(pin: string, old: string | undefined) {
    setIsLoading(true);
    try {
      await apiRequest("POST", "/api/user/pin/set", { pin, ...(old ? { oldPin: old } : {}) });
      await queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({ title: old ? "PIN changed!" : "PIN set!", description: "Your transfer PIN is active." });
      onBack();
    } catch (e: any) {
      const msg = e.message || "Failed to save PIN";
      setError(msg);
      if (msg.includes("WRONG_PIN") || msg.toLowerCase().includes("incorrect")) {
        setPhase("enter-old");
      }
      setEntry("");
    } finally {
      setIsLoading(false);
    }
  }

  async function submitReset(otp: string, pin: string) {
    setIsLoading(true);
    try {
      await apiRequest("POST", "/api/pin/reset-verify", { otp, newPin: pin });
      await queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({ title: "PIN reset!", description: "Your new transfer PIN is active." });
      onBack();
    } catch (e: any) {
      const msg = e.message || "Reset failed";
      if (msg.toLowerCase().includes("otp") || msg.toLowerCase().includes("expire") || msg.toLowerCase().includes("code")) {
        setError("Invalid or expired code. Please request a new one.");
        setPhase("enter-otp");
      } else {
        setError(msg);
      }
      setEntry("");
    } finally {
      setIsLoading(false);
    }
  }

  async function sendForgotOtp() {
    setOtpSending(true);
    try {
      const res = await apiRequest("POST", "/api/pin/reset-request");
      const data = await res.json();
      setMaskedEmail(data.maskedEmail || "your email");
      setEntry("");
      setPhase("enter-otp");
    } catch (e: any) {
      setError(e.message || "Failed to send reset code. Try again.");
    } finally {
      setOtpSending(false);
    }
  }

  const isForceSetup = forceReset && (phase === "enter-new" || phase === "confirm-new");

  return (
    <Layout>
      <div className="max-w-md mx-auto flex flex-col min-h-[80vh]">
        {/* Header */}
        <div className="flex items-center gap-3 px-1 pt-2 pb-4">
          {!isForceSetup && (
            <button
              onClick={onBack}
              className="w-9 h-9 flex items-center justify-center rounded-xl hover:bg-muted transition-colors"
              data-testid="pin-back-btn"
            >
              <ArrowLeft className="w-5 h-5 text-foreground" />
            </button>
          )}
          <div>
            <h1 className="text-lg font-bold text-foreground">{meta.title}</h1>
            <p className="text-xs text-muted-foreground">{isOtpPhase && maskedEmail ? `Code sent to ${maskedEmail}` : meta.sub}</p>
          </div>
        </div>

        {/* Force-reset banner */}
        {isForceSetup && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-2 mx-1 rounded-2xl bg-amber-50 dark:bg-amber-900/25 border border-amber-200 dark:border-amber-800/60 px-4 py-3"
          >
            <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">Security requirement</p>
            <p className="text-xs text-amber-600 dark:text-amber-500 mt-0.5">Your transfer PIN was reset by an administrator. Please set a new one to continue using PulsePay.</p>
          </motion.div>
        )}

        {/* Dots indicator */}
        <div className="flex-1 flex flex-col items-center pt-4">
          {isOtpPhase
            ? <OtpDots filled={entry.length} />
            : <PinDots filled={entry.length} />
          }

          {/* Error */}
          <AnimatePresence>
            {error && (
              <motion.p
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="text-sm text-destructive text-center mb-4 font-medium flex items-center gap-1.5"
              >
                <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
              </motion.p>
            )}
          </AnimatePresence>

          {/* Loading spinner */}
          {isLoading && (
            <div className="flex items-center justify-center mb-4">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
            </div>
          )}

          {/* Keypad */}
          <NumKeypad onDigit={addDigit} onDelete={delDigit} disabled={isLoading} />

          {/* Forgot PIN link (only during enter-old phase) */}
          {phase === "enter-old" && (
            <button
              onClick={sendForgotOtp}
              disabled={otpSending}
              data-testid="btn-forgot-pin"
              className="mt-6 text-sm text-primary hover:underline disabled:opacity-50 flex items-center gap-1.5"
            >
              {otpSending ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending code…</> : "Forgot PIN? Reset via email"}
            </button>
          )}

          {/* Resend OTP (only during enter-otp phase) */}
          {phase === "enter-otp" && (
            <button
              onClick={sendForgotOtp}
              disabled={otpSending}
              data-testid="btn-resend-otp"
              className="mt-6 text-sm text-muted-foreground hover:text-primary flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {otpSending ? "Sending…" : "Resend code"}
            </button>
          )}
        </div>
      </div>
    </Layout>
  );
}

// ── Biometric Screen ────────────────────────────────────────────────────────


// ── App Lock Settings Screen ─────────────────────────────────────────────────

type LockMode = "immediately" | "1min" | "5min" | "10min" | "never";

const LOCK_OPTIONS: { value: LockMode; label: string; desc: string }[] = [
  { value: "immediately", label: "Immediately",    desc: "Lock as soon as you leave the app" },
  { value: "1min",        label: "After 1 minute", desc: "Lock after 1 min in background" },
  { value: "5min",        label: "After 5 minutes",desc: "Lock after 5 min in background" },
  { value: "10min",       label: "After 10 minutes",desc: "Lock after 10 min in background" },
  { value: "never",       label: "Never",           desc: "Stay unlocked — not recommended" },
];

function AppLockSettingsScreen({ onBack }: { onBack: () => void }) {
  const [mode, setMode] = React.useState<LockMode>(
    () => (localStorage.getItem("pulsepay_lock_mode") as LockMode) ?? "immediately"
  );

  function select(v: LockMode) {
    setMode(v);
    localStorage.setItem("pulsepay_lock_mode", v);
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">
        <div className="space-y-5">
          <p className="text-sm text-muted-foreground leading-relaxed">
            Choose when PulsePay locks and requires your PIN or biometric to re-enter.
            We recommend <span className="font-semibold text-foreground">Immediately</span> for maximum security.
          </p>

          {/* Warning for "never" */}
          {mode === "never" && (
            <div className="flex gap-3 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/40">
              <svg className="w-5 h-5 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
              <p className="text-xs text-amber-700 dark:text-amber-400 leading-relaxed font-medium">
                Disabling app lock means anyone with access to your device can open PulsePay without verification.
              </p>
            </div>
          )}

          <div className="rounded-2xl border border-border/50 bg-card overflow-hidden divide-y divide-border/40">
            {LOCK_OPTIONS.map(opt => (
              <button key={opt.value} type="button"
                onClick={() => select(opt.value)}
                className="w-full flex items-center justify-between px-5 py-4 hover:bg-muted/40 transition-colors active:scale-[0.99]"
              >
                <div className="text-left">
                  <p className={`text-sm font-semibold ${opt.value === "never" ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}>
                    {opt.label}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">{opt.desc}</p>
                </div>
                <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all ${
                  mode === opt.value
                    ? "border-primary bg-primary"
                    : "border-border/60 bg-transparent"
                }`}>
                  {mode === opt.value && (
                    <svg className="w-2.5 h-2.5 text-primary-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12"/>
                    </svg>
                  )}
                </div>
              </button>
            ))}
          </div>

          <p className="text-xs text-muted-foreground text-center px-4">
            This setting takes effect immediately on your next app background.
          </p>
        </div>
      </div>
    </Layout>
  );
}

function BiometricScreen({ onBack }: { onBack: () => void }) {
  const STORAGE_KEY = "pulsepay_biometric_enabled";
  const [enabled, setEnabled] = useState(() => localStorage.getItem(STORAGE_KEY) === "true");

  function toggle() {
    const next = !enabled;
    setEnabled(next);
    localStorage.setItem(STORAGE_KEY, String(next));
  }

  const isWebAuthnAvailable = !!(
    typeof window !== "undefined" &&
    window.PublicKeyCredential &&
    navigator.credentials
  );

  return (
    <Layout>
      <div className="max-w-md mx-auto">
        <div className="px-1 pt-2 pb-6">
          {/* Layout header provides the back arrow */}
          <h1 className="text-lg font-bold text-foreground">Biometric Login</h1>
        </div>

        {/* Icon */}
        <div className="flex flex-col items-center py-8">
          <div className="w-24 h-24 rounded-3xl bg-primary/10 flex items-center justify-center mb-5">
            <Fingerprint className="w-12 h-12 text-primary" />
          </div>
          <p className="text-xl font-bold text-foreground mb-2">Face ID & Fingerprint</p>
          <p className="text-sm text-muted-foreground text-center max-w-xs leading-relaxed">
            Use your device's biometric sensor to log in quickly and securely without typing your password.
          </p>
        </div>

        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
          <div className="flex items-center gap-4 px-5 py-4">
            <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
              <Fingerprint className="w-4 h-4 text-muted-foreground" />
            </div>
            <div className="flex-1">
              <p className="font-semibold text-sm text-foreground">Enable Biometric Login</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {isWebAuthnAvailable ? "Your device supports biometric authentication" : "Available in the PulsePay mobile app"}
              </p>
            </div>
            <button
              onClick={toggle}
              data-testid="toggle-biometric"
              className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
              aria-label="Toggle biometric login"
            >
              <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${enabled ? "translate-x-5" : ""}`} />
            </button>
          </div>
        </div>

        {!isWebAuthnAvailable && (
          <div className="rounded-2xl border border-border/50 bg-card px-5 py-4 mb-4">
            <div className="flex items-start gap-3">
              <Smartphone className="w-5 h-5 text-muted-foreground shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-foreground">Mobile App Required</p>
                <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                  Full biometric login (Face ID / Fingerprint) is available in the PulsePay mobile app. Your preference is saved and will be applied when you use the app.
                </p>
              </div>
            </div>
          </div>
        )}

        {enabled && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-2xl bg-primary/5 border border-primary/20 px-5 py-4"
          >
            <p className="text-sm font-semibold text-primary mb-1">Biometric login enabled</p>
            <p className="text-xs text-muted-foreground">
              Your preference is saved. You'll be prompted for biometric authentication on your next login via the mobile app.
            </p>
          </motion.div>
        )}
      </div>
    </Layout>
  );
}

// ── Settings Row & Section header ───────────────────────────────────────────

const passwordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "At least 8 characters"),
  confirmPassword: z.string().min(1, "Please confirm"),
}).refine(d => d.newPassword === d.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});
type PasswordForm = z.infer<typeof passwordSchema>;

type ExpandSection = "security" | "preferences" | "legal" | null;

function SettingsRow({
  icon: Icon,
  label,
  subtitle,
  onClick,
  rightElement,
  destructive,
  "data-testid": testId,
}: {
  icon: React.ElementType;
  label: string;
  subtitle?: string;
  onClick?: () => void;
  rightElement?: React.ReactNode;
  destructive?: boolean;
  "data-testid"?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-4 px-5 py-4 hover:bg-muted/40 transition-colors text-left active:bg-muted/60 ${destructive ? "text-destructive" : ""}`}
      data-testid={testId}
    >
      <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${destructive ? "bg-destructive/10" : "bg-muted"}`}>
        <Icon className={`w-4 h-4 ${destructive ? "text-destructive" : "text-muted-foreground"}`} />
      </div>
      <div className="flex-1 min-w-0">
        <p className={`font-semibold text-sm ${destructive ? "text-destructive" : "text-foreground"}`}>{label}</p>
        {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
      </div>
      {rightElement ?? <ChevronRight className={`w-4 h-4 shrink-0 ${destructive ? "text-destructive/50" : "text-muted-foreground"}`} />}
    </button>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest px-5 pt-5 pb-2">{label}</p>
  );
}

function ReferralCard() {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const { data: referral, isLoading } = useQuery<any>({
    queryKey: ["/api/user/referral"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/user/referral");
      return r.json();
    },
    staleTime: 30000,
  });

  const handleCopy = () => {
    if (!referral?.referralCode) return;
    navigator.clipboard.writeText(referral.referralCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({ title: "Referral code copied!" });
    });
  };

  const handleShare = () => {
    const link = referral?.shareLink || `https://pulsepay.com.ng/register?ref=${referral?.referralCode}`;
    if (navigator.share) {
      navigator.share({ title: "Join me on PulsePay", text: `Use my referral code ${referral?.referralCode} to sign up — we both win!`, url: link }).catch(() => {});
    } else {
      navigator.clipboard.writeText(link);
      toast({ title: "Share link copied!" });
    }
  };

  if (isLoading) {
    return <div className="mx-4 mb-2 h-28 rounded-2xl bg-muted animate-pulse" />;
  }

  const code = referral?.referralCode ?? "—";
  const tokens = referral?.freeTransferTokens ?? 0;
  const completed = referral?.stats?.completed ?? 0;
  const pending = referral?.stats?.pending ?? 0;

  return (
    <div className="mx-4 mb-2 rounded-2xl bg-gradient-to-br from-primary/10 via-primary/5 to-background border border-primary/20 overflow-hidden">
      <div className="px-5 pt-4 pb-3">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-primary/15 flex items-center justify-center">
              <Gift className="w-4 h-4 text-primary" />
            </div>
            <div>
              <p className="text-sm font-bold text-foreground">Refer &amp; Earn</p>
              <p className="text-[10px] text-muted-foreground">Share your code, earn free transfers</p>
            </div>
          </div>
          {tokens > 0 && (
            <div className="flex items-center gap-1 bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800/40 rounded-full px-2.5 py-1">
              <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">{tokens} token{tokens !== 1 ? "s" : ""}</span>
            </div>
          )}
        </div>

        {/* Referral code display */}
        <div className="flex items-center gap-2 bg-background/70 border border-border/60 rounded-xl px-4 py-2.5 mb-3">
          <span className="flex-1 font-mono text-lg font-bold tracking-[0.2em] text-foreground">{code}</span>
          <button onClick={handleCopy} className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground">
            {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>

        {/* Stats row */}
        <div className="flex items-center gap-4 mb-3">
          <div className="flex items-center gap-1.5">
            <Users className="w-3 h-3 text-muted-foreground" />
            <span className="text-xs text-muted-foreground">{completed} reward{completed !== 1 ? "s" : ""} earned</span>
          </div>
          {pending > 0 && (
            <div className="flex items-center gap-1.5">
              <div className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span className="text-xs text-muted-foreground">{pending} pending</span>
            </div>
          )}
        </div>

        <button
          onClick={handleShare}
          className="w-full h-9 rounded-xl bg-primary text-primary-foreground text-xs font-bold hover:opacity-90 transition-opacity"
        >
          Share My Code
        </button>

        <p className="text-[10px] text-muted-foreground text-center mt-2 leading-relaxed">
          Invite friends · They verify BVN + fund ₦1,000 · You earn 3 free transfers
        </p>
      </div>
    </div>
  );
}

// ── Main Settings Page ──────────────────────────────────────────────────────

type AppScreen = "main" | "pin" | "biometric" | "app-lock-settings";

export default function Settings() {
  const { user, logout } = useAuth();
  const { toast } = useToast();
  const { theme, setTheme } = useTheme();
  const [expanded, setExpanded] = useState<ExpandSection>(null);
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [screen, setScreen] = useState<AppScreen>("main");

  const toggle = (section: ExpandSection) =>
    setExpanded(prev => (prev === section ? null : section));

  // Auto-open PIN screen if admin forced a PIN reset
  useEffect(() => {
    if ((user as any)?.forcesPinReset) {
      setScreen("pin");
    }
  }, [(user as any)?.forcesPinReset]);

  const passwordForm = useForm<PasswordForm>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
  });

  const passwordMutation = useMutation({
    mutationFn: async (data: PasswordForm) => {
      const res = await apiRequest("PATCH", "/api/auth/password", {
        currentPassword: data.currentPassword,
        newPassword: data.newPassword,
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Password changed", description: "Your password has been updated." });
      passwordForm.reset();
      setShowPasswordForm(false);
    },
    onError: (err: Error) => {
      toast({ title: "Failed", description: err.message, variant: "destructive" });
    },
  });

  const kycTier = (user as any)?.kycTier ?? 0;
  const isLocalAuth = user?.authProvider !== "replit";
  const hasPin = !!(user as any)?.hasPin;
  const [isBiometricEnabled] = useState(() => {
    try { return localStorage.getItem("pulsepay_biometric_enabled") === "true"; } catch { return false; }
  });

  // Render sub-screens
  if (screen === "pin") {
    return <PinScreen onBack={() => setScreen("main")} user={user} />;
  }
  if (screen === "app-lock-settings") {
    return <AppLockSettingsScreen onBack={() => setScreen("main")} />;
  }

  if (screen === "biometric") {
    return <BiometricScreen onBack={() => setScreen("main")} />;
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto">

        {/* ── Referrals & Rewards ── */}
        <SectionHeader label="Referrals & Rewards" />
        <ReferralCard />

        {/* ── Security ── */}
        <SectionHeader label="Security" />
        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
          <SettingsRow
            icon={Shield}
            label="Security & Verification"
            subtitle={`KYC Tier ${kycTier} · Tap to expand`}
            onClick={() => toggle("security")}
            rightElement={
              <ChevronDown
                className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${expanded === "security" ? "rotate-180" : ""}`}
              />
            }
            data-testid="row-security"
          />

          <AnimatePresence>
            {expanded === "security" && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="overflow-hidden border-t border-border/40"
              >
                {/* Verification status */}
                <Link href="/kyc">
                  <div className="flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 cursor-pointer" data-testid="row-kyc">
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <ShieldCheck className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Verification Status</p>
                      <p className="text-xs text-muted-foreground">Tier {kycTier} — {kycTier >= 2 ? "Fully verified" : kycTier >= 1 ? "Basic verified" : "Unverified"}</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </div>
                </Link>

                {/* Change password — local auth only */}
                {isLocalAuth && (
                  <div className="border-t border-border/30">
                    <button
                      onClick={() => setShowPasswordForm(v => !v)}
                      className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                      data-testid="row-change-password"
                    >
                      <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                        <Lock className="w-4 h-4 text-muted-foreground" />
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium">Change Password</p>
                        <p className="text-xs text-muted-foreground">Update your login password</p>
                      </div>
                      {showPasswordForm
                        ? <X className="w-4 h-4 text-muted-foreground shrink-0" />
                        : <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />}
                    </button>

                    <AnimatePresence>
                      {showPasswordForm && (
                        <motion.div
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: "auto", opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{ duration: 0.18 }}
                          className="overflow-hidden"
                        >
                          <form
                            onSubmit={passwordForm.handleSubmit(d => passwordMutation.mutate(d))}
                            className="px-5 pb-4 pt-1 space-y-3"
                          >
                            <div className="space-y-1">
                              <Label className="text-xs">Current Password</Label>
                              <Input
                                type="password"
                                {...passwordForm.register("currentPassword")}
                                placeholder="Enter current password"
                                className="rounded-xl h-10 text-sm"
                                data-testid="input-current-password"
                              />
                              {passwordForm.formState.errors.currentPassword && (
                                <p className="text-xs text-destructive">{passwordForm.formState.errors.currentPassword.message}</p>
                              )}
                            </div>
                            <div className="space-y-1">
                              <Label className="text-xs">New Password</Label>
                              <Input
                                type="password"
                                {...passwordForm.register("newPassword")}
                                placeholder="At least 8 characters"
                                className="rounded-xl h-10 text-sm"
                                data-testid="input-new-password"
                              />
                              {passwordForm.formState.errors.newPassword && (
                                <p className="text-xs text-destructive">{passwordForm.formState.errors.newPassword.message}</p>
                              )}
                            </div>
                            <div className="space-y-1">
                              <Label className="text-xs">Confirm New Password</Label>
                              <Input
                                type="password"
                                {...passwordForm.register("confirmPassword")}
                                placeholder="Repeat new password"
                                className="rounded-xl h-10 text-sm"
                                data-testid="input-confirm-password"
                              />
                              {passwordForm.formState.errors.confirmPassword && (
                                <p className="text-xs text-destructive">{passwordForm.formState.errors.confirmPassword.message}</p>
                              )}
                            </div>
                            <Button
                              type="submit"
                              className="w-full rounded-xl h-10 text-sm font-semibold"
                              disabled={passwordMutation.isPending}
                              data-testid="button-change-password"
                            >
                              {passwordMutation.isPending ? "Updating..." : "Update Password"}
                            </Button>
                          </form>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                )}

                {/* Transaction PIN */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => setScreen("pin")}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-transaction-pin"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <KeyRound className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Transaction PIN</p>
                      <p className="text-xs text-muted-foreground">
                        {hasPin ? "Change or reset your 4-digit transfer PIN" : "Set up a 4-digit transfer PIN"}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {hasPin && (
                        <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 dark:bg-emerald-900/30 dark:text-emerald-400 px-2 py-0.5 rounded-full">Active</span>
                      )}
                      <ChevronRight className="w-4 h-4 text-muted-foreground" />
                    </div>
                  </button>
                </div>

                {/* App Lock Timeout */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => setScreen("app-lock-settings")}
                    className="w-full flex items-center gap-3.5 px-4 py-3.5 hover:bg-muted/40 transition-colors active:scale-[0.99] text-left"
                  >
                    <div className="w-9 h-9 rounded-xl bg-blue-500/10 flex items-center justify-center shrink-0">
                      <svg className="w-4.5 h-4.5 text-blue-600 dark:text-blue-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                      </svg>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-foreground">App Lock</p>
                      <p className="text-xs text-muted-foreground mt-0.5 capitalize">
                        {(() => {
                          const m = localStorage.getItem("pulsepay_lock_mode") ?? "5min";
                          const labels: Record<string,string> = { immediately: "Locks immediately", "1min": "Locks after 1 min", "5min": "Locks after 5 mins", "10min": "Locks after 10 mins", never: "Never locks" };
                          return labels[m] ?? "Locks after 5 mins";
                        })()}
                      </p>
                    </div>
                    <svg className="w-4 h-4 text-muted-foreground shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="9 18 15 12 9 6"/>
                    </svg>
                  </button>
                </div>

                {/* Biometric */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => setScreen("biometric")}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-biometric"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <Fingerprint className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Biometric Login</p>
                      <p className="text-xs text-muted-foreground">
                        {isBiometricEnabled ? "Enabled — Face ID / Fingerprint" : "Face ID / Fingerprint (mobile app)"}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isBiometricEnabled && (
                        <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 dark:bg-emerald-900/30 dark:text-emerald-400 px-2 py-0.5 rounded-full">Enabled</span>
                      )}
                      <ChevronRight className="w-4 h-4 text-muted-foreground" />
                    </div>
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* ── Preferences ── */}
        <SectionHeader label="Preferences" />
        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
          <SettingsRow
            icon={Globe}
            label="Preferences"
            subtitle="Language, dark mode, notifications"
            onClick={() => toggle("preferences")}
            rightElement={
              <ChevronDown
                className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${expanded === "preferences" ? "rotate-180" : ""}`}
              />
            }
            data-testid="row-preferences"
          />

          <AnimatePresence>
            {expanded === "preferences" && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="overflow-hidden border-t border-border/40"
              >
                {/* Dark mode toggle */}
                <div className="flex items-center gap-4 px-5 py-3.5">
                  <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                    {theme === "dark" ? <Moon className="w-4 h-4 text-muted-foreground" /> : <Sun className="w-4 h-4 text-muted-foreground" />}
                  </div>
                  <div className="flex-1">
                    <p className="text-sm font-medium">Dark Mode</p>
                    <p className="text-xs text-muted-foreground">{theme === "dark" ? "On" : "Off"}</p>
                  </div>
                  <button
                    onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
                    className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${theme === "dark" ? "bg-primary" : "bg-muted-foreground/30"}`}
                    data-testid="toggle-dark-mode"
                    aria-label="Toggle dark mode"
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${theme === "dark" ? "translate-x-5" : ""}`}
                    />
                  </button>
                </div>

                {/* Language */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => toast({ title: "Coming soon", description: "Language selection will be available soon." })}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-language"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <Globe className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Language</p>
                      <p className="text-xs text-muted-foreground">English (Nigeria)</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </button>
                </div>

                {/* Push notifications */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => toast({ title: "Coming soon", description: "Notification settings will be available in the mobile app." })}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-notifications"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <Bell className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Push Notifications</p>
                      <p className="text-xs text-muted-foreground">Manage alerts and updates</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* ── Support & Legal ── */}
        <SectionHeader label="Support & Legal" />
        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
          <SettingsRow
            icon={HelpCircle}
            label="Support & Legal"
            subtitle="Help, privacy, terms"
            onClick={() => toggle("legal")}
            rightElement={
              <ChevronDown
                className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${expanded === "legal" ? "rotate-180" : ""}`}
              />
            }
            data-testid="row-support-legal"
          />

          <AnimatePresence>
            {expanded === "legal" && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="overflow-hidden border-t border-border/40"
              >
                <Link href="/support">
                  <div className="flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 cursor-pointer" data-testid="row-help-center">
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <HelpCircle className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Help Center</p>
                      <p className="text-xs text-muted-foreground">Chat with support</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </div>
                </Link>
                <div className="border-t border-border/30">
                  <Link href="/privacy">
                    <div className="flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 cursor-pointer" data-testid="row-privacy">
                      <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                        <FileText className="w-4 h-4 text-muted-foreground" />
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium">Privacy Policy</p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                    </div>
                  </Link>
                </div>
                <div className="border-t border-border/30">
                  <Link href="/terms">
                    <div className="flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 cursor-pointer" data-testid="row-terms">
                      <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                        <ScrollText className="w-4 h-4 text-muted-foreground" />
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium">Terms of Service</p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                    </div>
                  </Link>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* ── Log Out ── */}
        <div className="rounded-2xl border border-destructive/20 bg-card overflow-hidden mt-6">
          <SettingsRow
            icon={LogOut}
            label="Sign Out"
            subtitle="You'll be returned to the login screen"
            onClick={() => logout()}
            destructive
            data-testid="button-logout-settings"
          />
        </div>

        {/* ── Close Account ── */}
        {isLocalAuth && <CloseAccountSection />}

        <p className="text-center text-[10px] text-muted-foreground/50 py-6">© 2026 PulsePay. A product of ENICE Group Technology. All rights reserved.</p>
      </div>
    </Layout>
  );
}

// ── Close Account (separate component for clarity) ─────────────────────────
type DeleteStep = "idle" | "warning" | "confirm" | "done";

function CloseAccountSection() {
  const { logout } = useAuth();
  const { toast } = useToast();
  const [step, setStep] = useState<DeleteStep>("idle");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const consequences = [
    "Your wallet balance and any funds on hold will be permanently lost",
    "All transaction history and receipts will be deleted",
    "Your virtual cards will be cancelled immediately",
    "Your KYC verification data will be wiped",
    "Your account number and virtual bank account will be closed",
    "You will not be able to recover this account or its data",
  ];

  async function handleDelete() {
    if (!password) { setError("Please enter your password"); return; }
    setLoading(true);
    setError("");
    try {
      const res = await apiRequest("DELETE", "/api/auth/account", { password });
      const data = await res.json();
      if (!res.ok) { setError(data.message || "Incorrect password"); setLoading(false); return; }
      setStep("done");
      setTimeout(() => logout(), 3000);
    } catch {
      setError("Something went wrong. Please try again.");
      setLoading(false);
    }
  }

  if (step === "done") {
    return (
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="mt-6 rounded-2xl border border-destructive/20 bg-destructive/5 p-6 text-center"
      >
        <div className="w-14 h-14 rounded-full bg-destructive/10 flex items-center justify-center mx-auto mb-3">
          <Trash2 className="w-7 h-7 text-destructive" />
        </div>
        <p className="font-bold text-base text-foreground mb-1">Account Closed</p>
        <p className="text-sm text-muted-foreground">Your PulsePay account has been permanently deleted. Redirecting…</p>
      </motion.div>
    );
  }

  if (step === "confirm") {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-6 rounded-2xl border border-destructive/30 bg-card overflow-hidden"
      >
        <div className="px-5 pt-5 pb-2">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-xl bg-destructive/10 flex items-center justify-center shrink-0">
              <Lock className="w-5 h-5 text-destructive" />
            </div>
            <div>
              <p className="font-bold text-sm text-foreground">Confirm your identity</p>
              <p className="text-xs text-muted-foreground">Enter your login password to proceed</p>
            </div>
          </div>

          <div className="relative mb-3">
            <input
              type={showPw ? "text" : "password"}
              value={password}
              onChange={e => { setPassword(e.target.value); setError(""); }}
              placeholder="Your current password"
              autoComplete="current-password"
              data-testid="input-delete-password"
              className="w-full h-11 rounded-xl border border-border bg-background px-4 pr-11 text-sm focus:outline-none focus:ring-2 focus:ring-destructive/40"
            />
            <button
              type="button"
              onClick={() => setShowPw(v => !v)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            >
              {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          {error && (
            <p className="text-xs text-destructive font-medium mb-3 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> {error}
            </p>
          )}

          <div className="flex gap-2 pb-4">
            <Button variant="outline" className="flex-1 rounded-xl h-10 text-sm" onClick={() => { setStep("idle"); setPassword(""); setError(""); }}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="flex-1 rounded-xl h-10 text-sm font-semibold"
              onClick={handleDelete}
              disabled={loading || !password}
              data-testid="button-confirm-delete-account"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Close My Account"}
            </Button>
          </div>
        </div>
      </motion.div>
    );
  }

  if (step === "warning") {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-6 rounded-2xl border border-destructive/30 bg-card overflow-hidden"
      >
        <div className="px-5 pt-5">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-destructive/10 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5 text-destructive" />
            </div>
            <div>
              <p className="font-bold text-sm text-destructive">Before you close your account</p>
              <p className="text-xs text-muted-foreground">This action is permanent and irreversible</p>
            </div>
          </div>

          <div className="space-y-2.5 mb-5">
            {consequences.map((c, i) => (
              <div key={i} className="flex items-start gap-2.5">
                <div className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0 mt-1.5" />
                <p className="text-xs text-muted-foreground leading-relaxed">{c}</p>
              </div>
            ))}
          </div>

          <div className="rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/40 p-3 mb-4">
            <p className="text-xs text-amber-800 dark:text-amber-300 font-medium leading-relaxed">
              ⚠️ If you have a remaining balance, please withdraw your funds before closing your account. Lost funds cannot be recovered.
            </p>
          </div>

          <div className="flex gap-2 pb-4">
            <Button variant="outline" className="flex-1 rounded-xl h-10 text-sm" onClick={() => setStep("idle")}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="flex-1 rounded-xl h-10 text-sm font-semibold"
              onClick={() => setStep("confirm")}
              data-testid="button-proceed-delete"
            >
              I Understand, Continue
            </Button>
          </div>
        </div>
      </motion.div>
    );
  }

  return (
    <div className="mt-6 rounded-2xl border border-destructive/20 bg-card overflow-hidden">
      <SettingsRow
        icon={Trash2}
        label="Close Account"
        subtitle="Permanently delete your PulsePay account and all data"
        onClick={() => setStep("warning")}
        destructive
        data-testid="button-close-account"
      />
    </div>
  );
}
