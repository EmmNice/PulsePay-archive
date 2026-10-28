# AWS migration — tasks

## Phase 0: Access (owner)
- [ ] 0.1 Confirm which AWS account holds `pulsepay-prod-postgres` (see design.md, open questions).
- [ ] 0.2 Enable AWS Organizations and IAM Identity Center; create `pulsepay-dev` and `pulsepay-prod`.
- [ ] 0.3 Give the deploying engineer temporary, scoped access (see "Access needed" below).
- [ ] 0.4 Raise the GitHub Actions budget above $0.

## Phase 1: Container and infrastructure code
- [ ] 1.1 Add a `Dockerfile` that reproduces the Railway build (api-server, then customer web with `APP_TARGET=customer`).
- [ ] 1.2 Create `infra/` (AWS CDK, TypeScript): network, ALB, ECS service, migration task, RDS, S3, Secrets Manager, alarms.
- [ ] 1.3 Replace static AWS keys with the task role for Bedrock and S3 (keep env-key fallback for Railway until cutover).
- [ ] 1.4 Move the bare `setInterval` jobs onto `scheduleJob`.

## Phase 2: Dev environment
- [ ] 2.1 Deploy dev; DNS `dev.pulsepay.com.ng` in Cloudflare.
- [ ] 2.2 Load dev secrets with sandbox provider keys and a new `PSB_VAS_REFERENCE_ERA`.
- [ ] 2.3 Point the EAS `preview` channel and a dev admin build at dev.
- [ ] 2.4 Run the app in dev for one week: signup, KYC, transfers, bills, cards.

## Phase 3: Pipeline
- [ ] 3.1 OIDC deploy roles per account.
- [ ] 3.2 `deploy.yml`: build once, deploy dev on `develop`, promote the same image to prod on `main` with approval.
- [ ] 3.3 Rollback workflow; test it in dev.
- [ ] 3.4 Create the `develop` branch and branch protection on `main`.

## Phase 4: Production and cutover
- [ ] 4.1 Deploy the production stack scaled to 0; load secrets.
- [ ] 4.2 Send the NAT Elastic IPs to 9PSB; wait for their allowlist confirmation.
- [ ] 4.3 Cutover window: Railway to 0, AWS to 1, Cloudflare DNS to the ALB, smoke test.
- [ ] 4.4 Watch for 7 days; then delete the Railway service and `railway.toml`.

## Access needed

Do not paste AWS root credentials or long-lived access keys into chat. Use one of these:
1. **Best:** an IAM Identity Center user for the engineer with `AdministratorAccess` limited to
   the `pulsepay-dev` and `pulsepay-prod` accounts, MFA on, removed after the migration.
2. **Acceptable:** an IAM role in each account that can be assumed with a short-lived session,
   with credentials shared as an expiring session (`aws sts` / `aws configure export-credentials`),
   never as permanent keys.
