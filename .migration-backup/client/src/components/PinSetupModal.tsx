import { useState, useRef, useEffect } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Shield, CheckCircle2, Loader2, Eye, EyeOff } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";

interface PinSetupModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  isReset?: boolean;
  hasPin?: boolean; // true when user already has a PIN — requires old PIN verification
}

// Steps: if hasPin: old → enter → confirm → success
//        if !hasPin:          enter → confirm → success
type Step = "old" | "enter" | "confirm" | "success";

function PinInput({
  value,
  onChange,
  disabled,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const refs = [
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
  ];

  const [show, setShow] = useState(false);

  useEffect(() => {
    if (autoFocus) refs[0].current?.focus();
  }, [autoFocus]);

  const handleChange = (idx: number, char: string) => {
    if (!/^\d?$/.test(char)) return;
    const arr = value.split("");
    arr[idx] = char;
    const next = arr.join("").slice(0, 4);
    onChange(next);
    if (char && idx < 3) refs[idx + 1].current?.focus();
  };

  const handleKey = (idx: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      if (!value[idx] && idx > 0) refs[idx - 1].current?.focus();
      const arr = value.split("");
      arr[idx] = "";
      onChange(arr.join(""));
    }
  };

  return (
    <div className="flex flex-col items-center gap-4">
      <div className="flex gap-3">
        {[0, 1, 2, 3].map((idx) => (
          <input
            key={idx}
            ref={refs[idx]}
            type={show ? "text" : "password"}
            inputMode="numeric"
            maxLength={1}
            value={value[idx] || ""}
            onChange={(e) => handleChange(idx, e.target.value)}
            onKeyDown={(e) => handleKey(idx, e)}
            disabled={disabled}
            className="w-14 h-14 text-center text-2xl font-bold border-2 rounded-2xl bg-muted focus:border-primary focus:bg-background outline-none transition-all disabled:opacity-50"
            data-testid={`input-pin-${idx}`}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        {show ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
        {show ? "Hide PIN" : "Show PIN"}
      </button>
    </div>
  );
}

export function PinSetupModal({ open, onClose, onSuccess, isReset, hasPin }: PinSetupModalProps) {
  const initialStep: Step = hasPin ? "old" : "enter";
  const [step, setStep] = useState<Step>(initialStep);
  const [oldPin, setOldPin] = useState("");
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const reset = () => {
    setStep(hasPin ? "old" : "enter");
    setOldPin("");
    setPin("");
    setConfirmPin("");
    setError("");
  };

  useEffect(() => {
    if (!open) reset();
  }, [open]);

  // Update initial step if hasPin changes
  useEffect(() => {
    setStep(hasPin ? "old" : "enter");
  }, [hasPin]);

  const handleOldPinNext = () => {
    if (oldPin.length !== 4) {
      setError("Please enter your current 4-digit PIN");
      return;
    }
    setError("");
    setStep("enter");
  };

  const handleNext = () => {
    if (pin.length !== 4) {
      setError("Please enter all 4 digits");
      return;
    }
    setError("");
    setStep("confirm");
  };

  const handleSubmit = async () => {
    if (confirmPin.length !== 4) {
      setError("Please confirm all 4 digits");
      return;
    }
    if (confirmPin !== pin) {
      setError("PINs do not match. Please try again.");
      setConfirmPin("");
      return;
    }

    setLoading(true);
    setError("");
    try {
      const body: any = { pin };
      if (hasPin && oldPin) body.oldPin = oldPin;
      await apiRequest("POST", "/api/user/pin/set", body);
      await queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setStep("success");
    } catch (e: any) {
      const msg = e.message || "Failed to set PIN. Please try again.";
      setError(msg);
      // If wrong old PIN, go back to old PIN step
      if (msg.toLowerCase().includes("current pin") || msg.toLowerCase().includes("wrong") || msg.toLowerCase().includes("incorrect")) {
        setStep("old");
        setOldPin("");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSuccess = () => {
    onClose();
    onSuccess?.();
  };

  const headerTitle = () => {
    if (step === "success") return "PIN Set Successfully!";
    if (step === "old") return "Change Transfer PIN";
    if (isReset) return "Set New Transfer PIN";
    return "Create Transfer PIN";
  };

  const headerSub = () => {
    if (step === "success") return "Your account is secured";
    return "Required to authorise all transactions";
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden">
        {/* Header */}
        <div className="bg-gradient-to-br from-primary to-primary/80 px-6 pt-8 pb-10 text-primary-foreground text-center">
          <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <Shield className="w-9 h-9" />
          </div>
          <DialogHeader>
            <DialogTitle className="text-primary-foreground text-xl font-bold text-center">
              {headerTitle()}
            </DialogTitle>
          </DialogHeader>
          <p className="text-primary-foreground/80 text-sm mt-1">{headerSub()}</p>
        </div>

        <div className="px-6 py-6 space-y-5 -mt-4 bg-card rounded-t-3xl">
          {step === "success" ? (
            <div className="flex flex-col items-center gap-4 py-2">
              <div className="w-16 h-16 bg-green-100 dark:bg-green-900/30 rounded-full flex items-center justify-center">
                <CheckCircle2 className="w-9 h-9 text-green-600" />
              </div>
              <p className="text-center text-muted-foreground text-sm">
                Your 4-digit Transfer PIN has been {hasPin ? "updated" : "created"} successfully. You'll need it to confirm all transfers and payments.
              </p>
              <Button className="w-full rounded-xl h-12" onClick={handleSuccess} data-testid="button-pin-success">
                Continue
              </Button>
            </div>
          ) : step === "old" ? (
            <div className="space-y-5">
              <p className="text-center text-sm text-muted-foreground">
                Enter your <strong>current PIN</strong> to continue
              </p>
              <PinInput value={oldPin} onChange={setOldPin} autoFocus />
              {error && <p className="text-sm text-destructive text-center">{error}</p>}
              <div className="space-y-2">
                <Button
                  className="w-full rounded-xl h-12"
                  onClick={handleOldPinNext}
                  disabled={oldPin.length !== 4}
                  data-testid="button-old-pin-next"
                >
                  Continue
                </Button>
                <Button variant="ghost" className="w-full rounded-xl" onClick={onClose}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : step === "enter" ? (
            <div className="space-y-5">
              <p className="text-center text-sm text-muted-foreground">
                {hasPin ? "Choose your new 4-digit PIN" : "Choose a 4-digit PIN. Don't share it with anyone."}
              </p>
              <PinInput value={pin} onChange={setPin} autoFocus />
              {error && <p className="text-sm text-destructive text-center">{error}</p>}
              <div className="space-y-2">
                <Button
                  className="w-full rounded-xl h-12"
                  onClick={handleNext}
                  disabled={pin.length !== 4}
                  data-testid="button-pin-next"
                >
                  Continue
                </Button>
                <Button variant="ghost" className="w-full rounded-xl" onClick={hasPin ? () => { setStep("old"); setPin(""); setError(""); } : onClose}>
                  {hasPin ? "Back" : "Cancel"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <p className="text-center text-sm text-muted-foreground">
                Re-enter your {hasPin ? "new" : ""} PIN to confirm
              </p>
              <PinInput value={confirmPin} onChange={setConfirmPin} autoFocus />
              {error && <p className="text-sm text-destructive text-center">{error}</p>}
              <div className="space-y-2">
                <Button
                  className="w-full rounded-xl h-12 gap-2"
                  onClick={handleSubmit}
                  disabled={confirmPin.length !== 4 || loading}
                  data-testid="button-pin-confirm"
                >
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                  {loading ? "Securing your account…" : hasPin ? "Change PIN" : "Set PIN"}
                </Button>
                <Button variant="ghost" className="w-full rounded-xl" onClick={() => { setStep("enter"); setConfirmPin(""); setError(""); }}>
                  Back
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
