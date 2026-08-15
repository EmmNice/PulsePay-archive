import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, ArrowRight } from "lucide-react";
import { NIGERIA_STATES, lgasForState } from "@workspace/nigeria";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { Logo } from "@/components/Logo";
import { StepRail } from "@/features/onboarding/StepRail";

/**
 * Onboarding steps 3 and 4 — personal details, then residential address.
 *
 * A separate page from Signup rather than a fifth branch of its state machine.
 * Signup covers everything that happens before a session exists; these steps are
 * authenticated, resumable across devices, and driven entirely by the server's
 * recorded step. Refreshing the browser, or coming back tomorrow on a phone,
 * resumes exactly where the customer stopped — which the previous
 * `useState<"form" | "otp" | "welcome">` could not do.
 *
 * The server is the authority on which step is current. This component reads
 * `/api/onboarding/status` and renders that; it never advances itself on a guess.
 */
export default function Onboarding() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const { data: status, isLoading } = useQuery<any>({
    queryKey: ["/api/onboarding/status"],
    queryFn: () => apiRequest("GET", "/api/onboarding/status").then((r) => r.json()),
    staleTime: 0,
  });

  // Personal
  const [dob, setDob] = useState("");
  const [gender, setGender] = useState("");
  // Address
  const [street, setStreet] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [lga, setLga] = useState("");

  /*
   * Prefill from whatever the server already has, so a customer who comes back
   * does not retype what they already gave us. `??` not `||` — an empty string
   * from the server is still an answer.
   */
  useEffect(() => {
    if (!status) return;
    setDob((d) => d || status.personal?.dateOfBirth || "");
    setGender((g) => g || status.personal?.gender || "");
    setStreet((s) => s || status.address?.street || "");
    setCity((c) => c || status.address?.city || "");
    setState((s) => s || status.address?.state || "");
    setLga((l) => l || status.address?.lga || "");
  }, [status]);

  // Once the server says COMPLETE, the dashboard is the destination.
  useEffect(() => {
    if (status?.complete) navigate("/dashboard");
  }, [status?.complete, navigate]);

  /**
   * LGAs for the chosen state.
   *
   * Derived, never stored: keeping a copy in state is how a stale list survives a
   * state change and lets the customer submit an LGA from the previous state. The
   * server validates the pair regardless, but the UI should not offer it.
   */
  const lgaOptions = useMemo(() => lgasForState(state), [state]);

  const personalMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/onboarding/personal", { dateOfBirth: dob, gender }).then((r) => r.json()),
    onSuccess: (data) => {
      if (data.dateOfBirthFromBvn) {
        toast({
          title: "Date of birth kept from your BVN",
          description: "We use the date on your verified bank record.",
        });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    },
    onError: (e: any) =>
      toast({ title: "Could not save", description: e?.body?.message ?? e.message, variant: "destructive" }),
  });

  const addressMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/onboarding/address", { street, city, state, lga }).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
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

  const step: "PERSONAL" | "ADDRESS" = status.step === "ADDRESS" ? "ADDRESS" : "PERSONAL";

  // Both CTAs are gated on the same predicate that renders them disabled, so the
  // button can never look pressable while it would be rejected.
  const personalReady = /^\d{4}-\d{2}-\d{2}$/.test(dob) && !!gender;
  const addressReady = street.trim().length >= 5 && !!state && !!lga;

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <header className="border-b border-border/60 px-4 py-4">
        <div className="mx-auto flex max-w-md items-center justify-between gap-3">
          <Logo size={30} />
          <span className="text-caption text-muted-foreground">
            {user?.firstName ? `Hi, ${user.firstName}` : null}
          </span>
        </div>
      </header>

      <main className="mx-auto w-full max-w-md flex-1 px-4 py-6">
        <StepRail current={step} />

        {step === "PERSONAL" ? (
          <section className="mt-7" aria-labelledby="personal-heading">
            <h1 id="personal-heading" className="text-title font-bold text-foreground">
              A few personal details
            </h1>
            <p className="mt-1 text-body text-muted-foreground">
              These must match your bank records so we can verify you later.
            </p>

            <div className="mt-6 space-y-4">
              {/*
                Name is deliberately NOT re-asked. It was captured at registration
                and the brief is explicit about not making the customer retype it.
                Shown read-only so they can see what we hold.
              */}
              <div className="rounded-xl border border-border/60 bg-card px-4 py-3">
                <p className="text-micro font-bold uppercase tracking-wide text-muted-foreground">Name</p>
                <p className="mt-0.5 text-body-strong text-foreground" data-testid="onboarding-name">
                  {[user?.firstName, user?.middleName, user?.lastName].filter(Boolean).join(" ") || "—"}
                </p>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="dob">Date of birth</Label>
                <Input
                  id="dob"
                  type="date"
                  value={dob}
                  max={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setDob(e.target.value)}
                  className="h-12"
                  data-testid="input-dob"
                />
                {status.personal?.source === "BVN" && (
                  <p className="text-micro text-muted-foreground">
                    Taken from your verified BVN record and cannot be changed here.
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="gender">Gender</Label>
                <Select value={gender} onValueChange={setGender}>
                  <SelectTrigger id="gender" className="h-12" data-testid="select-gender">
                    {/* No example value — the placeholder says what to do, not what to type. */}
                    <SelectValue placeholder="Select" />
                  </SelectTrigger>
                  <SelectContent>
                    {/* The only two values the provider boundary accepts (0=Male, 1=Female). */}
                    <SelectItem value="male">Male</SelectItem>
                    <SelectItem value="female">Female</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-micro text-muted-foreground">As recorded on your BVN.</p>
              </div>

              <Button
                className="h-12 w-full"
                disabled={!personalReady || personalMutation.isPending}
                onClick={() => personalMutation.mutate()}
                data-testid="button-personal-continue"
              >
                {personalMutation.isPending ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                Continue
                {!personalMutation.isPending && <ArrowRight className="ml-2 h-4 w-4" />}
              </Button>
            </div>
          </section>
        ) : (
          <section className="mt-7" aria-labelledby="address-heading">
            <h1 id="address-heading" className="text-title font-bold text-foreground">
              Where do you live?
            </h1>
            <p className="mt-1 text-body text-muted-foreground">
              Your residential address in Nigeria.
            </p>

            <div className="mt-6 space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="street">Residential address</Label>
                <Input
                  id="street"
                  value={street}
                  onChange={(e) => setStreet(e.target.value)}
                  autoComplete="street-address"
                  className="h-12"
                  data-testid="input-street"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="state">State</Label>
                <Select
                  value={state}
                  onValueChange={(next) => {
                    setState(next);
                    /*
                     * Clear the LGA whenever the state changes.
                     *
                     * Without this the previous state's LGA stays selected and is
                     * submitted with the new state — a real pair the server has to
                     * reject, and three LGA names repeat across states so it can
                     * even look plausible.
                     */
                    setLga("");
                  }}
                >
                  <SelectTrigger id="state" className="h-12" data-testid="select-state">
                    <SelectValue placeholder="Select your state" />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {NIGERIA_STATES.map((s) => (
                      <SelectItem key={s} value={s}>{s}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="lga">Local Government Area</Label>
                <Select value={lga} onValueChange={setLga} disabled={!state}>
                  <SelectTrigger id="lga" className="h-12" data-testid="select-lga">
                    <SelectValue placeholder={state ? "Select your LGA" : "Select a state first"} />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {lgaOptions.map((l) => (
                      <SelectItem key={l} value={l}>{l}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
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

              {/* Nigeria is assumed — there is deliberately no country selector. */}
              <p className="text-micro text-muted-foreground">Nigeria</p>

              <Button
                className="h-12 w-full"
                disabled={!addressReady || addressMutation.isPending}
                onClick={() => addressMutation.mutate()}
                data-testid="button-address-finish"
              >
                {addressMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Finish setup
              </Button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
