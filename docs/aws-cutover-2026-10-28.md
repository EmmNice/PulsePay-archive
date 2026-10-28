# Railway → AWS cutover, 2026-10-28

PulsePay production moved from Railway to AWS (account `359469026543`, us-east-1) at about
09:31–09:36 UTC. Pre-launch; sandbox provider credentials unchanged.

## What runs where now

| | Host |
|---|---|
| `pulsepay.com.ng`, `www` | Cloudflare DNS (DNS-only) → CloudFront `dbqi8etdbcyhv.cloudfront.net` → internal ALB → ECS `pulsepay-prod-api` |
| `staff.pulsepay.com.ng` | Cloudflare DNS (DNS-only) → CloudFront `dxf7q3okht8bc.cloudfront.net` → S3 admin bucket |
| Database | RDS `pulsepay-prod-db` (Postgres 18.3, Multi-AZ, isolated subnets) |
| KYC documents | existing bucket `pulsepay-prod-documents-359469026543-use1` |
| Outbound IPs | `100.59.165.186`, `32.199.15.154` (prod), `3.83.227.50` (dev) |
| Email | Resend (unchanged) until SES production access is granted |

## How it was done

1. Railway's active deployment was removed (`railway down`). The site answered 404 from 09:31.
2. `pulsepay-prod-legacy-db-copy` ran `pg_dump | pg_restore` from `pulsepay-prod-postgres` over
   verified TLS and compared exact per-table row counts: **143 tables, 4,901 rows, identical**.
3. `pulsepay-prod-api` scaled to 1 and booted clean (ledger trial balance 0).
4. Cloudflare records changed (old values in each record's comment):
   - `pulsepay.com.ng`: A `69.46.46.57` → CNAME `dbqi8etdbcyhv.cloudfront.net`
   - `www`: CNAME `1r4l0a3w.up.railway.app` → `dbqi8etdbcyhv.cloudfront.net`
   - `staff`: CNAME `pulsepayng.pages.dev` → `dxf7q3okht8bc.cloudfront.net`
5. The temporary rules letting the prod NAT IPs reach the old database were removed afterwards.

## Rollback (until Railway is retired)

Data written on AWS after 09:36 exists only on AWS. A rollback must copy it back first, or it is lost.

1. Set the three Cloudflare records back to the values above.
2. `railway redeploy --service PulsePay` (the removed deployment was `68c82a4c`, commit `c06617f`).
3. Scale `pulsepay-prod-api` to 0 so background jobs do not run on both.

## Retire Railway (after 7 clean days)

- Delete the Railway service and remove `railway.toml`.
- Delete RDS `pulsepay-prod-postgres` after a final snapshot, the secret `pulsepay/prod/legacy-db`,
  and `legacyDatabaseCopy` from `infra/lib/config.ts`.
- Remove the Railway-era IAM users (`pulsepay-railway-runtime`) and their access keys.

## 2026-10-28 11:50 UTC: Cloudflare proxy turned off

About 3-5% of requests through the Cloudflare proxy completed the TLS handshake with Cloudflare and
then received no response; the same requests sent straight to CloudFront succeeded 100% (60/60 and
80/80). The mobile app shows these as "We could not reach PulsePay". The three records were set to
DNS-only with a 300s TTL. TLS is now terminated by CloudFront with the ACM certificate. Certificate
pinning in the mobile app is off in every build profile, so the certificate change does not affect
installed apps. If pinning is ever enabled, pin the Amazon chain, not Cloudflare's.
