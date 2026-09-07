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
import { Logo } from "@/components/Logo";
import { StepRail } from "@/features/onboarding/StepRail";

/** One field's error, rendered identically everywhere so none can be missed. */
function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p className="text-micro text-destructive" role="alert">
      {message}
    </p>
  );
}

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
  const { user, logout, isLoggingOut } = useAuth();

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
   * Postcode. Optional here and required by the USD card issuer.
   *
   * Asked on this screen rather than on the card screen because this is the ONE place the address is
   * written — collecting it anywhere else would mean a customer entering their address twice. Optional
   * because no naira service needs it: 9PSB asks for a postcode nowhere, so making it mandatory would
   * tax every customer for a feature most will never use.
   */
  const [postalCode, setPostalCode] = useState("");

  /*
   * Prefill from whatever the server already has, so a customer who comes back
   * does not retype what they already gave us. `??` not `||` — an empty string
   * from the server is still an answer.
   */
  useEffect(() => {
    if (!status) return;
    /*
     * The stored date is normalised before it reaches the input.
     *
     * `users.date_of_birth` is free-text and 9PSB return dates in more than one shape
     * ("1997-05-05" from a BVN lookup, "09-04-1989" from a NIN one, per psb-waas.ts).
     * A non-ISO value here produced a silent dead end: `<input type="date">` renders it
     * as EMPTY, and the old submit predicate tested the same value against an ISO regex
     * and failed — a blank field, a dead button, and no message, on a screen with no
     * exit. `normaliseDateOfBirth` converts what it can and returns '' otherwise, so
     * the worst case is an empty field the customer can actually fill.
     */
    setDob((d) => d || normaliseDateOfBirth(status.personal?.dateOfBirth));
    setGender((g) => g || status.personal?.gender || "");
    setStreet((s) => s || status.address?.street || "");
    setCity((c) => c || status.address?.city || "");
    setState((s) => s || status.address?.state || "");
    setLga((l) => l || status.address?.lga || "");
  }, [status]);

  /*
   * Whether this is a customer EDITING a finished profile rather than completing onboarding.
   *
   * This page used to redirect anyone complete straight to the dashboard. The intent was right —
   * a finished customer must not be dropped back into the funnel — but it made this page, the ONLY
   * one that writes the customer's address and the only one with a postcode field, impossible to
   * open once onboarding was done.
   *
   * That became a real block when the postcode turned out to be required for a USD card: the card
   * screen sent customers here and this redirect bounced them away before the form rendered, so
   * the one field they needed could not be reached by anyone who had already signed up.
   *
   * Editing is not the funnel. A completed customer gets the same form, prefilled, and is returned
   * to Services on save.
   */
  const editing = status?.complete === true;

  useEffect(() => {
    if (status?.complete && !editing) navigate("/dashboard");
  }, [status?.complete, editing, navigate]);

  /**
   * LGAs for the chosen state.
   *
   * Derived, never stored: keeping a copy in state is how a stale list survives a
   * state change and lets the customer submit an LGA from the previous state. The
   * server validates the pair regardless, but the UI should not offer it.
   */
  const lgaOptions = useMemo(() => lgasForState(state), [state]);

  /*
   * One request for the whole profile.
   *
   * This was two mutations against two endpoints. Between them they saved five
   * short fields, and the split had a real failure mode: the first could succeed
   * and the second never arrive, leaving a customer with a date of birth on file,
   * no address, and a flow that had already advanced past the screen that asks for
   * one. A single write cannot land halfway.
   */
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
      /*
       * Card eligibility is derived from these fields, so it has to be refetched or the customer
       * saves a postcode and still sees "we need your postcode" on the card screen.
       */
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

  /*
   * Validation the customer can SEE.
   *
   * This screen previously computed a single `profileReady` boolean and used it to
   * disable the only button on the page, with no message anywhere. The comment
   * defended it as "the button can never look pressable while the request would be
   * rejected", which is a real safety property and only half a design: it told the
   * customer nothing about why, and one of its rules — a five-character minimum on the
   * street address — is invisible. Someone who typed "No 5" got a dead button.
   *
   * That mattered far more than it looks, because this screen is inescapable. The
   * onboarding gate in CustomerApp redirects every customer with
   * `onboardingStep !== "COMPLETE"` here, and every other authenticated route sends
   * them back. A dead button with no explanation locked them out of the product.
   *
   * So the button now stays pressable and pressing it always produces an answer:
   * either the request, or the list of what is wrong. Nothing doomed is ever sent —
   * `handleSubmit` checks first — but the customer is never left guessing.
   */
  const [errors, setErrors] = useState<ProfileErrors>({});
  const dobBounds = dateOfBirthBounds();
  /** A BVN-verified date is authoritative; the server ignores an edit to it. */
  const dobLockedToBvn = status.personal?.source === "BVN" && !!status.personal?.dateOfBirth;

  const handleSubmit = () => {
    const found = validateProfile({ dateOfBirth: dob, gender, street, state, lga });
    setErrors(found);
    if (Object.keys(found).length > 0) {
      // Move focus to the first problem so the message is not below the fold.
      const first = Object.keys(found)[0];
      const id = first === "dateOfBirth" ? "dob" : first;
      document.getElementById(id)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    profileMutation.mutate();
  };

  /** Clear one field's error as soon as the customer edits it. */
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
            {/*
              * The way out.
              *
              * This page had none. The onboarding gate redirects every incomplete
              * customer here and every other authenticated route bounces them back, so
              * a customer who could not finish the form — for any reason, including a
              * bug in it — was trapped in the product with no way even to sign out and
              * try another account. An inescapable screen has to have an exit
              * regardless of how confident we are in the form on it.
              */}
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

        {/*
          * One screen for the whole profile.
          *
          * Ordered personal-then-residential, with the read-only name at the top so
          * the customer can see what is already held and is not asked to retype it.
          */}
        <section className="mt-7" aria-labelledby="profile-heading">
          <h1 id="profile-heading" className="text-title font-bold text-foreground">
            Tell us about you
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
                {[user?.firstName, user?.middleName, user?.lastName].filter(Boolean).join(" ") || "\u2014"}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="dob">Date of birth</Label>
              <Input
                id="dob"
                type="date"
                value={dob}
                /*
                 * Bounded so the picker cannot offer an unacceptable date. `max` alone
                 * only stopped the future — an under-18 date was selectable and the
                 * customer learned it had been rejected after submitting a full form.
                 */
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
                  {/* No example value — the placeholder says what to do, not what to type. */}
                  <SelectValue placeholder="Select" />
                </SelectTrigger>
                <SelectContent>
                  {/* The only two values the provider boundary accepts (0=Male, 1=Female). */}
                  <SelectItem value="male">Male</SelectItem>
                  <SelectItem value="female">Female</SelectItem>
                </SelectContent>
              </Select>
              <FieldError message={errors.gender} />
              <p className="text-micro text-muted-foreground">As recorded on your BVN.</p>
            </div>

            {/* Residential half of the same screen. */}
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
              {/* Stated up front, because the minimum length is otherwise invisible. */}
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
                  /*
                   * Clear the LGA whenever the state changes.
                   *
                   * Without this the previous state's LGA stays selected and is
                   * submitted with the new state — a real pair the server has to
                   * reject, and three LGA names repeat across states so it can even
                   * look plausible.
                   */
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
                onChange={(e) => setPostalCode(e.target.value)}
                autoComplete="postal-code"
                inputMode="numeric"
                className="h-12"
                data-testid="input-postal-code"
              />
              {/*
                The reason is stated, because an unexplained optional field on the slowest screen in
                onboarding just gets skipped — and then the customer meets a blocked card later with no
                idea the two are connected.
              */}
              <p className="text-xs text-muted-foreground">
                Only needed if you want a USD card. Our card partner requires it.
              </p>
            </div>

            {/* Nigeria is assumed — there is deliberately no country selector. */}
            <p className="text-micro text-muted-foreground">Nigeria</p>

            {/*
              * Disabled ONLY while the request is in flight — never as a substitute for
              * telling the customer what is wrong. Pressing it always produces either
              * the request or an explanation.
              */}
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
