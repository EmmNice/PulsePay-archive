import { useState } from "react";
import { motion } from "framer-motion";
import { ArrowLeft, Fingerprint, Smartphone } from "lucide-react";

import { Layout } from "@/components/Layout";

/**
 * Biometric login preference — a stored intent, not an active protection.
 *
 * This toggle writes one localStorage key and nothing else. PulsePay never
 * registers a WebAuthn credential (`navigator.credentials.create` appears
 * nowhere), and the app-lock gate no longer performs an unverified assertion, so
 * nothing in the web app authenticates anyone biometrically today. The screen
 * says so plainly: the preference is carried forward for the native apps, where
 * the platform keystore can actually bind a fingerprint to this account.
 *
 * The previous copy claimed "Your device supports biometric authentication"
 * whenever the WebAuthn API existed, which read as "this is protecting you".
 */

export const BIOMETRIC_STORAGE_KEY = "pulsepay_biometric_enabled";

export function isBiometricEnabled(): boolean {
  try { return localStorage.getItem(BIOMETRIC_STORAGE_KEY) === "true"; } catch { return false; }
}

export function BiometricScreen({ onBack }: { onBack: () => void }) {
  const [enabled, setEnabled] = useState(isBiometricEnabled);

  function toggle() {
    const next = !enabled;
    setEnabled(next);
    try { localStorage.setItem(BIOMETRIC_STORAGE_KEY, String(next)); } catch { /* storage unavailable */ }
  }


  return (
    <Layout>
      <div className="max-w-md mx-auto">
        <div className="flex items-center gap-3 px-1 pt-2 pb-6">
          <button
            onClick={onBack}
            className="w-9 h-9 flex items-center justify-center rounded-xl hover:bg-muted transition-colors"
            data-testid="biometric-back-btn"
          >
            <ArrowLeft className="w-5 h-5 text-foreground" />
          </button>
          <h1 className="text-lg font-bold text-foreground">Biometric Login</h1>
        </div>

        {/* Icon */}
        <div className="flex flex-col items-center py-8">
          <div className="w-24 h-24 rounded-3xl bg-primary/10 flex items-center justify-center mb-5">
            <Fingerprint className="w-12 h-12 text-primary" />
          </div>
          <p className="text-xl font-bold text-foreground mb-2">Face ID &amp; Fingerprint</p>
          <p className="text-sm text-muted-foreground text-center max-w-xs leading-relaxed">
            Save your preference now. Face ID and fingerprint unlock arrive with the
            PulsePay mobile app — on the web, your password protects your account.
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
                Applies in the PulsePay mobile app
              </p>
            </div>
            <button
              onClick={toggle}
              data-testid="toggle-biometric"
              className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
              aria-label="Toggle biometric login"
              aria-pressed={enabled}
            >
              <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-primary-foreground rounded-full shadow transition-transform ${enabled ? "translate-x-5" : ""}`} />
            </button>
          </div>
        </div>

        {/* Shown unconditionally: the limitation is the same in every browser. */}
        <div className="rounded-2xl border border-border/50 bg-card px-5 py-4 mb-4">
          <div className="flex items-start gap-3">
            <Smartphone className="w-5 h-5 text-muted-foreground shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-semibold text-foreground">Mobile app required</p>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                Face ID and fingerprint unlock need your device's secure keystore, which
                only the PulsePay mobile app can use. On the web, your password is what
                unlocks the app — this preference is saved and applied on mobile.
              </p>
            </div>
          </div>
        </div>

        {enabled && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-2xl bg-primary/5 border border-primary/20 px-5 py-4"
          >
            <p className="text-sm font-semibold text-primary mb-1">Preference saved</p>
            <p className="text-xs text-muted-foreground">
              You'll be prompted for biometric authentication in the PulsePay mobile app.
              This does not change how the web app unlocks.
            </p>
          </motion.div>
        )}
      </div>
    </Layout>
  );
}
