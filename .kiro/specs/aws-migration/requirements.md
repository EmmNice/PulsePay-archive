# AWS migration — requirements

Move the PulsePay API and customer web app off Railway onto AWS. Run two environments,
**dev** and **production**, so every change runs in dev before it reaches customers.

Decisions taken (October 2026):
- **Compute:** ECS Fargate.
- **Region:** us-east-1, where the production database, the S3 document bucket and the
  Bedrock models already are.
- **Admin console:** stays on Cloudflare (`staff.pulsepay.com.ng`).
- **DNS:** stays on Cloudflare, which already hosts `pulsepay.com.ng`.
- **Releases:** a push to `develop` deploys dev. Production deploys only from `main`, after the
  same commit has passed in dev and a person has approved it.

## R1. Two separate environments

1. Dev and production run in **separate AWS accounts**, under one AWS Organization.
2. Dev never uses production data, keys or provider accounts.
3. Dev talks only to provider sandboxes: 9PSB test, Swerv sandbox, VTpass sandbox and
   Flutterwave test keys.
4. Each environment has its own `PSB_VAS_REFERENCE_ERA`. Two environments sharing one is what
   broke bill payment on 2026-10-28.
5. Each environment has its own database, document bucket, secrets and domain.
   Production: `pulsepay.com.ng`. Dev: `dev.pulsepay.com.ng`.

## R2. Release flow

1. A merge to `develop` builds one container image and deploys it to dev automatically.
2. Production runs **the same image** that passed in dev. It is never rebuilt.
3. A production deploy needs all of these:
   - the commit is on `main`;
   - the dev deploy of that image succeeded;
   - a named approver clicked approve.
4. Each deploy runs database migrations first and stops if they fail.
5. A bad production deploy can be rolled back to the previous image in under 5 minutes.
6. Mobile updates follow the same path: the `preview` channel points at dev, the `production`
   channel at production.

## R3. Production safety

1. No downtime during deploys: the old version drains in-flight requests before stopping
   (`src/shutdown.ts`).
2. Outbound calls leave from **fixed public IP addresses**, so 9PSB can allowlist them.
3. No long-lived AWS access keys in the app. The app gets access to Bedrock and S3 through its
   IAM role.
4. Secrets live in AWS Secrets Manager. They are never stored in the repository, a container
   image or logs.
5. The database is encrypted, backed up daily with 14-day point-in-time recovery, and not
   reachable from the internet.
6. Logs are kept for 90 days in production. Alarms page the owner when:
   - health checks fail;
   - 5xx errors spike;
   - the database CPU or connection count is high;
   - a deploy fails.

## R4. Cutover from Railway

1. Railway keeps running until AWS has served production traffic cleanly for 7 days.
2. Background jobs never run on Railway and AWS at the same time, so customers do not get
   double alerts or double sweeps.
3. The cutover can be reversed by switching DNS back to Railway.
4. 9PSB has allowlisted the new outbound IPs **before** the cutover.

## R5. Infrastructure as code

1. All AWS resources are defined in the repository (`infra/`, AWS CDK in TypeScript), so dev
   and production are built from the same code.
2. Nobody changes production by clicking in the console, except in an emergency. Any emergency
   change is written back into the code afterwards.
