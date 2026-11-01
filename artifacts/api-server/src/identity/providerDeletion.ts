import { sql } from "drizzle-orm";

import { facialEnrollments } from "@workspace/db";

/**
 * `PENDING` when the provider may hold an image for this enrollment: it was enrolled, or any of its
 * sessions submitted a job. Shared by consent withdrawal, staff revocation and the closure erasure.
 */
export function providerDeletionCase() {
  return sql`CASE WHEN ${facialEnrollments.status} = 'ENROLLED' OR EXISTS (
    SELECT 1 FROM facial_verification_sessions s
     WHERE s.enrollment_id = ${facialEnrollments.id} AND s.provider_job_ref IS NOT NULL
  ) THEN 'PENDING' ELSE ${facialEnrollments.providerDeletionStatus} END`;
}

