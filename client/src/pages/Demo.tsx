import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";

function generateFingerprint(): string {
  const parts = [
    navigator.userAgent,
    navigator.language,
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    String(navigator.hardwareConcurrency ?? ""),
    String(navigator.maxTouchPoints ?? ""),
  ].join("|");
  let h = 2166136261;
  for (let i = 0; i < parts.length; i++) {
    h ^= parts.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

type State = "loading" | "valid" | "expired" | "invalid" | "device_mismatch";

export default function Demo() {
  const [, navigate] = useLocation();
  const [state, setState] = useState<State>("loading");
  const [recipientName, setRecipientName] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token");
    if (!token) { setState("invalid"); return; }

    const fingerprint = generateFingerprint();

    apiRequest("POST", "/api/invites/validate", { token, fingerprint })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const code = body?.code ?? "";
          if (code === "EXPIRED") setState("expired");
          else if (code === "DEVICE_MISMATCH") setState("device_mismatch");
          else setState("invalid");
          return;
        }
        const data = await res.json();
        setRecipientName(data.recipientName ?? "");
        setState("valid");
      })
      .catch(() => setState("invalid"));
  }, []);

  if (state === "loading") {
    return (
      <div className="select-none min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="flex flex-col items-center gap-4">
          <div className="w-10 h-10 rounded-full border-4 border-primary border-t-transparent animate-spin" />
          <p className="text-sm text-muted-foreground">Verifying your access link…</p>
        </div>
      </div>
    );
  }

  if (state === "valid") {
    return (
      <div className="select-none min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-50 via-white to-blue-50 dark:from-slate-950 dark:to-slate-900 p-6">
        <div className="w-full max-w-sm mx-auto flex flex-col items-center gap-6 text-center">
          <div className="relative w-20 h-20 flex items-center justify-center">
            <div className="absolute inset-0 rounded-full bg-primary/10" />
            <svg className="relative w-9 h-9 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <polyline points="9 12 11 14 15 10" />
            </svg>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-widest text-primary/70">Private Access</p>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
              Welcome{recipientName ? `, ${recipientName}` : ""}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
              You've been invited to explore PulsePay. Your access link has been verified and locked to this device.
            </p>
          </div>

          <div className="w-full space-y-3 pt-2">
            <button
              onClick={() => navigate("/signup")}
              className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:opacity-90 active:scale-[0.98] transition-all duration-150 shadow-sm"
            >
              Create your account
            </button>
            <button
              onClick={() => navigate("/login")}
              className="w-full py-3 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold text-sm hover:opacity-90 active:scale-[0.98] transition-all duration-150"
            >
              Sign in to existing account
            </button>
          </div>

          <p className="text-[11px] text-slate-400 dark:text-slate-600 leading-relaxed max-w-[220px]">
            This link is for authorised testers only. Do not share it.
          </p>
        </div>
      </div>
    );
  }

  const errorConfig: Record<Exclude<State, "loading" | "valid">, { icon: string; title: string; body: string }> = {
    expired: {
      icon: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z M12 9v4 M12 16h.01",
      title: "Link Expired",
      body: "This invite link is no longer valid. Please contact the team to request a new one.",
    },
    device_mismatch: {
      icon: "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 16h.01",
      title: "Access Denied",
      body: "This link has already been claimed by another device. Each invite link can only be opened on one device.",
    },
    invalid: {
      icon: "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 16h.01",
      title: "Invalid Link",
      body: "This invite link does not exist or has already been revoked. Please contact the team for assistance.",
    },
  };

  const cfg = errorConfig[state];

  return (
    <div className="select-none min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
      <div className="w-full max-w-sm mx-auto flex flex-col items-center gap-5 text-center">
        <div className="relative w-20 h-20 flex items-center justify-center">
          <div className="absolute inset-0 rounded-full bg-red-100 dark:bg-red-900/30" />
          <svg className="relative w-9 h-9 text-red-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            {cfg.icon.split(" M").map((d, i) => <path key={i} d={i === 0 ? d : `M${d}`} />)}
          </svg>
        </div>
        <div className="space-y-2">
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">{cfg.title}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed max-w-xs mx-auto">{cfg.body}</p>
        </div>
        <a
          href="mailto:info@pulsepay.com.ng"
          className="text-xs text-primary underline underline-offset-2"
        >
          Contact support
        </a>
      </div>
    </div>
  );
}
