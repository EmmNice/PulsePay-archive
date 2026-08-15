import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { Loader2, Shield, Eye, EyeOff, CheckCircle, AlertCircle } from "lucide-react";

type Stage = "loading" | "form" | "success" | "error";

export default function AcceptAdminInvite() {
  const [, navigate] = useLocation();
  const [stage, setStage] = useState<Stage>("loading");
  const [inviteInfo, setInviteInfo] = useState<{ email: string; role: string } | null>(null);
  const [verifyError, setVerifyError] = useState("");

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [formError, setFormError] = useState("");

  const token = new URLSearchParams(window.location.search).get("token");

  useEffect(() => {
    if (!token) { setVerifyError("No invitation token found in this link."); setStage("error"); return; }
    apiRequest("GET", `/api/admin/invites/verify/${token}`)
      .then(r => r.json())
      .then(data => {
        if (data.valid) { setInviteInfo({ email: data.email, role: data.role }); setStage("form"); }
        else { setVerifyError(data.message || "Invalid or expired invitation link."); setStage("error"); }
      })
      .catch(() => { setVerifyError("Failed to verify the invitation link. Please try again."); setStage("error"); });
  }, [token]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError("");
    if (password.length < 8) { setFormError("Password must be at least 8 characters."); return; }
    if (password !== confirm) { setFormError("Passwords do not match."); return; }
    setLoading(true);
    try {
      const res = await apiRequest("POST", "/api/admin/invites/accept", { token, firstName, lastName, password });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Failed to set up account");
      setStage("success");
    } catch (err: any) {
      setFormError(err.message || "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#0a0a12] flex items-center justify-center p-4">
      <div className="w-full max-w-sm">

        <div className="flex flex-col items-center mb-8">
          <div className="w-14 h-14 rounded-2xl bg-primary flex items-center justify-center mb-4 shadow-lg ">
            <Shield className="w-7 h-7 text-primary-foreground" />
          </div>
          <h1 className="text-white text-xl font-bold tracking-tight">PulsePay Admin</h1>
          <p className="text-white/40 text-sm mt-1">Admin Account Setup</p>
        </div>

        {stage === "loading" && (
          <div className="flex flex-col items-center gap-3 py-12">
            <Loader2 className="w-8 h-8 text-primary animate-spin" />
            <p className="text-white/40 text-sm">Verifying invitation…</p>
          </div>
        )}

        {stage === "error" && (
          <div className="space-y-4">
            <div className="flex flex-col items-center gap-3 py-8 px-5 bg-destructive/20 border border-destructive/40 rounded-2xl text-center">
              <AlertCircle className="w-10 h-10 text-destructive" />
              <h2 className="text-white font-semibold text-lg">Invitation Invalid</h2>
              <p className="text-white/50 text-sm leading-relaxed">{verifyError}</p>
            </div>
            <a
              href="/admin-login"
              className="block w-full py-3 rounded-xl bg-white/5 border border-white/10 text-white/60 text-sm font-medium text-center hover:bg-white/10 transition-colors"
            >
              ← Go to Admin Login
            </a>
          </div>
        )}

        {stage === "form" && inviteInfo && (
          <div className="space-y-5">
            <div className="px-4 py-3.5 rounded-xl bg-primary/30 border border-primary/40">
              <p className="text-primary-foreground text-sm font-semibold mb-0.5">
                Invited as {inviteInfo.role === "super_admin" ? "Super Admin" : "Admin"}
              </p>
              <p className="text-white/40 text-xs">{inviteInfo.email}</p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-white/60 text-xs font-medium uppercase tracking-wider">First Name</label>
                  <input
                    type="text"
                    required
                    value={firstName}
                    onChange={e => setFirstName(e.target.value)}
                    placeholder="John"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-3 text-white placeholder:text-white/20 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all text-sm"
                    data-testid="input-invite-firstname"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Last Name</label>
                  <input
                    type="text"
                    required
                    value={lastName}
                    onChange={e => setLastName(e.target.value)}
                    placeholder="Doe"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-3 py-3 text-white placeholder:text-white/20 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all text-sm"
                    data-testid="input-invite-lastname"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Set Password</label>
                <div className="relative">
                  <input
                    type={showPw ? "text" : "password"}
                    required
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Min. 8 characters"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 pr-11 text-white placeholder:text-white/20 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all text-sm"
                    data-testid="input-invite-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPw(!showPw)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-white/30 hover:text-white/60 transition-colors"
                  >
                    {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-white/60 text-xs font-medium uppercase tracking-wider">Confirm Password</label>
                <input
                  type={showPw ? "text" : "password"}
                  required
                  value={confirm}
                  onChange={e => setConfirm(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder:text-white/20 focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all text-sm"
                  data-testid="input-invite-confirm"
                />
              </div>

              {formError && (
                <div className="px-4 py-3 rounded-xl bg-destructive/30 border border-destructive/50 text-destructive text-sm">
                  {formError}
                </div>
              )}

              <button
                type="submit"
                disabled={loading || !firstName.trim() || !lastName.trim() || !password || !confirm}
                className="w-full py-3 rounded-xl bg-primary-fill hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 transition-colors mt-2"
                data-testid="button-accept-invite"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Shield className="w-4 h-4" />}
                {loading ? "Activating account…" : "Activate Admin Account"}
              </button>
            </form>
          </div>
        )}

        {stage === "success" && (
          <div className="space-y-5">
            <div className="flex flex-col items-center gap-4 py-10 px-5 bg-success/20 border border-success/40 rounded-2xl text-center">
              <CheckCircle className="w-14 h-14 text-success" />
              <div>
                <h2 className="text-white font-bold text-xl mb-2">Account Activated!</h2>
                <p className="text-white/50 text-sm leading-relaxed">Your admin account is ready. Use your email and password to sign in to the console.</p>
              </div>
            </div>
            <button
              onClick={() => navigate("/admin-login")}
              className="w-full py-3 rounded-xl bg-primary-fill hover:bg-primary/90 text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
              data-testid="button-go-to-admin-login"
            >
              <Shield className="w-4 h-4" /> Go to Admin Login
            </button>
          </div>
        )}

        <p className="text-center text-white/20 text-xs mt-10">PulsePay Admin Console · Restricted Access</p>
      </div>
    </div>
  );
}
