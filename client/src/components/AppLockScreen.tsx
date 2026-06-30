import { useState, useEffect } from "react";
import { apiRequest } from "@/lib/queryClient";
import { Fingerprint, Loader2, CreditCard, ShieldCheck } from "lucide-react";

interface Props {
  onUnlocked: () => void;
}

async function tryBiometric(): Promise<boolean> {
  try {
    if (!window.PublicKeyCredential) return false;
    const available = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    if (!available) return false;

    // Use a simple WebAuthn get — just needs presence of a platform authenticator
    // We use a random challenge; we only care if the device authenticates the user locally
    const challenge = new Uint8Array(32);
    crypto.getRandomValues(challenge);

    await navigator.credentials.get({
      publicKey: {
        challenge,
        timeout: 60000,
        userVerification: "required",
        rpId: window.location.hostname,
        allowCredentials: [], // empty = any credential registered on device
      },
    });
    return true;
  } catch (e: any) {
    // NotAllowedError = user cancelled; NotSupportedError = no credential registered
    if (e?.name === "NotAllowedError" || e?.name === "NotSupportedError" || e?.name === "InvalidStateError") {
      return false;
    }
    return false;
  }
}

export function AppLockScreen({ onUnlocked }: Props) {
  const [digits, setDigits] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricLoading, setBiometricLoading] = useState(false);
  const [hasPin, setHasPin] = useState(true);

  useEffect(() => {
    // Check if biometric is available
    (async () => {
      try {
        if (window.PublicKeyCredential) {
          const ok = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
          setBiometricAvailable(ok);
        }
      } catch {}
    })();
  }, []);

  async function handleBiometric() {
    setBiometricLoading(true);
    setError("");
    const success = await tryBiometric();
    setBiometricLoading(false);
    if (success) {
      onUnlocked();
    } else {
      setError("Biometric failed or not set up. Enter your PIN instead.");
    }
  }

  async function submitPin(pin: string) {
    setLoading(true);
    setError("");
    try {
      const res = await apiRequest("POST", "/api/pin/verify", { pin });
      const data = await res.json();
      if (data.valid || data.noPinSet) {
        onUnlocked();
        return;
      }
      if (data.locked) {
        setError("Too many wrong attempts. Access locked for 24 hours.");
        setDigits([]);
        setLoading(false);
        return;
      }
      setError(data.attemptsLeft != null
        ? `Incorrect PIN. ${data.attemptsLeft} attempt${data.attemptsLeft !== 1 ? "s" : ""} remaining.`
        : data.error || "Incorrect PIN. Try again.");
      setDigits([]);
    } catch (e: any) {
      setError(e?.message || "Could not verify. Check your connection.");
      setDigits([]);
    }
    setLoading(false);
  }

  function pressDigit(d: string) {
    if (loading) return;
    const next = [...digits, d];
    setDigits(next);
    if (next.length === 4) submitPin(next.join(""));
  }

  function backspace() {
    setDigits(d => d.slice(0, -1));
    setError("");
  }

  const pad = ["1","2","3","4","5","6","7","8","9","","0","⌫"];

  return (
    <div className="fixed inset-0 z-[9999] bg-background flex flex-col items-center justify-center px-6">
      <div className="w-full max-w-xs text-center">
        {/* Icon */}
        <div className="w-20 h-20 rounded-3xl bg-primary/10 flex items-center justify-center mx-auto mb-6">
          <ShieldCheck className="w-10 h-10 text-primary" />
        </div>

        <h1 className="text-2xl font-bold text-foreground mb-1">App Locked</h1>
        <p className="text-sm text-muted-foreground mb-8">
          {biometricAvailable ? "Use your fingerprint or Face ID, or enter your PIN" : "Enter your PIN to continue"}
        </p>

        {/* Biometric button */}
        {biometricAvailable && (
          <button
            onClick={handleBiometric}
            disabled={biometricLoading || loading}
            className="w-full mb-6 flex items-center justify-center gap-3 py-4 rounded-2xl border-2 border-primary/30 bg-primary/5 hover:bg-primary/10 active:scale-[0.98] transition-all"
          >
            {biometricLoading
              ? <Loader2 className="w-6 h-6 animate-spin text-primary" />
              : <Fingerprint className="w-6 h-6 text-primary" />}
            <span className="font-semibold text-primary">
              {biometricLoading ? "Verifying..." : "Use Fingerprint / Face ID"}
            </span>
          </button>
        )}

        {/* PIN dots */}
        <div className="flex justify-center gap-4 mb-6">
          {[0,1,2,3].map(i => (
            <div key={i} className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-150 ${
              i < digits.length ? "bg-primary border-primary scale-110" : "border-border bg-transparent"
            }`} />
          ))}
        </div>

        {/* Error */}
        {error && (
          <p className="text-xs text-destructive font-medium mb-4 px-2">{error}</p>
        )}

        {loading && (
          <div className="flex justify-center mb-4">
            <Loader2 className="w-5 h-5 animate-spin text-primary" />
          </div>
        )}

        {/* Keypad */}
        {!loading && (
          <div className="grid grid-cols-3 gap-3">
            {pad.map((key, i) => {
              if (key === "") return <div key={i} />;
              if (key === "⌫") return (
                <button key={i} onClick={backspace}
                  className="h-14 rounded-2xl flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-all">
                  <svg width="20" height="16" viewBox="0 0 20 16" fill="none">
                    <path d="M7 1L1 8l6 7h12V1H7z" stroke="currentColor" strokeWidth="1.5" fill="none"/>
                    <path d="M12 5l4 6M16 5l-4 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              );
              return (
                <button key={i} onClick={() => pressDigit(key)}
                  className="h-14 rounded-2xl bg-card border border-border/60 text-xl font-semibold text-foreground hover:bg-muted active:scale-95 transition-all shadow-sm">
                  {key}
                </button>
              );
            })}
          </div>
        )}

        <p className="text-xs text-muted-foreground mt-6 opacity-60">
          PulsePay · Secured
        </p>
      </div>
    </div>
  );
}
