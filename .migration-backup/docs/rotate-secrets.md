# PulsePay — Secret & API Key Rotation Runbook

Zero-downtime procedure for rotating all backend secrets without taking the application offline.

---

## 1. SESSION_SECRET

The session secret signs all user session cookies. Rotating it **immediately invalidates all active sessions** — every logged-in user will be signed out. Schedule this during low-traffic hours.

```bash
# 1. Generate a new 64-character hex secret
openssl rand -hex 32

# 2. Set the new secret in Replit Secrets as SESSION_SECRET
# (keep the old value until step 3 is confirmed)

# 3. Redeploy / restart the server — all sessions are invalidated
# Users must log in again

# 4. Delete the old value from any backups or notes
```

**Rotation frequency:** Every 90 days or immediately after a suspected compromise.

---

## 2. DATABASE_URL / PRIMARY_DATABASE_URL

Database credentials (Neon PostgreSQL).

```bash
# 1. Log in to console.neon.tech
# 2. Navigate to your project → Settings → Connection strings
# 3. Rotate the password / generate a new connection string
# 4. Update PRIMARY_DATABASE_URL in Replit Secrets (do NOT delete the old one yet)
# 5. Redeploy — the app picks up the new credential on next restart
# 6. Verify the app starts and DB queries succeed
# 7. Revoke the old password in Neon console
```

**Important:** Neon supports multiple connection strings — keep the old one active until the new deployment is healthy.

---

## 3. MONNIFY_SECRET_KEY

Used for HMAC-SHA512 webhook verification and API authentication.

```bash
# 1. Log in to the Monnify Merchant Dashboard
# 2. Navigate to Settings → API Keys & Webhooks
# 3. Generate a new API key pair (Monnify issues new key + secret together)
# 4. Update MONNIFY_SECRET_KEY in Replit Secrets
#    Also update MONNIFY_API_KEY if it changed
# 5. Redeploy — new webhooks will be signed with the new key
# 6. Confirm a test webhook succeeds before revoking old key in Monnify
```

**Note:** Monnify uses HMAC-SHA512 with the secret key to sign webhook payloads. The new key takes effect for all webhooks sent after rotation.

---

## 4. ALLAWEE_API_KEY

Used for virtual card provisioning and management.

```bash
# 1. Log in to the Allawee Developer Dashboard
# 2. Navigate to API Keys → Rotate Key
# 3. Copy the new key
# 4. Update ALLAWEE_API_KEY in Replit Secrets
# 5. Redeploy
# 6. Verify card creation works (Admin → Card Settings → test issuance)
# 7. Revoke the old key in Allawee dashboard
```

---

## 5. RESEND_API_KEY

Used for transactional email delivery.

```bash
# 1. Log in to resend.com
# 2. Navigate to API Keys → Create API Key (give it the same domain permissions)
# 3. Update RESEND_API_KEY in Replit Secrets
# 4. Redeploy
# 5. Trigger a test email (password reset flow) to confirm delivery
# 6. Delete the old API key in Resend dashboard
```

---

## 6. GEMINI_API_KEY

Used for the AI support assistant (PulseAssist).

```bash
# 1. Go to aistudio.google.com → API Keys
# 2. Create a new API key in the same project
# 3. Update GEMINI_API_KEY in Replit Secrets
# 4. Redeploy
# 5. Test AI chat on /support
# 6. Delete the old API key in Google AI Studio
```

---

## 7. KYC_ENCRYPTION_KEY

Used for AES-256-GCM encryption of BVN and NIN values at rest. **Critical: rotating this requires re-encrypting all stored PII.**

```bash
# 1. Generate a new 64-char hex key
openssl rand -hex 32

# 2. Write a migration script BEFORE deploying:
#    a. Decrypt all bvn_encrypted / nin_encrypted values with the OLD key
#    b. Re-encrypt them with the NEW key
#    c. Store the re-encrypted values
# 
# Example (Node.js pseudocode):
#   const oldKey = Buffer.from(OLD_KYC_KEY, 'hex');
#   const newKey = Buffer.from(NEW_KYC_KEY, 'hex');
#   for each user with bvnEncrypted:
#     const plaintext = decryptPii(user.bvnEncrypted, oldKey);
#     user.bvnEncrypted = encryptPii(plaintext, newKey);
#     await db.update...

# 3. Run the migration on the production DB
# 4. Update KYC_ENCRYPTION_KEY in Replit Secrets
# 5. Redeploy
# 6. Verify KYC lookups still work
```

⚠️ **Never rotate this key without the re-encryption migration. Data loss will occur.**

---

## Zero-Downtime Checklist

Before rotating any secret in production:

- [ ] Announce maintenance window (optional for most rotations)
- [ ] Take a database checkpoint / backup
- [ ] Stage the new secret in Replit Secrets alongside the old one (where Replit allows both)
- [ ] Deploy the new version and verify health
- [ ] Run `GET /api/admin/security/verify` as super-admin — all checks should pass
- [ ] Revoke / delete the old secret from the external provider
- [ ] Log the rotation in your security audit log

---

## Verification After Any Rotation

```bash
# Hit the verification endpoint (as super-admin)
curl -b <session-cookie> https://your-app.replit.app/api/admin/security/verify

# Check startup logs for environment validation pass
# All 7 checks should return "passed: true"
```
