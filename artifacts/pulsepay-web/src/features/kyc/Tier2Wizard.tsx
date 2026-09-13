import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, ShieldCheck, AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/DateInput";
import { ID_EXPIRY_DATE_RULE, ID_ISSUE_DATE_RULE } from "@workspace/date-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { NIGERIA_STATES, lgasForState } from "@workspace/nigeria";
import {
  PEP_OPTIONS,
  TIER2_IMAGE_SPEC,
  TIER2_STEPS,
  TIER2_STEP_IMAGES,
  TIER2_STEP_LABELS,
  buildTier2Documents,
  emptyTier2Draft,
  isTier2Complete,
  nextStep,
  previousStep,
  requiresExpiry,
  requiresSeparateNin,
  ninForUpgrade,
  stepNumber,
  totalImageBytes,
  validateTier2Step,
  type CapturedImage,
  type Tier2Draft,
  type Tier2ImageField,
  type Tier2Step,
} from "@workspace/kyc-tier2";

import { DocumentUpload } from "./DocumentUpload";

/**
 * Tier 2 — the 9PSB wallet upgrade.
 *
 * ## What this replaces, and why
 *
 * This page used to ask for an 11-digit NIN and post `{ nin }`. That could never
 * succeed. There is no standalone NIN lookup at 9PSB — `PsbAdapter.verifyNin` is
 * UNSUPPORTED — so Tier 2 goes through `wallet_upgrade` (WaaS v3.1 §6a), and the
 * adapter refuses to call out unless the whole document bundle is present. The
 * request failed locally every time with "Missing required document fields", which
 * the customer saw as a bare "Verification failed".
 *
 * The field list, the per-step rules and the payload builder live in
 * `@workspace/kyc-tier2`, shared with the mobile app. Two copies of that list is
 * precisely how the clients drifted from the provider in the first place.
 *
 * ## Three steps, not five
 *
 * This was `document → photos → address → declaration → review`. A customer who came
 * to verify a NIN counted five screens and said so: *"NIN verification should be one
 * step not 4 … I thought it NIN other ID and Utility?"* The steps now follow that
 * framing — `identity`, `selfie`, `residence` — and the images travel with what they
 * are a photo of, so the ID scans sit under the ID number and the utility bill sits
 * under the address it proves.
 *
 * Nothing was removed from the payload; 9PSB rejects an incomplete §6a bundle, so it
 * could not be. The `review` screen is gone as a step but its summary is not: it is
 * rendered compactly above the submit button on `residence`, where the customer can
 * still check what is about to be sent without being charged a page number for it.
 */
export function Tier2Wizard({
  idTypes,
  defaultIdType,
  onCancel,
  onSubmitted,
  rejectionReason,
  backRef,
}: {
  idTypes: { code: string; label: string; requiresExpiry: boolean; hint: string }[];
  defaultIdType: string;
  onCancel: () => void;
  /** Called with the server message; `pending` is a 202 the §9b webhook settles. */
  onSubmitted: (result: { pending: boolean; message?: string }) => void;
  /** If the previous submission was declined, this carries the free-text reason from 9PSB. */
  rejectionReason?: string | null;
  /**
   * Where the wizard publishes its step-back handler, so the page's header
   * chevron can drive it.
   *
   * The wizard used to draw its own "Back" button, which sat directly under the
   * chevron the app shell already renders — two back controls a few pixels apart,
   * which is what the customer reported on "Upgrade to Tier 2". Only one of them
   * could be removed: the shell's chevron falls back to browser history, which
   * leaves the page entirely instead of returning to the previous step.
   *
   * The step state has to stay here — it is one multi-step draft, not something the
   * page should own — so the handler is passed up through a ref instead. The ref
   * is written in an effect rather than during render so the value the page reads
   * always matches the step that is actually on screen.
   */
  backRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Tier2Step>("identity");
  const [draft, setDraft] = useState<Tier2Draft>(() => emptyTier2Draft(defaultIdType || "1"));
  const [showErrors, setShowErrors] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const { valid: stepValid, errors } = useMemo(
    () => validateTier2Step(step, draft),
    [step, draft],
  );
  const complete = useMemo(() => isTier2Complete(draft), [draft]);
  const err = (key: keyof typeof errors) => (showErrors ? errors[key] : undefined);

  const selectedType = idTypes.find((t) => t.code === draft.idType);
  const lgas = useMemo(() => (draft.state ? lgasForState(draft.state) : []), [draft.state]);

  const set = <K extends keyof Tier2Draft>(key: K, value: Tier2Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setSubmitError(null);
  };

  const setImage = (field: Tier2ImageField, image: CapturedImage | undefined) => {
    setDraft((d) => {
      const images = { ...d.images };
      if (image) images[field] = image;
      else delete images[field];
      return { ...d, images };
    });
    setSubmitError(null);
  };

  const submit = useMutation({
    mutationFn: async () => {
      // `apiRequest` throws an ApiError carrying the parsed body on non-2xx, so
      // there is no ok-check here; the error path below reads `data.missing`.
      const res = await apiRequest("POST", "/api/kyc/nin", {
        idType: draft.idType,
        idNumber: draft.idNumber.trim(),
        /*
         * Always sent. 9PSB refuse the upgrade with `96 nin is required` when it is absent, whatever
         * `idType` says, so this is not conditional on the document being a NIN. `ninForUpgrade`
         * resolves it from `idNumber` for a type-1 submission and from the separate field otherwise.
         */
        nin: ninForUpgrade(draft),
        ...(requiresExpiry(draft.idType) && draft.idExpiryDate
          ? { idExpiryDate: draft.idExpiryDate.trim() }
          : {}),
        // Top-level, not inside `documents` — that object is relayed to 9PSB verbatim and
        // 9PSB has no postcode field. See `buildTier2Documents`.
        postalCode: draft.postalCode.trim(),
        documents: buildTier2Documents(draft),
      });
      const data = await res.json().catch(() => ({}));
      // 202 = accepted for review; the §9b account-upgrade webhook settles it.
      return {
        pending: res.status === 202 || data?.status === "PENDING_REVIEW",
        message: data?.message as string | undefined,
      };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      queryClient.invalidateQueries({ queryKey: ["/api/kyc/status"] });
      onSubmitted(result);
    },
    onError: (e: any) => {
      /*
       * The adapter answers a short bundle with `missing: [...]`. Naming the fields
       * is far more useful than "verification failed", and it is the most likely
       * error here.
       */
      const missing = (e as { data?: { missing?: unknown } })?.data?.missing;
      if (Array.isArray(missing) && missing.length) {
        setSubmitError(
          `We still need: ${missing.join(", ")}. Please check the earlier steps.`,
        );
        // Stay on `residence` — it carries the submit button and the summary, so the
        // customer reads the missing list next to the thing it is about.
        setStep("residence");
        setShowErrors(true);
        return;
      }
      setSubmitError(toUserMessage(e, "kyc"));
    },
  });

  const goNext = () => {
    if (!stepValid) {
      setShowErrors(true);
      return;
    }
    setShowErrors(false);
    setStep(nextStep(step));
  };

  const goBack = useCallback(() => {
    if (step === TIER2_STEPS[0]) {
      onCancel();
      return;
    }
    setShowErrors(false);
    setStep(previousStep(step));
  }, [step, onCancel]);

  useEffect(() => {
    if (!backRef) return;
    backRef.current = goBack;
    return () => {
      backRef.current = null;
    };
  }, [backRef, goBack]);

  return (
    <div className="max-w-md mx-auto">
      {/* No back button here: the page header's chevron calls goBack via backRef. */}
      <h2 className="text-xl font-bold">Upgrade to Tier 2</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Step {stepNumber(step)} of {TIER2_STEPS.length} · {TIER2_STEP_LABELS[step]}
      </p>

      {/* Step rail */}
      <ol className="my-5 flex items-center" data-testid="tier2-rail">
        {TIER2_STEPS.map((s, i) => {
          const done = TIER2_STEPS.indexOf(step) > i;
          const active = s === step;
          return (
            <li key={s} className="flex flex-1 items-center last:flex-none">
              <span
                className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-micro font-bold",
                  done
                    ? "bg-success text-success-foreground"
                    : active
                      ? "bg-primary-fill text-primary-foreground"
                      : "bg-muted text-muted-foreground",
                )}
              >
                {done ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              {i < TIER2_STEPS.length - 1 && (
                <span className={cn("mx-1 h-px flex-1", done ? "bg-success" : "bg-border")} />
              )}
            </li>
          );
        })}
      </ol>

      {/* Rejection banner — shown when the user is resubmitting after a decline */}
      {rejectionReason && (
        <div className="mb-4 rounded-xl border border-destructive/20 bg-destructive-surface p-3.5">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive mt-0.5" />
            <div className="space-y-0.5">
              <p className="text-sm font-semibold text-destructive">Your previous submission was not approved</p>
              <p className="text-sm text-destructive/80">{rejectionReason}</p>
              <p className="text-xs text-muted-foreground mt-1">
                You can correct the issue and resubmit below.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Step 1: identity — the ID's details AND its two scans ────────── */}
      {step === "identity" && (
        <div className="space-y-4">
          <StepIntro
            title="Your ID"
            body="Enter the details, then photograph both sides. We accept a NIN, driver's licence, voter's card or international passport."
          />
          <Field label="Document type" error={err("idType")}>
            <Select
              value={draft.idType}
              onValueChange={(next) => {
                setDraft((d) => ({ ...d, idType: next, idNumber: "", idExpiryDate: "" }));
                setShowErrors(false);
              }}
            >
              <SelectTrigger className="h-11" data-testid="select-id-type">
                <SelectValue placeholder="Choose your document" />
              </SelectTrigger>
              <SelectContent>
                {idTypes.map((t) => (
                  <SelectItem key={t.code} value={t.code}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field label="ID number" error={err("idNumber")}>
            <Input
              className="h-11"
              placeholder={selectedType?.hint ?? "As printed on the document"}
              value={draft.idNumber}
              maxLength={draft.idType === "1" ? 11 : 20}
              onChange={(e) =>
                set(
                  "idNumber",
                  draft.idType === "1" ? e.target.value.replace(/\D/g, "").slice(0, 11) : e.target.value,
                )
              }
              data-testid="input-id-number"
            />
          </Field>

          {/*
            The NIN, asked for whenever the document is NOT a NIN.

            9PSB require it on every Tier 2 upgrade regardless of which document is uploaded —
            measured, `96 nin is required` — so a customer who picked a driver's licence, voter's card
            or passport was previously rejected by the provider after completing the whole wizard.
            Asked here, on the screen where they chose the document, rather than discovered later.
          */}
          {requiresSeparateNin(draft.idType) && (
            <Field label="Your NIN" error={err("nin")}>
              <Input
                className="h-11"
                placeholder="11 digits"
                inputMode="numeric"
                maxLength={11}
                value={draft.nin}
                onChange={(e) => set("nin", e.target.value.replace(/\D/g, "").slice(0, 11))}
                data-testid="input-nin"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Required for Tier 2 whichever document you upload. You are uploading a{" "}
                {selectedType?.label ?? "document"}, and we need your NIN as well.
              </p>
            </Field>
          )}

          <Field label="Issue date" error={err("idIssueDate")}>
            <DateInput
              className="h-11"
              rule={ID_ISSUE_DATE_RULE}
              value={draft.idIssueDate}
              onChange={(iso) => set("idIssueDate", iso)}
              data-testid="input-id-issue-date"
            />
          </Field>

          {requiresExpiry(draft.idType) && (
            <Field label="Expiry date" error={err("idExpiryDate")}>
              <DateInput
                className="h-11"
                rule={ID_EXPIRY_DATE_RULE}
                value={draft.idExpiryDate}
                onChange={(iso) => set("idExpiryDate", iso)}
                data-testid="input-id-expiry-date"
              />
            </Field>
          )}

          <p className="text-xs text-muted-foreground">
            A NIN does not expire, so no expiry date is needed for it.
          </p>

          {/*
            The ID card scans, directly under the number they carry. These used to be
            two of five uploads on a separate "Photos" screen, which meant the
            customer typed a number here and photographed the card it came from two
            screens later.
          */}
          <StepImages
            fields={TIER2_STEP_IMAGES.identity}
            draft={draft}
            onChange={setImage}
            error={err("images") ? errors.images : undefined}
          />
        </div>
      )}

      {/* ── Step 2: selfie — the two pictures of the person ──────────────── */}
      {step === "selfie" && (
        <div className="space-y-4">
          <StepIntro
            title="Your photo"
            body="A picture of your face and a picture of your signature. Both must be clear and well lit."
          />
          <StepImages
            fields={TIER2_STEP_IMAGES.selfie}
            draft={draft}
            onChange={setImage}
            error={err("images") ? errors.images : undefined}
          />
        </div>
      )}

      {/* ── Step 3: residence — address, utility bill, PEP, summary, submit ─ */}
      {step === "residence" && (
        <div className="space-y-4">
          <StepIntro
            title="Where you live"
            body="This must match the address on the utility bill you attach below."
          />
          <Field label="House number" error={err("houseNumber")}>
            <Input
              className="h-11"
              placeholder="e.g. 14B"
              value={draft.houseNumber}
              onChange={(e) => set("houseNumber", e.target.value)}
              data-testid="input-house-number"
            />
          </Field>
          <Field label="Street name" error={err("streetName")}>
            <Input
              className="h-11"
              placeholder="e.g. Adeola Odeku Street"
              value={draft.streetName}
              onChange={(e) => set("streetName", e.target.value)}
              data-testid="input-street-name"
            />
          </Field>
          <Field label="Nearest landmark" error={err("nearestLandmark")}>
            <Input
              className="h-11"
              placeholder="e.g. Opposite Zenith Bank"
              value={draft.nearestLandmark}
              onChange={(e) => set("nearestLandmark", e.target.value)}
              data-testid="input-nearest-landmark"
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="City / town" error={err("city")}>
              <Input
                className="h-11"
                placeholder="e.g. Victoria Island"
                value={draft.city}
                onChange={(e) => set("city", e.target.value)}
                data-testid="input-city"
              />
            </Field>
            <Field label="State" error={err("state")}>
              <Select
                value={draft.state}
                onValueChange={(next) =>
                  // 9PSB validates the state/LGA pair, and some LGA names repeat
                  // across states — so changing state clears the LGA.
                  setDraft((d) => ({ ...d, state: next, localGovernment: "" }))
                }
              >
                <SelectTrigger className="h-11" data-testid="select-state">
                  <SelectValue placeholder="Select state" />
                </SelectTrigger>
                <SelectContent>
                  {NIGERIA_STATES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <Field label="Local government area" error={err("localGovernment")}>
            <Select
              value={draft.localGovernment}
              onValueChange={(next) => set("localGovernment", next)}
              disabled={!draft.state}
            >
              <SelectTrigger className="h-11" data-testid="select-lga">
                <SelectValue placeholder={draft.state ? "Select your LGA" : "Select a state first"} />
              </SelectTrigger>
              <SelectContent>
                {lgas.map((l) => (
                  <SelectItem key={l} value={l}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {/*
            Postcode — required, and asked here rather than later.

            Both clients share `validateTier2Step`, so this field is not optional for web:
            omitting the input while the shared validator requires the value would block
            Continue with an error pointing at a field that does not exist on the page.

            The helper line explains itself for the same reason it does on mobile — no
            Nigerian bank asks for a postcode, so without a reason the field reads as a bug.
          */}
          <Field label="Postcode" error={err("postalCode")}>
            <Input
              className="h-11"
              placeholder="e.g. 100001"
              inputMode="numeric"
              maxLength={6}
              value={draft.postalCode}
              onChange={(e) =>
                set("postalCode", e.target.value.replace(/[^0-9]/g, "").slice(0, 6))
              }
              data-testid="input-postal-code"
            />
            <p className="text-xs text-muted-foreground">
              Six digits, for your area — not your street. It's required for a card, so entering
              it now means you won't be asked again when you create one.
            </p>
          </Field>
          <Field label="Place of birth (optional)">
            <Input
              className="h-11"
              placeholder="e.g. Enugu"
              value={draft.placeOfBirth}
              onChange={(e) => set("placeOfBirth", e.target.value)}
              data-testid="input-place-of-birth"
            />
          </Field>
          {/*
            The utility bill sits with the address it is evidence for, rather than
            three screens away in a bundle of five unrelated uploads.
          */}
          <StepImages
            fields={TIER2_STEP_IMAGES.residence}
            draft={draft}
            onChange={setImage}
            error={err("images") ? errors.images : undefined}
          />

          {/*
            The PEP declaration. This had its own screen, which is hard to justify for
            one radio group — and it is a question about the customer's standing, which
            belongs with the rest of their circumstances rather than alone.
          */}
          <div className="space-y-2 pt-1">
            <p className="text-sm font-semibold text-foreground">
              Are you a politically exposed person?
            </p>
            <p className="text-xs text-muted-foreground">
              Nigerian regulation requires us to ask. Answering yes does not stop your
              upgrade — it only adds a compliance review.
            </p>
            {PEP_OPTIONS.map((option) => {
              const active = draft.pep === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => set("pep", option.value)}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left text-sm transition-colors",
                    active
                      ? "border-primary bg-primary-surface font-semibold text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-muted",
                  )}
                  data-testid={`pep-${option.value}`}
                  role="radio"
                  aria-checked={active}
                >
                  <span
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2",
                      active ? "border-primary bg-primary-fill text-primary-foreground" : "border-border",
                    )}
                  >
                    {active && <Check className="h-3 w-3" />}
                  </span>
                  {option.label}
                </button>
              );
            })}
            {err("pep") && (
              <p className="text-sm text-destructive" role="alert">
                {errors.pep}
              </p>
            )}
          </div>

          {/*
            The summary, immediately above submit.

            This is what the `review` step used to be. The check it offered was worth
            keeping — a customer about to hand over an ID number and five photos should
            see what is going — but a screen that collected nothing was the fifth of
            five, and being counted through it is what the complaint was about. So it
            is one card, not a page: a line per group, with Edit links back to the two
            steps that are not on screen.
          */}
          <SubmitSummary
            draft={draft}
            idTypeLabel={selectedType?.label ?? draft.idType}
            onEditIdentity={() => setStep("identity")}
            onEditSelfie={() => setStep("selfie")}
          />

          {!complete && (
            <div className="rounded-xl border border-destructive/20 bg-destructive-surface p-3">
              <p className="text-sm font-semibold text-destructive">Something is still missing</p>
              <p className="mt-0.5 text-xs text-destructive/80">
                Open the section marked in red above and complete it before submitting.
              </p>
            </div>
          )}
          {submitError && (
            <p className="text-sm text-destructive" role="alert">
              {submitError}
            </p>
          )}

          <div className="flex items-center gap-2 rounded-xl bg-muted/60 px-3 py-2.5 text-xs text-muted-foreground">
            <ShieldCheck className="h-4 w-4 shrink-0 text-primary/70" />
            <span>
              The name on your ID must match the name on your BVN. Your documents are encrypted in
              transit and handled only for verifying your identity.
            </span>
          </div>
        </div>
      )}

      {/* Nav — the last step submits; every other step continues. */}
      <div className="mt-6 space-y-2">
        {step === TIER2_STEPS[TIER2_STEPS.length - 1] ? (
          <Button
            className="h-11 w-full font-semibold"
            disabled={submit.isPending}
            onClick={() => {
              if (!complete) {
                setShowErrors(true);
                return;
              }
              submit.mutate();
            }}
            data-testid="button-submit-tier2"
          >
            {submit.isPending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Submitting…
              </>
            ) : (
              <>
                <ShieldCheck className="mr-2 h-4 w-4" /> Submit for verification
              </>
            )}
          </Button>
        ) : (
          <Button className="h-11 w-full font-semibold" onClick={goNext} data-testid="button-tier2-continue">
            Continue
          </Button>
        )}
      </div>
    </div>
  );
}

function StepIntro({ title, body }: { title: string; body: string }) {
  return (
    <div className="space-y-1">
      <p className="text-base font-semibold text-foreground">{title}</p>
      <p className="text-sm text-muted-foreground">{body}</p>
    </div>
  );
}

function Field({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs font-medium">{label}</Label>
      {children}
      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * The image capture cards belonging to one step, plus that step's image error.
 *
 * Extracted because all three steps now render some images — the old wizard had a
 * single `photos` screen, so this loop existed once inline. Driven by the shared
 * `TIER2_STEP_IMAGES` map so a step cannot render a card for an image the shared
 * validator does not check on that step, or vice versa.
 *
 * The running total is the whole bundle's, not this step's: the budget 9PSB enforces
 * is on the request, so a per-step figure would understate what is being sent.
 */
function StepImages({
  fields,
  draft,
  onChange,
  error,
}: {
  fields: readonly Tier2ImageField[];
  draft: Tier2Draft;
  onChange: (field: Tier2ImageField, image: CapturedImage | undefined) => void;
  error?: string;
}) {
  return (
    <div className="space-y-4">
      {fields.map((field) => (
        <DocumentUpload
          key={field}
          label={TIER2_IMAGE_SPEC[field].label}
          help={TIER2_IMAGE_SPEC[field].help}
          value={draft.images[field]}
          onChange={(image) => onChange(field, image)}
        />
      ))}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <p className="text-center text-xs text-muted-foreground">
        Attached so far: {Math.round(totalImageBytes(draft.images) / 1024)} KB
      </p>
    </div>
  );
}

/**
 * A compact "here is what we are about to send", rendered above the submit button.
 *
 * One line per group rather than the four expandable cards the `review` screen used,
 * because this has to fit above the submit button without pushing it off screen — the
 * point is that the customer can check the summary and submit in one view, instead of
 * being walked to a fifth page to do it.
 *
 * Only `identity` and `selfie` get Edit links. The address, bill and PEP answer are
 * on this screen already, a scroll away, so a link back to it would be a link to here.
 */
function SubmitSummary({
  draft,
  idTypeLabel,
  onEditIdentity,
  onEditSelfie,
}: {
  draft: Tier2Draft;
  idTypeLabel: string;
  onEditIdentity: () => void;
  onEditSelfie: () => void;
}) {
  const attached = (field: Tier2ImageField) => !!draft.images[field];
  const imageSummary = (fields: readonly Tier2ImageField[]) => {
    const missing = fields.filter((f) => !attached(f));
    if (!missing.length) return `${fields.length} attached`;
    return `${missing.map((f) => TIER2_IMAGE_SPEC[f].label).join(", ")} missing`;
  };
  const addressLine =
    [draft.houseNumber, draft.streetName].filter(Boolean).join(" ") +
    [draft.city, draft.state].filter(Boolean).map((p) => `, ${p}`).join("");

  return (
    <div
      className="rounded-xl border border-border/60 bg-card p-3.5 space-y-2"
      data-testid="tier2-summary"
    >
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-foreground">What we will send</p>
        <span className="text-micro uppercase tracking-wide text-muted-foreground">
          Check before you submit
        </span>
      </div>
      <dl className="space-y-1">
        <SummaryRow
          label={idTypeLabel}
          value={draft.idNumber || "—"}
          onEdit={onEditIdentity}
        />
        <SummaryRow
          label="ID photos"
          value={imageSummary(TIER2_STEP_IMAGES.identity)}
          onEdit={onEditIdentity}
        />
        <SummaryRow
          label="Photo & signature"
          value={imageSummary(TIER2_STEP_IMAGES.selfie)}
          onEdit={onEditSelfie}
        />
        <SummaryRow label="Address" value={addressLine || "—"} />
        <SummaryRow label="Local government" value={draft.localGovernment || "—"} />
        <SummaryRow label="Postcode" value={draft.postalCode || "—"} />
        <SummaryRow label="Utility bill" value={imageSummary(TIER2_STEP_IMAGES.residence)} />
        <SummaryRow
          label="Politically exposed"
          value={draft.pep === "true" ? "Yes" : draft.pep === "false" ? "No" : "—"}
        />
      </dl>
    </div>
  );
}

function SummaryRow({
  label,
  value,
  onEdit,
}: {
  label: string;
  value: string;
  onEdit?: () => void;
}) {
  // "—" and "… missing" both mean the provider would reject this, so both are red.
  const missing = value === "—" || value.endsWith("missing");
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-baseline gap-2 text-right">
        <span
          className={cn(
            "truncate font-medium",
            missing ? "text-destructive" : "text-foreground",
          )}
        >
          {value}
        </span>
        {onEdit && (
          <button
            type="button"
            onClick={onEdit}
            className="shrink-0 text-xs font-semibold text-primary hover:underline"
          >
            Edit
          </button>
        )}
      </dd>
    </div>
  );
}
