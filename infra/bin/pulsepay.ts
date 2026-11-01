#!/usr/bin/env node
import { App } from "aws-cdk-lib";

import { ACCOUNT, ENVIRONMENTS, EnvName, REGION } from "../lib/config";
import { EnvironmentStack } from "../lib/environment-stack";
import {
  EMAIL_CONFIGURATION_SET,
  EMAIL_EVENTS_TOPIC,
  REPOSITORY_NAME,
  SOURCE_BUCKET_PREFIX,
  SharedStack,
} from "../lib/shared-stack";

const app = new App();
const env = { account: ACCOUNT, region: REGION };

new SharedStack(app, "PulsePayShared", { env });

for (const name of Object.keys(ENVIRONMENTS) as EnvName[]) {
  const imageTag = app.node.tryGetContext(`${name}ImageTag`) as string | undefined;
  // An environment is only synthesised once it has an image to run.
  if (!imageTag) continue;
  // `-c <env>DesiredCount=0` brings an environment up with no tasks, e.g. before its secrets exist.
  const desiredCount = app.node.tryGetContext(`${name}DesiredCount`) as string | undefined;
  const config = ENVIRONMENTS[name];
  new EnvironmentStack(app, `PulsePay-${name}`, {
    env,
    config: desiredCount === undefined ? config : { ...config, api: { ...config.api, desiredCount: Number(desiredCount) } },
    repositoryName: REPOSITORY_NAME,
    sourceBucketName: `${SOURCE_BUCKET_PREFIX}-${ACCOUNT}`,
    imageTag,
    emailConfigurationSet: EMAIL_CONFIGURATION_SET,
    emailEventsTopicArn: `arn:aws:sns:${REGION}:${ACCOUNT}:${EMAIL_EVENTS_TOPIC}`,
    terminationProtection: name === "prod",
  });
}
