import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, ShieldCheck, AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  TIER2_IMAGE_FIELDS,
  TIER2_IMAGE_SPEC,
  TIER2_STEPS,
  TIER2_STEP_LABELS,
  buildTier2Documents,
  emptyTier2Draft,
  isTier2Complete,
  nextStep,
  previousStep,
  requiresExpiry,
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
   * leaves the page entirely instead of returning to step 3 of 5.
   *
   * The step state has to stay here — it is a five-part draft, not something the
   * page should own — so the handler is passed up through a ref instead. The ref
   * is written in an effect rather than during render so the value the page reads
   * always matches the step that is actually on screen.
   */
  backRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Tier2Step>("document");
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
        ...(requiresExpiry(draft.idType) && draft.idExpiryDate
          ? { idExpiryDate: draft.idExpiryDate.trim() }
          : {}),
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
          `Our banking partner still needs: ${missing.join(", ")}. Please check the earlier steps.`,
        );
        setStep("review");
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
    if (step === "document") {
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

      {/* ── Step 1: document ─────────────────────────────────────────────── */}
      {step === "document" && (
        <div className="space-y-4">
          <StepIntro
            title="Your identity document"
            body="Our banking partner accepts a NIN, driver's licence, voter's card or international passport."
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

          <Field label="Issue date" error={err("idIssueDate")}>
            <Input
              type="date"
              className="h-11"
              value={draft.idIssueDate}
              onChange={(e) => set("idIssueDate", e.target.value)}
              data-testid="input-id-issue-date"
            />
          </Field>

          {requiresExpiry(draft.idType) && (
            <Field label="Expiry date" error={err("idExpiryDate")}>
              <Input
                type="date"
                className="h-11"
                value={draft.idExpiryDate}
                onChange={(e) => set("idExpiryDate", e.target.value)}
                data-testid="input-id-expiry-date"
              />
            </Field>
          )}

          <p className="text-xs text-muted-foreground">
            A NIN does not expire, so no expiry date is needed for it.
          </p>
        </div>
      )}

      {/* ── Step 2: photos ──────────────────────────────────────────────── */}
      {step === "photos" && (
        <div className="space-y-4">
          <StepIntro
            title="Photos of you and your document"
            body="Five images are required by our banking partner. Keep each one clear and readable."
          />
          {TIER2_IMAGE_FIELDS.map((field) => (
            <DocumentUpload
              key={field}
              label={TIER2_IMAGE_SPEC[field].label}
              help={TIER2_IMAGE_SPEC[field].help}
              value={draft.images[field]}
              onChange={(image) => setImage(field, image)}
            />
          ))}
          {err("images") && (
            <p className="text-sm text-destructive" role="alert">
              {errors.images}
            </p>
          )}
          <p className="text-center text-xs text-muted-foreground">
            Attached so far: {Math.round(totalImageBytes(draft.images) / 1024)} KB
          </p>
        </div>
      )}

      {/* ── Step 3: address ─────────────────────────────────────────────── */}
      {step === "address" && (
        <div className="space-y-4">
          <StepIntro
            title="Your residential address"
            body="This must match the address on the utility bill you attached."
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
          <Field label="Place of birth (optional)">
            <Input
              className="h-11"
              placeholder="e.g. Enugu"
              value={draft.placeOfBirth}
              onChange={(e) => set("placeOfBirth", e.target.value)}
              data-testid="input-place-of-birth"
            />
          </Field>
        </div>
      )}

      {/* ── Step 4: declaration ─────────────────────────────────────────── */}
      {step === "declaration" && (
        <div className="space-y-3">
          <StepIntro
            title="Regulatory declaration"
            body="Nigerian regulation requires us to ask whether you are a politically exposed person. Answering yes does not stop your upgrade — it only adds a compliance review."
          />
          {PEP_OPTIONS.map((option) => {
            const active = draft.pep === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => set("pep", option.value)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border px-4 py-3.5 text-left text-sm transition-colors",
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
      )}

      {/* ── Step 5: review ─────────────────────────────────────────────── */}
      {step === "review" && (
        <div className="space-y-4">
          <StepIntro
            title="Check your details"
            body="These go to our banking partner exactly as shown. Use Edit to correct anything."
          />
          <ReviewCard
            title="Document"
            onEdit={() => setStep("document")}
            rows={[
              ["Type", selectedType?.label ?? draft.idType],
              ["Number", draft.idNumber || "—"],
              ["Issued", draft.idIssueDate || "—"],
              ...(requiresExpiry(draft.idType)
                ? ([["Expires", draft.idExpiryDate || "—"]] as [string, string][])
                : []),
            ]}
          />
          <ReviewCard
            title="Photos"
            onEdit={() => setStep("photos")}
            rows={TIER2_IMAGE_FIELDS.map((f) => [
              TIER2_IMAGE_SPEC[f].label,
              draft.images[f] ? "Attached" : "Missing",
            ])}
          />
          <ReviewCard
            title="Address"
            onEdit={() => setStep("address")}
            rows={[
              ["House number", draft.houseNumber || "—"],
              ["Street", draft.streetName || "—"],
              ["Landmark", draft.nearestLandmark || "—"],
              ["City", draft.city || "—"],
              ["State", draft.state || "—"],
              ["LGA", draft.localGovernment || "—"],
              ...(draft.placeOfBirth
                ? ([["Place of birth", draft.placeOfBirth]] as [string, string][])
                : []),
            ]}
          />
          <ReviewCard
            title="Declaration"
            onEdit={() => setStep("declaration")}
            rows={[["Politically exposed", draft.pep === "true" ? "Yes" : "No"]]}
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
              transit and sent only to our licensed banking partner.
            </span>
          </div>
        </div>
      )}

      {/* Nav */}
      <div className="mt-6 space-y-2">
        {step === "review" ? (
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
                <ShieldCheck className="mr-2 h-4 w-4" /> Submit to our banking partner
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

function ReviewCard({
  title,
  rows,
  onEdit,
}: {
  title: string;
  rows: [string, string][];
  onEdit: () => void;
}) {
  return (
    <div className="rounded-xl border border-border/60 bg-card p-4 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        <button
          type="button"
          onClick={onEdit}
          className="text-sm font-semibold text-primary hover:underline"
        >
          Edit
        </button>
      </div>
      <dl className="space-y-1.5">
        {rows.map(([label, value]) => {
          const missing = value === "Missing" || value === "—";
          return (
            <div key={label} className="flex justify-between gap-3 text-sm">
              <dt className="text-muted-foreground">{label}</dt>
              <dd
                className={cn(
                  "text-right font-medium",
                  missing ? "text-destructive" : "text-foreground",
                )}
              >
                {value}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
