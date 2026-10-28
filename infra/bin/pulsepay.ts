#!/usr/bin/env node
import { App } from "aws-cdk-lib";

import { ACCOUNT, ENVIRONMENTS, EnvName, REGION } from "../lib/config";
import { EnvironmentStack } from "../lib/environment-stack";
import { SharedStack } from "../lib/shared-stack";

const app = new App();
const env = { account: ACCOUNT, region: REGION };

const shared = new SharedStack(app, "PulsePayShared", { env });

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
    repository: shared.repository,
    sourceBucket: shared.sourceBucket,
    imageTag,
    terminationProtection: name === "prod",
  });
}
