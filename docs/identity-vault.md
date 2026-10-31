# Identity Vault and facial enrollment

PulsePay (ENICE Technology Limited). Branch `feat/identity-infrastructure`. Written 2026-10-31.

This covers what was found in the existing KYC integrations, which biometric provider was chosen and
why, how the vault and facial enrollment work, what was tested and how, and what must happen before
any of it runs in production. **Nothing has been purchased or activated with any provider.** The
feature is off unless `FACIAL_ENROLLMENT_PROVIDER` is set.

---

## 1. What the existing integrations actually do

| Question | Finding | Where |
|---|---|---|
| Who verifies BVN? | **9PSB only.** `POST /api/v1/identity/initiate` (type `OTP` or `FACIAL`) then `/identity/verify-otp`. | `psb-waas.ts` `identityInitiate`, `routes.ts` `/api/kyc/tier1`, `/api/kyc/verify-otp` |
| Who verifies NIN? | **9PSB**, as part of the Tier 2 `wallet_upgrade`. | `routes.ts` `/api/kyc/nin` |
| Does Flutterwave verify BVN/NIN? | **No.** Its only "verify" is card-charge verification. | `flutterwave.ts` |
| What does 9PSB return? | `validated`, names, DOB (mixed formats), gender, phone, email, address. **No photo or face template.** | `psb-waas.ts` `mapIdentityData` |
| What is stored today? | `users.bvn_encrypted`, `nin_encrypted` (AES-256-GCM, `KYC_ENCRYPTION_KEY`), flags, tier, `identity_status`. Provider names/address are not persisted; only gender is. | `lib/db/.../auth.ts` |
| Existing face code? | `biometrics/FacialVerificationService` uses 9PSB `FACIAL` (selfie vs BVN photo, 1:N, no liveness) for lockout unlock. Tier 1 stores the onboarding selfie encrypted in `users.face_template_encrypted`. | `biometrics/`, `localAuth.ts` |
| Duplicate-identity check? | None locally; only 9PSB refusing a second wallet. | — |
| NIBSS access? | None. Nothing here assumes it. | — |

Consequences for the design:

- The vault **reuses** these flows. It does not call any BVN/NIN API. It mirrors 9PSB's result after the
  existing route has written it (`syncIdentityRecordSafely` at each success/failure point), and lazily
  before every read, so paths that don't call it (Tier 2 reconciler, upgrade webhook) are still picked up.
- It does **not** store full BVN/NIN. Those already sit encrypted on `users` because 9PSB's upgrade call
  needs them back; copying them would double exposure. The vault keeps the last four digits and a keyed
  blind index (HMAC-SHA256, `IDENTITY_INDEX_KEY`, product-scoped) for duplicate detection.
- The existing 9PSB facial unlock is untouched.

## 2. Provider evaluation: Smile ID vs Dojah

Sources: Smile ID v3 docs ([registration](https://docs.usesmileid.com/api-reference/products/smartselfie-enrollment/enroll-a-users-biometrics),
[token](https://docs.usesmileid.com/api-reference/set-up/access),
[status](https://docs.usesmileid.com/api-reference/core-resources/verification-status/retrieve-a-verification-result),
[webhooks](https://docs.usesmileid.com/developer-resources/essentials/verification-webhooks/receive-webhooks),
[mobile SDKs](https://docs.usesmileid.com/developer-resources/sdks/mobile),
[web SDK](https://docs.usesmileid.com/developer-resources/sdks/web/web-sdk/setup));
Dojah docs ([API intro](https://docs.dojah.io/api-reference/get-started/introduction),
[EasyAuthentication](https://docs.dojah.io/api-reference/easyauthentication),
[pricing page](https://dojah.io/pricing)). Checked 2026-10-31. Content was rephrased for compliance with
licensing restrictions.

| | Smile ID | Dojah |
|---|---|---|
| Enroll + later authenticate | SmartSelfie Registration / Authentication. Provider keeps the enrolled reference image keyed by our `user_id`. | EasyAuthentication widget: register returns a `reference_id`; authenticate compares against it. |
| Liveness / anti-spoofing | Passive and active liveness over 6–8 frames plus selfie; optional stricter active mode. | Liveness check (API or widget), anti-spoofing claimed. |
| Server-side result | `GET /v3/status/{jobId}` with a token minted for that user; 404 for another user's job. | Webhook; widget result. |
| Webhook auth | HMAC-SHA256 over timestamp + partner id (**not the body**). | Signed webhooks. |
| React Native SDK | v12 needs **Expo SDK 56 / RN 0.83**. PulsePay is on Expo 54 / RN 0.81.5, so not usable without an Expo upgrade. | Widget in a WebView/redirect. |
| Web / hosted flow | Web SDK (CDN script, modal iframe) with backend-minted short-lived token. | Hosted widget at identity.dojah.io. |
| Consent | Consent required per job; webhook carries an ISO 27560 consent record. | Configured in the widget flow. |
| Nigeria | BVN/NIN supported (not needed here — 9PSB does that). | BVN/NIN supported (same). |
| Sandbox | `testapi.smileidentity.com`, `sandbox_result` to force outcomes. | `sandbox.dojah.io`, free, mock data. |
| Pricing | **Not published.** Needs a sales quote. | Published "as low as" $0.06 / $0.04 per API call tiers; biometric line items not itemised. Needs a quote. |

**Selected: Smile ID**, on these grounds:

1. A per-job server-side status endpoint scoped to the user. That lets PulsePay decide every result from
   a server-to-server call and reject another user's or an older job, which is the core of the
   "never trust the client" requirement.
2. Enrollment and authentication are first-class products with the reference image held by the
   provider, so PulsePay stores references, not biometrics.
3. Documented passive + active liveness on a frame sequence, and a sandbox that can force failure codes
   for liveness-failure testing.

What would change the decision: Dojah's quote being much lower, or Smile ID's DPA/terms being
unacceptable. The provider sits behind `FaceEnrollmentProvider` (`identity/providers/types.ts`), so a
Dojah adapter is a new file, not a redesign.

**Mobile integration choice:** because the Smile ID RN SDK needs a newer Expo, capture uses the Smile ID
**Web SDK** on a PulsePay page (`/identity/face-capture`) opened with `expo-web-browser`, which is already
in the shipped binary. No native build or new permission is needed, and it ships over the air.

## 3. How it works

### Tables (`lib/db/src/schema/models/identity.ts`, DDL in `migrate_identity_vault.ts`)

- `identity_records`: one per customer. KYC status/tier, BVN/NIN status, last 4, blind index, provider
  and provider reference, facial status, duplicate flag. `product_scope` has a CHECK constraint fixed to `'pulsepay'`.
- `identity_verification_events`: append-only outcomes (BVN, NIN, FACIAL_ENROLLMENT, FACIAL_VERIFICATION,
  DUPLICATE_CHECK) with `environment` = SANDBOX | LIVE | SIMULATED.
- `biometric_consents`: notice version, time, IP; withdrawal stamps `withdrawn_at`. Rows are kept as evidence.
- `facial_enrollments`: provider, random `provider_subject_id` (`pp_…`, never the PulsePay user id),
  status, enrollment job ref, provider-deletion status. A partial unique index allows only one live enrollment per user.
- `facial_verification_sessions`: one capture attempt. Capture token stored as SHA-256. A unique index on
  `(provider, provider_job_ref)` means a job can decide only one session.
- `identity_access_logs`: staff/customer access with reason and fields. A trigger makes it append-only.
- `identity_correction_requests`: rectification requests.

No column holds an image, template or full identity number. A test asserts this.

### Enrollment flow

1. App/web: `POST /api/identity/facial/enrollment/initiate {consent:true}`. The server checks:
   - 9PSB-verified identity. `SIMULATED` is refused.
   - Not suspended or closing.
   - Not flagged as a duplicate.
   - Attempt budget not exceeded.
   It then records consent, creates the enrollment and session, and returns `captureUrl` with
   the single-use token **in the URL fragment**.
2. Capture page: `POST /api/identity/facial/capture/config {captureToken}`. The token is redeemed atomically,
   and the server mints a Smile ID token bound to the subject and product. The page runs the Smile ID Web SDK.
3. SDK submits the job to Smile ID directly. The page returns `session` + `job` ids (mobile: deep link
   `pulsepay://face-enrollment?...`).
4. `POST /api/identity/facial/sessions/:id/complete {jobId}`. **The job id is a pointer, not a result.**
   The server calls `GET /v3/status/{job}` with a token for this session's subject and checks:
   - the subject matches;
   - the job is not older than the session (replay defence);
   - the job has not been used by another session.
   It then decides: `clear` → PASSED, `block` → FAILED, `attention` → REVIEW, `error` → ERROR.
5. The Smile ID webhook (`/api/webhooks/smile-id`) is authenticated (signature plus a 5-minute freshness
   window) and is only used to find the session. It triggers the same status query.
6. The `facial-session-reconcile` job (every 2 min) settles sessions with no callback and expires
   abandoned ones. A provider timeout leaves a session open and is never guessed.

Verification (`/api/identity/facial/verification/initiate`, purposes `ACCOUNT_RECOVERY` | `STEP_UP`)
works the same way, against the enrolled subject. It is **not yet wired into account recovery**. That is
the follow-up the requirement calls "future account recovery".

### Endpoints

Customer (session or bearer, `isAuthenticated`):
- `GET /api/identity/status`
- `POST /api/identity/facial/enrollment/initiate`
- `POST /api/identity/facial/verification/initiate`
- `POST /api/identity/facial/sessions/:id/complete`
- `GET /api/identity/facial/sessions/:id`
- `GET /api/identity/facial/consent`
- `POST /api/identity/facial/consent/withdraw`
- `POST /api/identity/corrections`
- `GET /api/identity/corrections`

Capture page (capture token only): `POST /api/identity/facial/capture/config`.

Provider: `POST /api/webhooks/smile-id`.

Staff (`isAdminMiddleware` plus a permission). The Admin → Fraud & Security → **Identity** tab is shown to compliance and super admin roles.

| Route | Permission |
|---|---|
| `POST /api/admin/identity/records/search` (exact ID, exact email, or full BVN/NIN via blind index) | `identity.read` |
| `GET /api/admin/identity/records/:userId?reason=…` (reason required and logged) | `identity.read` |
| `GET /api/admin/identity/failures` | `identity.read` |
| `GET /api/admin/identity/audit` | `identity.audit.read` |
| `POST /api/admin/identity/records/:userId/facial/revoke` | `identity.manage` |
| `GET /api/admin/identity/corrections` | `identity.read` |
| `POST /api/admin/identity/corrections/:id/resolve` (REVERIFY or REJECTED; staff cannot edit verified data) | `identity.manage` |

Who holds these permissions:
- **compliance** holds all three.
- **auditor** holds the two `.read` permissions.
- **super_admin** holds all three.
- **support, finance, risk, operations and technical** hold none.

### Security controls

| Requirement | Control |
|---|---|
| Encryption at rest | No new sensitive values stored. Existing AES-256-GCM for BVN/NIN. Blind index uses a separate key. |
| Encryption in transit | Smile ID base URL must be https. `PROVIDER_ENV=live` refuses the sandbox host. `testapi` was added to the sandbox markers. |
| Not exposed via APIs/logs/admin | Customer and staff views are masked (`•••••••1234`). Search and access logs store the term *type*, not the value. `identityNumber`/`captureToken` were added to the admin-audit redaction keys. The vault error log prints the SQLSTATE only. |
| Least privilege / RBAC | New `identity.*` permissions. Route guard test extended to `identityAdminRoutes.ts`. |
| Enumeration | Exact-match search only. 404 for others' sessions. UUID/format checks. Per-staff limit of 30/min. |
| Rate limiting / attempts | Per-user start limiter (10/15 min). Read limiter (60/min). Capture-token limiter per IP (10/15 min). 6 sessions/day. 3 consecutive failures lock for 60 min. Per-session poll budget. |
| Server-side decisions | Client verdicts ignored. Status API only. Subject, age and single-use checks. |
| Spoof / replay | Provider liveness. Job-predates-session rejection. Unique job per session. Webhook freshness window. Single-use capture token. |
| Credentials | Env only (`SMILE_ID_API_KEY` never leaves the server; the page gets a short-lived token). |
| Audit | `identity_access_logs` (append-only trigger, reason required for record opens). The admin audit middleware also records `/identity/*` reads. Security events on duplicates, rejections and replays. |
| Retention / deletion | Closure erases biometrics (enrollment revoked, provider deletion marked PENDING, consent withdrawn, legacy `users.face_template_*` cleared). Sessions purged after 90 days. Access log after 7 years. Policy listed at `/api/admin/retention-policy`. |
| Correction | Customer request → staff REVERIFY/REJECTED with a note. |
| Product isolation | `product_scope` CHECK. Product-scoped blind index. Random provider subject id. Consent purpose is PulsePay facial enrollment only. |
| CSP | Camera and Smile ID origins allowed **only** on `/identity/face-capture`. Every other page keeps `camera=()`. |

## 4. Configuration

| Variable | Purpose | Default |
|---|---|---|
| `FACIAL_ENROLLMENT_PROVIDER` | `smile_id` to enable; `mock` for tests (refused in production, needs `ALLOW_TEST_MODE`) | unset = off (503) |
| `SMILE_ID_PARTNER_ID`, `SMILE_ID_API_KEY` | Smile ID credentials | — |
| `SMILE_ID_CALLBACK_URL` | `https://<api>/api/webhooks/smile-id`; must be on Smile ID's callback allowlist | — |
| `SMILE_ID_BASE_URL` | `https://api.smileidentity.com` for live | sandbox `https://testapi.smileidentity.com` (dev only) |
| `SMILE_ID_LOGO_URL`, `SMILE_ID_POLICY_URL` | Consent screen branding | pulsepay.com.ng |
| `IDENTITY_INDEX_KEY` | 64 hex chars. Blind index key. Without it in production, duplicate detection is off (logged), onboarding unaffected | dev fallback |
| `FACIAL_SESSIONS_PER_DAY`, `FACIAL_MAX_CONSECUTIVE_FAILURES`, `FACIAL_LOCK_MINUTES`, `FACIAL_SESSION_TTL_MINUTES`, `FACIAL_MAX_STATUS_POLLS`, `SMILE_ID_WEBHOOK_SKEW_SECONDS` | Attempt controls | 6, 3, 60, 15, 60, 300 |
| `IDENTITY_SESSION_RETENTION_DAYS`, `IDENTITY_ACCESS_LOG_RETENTION_DAYS` | Retention | 90, 2555 |

`APP_URL` must be the customer web origin (the capture URL is built from it).

## 5. Testing — what was proven, and how

All of the following were run on this branch (2026-10-31):

| Suite | Kind | Result |
|---|---|---|
| `identity/__tests__/identityVault.db.test.ts` | Real SQL (PGlite) | 19 passed |
| `identity/__tests__/facialEnrollment.db.test.ts` | Real SQL + **SIMULATED** provider | 53 passed |
| `identity/__tests__/identityRoutes.http.test.ts` | HTTP over a socket, real permission table and limiters, **SIMULATED** provider | 31 passed |
| `identity/__tests__/smileIdProvider.test.ts` | Smile ID adapter against **mocked HTTP** | 25 passed |
| `identity/__tests__/identityMigration.db.test.ts` | Boot migration via the pool path (advisory lock, idempotent, constraints) | 3 passed |
| `identity/__tests__/identityCrypto.test.ts`, `faceCaptureHeaders.test.ts` | Unit | 11 passed |
| web `lib/__tests__/faceCapture.test.ts`, mobile `lib/__tests__/identityLogic.test.ts` | Unit + source checks | 10 + 16 passed |
| api-server full suite | Regression | 12,028 passed. Failures: 6 AI-config tests that fail identically on `main` in this sandbox, and `psb-upgrade-webhook-http` "burst" timing out once under full-suite load (passes 35/35 alone) |
| web full suite | Regression | 1,455 passed |
| mobile full suite | Regression | 3,782 passed; 2 fail identically on `main` (`dashboardWiring`, `easignore`) |
| typecheck, web customer + admin builds, `verify:bundle`, Expo Android Hermes export | Build | passed |

An independent code review of this branch found no critical or high issues. Its six medium findings
were fixed, with tests:
- job bound to the capture-token redemption;
- the check fails closed when the provider omits `created_at`;
- the webhook binds only to redeemed sessions;
- superseding a session also covers SUBMITTED ones;
- the provider-deletion marker is set for in-flight captures;
- the decision is written in one transaction;
- the Drizzle schema declares the partial and unique indexes and CHECKs.

Most of its low findings were fixed too: exact email match, a duplicate-flag review path, closed accounts
excluded from duplicate detection, the Smile sandbox check scoped to Smile, a clean 503 on
misconfiguration, a migration advisory lock, and the token returned to the customer after a provider outage.

Covered scenarios include:
- successful and failed liveness (provider `block`), and manual review (`attention`);
- photo/video replay, simulated as an old job, another subject's job or a reused job;
- duplicate identity across accounts, duplicate and concurrent enrollment;
- unauthorized and cross-customer access, and admin permission denials;
- masking and no-full-BVN-anywhere checks, and the append-only audit log;
- provider timeout and recovery, abandoned sessions and the poll budget;
- consent withdrawal, closure erasure, the retention purge and the correction workflow.

**Not done — must be done before production:**

1. **No real Smile ID call has been made.** There are no sandbox credentials in this environment. The adapter
   is checked against Smile ID's documented contract only. Run the sandbox checklist in §6.
2. **No real face has been checked.** "Photograph and replay attack testing" here proves PulsePay's
   handling of provider verdicts and job replay. It does not prove Smile ID's liveness model; that is
   the provider's claim until tested on devices in sandbox with printed photos and screen replays.
3. **Camera inside the system browser** (iOS `ASWebAuthenticationSession`, Android Custom Tabs) is not
   verified on a device.
4. The exact shape of the Web SDK `onResult` payload is not verified. The page reads `job_id` from the
   documented places, and the webhook can bind the job even if the page misses it.
5. Postgres `DATABASE_URL` integration (vs PGlite) and the boot migration on the real Dev database.

## 6. Rollout (Lab/Dev first)

1. Dev: set `IDENTITY_INDEX_KEY`, deploy. Migration is non-fatal and creates tables. Confirm vault rows
   appear for new Tier 1 verifications. Backfill is lazy (on first read); nothing else changes.
2. Dev: get Smile ID **sandbox** keys (free). Set `FACIAL_ENROLLMENT_PROVIDER=smile_id`, keys,
   `SMILE_ID_CALLBACK_URL` (allowlisted with Smile ID). Then on a real Android and iPhone:
   - enroll successfully → PASSED, `facial_enrollments.status = ENROLLED`;
   - force failure with `sandbox_result` codes → FAILED;
   - printed photo, phone-screen photo and screen video replay → expect `block`;
   - kill the network mid-poll → session settles via reconcile;
   - send an unsigned / stale webhook → 401;
   - withdraw consent → REVOKED.
   Record results in this file, labelled **sandbox**.
3. Legal/compliance sign-off (below), then the Smile ID commercial agreement and live keys.
4. Production: `PROVIDER_ENV=live`, `SMILE_ID_BASE_URL=https://api.smileidentity.com`, live keys. Enable
   for staff accounts first, then everyone.

## 7. Decisions and confirmations needed

- **Legal basis and DPIA under NDPA 2023.** Biometric data is sensitive personal data. Confirm the consent
  wording (mobile `app/face-enrollment.tsx`, notice version `2026-10-biometric-v1`) and update the Privacy
  Policy (web `pages/Privacy.tsx`) to name Smile ID as a processor. A DPIA is expected before launch.
- **Smile ID DPA / cross-border transfer** terms, and their data retention and deletion process. No
  deletion API is called yet: revoked enrollments are marked `provider_deletion_status = PENDING` and
  need deleting at Smile ID (manually or through an API once confirmed).
- **9PSB agreement:** confirm PulsePay may keep `users.bvn_encrypted`/`nin_encrypted` (existing behaviour)
  and the vault's last-4 + blind index.
- **Legacy selfie:** Tier 1 still stores the onboarding selfie encrypted in `users.face_template_encrypted`
  for the existing 9PSB unlock. It is now erased at closure. Whether to keep storing it at all is a
  product/legal decision outside this change.
- Pricing quote from Smile ID (and optionally Dojah) before activation.
