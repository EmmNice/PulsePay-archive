# PulsePay on AWS

CDK app for the AWS hosting of PulsePay. Account `359469026543`, region `us-east-1`.

| Stack | Contents |
|---|---|
| `PulsePayShared` | ECR repo `pulsepay-api`, build-source bucket, CodeBuild project `pulsepay-image-build` |
| `PulsePay-dev` | VPC `10.60.0.0/16`, Postgres 18, documents bucket, ECS service, internal ALB, CloudFront (API + admin) |
| `PulsePay-prod` | Same as dev with production sizing (`lib/config.ts`). Not deployed yet. |

```
viewer ─TLS─► CloudFront ─VPC origin─► internal ALB ─► Fargate (api) ─► RDS (isolated subnets)
                                                              └─► NAT (fixed EIP) ─► 9PSB, Swerv, …
viewer ─TLS─► CloudFront ─OAC─► S3 (admin console)
```

Nothing here is shared with the other workloads in the account: each environment has its own
VPC, security groups, IAM roles, secrets and buckets, and every resource is tagged
`project=pulsepay`.

## Secrets

`pulsepay/<env>/app` (Secrets Manager) holds every credential the API reads; the key list is
`APP_SECRET_KEYS` in `lib/config.ts`. Write it with:

```sh
railway variables --service PulsePay --json | node infra/scripts/write-app-secret.mjs dev
```

The script copies provider credentials and generates the values that must differ per environment
(database URL, session key, PII key, 9PSB reference namespace, staff bootstrap password). It keeps
existing generated values on re-runs, so it never rotates a key that already encrypted data.

AWS access for Bedrock and S3 comes from the task role, not from keys.

## Deploying

```sh
infra/scripts/deploy.sh dev           # builds HEAD (if not already in ECR) and deploys it to dev
infra/scripts/deploy.sh prod <tag>    # promotes an image that already ran in dev
```

The script runs the pre-deploy migration as a one-off task with the new image, then updates the
stack. ECS starts the new task, waits for `/api/health`, and drains the old one (25s app drain,
30s ALB deregistration, 40s stop timeout). The deployment circuit breaker rolls back on its own if
the new task never becomes healthy.

Admin console: `aws codebuild start-build --project-name pulsepay-<env>-admin-build` after a
source upload (the deploy script uploads it).

## Domains

Until DNS validation is possible the environments answer on their CloudFront domains (stack
outputs `ApiUrl`, `AdminUrl`). To move to `dev.pulsepay.com.ng` etc., add the names to
`apiDomains` / `adminDomains` in `lib/config.ts` with an ACM certificate, and add the CNAMEs in
Cloudflare.
