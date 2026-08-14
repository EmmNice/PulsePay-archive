import React from 'react';
import { useState } from "react";
import { Link } from "wouter";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/hooks/use-theme";
import {
  ChevronRight, Moon, Sun, Monitor, Globe, Bell,
  Trash2, AlertTriangle, Eye, EyeOff, Loader2, Lock,
} from "lucide-react";
import { motion } from "framer-motion";

/**
 * App preferences.
 *
 * Scope is deliberately narrow: appearance, language, notification entry point,
 * and closing the account. It is reached from My account → App preferences.
 *
 * What used to be here and where it went:
 *   - Refer & Earn        → Services → Rewards (/rewards)
 *   - Security accordion  → Security centre (/security-center), which now owns
 *     the transfer PIN, password, biometrics and app lock outright
 *   - Verification status → My account → Identity verification (/kyc)
 *   - Support & legal     → Services → Support / Information
 *   - Sign out            → Services (one authoritative location)
 *
 * Please do not re-add account, security or service rows here. Two menus that
 * both lead to "Security" is the exact problem this split removed.
 */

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
    <p className="text-micro font-bold text-muted-foreground uppercase tracking-widest px-5 pt-5 pb-2">{label}</p>
  );
}

export default function Settings() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { theme, setTheme } = useTheme();

  const isLocalAuth = user?.authProvider !== "replit";

  return (
    <Layout title="App preferences">
      <div className="max-w-md mx-auto">

        {/* ── Preferences ── */}
        <SectionHeader label="Preferences" />
        <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4 divide-y divide-border/40">

          {/* Appearance. Three explicit choices rather than an on/off switch:
              with dark as the default, a binary toggle gives a customer no way
              to say "follow my phone". */}
          <div className="px-5 py-3.5">
            <div className="flex items-center gap-4">
              <div className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center shrink-0">
                {theme === "dark" ? <Moon className="w-4 h-4 text-muted-foreground" />
                  : theme === "light" ? <Sun className="w-4 h-4 text-muted-foreground" />
                  : <Monitor className="w-4 h-4 text-muted-foreground" />}
              </div>
              <div className="flex-1">
                <p className="font-semibold text-sm text-foreground">Appearance</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {theme === "dark" ? "Dark (default)" : theme === "light" ? "Light" : "Match my device"}
                </p>
              </div>
            </div>
            <div
              className="mt-3 grid grid-cols-3 gap-1 rounded-md bg-muted p-1"
              role="radiogroup"
              aria-label="Appearance"
            >
              {([
                { value: "light", label: "Light", Icon: Sun },
                { value: "dark", label: "Dark", Icon: Moon },
                { value: "system", label: "System", Icon: Monitor },
              ] as const).map(({ value, label, Icon }) => (
                <button
                  key={value}
                  onClick={() => setTheme(value)}
                  role="radio"
                  aria-checked={theme === value}
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-sm text-xs font-semibold transition-colors ${
                    theme === value
                      ? "bg-card text-foreground shadow-e1"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  data-testid={`button-theme-${value}`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Notifications — links to the real page instead of the "Coming
              soon" toast this row used to show while /notifications existed. */}
          <Link href="/notifications">
            <SettingsRow
              icon={Bell}
              label="Notifications"
              subtitle="Your alerts and updates"
              data-testid="row-notifications"
            />
          </Link>

          <SettingsRow
            icon={Globe}
            label="Language"
            subtitle="English (Nigeria)"
            onClick={() => toast({ title: "Coming soon", description: "Language selection will be available soon." })}
            data-testid="row-language"
          />
        </div>

        {/* ── Close Account ── */}
        {isLocalAuth && <CloseAccountSection />}

        <p className="text-center text-caption text-muted-foreground py-6">
          PulsePay · © {new Date().getFullYear()}
        </p>
      </div>
    </Layout>
  );
}

// ── Close Account (separate component for clarity) ─────────────────────────
type DeleteStep = "idle" | "warning" | "confirm" | "done";

function CloseAccountSection() {
  const { logout } = useAuth();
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

          <div className="rounded-xl bg-warning-surface border border-warning/20 p-3 mb-4">
            <p className="text-xs text-warning font-medium leading-relaxed">
              If you have a remaining balance, please withdraw your funds before closing your account. Lost funds cannot be recovered.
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
