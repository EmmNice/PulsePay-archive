import { useEffect, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import {
  ChevronRight,
  Fingerprint,
  KeyRound,
  Laptop,
  Lock,
  LockKeyhole,
  Monitor,
  ScanFace,
  Smartphone,
  ShieldCheck,
  X,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { EmptyState, ErrorState, SectionHeader } from "@/components/ds";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { formatRelative } from "@/lib/format";
import { toUserMessage } from "@/lib/errors";
import { PinScreen } from "@/features/security/PinScreen";
import { BiometricScreen, isBiometricEnabled } from "@/features/security/BiometricScreen";
import { AppLockSettingsScreen, lockModeSummary } from "@/features/security/AppLockScreen";
import { ChangePasswordForm } from "@/features/security/ChangePasswordForm";
import { PasskeyScreen } from "@/features/security/PasskeyScreen";
import { EmergencyLockCard } from "@/features/security/EmergencyLockCard";
import { isWebauthnSupported } from "@/lib/webauthn";

type SecurityScreen = "main" | "pin" | "biometric" | "app-lock" | "passkey";

type SessionRow = {
  id: number;
  deviceInfo: string | null;
  ipAddress: string | null;
  lastActive: string | null;
  createdAt: string | null;
  isCurrent: boolean;
};

function deviceIcon(ua: string | null) {
  const s = (ua ?? "").toLowerCase();
  if (/iphone|android|mobile/.test(s)) return Smartphone;
  if (/macintosh|mac os|windows|linux/.test(s)) return Laptop;
  return Monitor;
}

function deviceName(ua: string | null): string {
  const s = ua ?? "";
  if (!s) return "Unknown device";
  const os = /iPhone/i.test(s)
    ? "iPhone"
    : /iPad/i.test(s)
      ? "iPad"
      : /Android/i.test(s)
        ? "Android"
        : /Macintosh|Mac OS/i.test(s)
          ? "Mac"
          : /Windows/i.test(s)
            ? "Windows"
            : /Linux/i.test(s)
              ? "Linux"
              : null;
  const browser = /Edg\//i.test(s)
    ? "Edge"
    : /Chrome\//i.test(s)
      ? "Chrome"
      : /Firefox\//i.test(s)
        ? "Firefox"
        : /Safari\//i.test(s)
          ? "Safari"
          : null;
  if (os && browser) return `${browser} on ${os}`;
  return os ?? browser ?? "Unknown device";
}

export default function SecurityCenter() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [screen, setScreen] = useState<SecurityScreen>("main");
  const [showPasswordForm, setShowPasswordForm] = useState(false);

  useEffect(() => {
    if ((user as any)?.forcesPinReset) setScreen("pin");
  }, [(user as any)?.forcesPinReset]);

  const {
    data: sessions,
    isLoading,
    isError,
    refetch,
  } = useQuery<SessionRow[]>({ queryKey: ["/api/sessions"], enabled: !!user });

  const revokeOne = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/sessions/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/sessions"] });
      toast({ title: "Device signed out", variant: "success" });
    },
    onError: (e: any) =>
      toast({ title: "Could not sign out that device", description: toUserMessage(e, "auth"), variant: "destructive" }),
  });

  const revokeOthers = useMutation({
    mutationFn: () => apiRequest("DELETE", "/api/sessions"),
    onSuccess: async (res: any) => {
      const body = await res.json().catch(() => ({}));
      queryClient.invalidateQueries({ queryKey: ["/api/sessions"] });
      toast({
        title:
          typeof body?.revoked === "number"
            ? `Signed out of ${body.revoked} other ${body.revoked === 1 ? "device" : "devices"}`
            : "Signed out of your other devices",
        variant: "success",
      });
    },
    onError: (e: any) =>
      toast({ title: "Could not sign out other devices", description: toUserMessage(e, "auth"), variant: "destructive" }),
  });

  const hasPin = Boolean((user as any)?.hasPin);
  const kycTier = (user as any)?.kycTier ?? 0;
  const isLocalAuth = (user?.authProvider ?? "local") === "local";
  const others = (sessions ?? []).filter((s) => !s.isCurrent);
  const biometricOn = isBiometricEnabled();
  const faceRecoveryAvailable = Boolean(
    (user as any)?.faceOnFile || (user as any)?.bvnOnFile || (user as any)?.ninOnFile,
  );

  if (screen === "pin") return <PinScreen onBack={() => setScreen("main")} user={user} />;
  if (screen === "biometric") return <BiometricScreen onBack={() => setScreen("main")} />;
  if (screen === "app-lock") return <AppLockSettingsScreen onBack={() => setScreen("main")} />;
  if (screen === "passkey") return <PasskeyScreen onBack={() => setScreen("main")} />;

  return (
    <Layout title="Security centre">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {}
        <Card className="px-card py-card">
          <div className="flex items-start gap-3">
            <span
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
                hasPin && kycTier > 0
                  ? "bg-success-surface text-success"
                  : "bg-warning-surface text-warning"
              }`}
              aria-hidden="true"
            >
              <ShieldCheck className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <p className="text-subheading text-foreground">
                {hasPin && kycTier > 0 ? "Your account is protected" : "Finish securing your account"}
              </p>
              <p className="mt-1 text-label text-muted-foreground">
                {hasPin && kycTier > 0
                  ? "Your transfer PIN is set and your identity is verified."
                  : !hasPin
                    ? "Set a transfer PIN so nobody else can move your money."
                    : "Verify your identity to protect your account and raise your limits."}
              </p>
              {}
              {!hasPin ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => setScreen("pin")}
                  data-testid="button-posture-set-pin"
                >
                  Set your transfer PIN
                </Button>
              ) : kycTier === 0 ? (
                <Link href="/kyc">
                  <Button variant="outline" size="sm" className="mt-3" data-testid="button-posture-verify">
                    Verify your identity
                  </Button>
                </Link>
              ) : null}
            </div>
          </div>
        </Card>

        <EmergencyLockCard />

        {}
        <section aria-labelledby="sec-controls">
          <SectionHeader id="sec-controls" title="Sign-in and authorisation" className="mb-2 px-1" />
          <Card className="overflow-hidden p-0">
            <div className="divide-y divide-border">
              <button
                onClick={() => setScreen("pin")}
                className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                data-testid="row-transaction-pin"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
                  <KeyRound className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body-strong text-foreground">Transfer PIN</span>
                  <span className="mt-0.5 block text-label text-muted-foreground">
                    {hasPin ? "Change or reset your 4-digit transfer PIN" : "Required to authorise every payment"}
                  </span>
                </span>
                <Badge variant={hasPin ? "success" : "warning"}>{hasPin ? "Set" : "Not set"}</Badge>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              {}
              {isLocalAuth && (
                <div>
                  <button
                    onClick={() => setShowPasswordForm((v) => !v)}
                    className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    data-testid="row-change-password"
                    aria-expanded={showPasswordForm}
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
                      <Lock className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-body-strong text-foreground">Password</span>
                      <span className="mt-0.5 block text-label text-muted-foreground">
                        Change the password you sign in with
                      </span>
                    </span>
                    {showPasswordForm
                      ? <X className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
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
                        <ChangePasswordForm onDone={() => setShowPasswordForm(false)} />
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )}

              <button
                onClick={() => setScreen("biometric")}
                className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                data-testid="row-biometric"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
                  <Fingerprint className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body-strong text-foreground">Biometric login</span>
                  <span className="mt-0.5 block text-label text-muted-foreground">
                    Face ID or fingerprint, in the mobile app
                  </span>
                </span>
                {}
                {biometricOn && <Badge variant="muted">Saved</Badge>}
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              <button
                onClick={() => setScreen("app-lock")}
                className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                data-testid="row-app-lock"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
                  <LockKeyhole className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body-strong text-foreground">App lock</span>
                  <span className="mt-0.5 block text-label text-muted-foreground">{lockModeSummary()}</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>

              {}
              {isWebauthnSupported() && (
                <button
                  onClick={() => setScreen("passkey")}
                  className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  data-testid="row-passkey"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
                    <KeyRound className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-body-strong text-foreground">Passkey for payments</span>
                    <span className="mt-0.5 block text-label text-muted-foreground">
                      Skip typing your transaction PIN on this browser
                    </span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              )}

              {}
              <div
                className="flex w-full items-center gap-3.5 px-card py-3.5 text-left"
                data-testid="row-face-verification"
              >
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
                  aria-hidden="true"
                >
                  <ScanFace className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body-strong text-foreground">Face verification</span>
                  <span className="mt-0.5 block text-label text-muted-foreground">
                    {faceRecoveryAvailable
                      ? "Available to restore access if you are ever locked out"
                      : "Not set up — a password reset is your recovery method"}
                  </span>
                </span>
                {faceRecoveryAvailable ? (
                  <Badge variant="success">Ready</Badge>
                ) : (
                  <Badge variant="muted">Unavailable</Badge>
                )}
              </div>

              {}
            </div>
          </Card>
        </section>

        {}
        <section aria-labelledby="sec-devices">
          <SectionHeader
            id="sec-devices"
            title="Where you are signed in"
            description="Sign out any device you do not recognise"
            className="mb-2 px-1"
          />
          {isError ? (
            <Card>
              <ErrorState
                size="sm"
                title="We could not load your devices"
                description="Check your connection and try again."
                onRetry={() => refetch()}
              />
            </Card>
          ) : isLoading ? (
            <Card className="space-y-3 px-card py-card">
              <Skeleton className="h-12 rounded-md" />
              <Skeleton className="h-12 rounded-md" />
            </Card>
          ) : (sessions ?? []).length === 0 ? (
            <Card>
              <EmptyState
                size="sm"
                icon={Monitor}
                title="No active sessions recorded"
                description="Sessions appear here after you sign in on a device."
              />
            </Card>
          ) : (
            <>
              <Card className="overflow-hidden p-0">
                <ul className="divide-y divide-border">
                  {(sessions ?? []).map((s) => {
                    const Icon = deviceIcon(s.deviceInfo);
                    return (
                      <li
                        key={s.id}
                        className="flex items-center gap-3 px-card py-3.5"
                        data-testid={`session-${s.id}`}
                      >
                        <span
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
                          aria-hidden="true"
                        >
                          <Icon className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-body-strong text-foreground">
                              {deviceName(s.deviceInfo)}
                            </p>
                            {s.isCurrent && <Badge variant="success">This device</Badge>}
                          </div>
                          <p className="mt-0.5 truncate text-caption text-muted-foreground">
                            {s.ipAddress ? `${s.ipAddress} · ` : ""}
                            {s.lastActive ? `active ${formatRelative(s.lastActive)}` : "activity unknown"}
                          </p>
                        </div>
                        {!s.isCurrent && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => revokeOne.mutate(s.id)}
                            disabled={revokeOne.isPending}
                            data-testid={`button-revoke-${s.id}`}
                          >
                            Sign out
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Card>
              {others.length > 0 && (
                <Button
                  variant="outline"
                  block
                  className="mt-3 text-destructive"
                  onClick={() => revokeOthers.mutate()}
                  disabled={revokeOthers.isPending}
                  data-testid="button-revoke-all"
                >
                  Sign out of all other devices ({others.length})
                </Button>
              )}
            </>
          )}
        </section>
      </div>
    </Layout>
  );
}
