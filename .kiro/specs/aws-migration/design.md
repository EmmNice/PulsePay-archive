# AWS migration — design

## Accounts

```
AWS Organization (management account: billing only, no workloads)
├── pulsepay-dev    dev.pulsepay.com.ng
└── pulsepay-prod   pulsepay.com.ng
```

People sign in through **IAM Identity Center**, using short-lived credentials and MFA. GitHub
Actions deploys through **OIDC roles**, one per account, so no AWS keys are stored in GitHub.

The existing RDS database `pulsepay-prod-postgres` is already in an AWS account. If that
account is suitable, it becomes `pulsepay-prod`. If not, the database moves into
`pulsepay-prod` with a snapshot restore during the cutover window.

## Per-environment stack (identical code, different sizes)

| Piece | Production | Dev |
|---|---|---|
| Network | VPC across 2 availability zones, private subnets for app and DB | same, 1 NAT |
| Outbound IPs | 2 NAT gateways with Elastic IPs (given to 9PSB) | 1 NAT gateway |
| Load balancer | ALB, HTTPS with an ACM certificate, behind Cloudflare | same |
| App | ECS Fargate service, 2 tasks, 1 vCPU / 2 GB, rolling deploy | 1 task, 0.5 vCPU / 1 GB |
| Migrations | One-off ECS task runs `migrate_card_transaction_identity.mjs prepare` before each deploy | same |
| Database | RDS PostgreSQL 16, Multi-AZ, encrypted, PITR 14 days | single-AZ, smallest class |
| Documents | Existing S3 bucket (KYC docs), task role access | new bucket |
| Secrets | Secrets Manager, injected into the task as env vars | separate secrets |
| AI | Bedrock through the task role, replacing `AWS_ACCESS_KEY_ID`/`SECRET` | same |
| Images | ECR in a shared tools account, read by both environments | — |
| Logs and alarms | CloudWatch Logs (90 days), alarms to email and SNS | 14 days |

Health checks use `/api/health`. The ALB deregistration delay is 30s, which is longer than the
app's 25s drain. A container that is still booting fails the check, so ECS does not route
traffic to it until migrations are done.

## Background jobs

Since PR #748, jobs registered with `scheduleJob` use database leases and are safe across
replicas. About fifteen jobs still use bare `setInterval` and run on every task. Before
production runs 2 tasks, they move onto `scheduleJob`. Until then production runs a single
task.

## Release pipeline (GitHub Actions)

```
push develop ─► build image (tag = commit SHA) ─► push to ECR ─► migrate dev ─► deploy dev ─► smoke test
push main    ─► wait for the dev deploy of the SHA ─► approval (GitHub "production" environment) ─► migrate prod ─► deploy prod ─► smoke test
rollback     ─► redeploy the previous SHA (one manual workflow)
```

**Blocker:** GitHub Actions does not run on this repository today, because the account's
Actions budget is $0. That budget has to be raised before this pipeline can work. The fallback
is AWS CodePipeline, but fixing the budget is simpler and keeps one CI system.

## Cutover

1. Build dev end to end and run the app there against provider sandboxes for a week.
2. Build production. Load all secrets. Point it at the production database, scaled to 0 tasks.
3. Send 9PSB the production NAT IPs and wait for their confirmation.
4. Lower the Cloudflare TTL. Enter maintenance mode: scale Railway to 0, then scale AWS to 1 so
   jobs never run twice. Switch Cloudflare DNS to the ALB.
5. Watch for 7 days. Roll back by scaling AWS to 0 and Railway back up, and switching DNS back.
6. Delete the Railway service and remove `railway.toml`.

## Rough monthly cost (us-east-1)

- **Production:** about $150–220. NAT gateways and Multi-AZ RDS are most of it.
- **Dev:** about $60–90.

## Open questions

1. Which AWS account holds `pulsepay-prod-postgres` today, and who has admin on it?
2. Can the GitHub Actions budget be raised (Settings → Billing → Budgets)?
3. Who are the production approvers?
