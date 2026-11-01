#!/usr/bin/env bash
# Deploy one commit to one environment.
#
#   infra/scripts/deploy.sh dev            # build HEAD, deploy to dev
#   infra/scripts/deploy.sh prod <tag>     # promote an image that already ran in dev
#
# Order: image → migrations (new image, one-off task) → stack update, which rolls the service.
# Prod never builds: it only accepts a tag that exists in ECR, i.e. one dev already ran.
set -euo pipefail

ENV_NAME="${1:?usage: deploy.sh <dev|prod> [image-tag]}"
TAG="${2:-}"
REGION="${AWS_REGION:-us-east-1}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STACK="PulsePay-${ENV_NAME}"
REPO="pulsepay-api"

aws() { command aws --region "$REGION" "$@"; }
out() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }

if [[ -z "$TAG" ]]; then
  [[ "$ENV_NAME" == "dev" ]] || { echo "prod deploys need an image tag that already ran in dev" >&2; exit 2; }
  git -C "$ROOT" update-index -q --refresh || true
  git -C "$ROOT" diff --quiet HEAD || { echo "working tree has uncommitted changes" >&2; exit 2; }
  TAG="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
  if ! aws ecr describe-images --repository-name "$REPO" --image-ids imageTag="$TAG" >/dev/null 2>&1; then
    BUCKET="pulsepay-build-source-$(aws sts get-caller-identity --query Account --output text)"
    git -C "$ROOT" archive --format=zip -o /tmp/pulsepay-source.zip HEAD
    aws s3 cp /tmp/pulsepay-source.zip "s3://$BUCKET/source.zip" --only-show-errors
    BUILD_ID="$(aws codebuild start-build --project-name pulsepay-image-build \
      --environment-variables-override "name=IMAGE_TAG,value=$TAG" --query build.id --output text)"
    echo "building $TAG ($BUILD_ID)"
    while :; do
      STATUS="$(aws codebuild batch-get-builds --ids "$BUILD_ID" --query 'builds[0].buildStatus' --output text)"
      [[ "$STATUS" == IN_PROGRESS ]] || break
      sleep 20
    done
    [[ "$STATUS" == SUCCEEDED ]] || { echo "image build $STATUS" >&2; exit 1; }
  fi
else
  aws ecr describe-images --repository-name "$REPO" --image-ids imageTag="$TAG" >/dev/null \
    || { echo "image $TAG not in ECR" >&2; exit 1; }
fi

echo "deploying $TAG to $ENV_NAME"
IMAGE="$(aws ecr describe-repositories --repository-names "$REPO" --query 'repositories[0].repositoryUri' --output text):$TAG"

# 1. Migrations with the new image, before any new task serves traffic. The migration task
#    definition is copied with only the image swapped, so the running service is untouched.
FAMILY="$(out MigrationTaskFamily)"
aws ecs describe-task-definition --task-definition "$FAMILY" --query taskDefinition --output json \
  | IMAGE="$IMAGE" node -e '
      let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
        const td = JSON.parse(s);
        td.containerDefinitions[0].image = process.env.IMAGE;
        for (const k of ["taskDefinitionArn","revision","status","requiresAttributes","compatibilities","registeredAt","registeredBy"]) delete td[k];
        process.stdout.write(JSON.stringify(td));
      });' > /tmp/pulsepay-migrate-td.json
MIGRATE_TD="$(aws ecs register-task-definition --cli-input-json file:///tmp/pulsepay-migrate-td.json \
  --query taskDefinition.taskDefinitionArn --output text)"

TASK_ARN="$(aws ecs run-task --cluster "pulsepay-$ENV_NAME" --launch-type FARGATE \
  --task-definition "$MIGRATE_TD" \
  --network-configuration "awsvpcConfiguration={subnets=[$(out AppSubnets)],securityGroups=[$(out ApiSecurityGroupId)],assignPublicIp=DISABLED}" \
  --query 'tasks[0].taskArn' --output text)"
echo "migration task $TASK_ARN"
# GuardDuty injects a sidecar into every task, so the exit code is read from the named container.
aws ecs wait tasks-stopped --cluster "pulsepay-$ENV_NAME" --tasks "$TASK_ARN"
EXIT_CODE="$(aws ecs describe-tasks --cluster "pulsepay-$ENV_NAME" --tasks "$TASK_ARN" \
  --query "tasks[0].containers[?name=='migrate'].exitCode | [0]" --output text)"
[[ "$EXIT_CODE" == 0 ]] || { echo "migration exited $EXIT_CODE; service not rolled" >&2; exit 1; }

# 2. Roll the service. ECS starts new tasks, waits for /api/health, then drains the old ones;
#    the deployment circuit breaker rolls back on its own if the new tasks never get healthy.
( cd "$ROOT/infra" && npx cdk deploy "$STACK" --require-approval never -c "${ENV_NAME}ImageTag=$TAG" --exclusively )
aws ecs wait services-stable --cluster "pulsepay-$ENV_NAME" --services "pulsepay-$ENV_NAME-api"

URL="$(out ApiUrl)"
curl -fsS "$URL/api/health" && echo && echo "$ENV_NAME is on $TAG: $URL"
