import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from "aws-cdk-lib";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";

/**
 * Resources both environments use: the image registry and the build project.
 *
 * One image per commit, built once, deployed to dev and then promoted unchanged to prod.
 */
export const REPOSITORY_NAME = "pulsepay-api";
export const SOURCE_BUCKET_PREFIX = "pulsepay-build-source";
export const EMAIL_CONFIGURATION_SET = "pulsepay";
export const EMAIL_EVENTS_TOPIC = "pulsepay-email-events";

export class SharedStack extends Stack {
  readonly repository: ecr.Repository;
  readonly sourceBucket: s3.Bucket;
  readonly build: codebuild.Project;
  readonly emailEvents: sns.Topic;
  readonly emailConfigurationSet: ses.ConfigurationSet;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    Tags.of(this).add("project", "pulsepay");
    Tags.of(this).add("environment", "shared");

    this.repository = new ecr.Repository(this, "ApiRepository", {
      repositoryName: REPOSITORY_NAME,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ description: "Keep the last 50 images", maxImageCount: 50 }],
    });

    this.sourceBucket = new s3.Bucket(this, "BuildSource", {
      bucketName: `${SOURCE_BUCKET_PREFIX}-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.build = new codebuild.Project(this, "ImageBuild", {
      projectName: "pulsepay-image-build",
      description: "Builds the PulsePay API image from a source zip and pushes it to ECR.",
      source: codebuild.Source.s3({ bucket: this.sourceBucket, path: "source.zip" }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.LARGE,
        privileged: true,
      },
      timeout: Duration.minutes(45),
      environmentVariables: {
        REPOSITORY_URI: { value: this.repository.repositoryUri },
        IMAGE_TAG: { value: "unset" },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: "0.2",
        phases: {
          pre_build: {
            commands: [
              'test "$IMAGE_TAG" != "unset"',
              "aws ecr get-login-password --region $AWS_DEFAULT_REGION | docker login --username AWS --password-stdin ${REPOSITORY_URI%%/*}",
            ],
          },
          build: {
            commands: ["docker build -t $REPOSITORY_URI:$IMAGE_TAG ."],
          },
          post_build: {
            commands: ["docker push $REPOSITORY_URI:$IMAGE_TAG"],
          },
        },
      }),
    });
    this.repository.grantPullPush(this.build);

    // ── Email (SES) ───────────────────────────────────────────────────────────
    // pulsepay.com.ng is signed with Easy DKIM (aligned for the domain's DMARC p=reject) and
    // bounces go to a MAIL FROM subdomain, so the Zoho mailboxes on the apex are untouched.
    this.emailEvents = new sns.Topic(this, "EmailEvents", {
      topicName: EMAIL_EVENTS_TOPIC,
      enforceSSL: true,
    });
    this.emailConfigurationSet = new ses.ConfigurationSet(this, "EmailConfigurationSet", {
      configurationSetName: EMAIL_CONFIGURATION_SET,
      reputationMetrics: true,
      sendingEnabled: true,
      suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
    });
    this.emailConfigurationSet.addEventDestination("Events", {
      destination: ses.EventDestination.snsTopic(this.emailEvents),
      events: [
        ses.EmailSendingEvent.DELIVERY,
        ses.EmailSendingEvent.BOUNCE,
        ses.EmailSendingEvent.COMPLAINT,
        ses.EmailSendingEvent.REJECT,
        ses.EmailSendingEvent.DELIVERY_DELAY,
      ],
    });
    const identity = new ses.EmailIdentity(this, "EmailIdentity", {
      identity: ses.Identity.domain("pulsepay.com.ng"),
      configurationSet: this.emailConfigurationSet,
      mailFromDomain: "bounce.pulsepay.com.ng",
      dkimSigning: true,
    });
    identity.dkimRecords.forEach((record, i) => {
      new CfnOutput(this, `DkimName${i + 1}`, { value: record.name });
      new CfnOutput(this, `DkimValue${i + 1}`, { value: record.value });
    });
    new CfnOutput(this, "EmailEventsTopicArn", { value: this.emailEvents.topicArn });
  }
}
