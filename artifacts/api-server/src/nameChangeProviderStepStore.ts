import { pool } from "./db";
import {
  type ProviderStep,
  type ProviderStepKind,
  type ProviderStepState,
} from "./nameChangeProviderSteps";

/**
 * Reads and writes the partner-side steps for a name-change request.
 *
 * Raw SQL against the pool, matching `statement-verification.ts` and the other tables created by a
 * migration rather than declared in the drizzle schema.
 */

function mapRow(row: any): ProviderStep {
  return {
    id: Number(row.id),
    requestId: Number(row.request_id),
    provider: row.provider as ProviderStepKind,
    state: row.state as ProviderStepState,
    sentAt: row.sent_at ? new Date(row.sent_at) : null,
    sentBy: row.sent_by ?? null,
    confirmedAt: row.confirmed_at ? new Date(row.confirmed_at) : null,
    confirmedBy: row.confirmed_by ?? null,
    reference: row.reference ?? null,
    evidenceKey: row.evidence_key ?? null,
    note: row.note ?? null,
  };
}

export async function stepsForRequest(requestId: number): Promise<ProviderStep[]> {
  const { rows } = await pool.query(
    `SELECT * FROM name_change_provider_steps WHERE request_id = $1 ORDER BY provider`,
    [requestId],
  );
  return rows.map(mapRow);
}

/**
 * Create the rows a request needs, without disturbing any that already exist.
 *
 * Idempotent on purpose: the review packet is opened repeatedly, and re-opening it must not reset a
 * confirmation somebody has already recorded. `ON CONFLICT DO NOTHING` against the unique index is what
 * makes that true even with two admins looking at once.
 */
export async function ensureSteps(
  requestId: number,
  required: readonly ProviderStepKind[],
): Promise<ProviderStep[]> {
  for (const provider of required) {
    await pool.query(
      `INSERT INTO name_change_provider_steps (request_id, provider, state)
       VALUES ($1, $2, 'REQUIRED')
       ON CONFLICT (request_id, provider) DO NOTHING`,
      [requestId, provider],
    );
  }
  return stepsForRequest(requestId);
}

/** Record that the partner has been sent what they need. Only moves a step that is still REQUIRED. */
export async function markStepSent(
  requestId: number,
  provider: ProviderStepKind,
  input: { by: string; reference?: string | null; note?: string | null },
): Promise<ProviderStep | null> {
  const { rows } = await pool.query(
    `UPDATE name_change_provider_steps
        SET state = 'SENT', sent_at = now(), sent_by = $3,
            reference = COALESCE($4, reference), note = COALESCE($5, note), updated_at = now()
      WHERE request_id = $1 AND provider = $2 AND state = 'REQUIRED'
      RETURNING *`,
    [requestId, provider, input.by, input.reference ?? null, input.note ?? null],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * Record a partner's answer.
 *
 * This is the artifact approval depends on, so it captures WHO recorded it and WHEN alongside the
 * partner's own reference. It accepts a step in any non-terminal state — a bank that confirms before we
 * have marked the request as sent is a bookkeeping gap, not a reason to refuse their confirmation.
 */
export async function recordStepOutcome(
  requestId: number,
  provider: ProviderStepKind,
  input: {
    state: Extract<ProviderStepState, "CONFIRMED" | "REPLACEMENT_REQUIRED" | "NOT_APPLICABLE">;
    by: string;
    reference?: string | null;
    evidenceKey?: string | null;
    note?: string | null;
  },
): Promise<ProviderStep | null> {
  const { rows } = await pool.query(
    `UPDATE name_change_provider_steps
        SET state = $3,
            confirmed_at = now(),
            confirmed_by = $4,
            reference = COALESCE($5, reference),
            evidence_key = COALESCE($6, evidence_key),
            note = COALESCE($7, note),
            updated_at = now()
      WHERE request_id = $1 AND provider = $2
      RETURNING *`,
    [
      requestId,
      provider,
      input.state,
      input.by,
      input.reference ?? null,
      input.evidenceKey ?? null,
      input.note ?? null,
    ],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * Record the bank's confirmation because a live name enquiry proved it, with no member of staff
 * involved.
 *
 * Only ever promotes a step that has not already been answered, and attributes it to the system rather
 * than to a person — an audit trail that credits an admin for a machine's observation is worse than one
 * that says nothing.
 */
export async function confirmBankStepFromLiveEnquiry(
  requestId: number,
  heldName: string,
): Promise<ProviderStep | null> {
  const { rows } = await pool.query(
    `UPDATE name_change_provider_steps
        SET state = 'CONFIRMED', confirmed_at = now(), confirmed_by = 'system:live-enquiry',
            note = COALESCE(note, $2), updated_at = now()
      WHERE request_id = $1 AND provider = 'BANK'
        AND state NOT IN ('CONFIRMED','REPLACEMENT_REQUIRED','NOT_APPLICABLE')
      RETURNING *`,
    [requestId, `Confirmed by a live name enquiry, which returned "${heldName}".`],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}
