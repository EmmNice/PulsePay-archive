import { Duration, RemovalPolicy, Stack, StackProps, Tags } from "aws-cdk-lib";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

/**
 * Resources both environments use: the image registry and the build project.
 *
 * One image per commit, built once, deployed to dev and then promoted unchanged to prod.
 */
export class SharedStack extends Stack {
  readonly repository: ecr.Repository;
  readonly sourceBucket: s3.Bucket;
  readonly build: codebuild.Project;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    Tags.of(this).add("project", "pulsepay");
    Tags.of(this).add("environment", "shared");

    this.repository = new ecr.Repository(this, "ApiRepository", {
      repositoryName: "pulsepay-api",
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.AES_256,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ description: "Keep the last 50 images", maxImageCount: 50 }],
    });

    this.sourceBucket = new s3.Bucket(this, "BuildSource", {
      bucketName: `pulsepay-build-source-${this.account}`,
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
  }
}
