import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { Link, useLocation } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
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
  X, Monitor, Trash2, AlertTriangle,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";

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

function ActiveSessionsPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [revoking, setRevoking] = useState<number | null>(null);
  const [revokingAll, setRevokingAll] = useState(false);

  const { data: sessions, isLoading } = useQuery<any[]>({
    queryKey: ["/api/sessions"],
    enabled: expanded,
    staleTime: 30 * 1000,
    refetchInterval: expanded ? 30000 : false,
  });

  const revokeOne = async (id: number) => {
    setRevoking(id);
    try {
      await apiRequest("DELETE", `/api/sessions/${id}`);
      queryClient.invalidateQueries({ queryKey: ["/api/sessions"] });
      toast({ title: "Session revoked", description: "That device has been signed out." });
    } catch {
      toast({ title: "Failed", description: "Could not revoke session.", variant: "destructive" });
    } finally {
      setRevoking(null);
    }
  };

  const revokeAll = async () => {
    setRevokingAll(true);
    try {
      await apiRequest("DELETE", "/api/sessions");
      queryClient.invalidateQueries({ queryKey: ["/api/sessions"] });
      toast({ title: "All other sessions revoked", description: "Only your current session remains active." });
    } catch {
      toast({ title: "Failed", description: "Could not revoke sessions.", variant: "destructive" });
    } finally {
      setRevokingAll(false);
    }
  };

  function parseBrowser(ua: string) {
    if (!ua || ua === "Unknown") return "Unknown device";
    if (/iPhone|iPad/.test(ua)) return "iPhone / iPad";
    if (/Android/.test(ua)) return "Android device";
    if (/Windows/.test(ua)) return "Windows PC";
    if (/Mac/.test(ua)) return "Mac";
    if (/Linux/.test(ua)) return "Linux";
    return "Unknown device";
  }

  return (
    <>
      <SectionHeader label="Active Sessions" />
      <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
        <button
          className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
          onClick={() => setExpanded(v => !v)}
          data-testid="row-active-sessions"
        >
          <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
            <Monitor className="w-4 h-4 text-muted-foreground" />
          </div>
          <div className="flex-1">
            <p className="text-sm font-medium">Active Sessions</p>
            <p className="text-xs text-muted-foreground">Devices currently signed in to your account</p>
          </div>
          <ChevronDown className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} />
        </button>

        <AnimatePresence>
          {expanded && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="overflow-hidden border-t border-border/40"
            >
              <div className="px-5 py-4 space-y-3">
                {isLoading ? (
                  <p className="text-sm text-muted-foreground text-center py-4">Loading sessions…</p>
                ) : !(sessions ?? []).length ? (
                  <p className="text-sm text-muted-foreground text-center py-4">No active sessions found.</p>
                ) : (
                  <>
                    {(sessions ?? []).map((s: any, i: number) => (
                      <div
                        key={s.id}
                        className="flex items-start gap-3 py-2.5 border-b border-border/30 last:border-0"
                        data-testid={`session-row-${s.id}`}
                      >
                        <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0 mt-0.5">
                          <Monitor className="w-4 h-4 text-muted-foreground" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium truncate">{parseBrowser(s.deviceInfo ?? "")}</p>
                          <p className="text-xs text-muted-foreground truncate">{s.ipAddress ?? "Unknown IP"}</p>
                          {s.lastActive && (
                            <p className="text-[10px] text-muted-foreground/70 mt-0.5">
                              Active {new Date(s.lastActive).toLocaleString()}
                            </p>
                          )}
                        </div>
                        {i === 0 ? (
                          <span className="text-[10px] font-semibold text-green-600 bg-green-100 dark:bg-green-900/20 dark:text-green-400 px-2 py-0.5 rounded-full shrink-0 self-center">Current</span>
                        ) : (
                          <button
                            onClick={() => revokeOne(s.id)}
                            disabled={revoking === s.id}
                            className="p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 disabled:opacity-40 transition-colors shrink-0"
                            data-testid={`button-revoke-session-${s.id}`}
                            title="Revoke this session"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    ))}

                    {(sessions ?? []).length > 1 && (
                      <button
                        onClick={revokeAll}
                        disabled={revokingAll}
                        className="w-full mt-1 flex items-center justify-center gap-2 py-2.5 rounded-xl border border-red-200 dark:border-red-800/40 text-red-500 text-sm font-medium hover:bg-red-50 dark:hover:bg-red-900/10 disabled:opacity-50 transition-colors"
                        data-testid="button-revoke-all-sessions"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {revokingAll ? "Revoking…" : "Sign out all other devices"}
                      </button>
                    )}
                  </>
                )}

                <div className="flex items-start gap-2 pt-1">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
                  <p className="text-[10px] text-muted-foreground leading-relaxed">
                    If you see an unrecognised session, revoke it immediately and change your password.
                  </p>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
}

export default function Settings() {
  const { user, logout } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { theme, setTheme } = useTheme();
  const [, navigate] = useLocation();
  const [expanded, setExpanded] = useState<ExpandSection>(null);
  const [showPasswordForm, setShowPasswordForm] = useState(false);

  const toggle = (section: ExpandSection) =>
    setExpanded(prev => (prev === section ? null : section));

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

  return (
    <Layout>
      <div className="max-w-md mx-auto">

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
                    onClick={() => toast({ title: "Coming soon", description: "Transaction PIN management will be available shortly." })}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-transaction-pin"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <KeyRound className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Transaction PIN</p>
                      <p className="text-xs text-muted-foreground">Set or reset your 4-digit transfer PIN</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </button>
                </div>

                {/* Biometric */}
                <div className="border-t border-border/30">
                  <button
                    onClick={() => toast({ title: "Coming soon", description: "Biometric login will be available in the mobile app." })}
                    className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-muted/30 text-left"
                    data-testid="row-biometric"
                  >
                    <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
                      <Fingerprint className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">Biometric Login</p>
                      <p className="text-xs text-muted-foreground">Face ID / Fingerprint (mobile app)</p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* ── Active Sessions ── */}
        <ActiveSessionsPanel />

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

        <p className="text-center text-[10px] text-muted-foreground/50 py-6">PulsePay v1.0 · All rights reserved</p>
      </div>
    </Layout>
  );
}
