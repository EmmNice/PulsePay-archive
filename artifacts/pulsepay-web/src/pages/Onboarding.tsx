import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, ArrowRight } from "lucide-react";
import { NIGERIA_STATES, lgasForState } from "@workspace/nigeria";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  validateProfile,
  normaliseDateOfBirth,
  dateOfBirthBounds,
  type ProfileErrors,
} from "@workspace/onboarding-profile";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { isValidNigerianPostcode } from "@workspace/kyc-tier2";
import { Logo } from "@/components/Logo";
import { StepRail } from "@/features/onboarding/StepRail";

function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p className="text-micro text-destructive" role="alert">
      {message}
    </p>
  );
}

export default function Onboarding() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { user, logout, isLoggingOut } = useAuth();

  const { data: status, isLoading } = useQuery<any>({
    queryKey: ["/api/onboarding/status"],
    queryFn: () => apiRequest("GET", "/api/onboarding/status").then((r) => r.json()),
    staleTime: 0,
  });

  const [dob, setDob] = useState("");
  const [gender, setGender] = useState("");
  const [street, setStreet] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [lga, setLga] = useState("");
  const [postalCode, setPostalCode] = useState("");

  useEffect(() => {
    if (!status) return;
    setDob((d) => d || normaliseDateOfBirth(status.personal?.dateOfBirth));
    setGender((g) => g || status.personal?.gender || "");
    setStreet((s) => s || status.address?.street || "");
    setCity((c) => c || status.address?.city || "");
    setState((s) => s || status.address?.state || "");
    setLga((l) => l || status.address?.lga || "");
  }, [status]);

  const editing = status?.complete === true;

  useEffect(() => {
    if (status?.complete && !editing) navigate("/dashboard");
  }, [status?.complete, editing, navigate]);

  const lgaOptions = useMemo(() => lgasForState(state), [state]);

  const profileMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/onboarding/profile", {
        dateOfBirth: dob,
        gender,
        street,
        city,
        state,
        lga,
        postalCode,
      }).then((r) => r.json()),
    onSuccess: (data) => {
      if (data.dateOfBirthFromBvn) {
        toast({
          title: "Date of birth kept from your BVN",
          description: "We use the date on your verified bank record.",
        });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      queryClient.invalidateQueries({ queryKey: ["/api/cards/eligibility"] });
      if (editing) {
        toast({ title: "Saved", description: "Your address has been updated." });
        navigate("/services");
        return;
      }
      navigate("/dashboard");
    },
    onError: (e: any) =>
      toast({ title: "Could not save", description: e?.body?.message ?? e.message, variant: "destructive" }),
  });

  if (isLoading || !status) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  const [errors, setErrors] = useState<ProfileErrors>({});
  const [postcodeError, setPostcodeError] = useState("");
  const dobBounds = dateOfBirthBounds();
  const dobLockedToBvn = status.personal?.source === "BVN" && !!status.personal?.dateOfBirth;

  const handleSubmit = () => {
    const found = validateProfile({ dateOfBirth: dob, gender, street, state, lga });
    setErrors(found);
    const badPostcode = !!postalCode.trim() && !isValidNigerianPostcode(postalCode.trim());
    setPostcodeError(badPostcode ? "A Nigerian postcode is 6 digits, like 100001." : "");
    if (badPostcode && Object.keys(found).length === 0) {
      document.getElementById("postalCode")?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    if (Object.keys(found).length > 0) {
      const first = Object.keys(found)[0];
      const id = first === "dateOfBirth" ? "dob" : first;
      document.getElementById(id)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    profileMutation.mutate();
  };

  const clearError = (field: keyof ProfileErrors) =>
    setErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <header className="border-b border-border/60 px-4 py-4">
        <div className="mx-auto flex max-w-md items-center justify-between gap-3">
          <Logo size={30} />
          <div className="flex items-center gap-3">
            <span className="text-caption text-muted-foreground">
              {user?.firstName ? `Hi, ${user.firstName}` : null}
            </span>
            {}
            <Button
              variant="ghost"
              size="sm"
              className="text-caption text-muted-foreground"
              onClick={() => logout()}
              disabled={isLoggingOut}
              data-testid="button-onboarding-signout"
            >
              {isLoggingOut ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
              Sign out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 px-4 py-6">
        <StepRail current="PROFILE" />

        {}
        <section className="mt-7" aria-labelledby="profile-heading">
          <h1 id="profile-heading" className="text-title font-bold text-foreground">
            Tell us about you
          </h1>
          <p className="mt-1 text-body text-muted-foreground">
            These must match your bank records so we can verify you later.
          </p>

          <div className="mt-6 space-y-4">
            {}
            <div className="rounded-xl border border-border/60 bg-card px-4 py-3">
              <p className="text-micro font-bold uppercase tracking-wide text-muted-foreground">Name</p>
              <p className="mt-0.5 text-body-strong text-foreground" data-testid="onboarding-name">
                {[user?.firstName, user?.middleName, user?.lastName].filter(Boolean).join(" ") || "\u2014"}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="dob">Date of birth</Label>
              <Input
                id="dob"
                type="date"
                value={dob}
                min={dobBounds.min}
                max={dobBounds.max}
                readOnly={dobLockedToBvn}
                onChange={(e) => {
                  setDob(e.target.value);
                  clearError("dateOfBirth");
                }}
                className="h-12"
                aria-invalid={!!errors.dateOfBirth}
                data-testid="input-dob"
              />
              <FieldError message={errors.dateOfBirth} />
              {dobLockedToBvn ? (
                <p className="text-micro text-muted-foreground">
                  Taken from your verified BVN record and cannot be changed here.
                </p>
              ) : (
                <p className="text-micro text-muted-foreground">You must be 18 or older.</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="gender">Gender</Label>
              <Select
                value={gender}
                onValueChange={(next) => {
                  setGender(next);
                  clearError("gender");
                }}
              >
                <SelectTrigger id="gender" className="h-12" aria-invalid={!!errors.gender} data-testid="select-gender">
                  {}
                  <SelectValue placeholder="Select" />
                </SelectTrigger>
                <SelectContent>
                  {}
                  <SelectItem value="male">Male</SelectItem>
                  <SelectItem value="female">Female</SelectItem>
                </SelectContent>
              </Select>
              <FieldError message={errors.gender} />
              <p className="text-micro text-muted-foreground">As recorded on your BVN.</p>
            </div>

            {}
            <div className="pt-2">
              <p className="text-micro font-bold uppercase tracking-wide text-muted-foreground">
                Where you live
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="street">Residential address</Label>
              <Input
                id="street"
                value={street}
                onChange={(e) => {
                  setStreet(e.target.value);
                  clearError("street");
                }}
                autoComplete="street-address"
                className="h-12"
                aria-invalid={!!errors.street}
                data-testid="input-street"
              />
              <FieldError message={errors.street} />
              {}
              <p className="text-micro text-muted-foreground">
                Include your house number, e.g. 12 Adeola Odeku Street.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="state">State</Label>
              <Select
                value={state}
                onValueChange={(next) => {
                  setState(next);
                  clearError("state");
                  setLga("");
                }}
              >
                <SelectTrigger id="state" className="h-12" aria-invalid={!!errors.state} data-testid="select-state">
                  <SelectValue placeholder="Select your state" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {NIGERIA_STATES.map((s) => (
                    <SelectItem key={s} value={s}>{s}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError message={errors.state} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="lga">Local Government Area</Label>
              <Select
                value={lga}
                onValueChange={(next) => {
                  setLga(next);
                  clearError("lga");
                }}
                disabled={!state}
              >
                <SelectTrigger id="lga" className="h-12" aria-invalid={!!errors.lga} data-testid="select-lga">
                  <SelectValue placeholder={state ? "Select your LGA" : "Select a state first"} />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {lgaOptions.map((l) => (
                    <SelectItem key={l} value={l}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError message={errors.lga} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="city">
                City or town <span className="font-normal text-muted-foreground">(optional)</span>
              </Label>
              <Input
                id="city"
                value={city}
                onChange={(e) => setCity(e.target.value)}
                autoComplete="address-level2"
                className="h-12"
                data-testid="input-city"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="postalCode">
                Postcode <span className="font-normal text-muted-foreground">(needed for a card)</span>
              </Label>
              <Input
                id="postalCode"
                value={postalCode}
                onChange={(e) => {
                  setPostalCode(e.target.value);
                  setPostcodeError("");
                }}
                autoComplete="postal-code"
                aria-invalid={!!postcodeError}
                inputMode="numeric"
                className="h-12"
                data-testid="input-postal-code"
              />
              <FieldError message={postcodeError} />
              {}
              <p className="text-xs text-muted-foreground">
                6 digits, like 100001. Our card partner needs it to set up any PulsePay card.
              </p>
            </div>

            {}
            <p className="text-micro text-muted-foreground">Nigeria</p>

            {}
            <Button
              className="h-12 w-full"
              disabled={profileMutation.isPending}
              onClick={handleSubmit}
              data-testid="button-profile-finish"
            >
              {profileMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Finish setup
            </Button>
          </div>
        </section>
      </main>
    </div>
  );
}
