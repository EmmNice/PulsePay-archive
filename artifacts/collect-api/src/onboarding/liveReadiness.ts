/**
 * Whether a business may request live access.
 *
 * ONE FUNCTION, TWO CONSUMERS. The merchant dashboard renders this as a checklist
 * and the platform admin panel renders it as a review screen. They are separately
 * deployed applications, so if each computed readiness for itself they would
 * eventually disagree — and the disagreement would surface as a merchant being
 * told they are ready while an administrator sees outstanding items, or worse, the
 * reverse. Both call this.
 *
 * IT RETURNS WHAT IS MISSING, NOT A BOOLEAN. "Not ready" is useless to a merchant.
 * The list of unmet requirements, each with a reason, is the thing that lets them
 * act — and lets an administrator see at a glance why an application is stalled.
 *
 * THE CATALOGUE IS DATA. Requirements live in `collect.kyb_requirements`, seeded in
 * migration 0001, including the utility-bill age limit. Adding a requirement is a
 * migration, not a code change.
 */
import { sql } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";

export type UnmetReason =
  | "missing"
  | "pending_review"
  | "rejected"
  | "expired"
  | "no_directors"
  | "declaration_incomplete";

export interface UnmetRequirement {
  readonly code: string;
  readonly displayName: string;
  readonly reason: UnmetReason;
  /** Human-readable specifics: which director, or how old the document is. */
  readonly detail?: string;
  readonly directorPublicId?: string;
}

export interface LiveReadiness {
  readonly ready: boolean;
  readonly unmet: readonly UnmetRequirement[];
  readonly totalRequirements: number;
  readonly satisfiedRequirements: number;
}

interface RequirementRow {
  code: string;
  document_type: string | null;
  display_name: string;
  per_director: boolean;
  max_age_days: number | null;
  required: boolean;
  sort_order: number;
}

interface DocumentRow {
  document_type: string;
  director_id: number | null;
  review_status: "pending" | "approved" | "rejected";
  document_issued_on: string | null;
  rejection_reason: string | null;
}

interface DirectorRow {
  id: number;
  public_id: string;
  first_name: string;
  last_name: string;
  bvn_verified_at: string | null;
  nin_verified_at: string | null;
  is_pep: boolean | null;
}

/**
 * Requirements whose evidence is a verified field rather than an uploaded file.
 *
 * BVN and NIN are verified against a provider, so there is no document to review —
 * the evidence is the timestamp. They are listed in the catalogue with a NULL
 * `document_type`, and handled here rather than by the document logic.
 */
const VERIFIED_FIELD_REQUIREMENTS: Record<string, keyof DirectorRow> = {
  director_bvn: "bvn_verified_at",
  director_nin: "nin_verified_at",
};

export async function canRequestLive(
  db: CollectDatabase,
  businessId: number,
  now: Date = new Date(),
): Promise<LiveReadiness> {
  const { requirements, documents, directors } = await db.withService(async (scope) => {
    const requirementResult = await scope.tx.execute(sql`
      SELECT code, document_type::text AS document_type, display_name,
             per_director, max_age_days, required, sort_order
        FROM collect.kyb_requirements
       WHERE required = true
       ORDER BY sort_order
    `);
    const documentResult = await scope.tx.execute(sql`
      SELECT document_type::text AS document_type, director_id,
             review_status::text AS review_status, document_issued_on, rejection_reason
        FROM collect.business_documents
       WHERE business_id = ${businessId}
    `);
    const directorResult = await scope.tx.execute(sql`
      SELECT id, public_id, first_name, last_name,
             bvn_verified_at, nin_verified_at, is_pep
        FROM collect.business_directors
       WHERE business_id = ${businessId} AND is_active = true
       ORDER BY id
    `);
    return {
      requirements: (requirementResult as unknown as { rows: RequirementRow[] }).rows,
      documents: (documentResult as unknown as { rows: DocumentRow[] }).rows,
      directors: (directorResult as unknown as { rows: DirectorRow[] }).rows,
    };
  });

  const unmet: UnmetRequirement[] = [];
  let satisfied = 0;

  // No directors means several requirements cannot even be evaluated, so it is
  // reported once rather than as a failure of each per-director requirement in
  // turn — which would produce a confusing wall of identical complaints.
  const perDirectorRequirements = requirements.filter((r) => r.per_director);
  if (directors.length === 0 && perDirectorRequirements.length > 0) {
    unmet.push({
      code: "directors",
      displayName: "Company directors",
      reason: "no_directors",
      detail: "Add at least one active director before submitting for review.",
    });
  }

  for (const requirement of requirements) {
    /*
     * A per-director requirement with no directors is VACUOUS, not satisfied.
     *
     * The evaluators iterate over directors, so with an empty list they return no
     * failures — which naively reads as "requirement met" and would report a
     * business with nothing submitted as three-ninths compliant. It is neither
     * met nor separately reported: the single `no_directors` entry above is the
     * one actionable instruction, and counting it as satisfied would overstate
     * progress on the merchant's own checklist.
     */
    if (directors.length === 0 && requirement.per_director) continue;

    const failures = evaluate(requirement, documents, directors, now);
    if (failures.length === 0) {
      satisfied += 1;
    } else {
      unmet.push(...failures);
    }
  }

  return {
    ready: unmet.length === 0,
    unmet,
    totalRequirements: requirements.length,
    satisfiedRequirements: satisfied,
  };
}

function evaluate(
  requirement: RequirementRow,
  documents: readonly DocumentRow[],
  directors: readonly DirectorRow[],
  now: Date,
): UnmetRequirement[] {
  const field = VERIFIED_FIELD_REQUIREMENTS[requirement.code];
  if (field) return evaluateVerifiedField(requirement, directors, field);
  if (requirement.per_director) return evaluatePerDirectorDocument(requirement, documents, directors);

  const failures = evaluateDocument(requirement, documents, now);

  // The PEP declaration is only complete when every active director has actually
  // answered. A NULL `is_pep` means the question was never put to them, which is
  // different from a declared "no" and must not pass as one.
  if (requirement.code === "pep_declaration" && failures.length === 0) {
    const undeclared = directors.filter((d) => d.is_pep === null);
    if (undeclared.length > 0) {
      return undeclared.map((director) => ({
        code: requirement.code,
        displayName: requirement.display_name,
        reason: "declaration_incomplete" as const,
        detail: `${director.first_name} ${director.last_name} has not answered the politically exposed person question.`,
        directorPublicId: director.public_id,
      }));
    }
  }

  return failures;
}

function evaluateDocument(
  requirement: RequirementRow,
  documents: readonly DocumentRow[],
  now: Date,
): UnmetRequirement[] {
  const matching = documents.filter((d) => d.document_type === requirement.document_type);
  const approved = matching.filter((d) => d.review_status === "approved");

  if (approved.length === 0) {
    // Reported in the order that is most useful to act on: a rejection needs a new
    // upload, a pending review needs patience, nothing at all needs a first upload.
    if (matching.some((d) => d.review_status === "rejected")) {
      const rejected = matching.find((d) => d.review_status === "rejected")!;
      return [
        {
          code: requirement.code,
          displayName: requirement.display_name,
          reason: "rejected",
          detail: rejected.rejection_reason ?? undefined,
        },
      ];
    }
    if (matching.some((d) => d.review_status === "pending")) {
      return [
        { code: requirement.code, displayName: requirement.display_name, reason: "pending_review" },
      ];
    }
    return [{ code: requirement.code, displayName: requirement.display_name, reason: "missing" }];
  }

  // Age limit, where the catalogue sets one. Proof of business address must be no
  // more than three months old, and that number lives in the data.
  if (requirement.max_age_days != null) {
    const cutoff = new Date(now.getTime() - requirement.max_age_days * 24 * 60 * 60 * 1000);
    const fresh = approved.filter(
      (d) => d.document_issued_on != null && new Date(d.document_issued_on) >= cutoff,
    );
    if (fresh.length === 0) {
      return [
        {
          code: requirement.code,
          displayName: requirement.display_name,
          reason: "expired",
          detail: `Must have been issued within the last ${requirement.max_age_days} days.`,
        },
      ];
    }
  }

  return [];
}

function evaluatePerDirectorDocument(
  requirement: RequirementRow,
  documents: readonly DocumentRow[],
  directors: readonly DirectorRow[],
): UnmetRequirement[] {
  const failures: UnmetRequirement[] = [];
  for (const director of directors) {
    const approved = documents.some(
      (d) =>
        d.document_type === requirement.document_type &&
        d.director_id === director.id &&
        d.review_status === "approved",
    );
    if (approved) continue;

    const pending = documents.some(
      (d) =>
        d.document_type === requirement.document_type &&
        d.director_id === director.id &&
        d.review_status === "pending",
    );
    failures.push({
      code: requirement.code,
      displayName: requirement.display_name,
      reason: pending ? "pending_review" : "missing",
      detail: `${director.first_name} ${director.last_name}`,
      directorPublicId: director.public_id,
    });
  }
  return failures;
}

function evaluateVerifiedField(
  requirement: RequirementRow,
  directors: readonly DirectorRow[],
  field: keyof DirectorRow,
): UnmetRequirement[] {
  return directors
    .filter((director) => director[field] == null)
    .map((director) => ({
      code: requirement.code,
      displayName: requirement.display_name,
      reason: "missing" as const,
      detail: `${director.first_name} ${director.last_name}`,
      directorPublicId: director.public_id,
    }));
}
