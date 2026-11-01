# Identity Vault, 9PSB approval flow and Smile ID facial verification

PulsePay (ENICE Technology Limited). Branch `feat/identity-infrastructure`, PR #751 (draft, not merged).
Last updated 2026-11-01.

This document is for the developer integrating this with the security and account-recovery work. It
covers:

- what the identity system does;
- the exact rule for when a verified identity record is created;
- the interfaces recovery should use;
- what has been tested and how;
- what still depends on 9PSB, Smile ID or legal approval.

**Nothing has been deployed, merged, purchased or activated.** Facial enrollment is off unless
`FACIAL_ENROLLMENT_PROVIDER` is set, and in production it also needs `FACIAL_ENROLLMENT_APPROVED=true`.

---

## 1. What exists today, and what 9PSB actually provides

| | Finding | Where |
|---|---|---|
| BVN verification | **9PSB only.** `POST /api/v1/identity/initiate` (FACIAL with a selfie, or OTP), then `/identity/verify-otp`. **The answer comes back synchronously. 9PSB sends no webhook for BVN.** | `psb-waas.ts`, routes `/api/kyc/tier1`, `/api/kyc/verify-otp` |
| NIN / Tier 2 | 9PSB `wallet_upgrade`. Its answer is synchronous SUCCESS, FAILED, or PENDING. PENDING is decided later and arrives by the authenticated `account-upgrade` webhook (Basic auth, re-confirmed with `upgrade_status`), or by the hourly reconciler polling `upgrade_status`. | route `/api/kyc/nin`, `webhooks/handleInboundWebhook.ts`, `kycUpgradeReconciler.ts` |
| Flutterwave | No BVN or NIN verification. | `flutterwave.ts` |
| What 9PSB returns | `validated`, identity number, names, date of birth, gender, phone, email, address. **No photograph or face template.** | `psb-waas.ts` `mapIdentityData` |
| NIBSS / registry photos | Not accessed. Nothing assumes access. | n/a |

## 2. When a verified identity record is created

A submission stays in the existing onboarding tables while 9PSB decides:
- Tier 1 lives in `identity_verification_sessions`, with `PENDING_OTP` / `RECOVERING` states.
- Tier 2 lives in `users.identity_status = PENDING` and `virtual_accounts.provider_upgrade_requested_at`.

Nothing is written to the vault at submission.

A **verified record in `identity_records` is created only by `recordConfirmedVerification`**, and that
function is called only where 9PSB itself has confirmed the identity:

| Path | Confirmation | `confirmation_source` |
|---|---|---|
| Tier 1 FACIAL | 9PSB's SUCCESS response to PulsePay's server call | `PROVIDER_RESPONSE` |
| Tier 1 OTP | 9PSB's verify-otp SUCCESS | `PROVIDER_RESPONSE` |
| Tier 2, decided synchronously | `wallet_upgrade` SUCCESS | `PROVIDER_RESPONSE` |
| Tier 2, decided later | Authenticated `account-upgrade` webhook, re-confirmed with `upgrade_status` | `WEBHOOK` |
| Tier 2, webhook lost | Reconciler's own `upgrade_status` query | `PROVIDER_REQUERY` |
| Verified before the vault existed | Operator-run backfill (dry-run by default) | `LEGACY_BACKFILL` |

### Why Tier 1 has no webhook, and why that is safe

9PSB does not send a BVN webhook. The SUCCESS is the response to a call PulsePay's server made with
PulsePay's credentials over TLS, so the customer's device never carries it and cannot forge it. That
is the same assurance as a webhook. If the vault write after that SUCCESS is lost (a pool error, or a
restart between commit and write), the **`identity-vault-bvn-sweep`** job runs every 10 minutes and
replays it. A `VERIFIED` session row is durable evidence of the SUCCESS, because it is committed
together with `bvn_verified`, and the replay uses the same idempotency key. The sweeper only replays an
attempt that has **no** recorded outcome at all, and only for attempts after the vault was installed
(`identity_vault_meta.installed_at`). Earlier attempts belong to the backfill. A refusal is recorded
once, so the sweeper does not retry it. A swept record has no 9PSB profile, because the session row
does not hold one.

### Safeguards inside `recordConfirmedVerification`

- The account's own KYC flag must already say verified, so a stray call cannot create a record.
- If 9PSB returned an identity number, it must match the submitted one. **On a mismatch the Tier 1
  route refuses the verification before any tier is granted.** The session and identity status are set
  to FAILED, and a `FLAGGED` event and an `identity_number_mismatch` security event are recorded. The
  vault also refuses independently.
- A sandbox test-mode (`SIMULATED`) grant is refused.
- A customer whose identity data was erased gets nothing written, not even history.
- **Only a NIN-type submission verifies a NIN.** A passport or licence approval raises the tier, but on
  both the synchronous and the webhook path it records no NIN in the vault.
- **Tier 2 records the NIN that PulsePay sent for that attempt.** It is taken from
  `identity_submission_snapshots`, which is written before the `wallet_upgrade` call, and never from
  `users.nin_encrypted`, which a resubmission can change while a decision is pending. If 9PSB's
  approval could belong to more than one pending submission with different NINs (9PSB's notification
  carries no submission id), no record is written and a `REVIEW` event is raised for staff.
- Only the identity attributes 9PSB returned are kept. They are stored encrypted (AES-256-GCM) in
  `verified_profile_encrypted`, and `IDENTITY_VAULT_PROFILE_FIELDS` can narrow them. The number the
  customer typed is never recorded as if 9PSB had returned it.

**Rejected:** no record is created. A `FAILED` history event is recorded, and the customer resubmits
through the existing flow. Customers see plain-language copy, never 9PSB's text.
**Pending:** nothing changes until 9PSB decides.
**Duplicates, retries and overlap:** each decision has one key per attempt (`upgradeDedupeKey`) on a
unique index. Repeated webhooks, concurrent deliveries, a webhook plus the reconciler, or a synchronous
SUCCESS plus a later webhook all record once. The unique `user_id` means one record per customer.

Records are linked by the PulsePay customer id (`user_id`) and the 9PSB reference: the Tier 1
transaction reference, or `upgrade:<account>:<attempt>` for Tier 2.

## 3. What the vault holds

- `identity_records` holds the verified identity: BVN and NIN status, last 4 digits, a keyed blind
  index for duplicate detection, the 9PSB reference, the confirmation source, timestamps, the
  encrypted profile, the facial status and the duplicate flag. It never holds a full BVN or NIN
  (those stay encrypted on `users`, as before) or any image.
- `identity_verification_events` is the history of BVN and NIN outcomes, facial enrollments and
  verifications, and duplicate checks. Each event records its environment (SANDBOX, LIVE or SIMULATED)
  and has a deduplication key.
- `identity_submission_snapshots` stores what was sent to 9PSB for each Tier 2 attempt, encrypted.
- `biometric_consents`, `facial_enrollments` and `facial_verification_sessions` handle facial
  enrollment (§4).
- `identity_correction_requests` holds customer correction requests (NDPA rectification). Staff
  resolve each one as REVERIFY or REJECTED, and can never edit a verified value.
- `identity_access_logs` is append-only (a database trigger enforces this) and records every staff
  view or change, with the stated reason.

**Duplicates:** when two live accounts hold the same BVN or NIN, **both** are flagged. Neither can
enroll a face until staff review it. A cleared pair is not raised again, but any new match is.

## 4. Smile ID facial enrollment and verification

**How it verifies.** Smile ID never sees PulsePay's vault data. At enrollment, the customer's live
selfie goes from Smile ID's capture SDK directly to Smile ID. Smile ID keeps the reference image under
a random subject id (`pp_…`). A later selfie check is compared by Smile ID with **that enrolled image**.
The vault's encryption therefore does not matter to Smile ID. The face is linked to the identity by
`facial_enrollments`, and enrollment requires a 9PSB-confirmed vault record.

**What it does not do.** It does not compare the face with the BVN/NIN registry photo. Smile ID's
Biometric KYC can do that, but PulsePay would have to send the BVN/NIN to Smile ID, which is a separate
paid product and needs authorization. So an enrollment proves "the same person as at enrollment",
not "the BVN holder".

**Anti-spoofing.** Smile ID applies passive and active liveness. Enhanced SmartSelfie (`use_strict_mode`)
is on by default. Agent capture is off.

**Server-side decisions only.** The capture page and the app report only *which* Smile ID job ran.
The server decides by calling `GET /v3/status/{job}` with a token minted for that session's subject,
and it checks that:
- the subject matches;
- the job was created after this session's capture token was redeemed;
- the job has not been used by another session.

If a CLEAR result has no timestamp, the session goes to REVIEW. `attention` maps to REVIEW. A missing
job is an ERROR and does not count toward the lockout. The Smile ID webhook (signed, with a 5-minute
freshness window) is used only to find the session.

Contract checked against Smile ID's v3 docs and OpenAPI (2026-11-01):
- `POST /v3/token` with products `smart_selfie_registration` and `smart_selfie_authentication`;
- `GET /v3/status/{jobId}`;
- webhook HMAC-SHA256 over timestamp + partner id + `sid_request`;
- the Web SDK at `cdn.usesmileid.com/inline/v12`.

**Mobile.** Capture runs in the system browser through `expo-web-browser`. No native build is needed.

## 5. Integration interfaces (for the security and recovery work)

Recovery should use `artifacts/api-server/src/identity/recoveryHooks.ts`. It does not decide recovery
policy, and it takes a user id that the caller has already identified (for example by email or phone OTP).

```ts
getRecoveryReadiness(userId) → {
  identityConfirmed, providerAvailable, enrolled, consentActive, lockedUntil,
  usableForRecoveryFrom, faceBoundToRegistryPhoto: false, faceRecoveryAvailable,
}
startRecoveryFaceCheck(userId, recoveryRequestId) → { sessionId, captureUrl, expiresAt, ... }
consumeRecoveryProof(userId, sessionId, recoveryRequestId) → boolean   // single use
```

Recovery proofs come with these guarantees, each covered by a test:
- **Single use**, and atomic under concurrency.
- **Bound to its request:** a proof is valid only for the `recoveryRequestId` that opened it.
- **Expires** 10 minutes after the decision.
- **Purpose-scoped:** only an `ACCOUNT_RECOVERY` pass counts, never a step-up or enrollment session.
- **Owner-scoped:** a proof cannot be spent for a different customer.
- **Consent-dependent:** withdrawing biometric consent voids an unspent proof.
- **Cooling-off:** a face enrolled less than `IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS` ago (default 72)
  cannot be used. The customer is emailed on every enrollment, so a face enrolled from a hijacked
  session can be seen and removed first.
- **`faceBoundToRegistryPhoto` is `false`.** Treat a face check as one recovery factor alongside
  others, not as the only proof.

Other interfaces:
- `hasConfirmedIdentity(userId)` and `getCustomerIdentityStatus(userId)` in `identityVault.ts`.
- Customer API: `GET /api/identity/status` returns `submission` (`NONE`, `PENDING`, `REJECTED` or
  `VERIFIED`), `vaultVerified`, the masked numbers and the facial state. `/api/identity/facial/*`
  handles enrollment, verification, completion, consent and correction.
- Security events: `identity_duplicate_detected`, `identity_number_mismatch`, `identity_record_viewed`,
  `facial_biometric_rejected`, `facial_job_replay_attempt`, `facial_webhook_rejected` and
  `facial_enrollment_completed`.
- Nothing in `localAuth.ts` (login, lockout, the existing 9PSB facial unlock) was changed.

## 6. Staff console and controls

The Identity tab sits under Admin → Fraud & Security. It is shown to compliance and super admins, and
every request is enforced on the server.

| Route | Permission | Who has it |
|---|---|---|
| search (exact customer id or email, or a full BVN/NIN through the blind index), record view (**reason required**), verification failures, corrections list | `identity.read` | compliance, super admin, auditor |
| access audit | `identity.audit.read` | compliance, super admin, auditor |
| revoke enrollment, clear a duplicate flag, resolve a correction, provider-deletion list and confirm | `identity.manage` | compliance, super admin |
| **erase** (`ELIGIBLE_FOR_ERASURE` accounts only, checked under a row lock) | `identity.erase` | **super admin only, and a second super admin must approve** (`IDENTITY_ERASE`). A sole super admin **cannot** use `emergencyOverride` for this action. |

How the controls work:
- **Masking:** the vault holds no unmasked data to reveal. Staff see the last 4 digits, the name, the
  birth year and the last 4 digits of the phone.
- **Audit:** every staff access is logged in `identity_access_logs`. The generic admin audit also
  records `/identity/*` reads.
- **Rate limits:** 30 lookups per minute per staff member, and separate limits for customer starts,
  reads and capture-token redemption.

**Retention and closure:**
- Account closure erases biometric data in the same transaction. That covers the enrollment, open
  sessions, consent and the legacy onboarding selfie.
- Capture sessions are purged after 90 days. Tier 2 submission snapshots (encrypted NINs) are purged
  once that attempt is decided and 90 days have passed. The access log is purged after 7 years.
- Erasure deletes history, consents, sessions, corrections and every submission snapshot, and leaves
  a tombstone record. Nothing is written for an erased customer afterwards, whether a confirmation, a
  decline or a review.
- Face references held at Smile ID are listed under "Provider deletions" until staff confirm they were
  deleted there. **No Smile ID deletion API is called.** That needs Smile ID to confirm their process.

## 7. Configuration

| Variable | Purpose | Default |
|---|---|---|
| `IDENTITY_INDEX_KEY` | 64 hex characters. Blind-index key, which duplicate detection needs. | dev fallback; **required in production** |
| `IDENTITY_VAULT_PROFILE_FIELDS` | Comma list, narrows the retained 9PSB profile fields | all returned fields |
| `IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS` | Recovery cooling-off period | 72 |
| `FACIAL_ENROLLMENT_PROVIDER` | `smile_id` to enable; `mock` for tests only (refused in production) | unset = off |
| `FACIAL_ENROLLMENT_APPROVED` | Production sign-off flag. Without it Smile ID stays off in production. | unset |
| `SMILE_ID_PARTNER_ID`, `SMILE_ID_API_KEY`, `SMILE_ID_CALLBACK_URL` (https, allowlisted with Smile ID) | Smile ID credentials and callback | none |
| `SMILE_ID_BASE_URL` | `https://api.smileidentity.com` for live. The sandbox host is refused when `PROVIDER_ENV=live`. | sandbox (dev only) |
| `SMILE_ID_STRICT_MODE` | `false` to disable Enhanced SmartSelfie | on |
| `FACIAL_*`, `IDENTITY_*_RETENTION_DAYS` | Attempt limits and retention | see `identityConfig.ts` |

Operator commands:
- `pnpm --filter @workspace/api-server run identity:backfill [-- --apply]`
- `run identity:smile-sandbox-check`, which refuses to run against production hosts.

## 8. Test evidence (run 2026-11-01 on this branch)

| Scope | Result |
|---|---|
| api-server full suite | **12,105 passed, 0 failed** (52 skipped; the gated suites are listed below) |
| web full suite | **1,456 passed, 0 failed** |
| mobile full suite | **3,788 passed, 0 failed** |
| Workspace typecheck; web customer and admin builds; `verify:bundle` (the API bundle boots); Expo Android Hermes export | all pass |
| Credential scan (`no-committed-credentials`) | pass |
| **Real PostgreSQL 16** (a throwaway local server): ledger concurrency (17), Tier 2 lifecycle (14), Expo push transport (20); identity boot migration run 4× concurrently (9 tables, 1 install marker) plus a `drizzle-kit push` | all pass |

Identity suites (PGlite in-process Postgres with the real DDL, unless stated):
- `kycRoutesToVault.http` (8): the **real** `/api/kyc/tier1`, `/verify-otp` and `/nin` routes through
  `registerRoutes`, with only 9PSB stubbed. Covers:
  - FACIAL SUCCESS, and rejection;
  - a number mismatch refused on both the FACIAL and OTP paths, with no Tier 1 granted and no sweep revival;
  - OTP pending, then a wrong OTP, then SUCCESS;
  - the Tier 2 snapshot, synchronous SUCCESS, and decline then resubmit.
- `psbApprovalToVault.http` (24): the **real** 9PSB webhook pipeline. Covers:
  - pending, approval, and a forged approval that `upgrade_status` contradicts;
  - unauthenticated posts;
  - 5 repeated and 8 concurrent deliveries, webhook plus reconciler, and a lost webhook;
  - decline then resubmit, a NIN taken from the snapshot rather than the account column, and a passport approval;
  - overlapping submissions, a missing snapshot, and synchronous SUCCESS plus a webhook.
- Vault (29), facial (55), HTTP routes (34), recovery and integration (19), Smile ID adapter against
  mocked HTTP (25), migration (3), crypto and headers (11). Total across the 10 identity files: 208.
- Web (11) and mobile (20) identity tests.

### Pre-existing failures that were fixed (each also failed on `main`)

| Failure | Cause | Fix |
|---|---|---|
| 6 AI configuration tests | The tests did not clear the ambient AWS role variables (`AWS_CONTAINER_CREDENTIALS_*`, `AWS_WEB_IDENTITY_TOKEN_FILE`). On any host with a task role (ECS, this sandbox) they saw Bedrock as configured. | Made them hermetic, and added tests that those variables do count as an ambient role |
| mobile `easignore` | `.easignore` was missing the Postman environment/globals rules that `.gitignore` has, so local exports would be uploaded to EAS builds | Added the rules |
| mobile `dashboardWiring` | The assertion was stale after the account-switch race fix (#728) added the auth-epoch argument | The assertion now requires `hydrateQueryCache(me.id, startedEpoch)`, which is stricter |
| Tier 2 lifecycle integration (13/14 timed out) | The harness waited for *every* `webhook_logs` row to be terminal, but the pipeline now writes a pre-auth receipt row that stays `auth_ok` | The harness ignores receipt rows for settling, and asserts the receipt explicitly |
| Push transport integration (1) | The fixture table lacked the broadcast columns, so the in-app insert failed silently (`notifyUser` never throws) | Brought the fixture up to the current model |
| `date-of-birth-encryption` (intermittent) | Asserted that the hex ciphertext does not contain the substring "1994", which happens by chance about once in 1,500 writes | Asserts that the plaintext and its hex form are absent |
| `psb-upgrade-webhook-http` burst (intermittent under load) | 200 real HTTP deliveries exceeded vitest's 5s default when the full suite competes for CPU | Explicit 30s timeout. The assertion (no 429s) is unchanged. |

No test was skipped or deleted, and no assertion was weakened. Where a pinned value changed (the
dual-control action list, the `recordUpgradeRequest` call shape), the test was updated to the new
exact value and extended.

### Not done, and why

1. **Real Smile ID sandbox calls with valid credentials, and testing on physical devices.** This
   environment has no Smile ID account or keys, and no phones. With deliberately invalid keys, the
   adapter reached `testapi.smileidentity.com` and received Smile ID's real `401` (the network path and
   error handling are proven, but authentication is not). Liveness against printed photos and screen
   replays, and camera access inside iOS `ASWebAuthenticationSession` and Android Custom Tabs, can only
   be tested on devices with sandbox keys. Use the checklist in §9.
2. **9PSB live and sandbox behaviour.** All 9PSB answers in these tests are stubs. The sandbox has
   never delivered an `account-upgrade` webhook (see `PULSEPAY_PRD.md` §15), so the webhook path is
   proven against 9PSB's documented shape, not a real delivery.

## 9. Before this can be enabled

**Dev/Lab:**
1. Set `IDENTITY_INDEX_KEY`.
2. Deploy. The migration is non-fatal and takes an advisory lock.
3. Run `identity:backfill`, then `-- --apply`.
4. Get **free Smile ID sandbox keys** and set `FACIAL_ENROLLMENT_PROVIDER=smile_id` and the
   `SMILE_ID_*` variables. Run `identity:smile-sandbox-check`.
5. On a real Android phone and a real iPhone:
   - enroll a face → PASSED;
   - force failures with `sandbox_result` → FAILED;
   - try a printed photo, a photo on a screen, and a replayed screen video → expect `block`;
   - drop the network mid-check → the session settles through the reconciler;
   - send an unsigned and a stale webhook → 401;
   - withdraw consent → REVOKED.

   Record each result here, labelled **sandbox**.

**Approvals needed:**
- NDPA DPIA and the biometric consent wording (`app/face-enrollment.tsx`, notice `2026-10-biometric-v1`).
- A Privacy Policy update naming Smile ID.
- The Smile ID DPA, pricing and deletion process.
- 9PSB confirmation that PulsePay may keep the returned profile fields.
- Whether to add registry-photo binding (Smile ID Biometric KYC) before face checks count for recovery.

**Production** (only after the above): `PROVIDER_ENV=live`,
`SMILE_ID_BASE_URL=https://api.smileidentity.com`, live keys and `FACIAL_ENROLLMENT_APPROVED=true`.
