# Deployments

Everything runs on AWS (account `359469026543`, us-east-1). DNS is on Cloudflare. The
infrastructure is defined in `infra/` (AWS CDK); see `infra/README.md` for the stacks.

| Hostname | Serves | Build |
|---|---|---|
| `pulsepay.com.ng`, `www` | Customer web app and API | `Dockerfile` (`APP_TARGET=customer`) → ECS `pulsepay-prod-api` |
| `staff.pulsepay.com.ng` | Admin console (static) | CodeBuild `pulsepay-prod-admin-build` (`APP_TARGET=admin`) → S3 + CloudFront |
| dev CloudFront domains (stack outputs `ApiUrl`, `AdminUrl`) | The same, for dev | same, `PulsePay-dev` |
| Mobile apps | Expo / EAS | `artifacts/pulsepay-mobile` (see its `docs/building.md`) |

Traffic path: CloudFront → internal ALB → Fargate. The Cloudflare records for `pulsepay.com.ng`,
`www` and `staff` are DNS-only (grey cloud). Proxying CloudFront through Cloudflare dropped about
1 request in 20 between the two edges, which the mobile app reported as "cannot reach PulsePay".
Do not turn the proxy back on for these names. The ALB has no public
address. Outbound calls leave from fixed NAT IPs: prod `100.59.165.186`, `32.199.15.154`; dev
`3.83.227.50`. Give these to any provider that allowlists callers (9PSB, Flutterwave).

## Releasing

```sh
infra/scripts/deploy.sh dev            # build HEAD once and deploy it to dev
infra/scripts/deploy.sh prod <tag>     # promote the same image after it ran in dev
```

The script runs the pre-deploy migration as a one-off task with the new image, then updates the
stack. ECS starts the new task, waits for `/api/health`, then drains the old one; the deployment
circuit breaker rolls back automatically if the new task never becomes healthy.

The admin console is rebuilt with `aws codebuild start-build --project-name pulsepay-<env>-admin-build`
after the deploy script has uploaded the source.

## Configuration

- Non-secret settings are in `infra/lib/environment-stack.ts` (task environment).
- Secrets are in Secrets Manager under `pulsepay/<env>/app`; the key list is `APP_SECRET_KEYS` in
  `infra/lib/config.ts`. `infra/scripts/write-app-secret.mjs` writes them.
- Bedrock and S3 access come from the task role; there are no AWS keys in the app.

## Logs and access

- API logs: CloudWatch `/pulsepay/<env>/api` (migration and one-off tasks use the same group).
- One-off commands (`db:doctor`, `go-live:dry-run`): run the `pulsepay-<env>-migrate` task
  definition with a command override in the app subnets.
