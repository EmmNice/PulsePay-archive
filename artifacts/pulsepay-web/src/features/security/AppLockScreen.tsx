import React from "react";
import { ArrowLeft } from "lucide-react";

import { Layout } from "@/components/Layout";

/**
 * App lock timing. Client-only preference consumed by the app-lock gate in
 * App.tsx and hooks/use-inactivity-logout.ts.
 *
 * Moved out of pages/Settings.tsx into Security centre. The summary label used
 * to be duplicated as a second inline map in Settings with a DIFFERENT default
 * ("5min" there vs "immediately" here), so the row could claim "Locks after 5
 * mins" while the screen itself showed "Immediately" selected. There is now one
 * source for both the options and the summary text.
 */

export const LOCK_MODE_STORAGE_KEY = "pulsepay_lock_mode";

export type LockMode = "immediately" | "1min" | "5min" | "10min" | "never";

const LOCK_OPTIONS: { value: LockMode; label: string; desc: string; summary: string }[] = [
  { value: "immediately", label: "Immediately",     desc: "Lock as soon as you leave the app",    summary: "Locks immediately" },
  { value: "1min",        label: "After 1 minute",  desc: "Lock after 1 min in background",       summary: "Locks after 1 min" },
  { value: "5min",        label: "After 5 minutes", desc: "Lock after 5 min in background",       summary: "Locks after 5 mins" },
  { value: "10min",       label: "After 10 minutes",desc: "Lock after 10 min in background",      summary: "Locks after 10 mins" },
  { value: "never",       label: "Never",           desc: "Stay unlocked — not recommended",      summary: "Never locks" },
];

const DEFAULT_LOCK_MODE: LockMode = "immediately";

function readLockMode(): LockMode {
  try {
    const stored = localStorage.getItem(LOCK_MODE_STORAGE_KEY) as LockMode | null;
    return LOCK_OPTIONS.some(o => o.value === stored) ? (stored as LockMode) : DEFAULT_LOCK_MODE;
  } catch {
    return DEFAULT_LOCK_MODE;
  }
}

/** Summary line for the Security centre row. Single source of truth. */
export function lockModeSummary(): string {
  const mode = readLockMode();
  return LOCK_OPTIONS.find(o => o.value === mode)?.summary ?? "Locks immediately";
}

export function AppLockSettingsScreen({ onBack }: { onBack: () => void }) {
  const [mode, setMode] = React.useState<LockMode>(readLockMode);

  function select(v: LockMode) {
    setMode(v);
    try { localStorage.setItem(LOCK_MODE_STORAGE_KEY, v); } catch { /* storage unavailable */ }
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">
        <div className="flex items-center gap-3 px-1 pt-2 pb-4">
          <button
            onClick={onBack}
            className="w-9 h-9 flex items-center justify-center rounded-xl hover:bg-muted transition-colors"
            data-testid="app-lock-back-btn"
          >
            <ArrowLeft className="w-5 h-5 text-foreground" />
          </button>
          <h1 className="text-lg font-bold text-foreground">App Lock</h1>
        </div>

        <div className="space-y-5">
          <p className="text-sm text-muted-foreground leading-relaxed">
            Choose when PulsePay locks and requires your PIN or biometric to re-enter.
            We recommend <span className="font-semibold text-foreground">Immediately</span> for maximum security.
          </p>

          {/* Warning for "never" */}
          {mode === "never" && (
            <div className="flex gap-3 p-4 rounded-2xl bg-warning-surface border border-warning/20">
              <svg className="w-5 h-5 text-warning mt-0.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
              <p className="text-xs text-warning leading-relaxed font-medium">
                Disabling app lock means anyone with access to your device can open PulsePay without verification.
              </p>
            </div>
          )}

          <div className="rounded-2xl border border-border/50 bg-card overflow-hidden divide-y divide-border/40">
            {LOCK_OPTIONS.map(opt => (
              <button key={opt.value} type="button"
                onClick={() => select(opt.value)}
                className="w-full flex items-center justify-between px-5 py-4 hover:bg-muted/40 transition-colors active:scale-[0.99]"
                data-testid={`lock-option-${opt.value}`}
              >
                <div className="text-left">
                  <p className={`text-sm font-semibold ${opt.value === "never" ? "text-warning" : "text-foreground"}`}>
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
