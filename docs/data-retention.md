# Account closure and data retention

Implemented in `artifacts/api-server/src/accountLifecycle.ts`. This document records
what is kept, why, and what still needs a compliance decision.

## What closure used to do

`DELETE /api/auth/account` hard-deleted the customer across a dozen tables,
including `transactions`. Three problems, in order of severity:

1. It destroyed records a licensed payment provider must retain — and because a
   transfer is one row pair shared by two customers, erasing one customer's ledger
   also erased the counterparty's evidence of a payment they might still dispute.
2. It did not work. The statement was
   `DELETE FROM transactions WHERE wallet_id IN (...)`, and `transactions` has no
   `wallet_id` column (it has `from_wallet_id` / `to_wallet_id`). Every call raised
   Postgres error 42703.
3. The deletes were not wrapped in a transaction, so the statements before the
   failing one committed. A customer pressing "close my account" lost their virtual
   cards and card transaction history, saw "Could not delete account", and still had
   an account.

## The lifecycle

```
ACTIVE
  └─ customer requests closure (password required, blockers checked)
DELETION_REQUESTED          cancellation window, default 14 days
  └─ window closes (cron)
RESTRICTED                  access withdrawn, contact data erased, records retained
  └─ retention expires (cron)
ELIGIBLE_FOR_ERASURE        erasure now permitted — still requires a human
```

Closure is **refused** while the account holds a balance or has a bank transfer
still being confirmed. Closing over a balance would strand the customer's own money
behind an account they can no longer sign into.

`DELETION_REQUESTED` is a cancellation window, not a delay for our convenience.
Account closure is a common objective for someone who has taken over a session, so
an irreversible action triggered by whoever holds the cookie is a poor design. The
customer is emailed at the address on file, and the email leads with how to cancel.

`ELIGIBLE_FOR_ERASURE` is where automation stops. Erasing financial records is
irreversible and legally consequential, so it is a deliberate administrative act
rather than something a scheduler does unattended.

## What is retained, and why

| Category | Covers | Basis | Period |
| --- | --- | --- | --- |
| Financial records | `transactions`, `bank_transfers`, `platform_revenue`, `wallets` | Regulatory record-keeping for a payment service provider; evidence for a counterparty who may dispute a payment after this account closes | `RETENTION_FINANCIAL_RECORDS_MONTHS` |
| Identity and KYC evidence | `users.bvn_encrypted`, `users.nin_encrypted`, `date_of_birth`, `identity_status`, `kyc_doc_path` and the S3 object it names | Anti-money-laundering and know-your-customer obligations | `RETENTION_KYC_MONTHS` |
| Support cases | `support_tickets`, `support_ticket_messages`, `support_ticket_events` | Evidence of how a complaint was handled, including after closure | `RETENTION_SUPPORT_MONTHS` |
| Security and admin audit | `security_events`, `admin_audit_trails` | Detecting and investigating unauthorised access, including retrospectively | `RETENTION_SECURITY_AUDIT_MONTHS` |
| Biometric data | `facial_enrollments` (provider reference marked for deletion), open `facial_verification_sessions`, `users.face_template_*`; consent rows kept, withdrawn | **none** after closure — held on consent to secure a live account | Erased at `RESTRICTED` |
| Contact details and profile | email, phone, address, profile photo, saved beneficiaries, device bindings | **none** — needed only to operate a live account | Erased at `RESTRICTED` |

The live policy is served by `GET /api/admin/retention-policy`, read from the running
process. That endpoint is the authoritative answer to "what is our retention
policy", because the periods are configuration and a document can drift.

### Biometric data is erased at restriction

Facial enrollment is held on the customer's consent to secure a live account, so there is no basis to
keep it once the account is closed. `applyRestriction` calls `eraseBiometricsForClosure`
(`identity/identityRetention.ts`), in the same transaction, to do four things:
- revoke the facial enrollment and mark the provider-held reference image for deletion
  (`provider_deletion_status = PENDING`);
- expire open capture sessions;
- stamp the consent withdrawn. The consent row is kept as evidence;
- clear the legacy encrypted onboarding selfie in `users.face_template_*`, which closure previously left in place.

The Identity Vault's verification records (`identity_records`, `identity_verification_events`) carry
only status, last four digits, blind index and provider references, and follow the KYC retention
period. Capture sessions are purged after `IDENTITY_SESSION_RETENTION_DAYS` (90). The staff access log
is append-only and purged after `IDENTITY_ACCESS_LOG_RETENTION_DAYS` (7 years). See
`docs/identity-vault.md`.

### Where KYC document bytes live

`kyc_doc_path` names an object, and until 2026-08-15 that object was a file on the
container filesystem. In a container that filesystem is ephemeral, so the retention
period above was not being honoured for the documents themselves: they were
destroyed on the next deploy while the row that referenced them survived. The
policy said the evidence was retained; the evidence was not.

Documents are now written to S3 under `kyc-docs/<userId>/<uuid>.<ext>`, which is
what makes `RETENTION_KYC_MONTHS` mean anything for them. Two consequences worth
stating plainly:

- **Deleting a KYC document is still not implemented.** `applyRestriction` nulls
  the profile photo and never touches `kyc_doc_path`, which is correct — KYC
  evidence is retained past restriction on purpose. But nothing deletes the object
  when the retention period expires either, so objects now accumulate
  indefinitely rather than being destroyed by accident. Retaining too long is a
  different failure from losing evidence, and it is the one that should be fixed
  next: either an S3 lifecycle rule derived from `RETENTION_KYC_MONTHS`, or a
  `StorageService.deleteDocument()` call in the erasure path. The interface method
  exists for that reason.
- **Documents uploaded before the migration may be unrecoverable.** The backfill
  (`POST /api/admin/kyc/docs/backfill`, or
  `node dist/migrate_kyc_docs_to_s3.mjs --apply`) reports any row whose file is
  already gone under `fileMissing` and deliberately leaves the column alone, so
  that the record of a submission is not erased along with its bytes. Those
  customers have to be asked to re-upload.

## No period is hardcoded — and that is deliberate

How long PulsePay must keep financial and KYC records is a legal determination about
Nigerian financial-records and AML obligations. It is not an engineering preference,
and picking "5 years" because it sounds about right would be inventing a compliance
position in code.

So each retained category takes its period from an environment variable, and **an
unconfigured category is treated as indefinite retention**: the account never
becomes eligible for erasure and a human has to decide.

That default is deliberately the inconvenient one. A default of "24 months" would
quietly begin destroying regulated records on a schedule nobody chose, and the
failure would only surface when a record was needed and gone. Indefinite retention
is recoverable; premature erasure is not.

`GET /api/admin/retention-policy` reports a warning listing every unconfigured
category, so the gap is visible rather than silent.

### Requires a compliance decision before launch

Set these once the retention obligations are confirmed:

```
RETENTION_FINANCIAL_RECORDS_MONTHS=
RETENTION_KYC_MONTHS=
RETENTION_SUPPORT_MONTHS=
RETENTION_SECURITY_AUDIT_MONTHS=
ACCOUNT_DELETION_GRACE_DAYS=14
```

Until they are set, closure works correctly and access is withdrawn correctly — only
final erasure is deferred.

## Why the email address is tombstoned rather than nulled

`applyRestriction` overwrites the email with `deleted-<userId>@account.invalid`
rather than setting it to `NULL`. A null would collide with uniqueness expectations
and makes the row useless for reconciliation. The tombstone keeps the row
identifiable to an administrator investigating a historical transaction, while
carrying no personal data, being impossible to sign in with, and pointing at a
reserved TLD that cannot receive mail.

Credentials — `password_hash`, `transfer_pin_hash`, `bound_device_id` — are
destroyed at restriction, not retained. There is no reason to keep a password for an
account that can never be signed into again.
