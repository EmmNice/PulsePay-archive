import { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle, Delete, Loader2, RefreshCw,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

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

type PinPhase =
  | "enter-password"
  | "enter-new"
  | "confirm-new"
  | "enter-old"
  | "change-email-code"
  | "change-sms-code"
  | "enter-change-new"
  | "confirm-change-new"
  | "enter-otp"
  | "enter-reset-new"
  | "confirm-reset-new";

const PIN_META: Record<PinPhase, { title: string; sub: string }> = {
  "enter-password":     { title: "Confirm it's you",   sub: "Your PIN authorises every payment, so enter your account password first" },
  "enter-new":          { title: "Set Transfer PIN",   sub: "Choose a secure 4-digit PIN for all transfers" },
  "confirm-new":        { title: "Confirm Your PIN",   sub: "Re-enter the same 4 digits to confirm" },
  "enter-old":          { title: "Change Transfer PIN", sub: "Enter your current PIN to continue" },
  "change-email-code":  { title: "Check your email",   sub: "Enter the 6-digit code we emailed you" },
  "change-sms-code":    { title: "Check your phone",   sub: "Enter the 6-digit code we sent by SMS" },
  "enter-change-new":   { title: "New Transfer PIN",   sub: "Choose a new 4-digit PIN" },
  "confirm-change-new": { title: "Confirm New PIN",    sub: "Re-enter your new PIN to confirm" },
  "enter-otp":          { title: "Enter Reset Code",   sub: "Enter the 6-digit code sent to your email" },
  "enter-reset-new":    { title: "Create New PIN",     sub: "Enter your new 4-digit transfer PIN" },
  "confirm-reset-new":  { title: "Confirm New PIN",    sub: "Re-enter the PIN to confirm" },
};

export function PinScreen({ onBack, user }: { onBack: () => void; user: any }) {
  const { toast } = useToast();

  const hasPin = !!(user?.hasPin);
  const forceReset = !!(user?.forcesPinReset);

  /*
   * With no current PIN to prove — a first PIN, or after a forced reset — the server asks for the
   * account password: the PIN authorises every payment, so a session alone must not choose it.
   */
  const proveWithPassword = forceReset || !hasPin;
  const [phase, setPhase] = useState<PinPhase>(proveWithPassword ? "enter-password" : "enter-old");
  const [password, setPassword] = useState("");
  const [entry, setEntry] = useState("");
  const [firstEntry, setFirstEntry] = useState("");
  const [oldPin, setOldPin] = useState("");
  const [savedOtp, setSavedOtp] = useState("");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [otpSending, setOtpSending] = useState(false);

  // A PIN change also needs a code by email and, with a phone on the account, one by SMS.
  const [changeCodes, setChangeCodes] = useState<{ email: string; sms: string; smsRequired: boolean; maskedPhone: string | null }>({ email: "", sms: "", smsRequired: false, maskedPhone: null });
  const isOtpPhase = phase === "enter-otp" || phase === "change-email-code" || phase === "change-sms-code";
  const isPasswordPhase = phase === "enter-password";

  function confirmPassword() {
    if (!password) {
      setError("Enter your account password.");
      return;
    }
    setError("");
    setEntry("");
    setPhase("enter-new");
  }
  const maxLen = isOtpPhase ? 6 : 4;
  const meta = PIN_META[phase];

  const snap = useRef({ phase, entry, firstEntry, oldPin, savedOtp, changeCodes });
  snap.current = { phase, entry, firstEntry, oldPin, savedOtp, changeCodes };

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
    const { phase, firstEntry, oldPin, savedOtp, changeCodes } = snap.current;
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
        await sendChangeCodes();
        break;

      case "change-email-code":
        setChangeCodes((c) => ({ ...c, email: currentEntry }));
        setEntry("");
        setPhase(changeCodes.smsRequired ? "change-sms-code" : "enter-change-new");
        break;

      case "change-sms-code":
        setChangeCodes((c) => ({ ...c, sms: currentEntry }));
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

  useEffect(() => {
    if (entry.length === maxLen && !isLoading) {
      const t = setTimeout(() => advance(entry), 220);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [entry, maxLen, isLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submitSet(pin: string, old: string | undefined) {
    setIsLoading(true);
    try {
      await apiRequest("POST", "/api/user/pin/set", {
        pin,
        ...(old ? { oldPin: old, emailCode: snap.current.changeCodes.email, ...(snap.current.changeCodes.sms ? { smsCode: snap.current.changeCodes.sms } : {}) } : {}),
        ...(password ? { password } : {}),
      });
      await queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({ title: old ? "PIN changed!" : "PIN set!", description: "Your transfer PIN is active." });
      onBack();
    } catch (e: any) {
      const msg = e.message || "Failed to save PIN";
      const code = e?.code;
      setError(msg);
      if (code === "PASSWORD_REQUIRED" || code === "WRONG_PASSWORD") {
        setPassword("");
        setFirstEntry("");
        setEntry("");
        setPhase("enter-password");
        return;
      }
      if (code === "CHANGE_CODES_REQUIRED" || /^(EMAIL|SMS)_CODE_/.test(String(code ?? ""))) {
        setFirstEntry("");
        setEntry("");
        setPhase(String(code).startsWith("SMS") ? "change-sms-code" : "change-email-code");
        return;
      }
      if (msg.includes("WRONG_PIN") || msg.toLowerCase().includes("incorrect")) {
        setPhase("enter-old");
      }
      setEntry("");
    } finally {
      setIsLoading(false);
    }
  }

  async function sendChangeCodes() {
    setOtpSending(true);
    try {
      const res = await apiRequest("POST", "/api/pin/change-codes");
      const data = await res.json();
      setMaskedEmail(data.maskedEmail || "your email");
      setChangeCodes({ email: "", sms: "", smsRequired: !!data.smsRequired, maskedPhone: data.maskedPhone ?? null });
      setPhase("change-email-code");
    } catch (e: any) {
      setError(e.message || "We could not send the codes. Try again.");
      setPhase("enter-old");
    } finally {
      setOtpSending(false);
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

  const isForceSetup =
    forceReset && (phase === "enter-password" || phase === "enter-new" || phase === "confirm-new");

  return (
    <Layout onBack={onBack} hideBack={isForceSetup}>
      <div className="max-w-md mx-auto flex flex-col min-h-[80vh]">
        {}
        <div className="flex items-center gap-3 px-1 pt-2 pb-4">
          <div>
            <h1 className="text-lg font-bold text-foreground">{meta.title}</h1>
            <p className="text-xs text-muted-foreground">{phase === "change-sms-code" && changeCodes.maskedPhone ? `Code sent to ${changeCodes.maskedPhone}` : isOtpPhase && maskedEmail ? `Code sent to ${maskedEmail}` : meta.sub}</p>
          </div>
        </div>

        {}
        {isForceSetup && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="mb-2 mx-1 rounded-2xl bg-warning-surface border border-warning/20 px-4 py-3"
          >
            <p className="text-xs font-semibold text-warning">Security requirement</p>
            <p className="text-xs text-warning/80 mt-0.5">Your transfer PIN was reset by an administrator. Please set a new one to continue using PulsePay.</p>
          </motion.div>
        )}

        {}
        {isPasswordPhase ? (
          <div className="flex-1 flex flex-col gap-4 pt-4 px-1">
            <Input
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => { setPassword(e.target.value); if (error) setError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter") confirmPassword(); }}
              className="h-12 rounded-xl"
              placeholder="Account password"
              data-testid="input-pin-setup-password"
            />
            {error && (
              <p className="text-sm text-destructive font-medium flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
              </p>
            )}
            <Button
              className="w-full rounded-xl h-12"
              onClick={confirmPassword}
              disabled={!password}
              data-testid="button-pin-setup-password"
            >
              Continue
            </Button>
          </div>
        ) : (
        <div className="flex-1 flex flex-col items-center pt-4">
          {isOtpPhase
            ? <OtpDots filled={entry.length} />
            : <PinDots filled={entry.length} />
          }

          {}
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

          {}
          {isLoading && (
            <div className="flex items-center justify-center mb-4">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
            </div>
          )}

          {}
          <NumKeypad onDigit={addDigit} onDelete={delDigit} disabled={isLoading} />

          {}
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

          {}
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
        )}
      </div>
    </Layout>
  );
}
