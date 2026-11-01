import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";

import { APP_SECRET_KEYS, EnvConfig } from "./config";


const CLAUDE_ROLE_ARN = "arn:aws:iam::040949441432:role/PulsePayBedrockInvoke";

export interface EnvironmentStackProps extends StackProps {
  config: EnvConfig;
  /**
   * Shared resources are referenced by name, not by CloudFormation export, so the shared stack
   * and each environment deploy independently.
   */
  repositoryName: string;
  sourceBucketName: string;
  /** Image tag to run. Deploys pass the commit SHA. */
  imageTag: string;
  emailConfigurationSet: string;
  emailEventsTopicArn: string;
}

/**
 * One PulsePay environment: network, database, documents, API service and admin console.
 *
 * Traffic path: viewer → CloudFront (TLS) → VPC origin → internal ALB → Fargate.
 * The ALB has no public address; only CloudFront can reach it.
 */
export class EnvironmentStack extends Stack {
  constructor(scope: Construct, id: string, props: EnvironmentStackProps) {
    super(scope, id, props);
    const { config: cfg } = props;
    const repository = ecr.Repository.fromRepositoryName(this, "ApiRepository", props.repositoryName);
    const sourceBucket = s3.Bucket.fromBucketName(this, "BuildSource", props.sourceBucketName);
    const prefix = `pulsepay-${cfg.name}`;
    const isProd = cfg.name === "prod";
    Tags.of(this).add("project", "pulsepay");
    Tags.of(this).add("environment", cfg.name);

    // ── Network ───────────────────────────────────────────────────────────────
    const vpc = new ec2.Vpc(this, "Vpc", {
      vpcName: prefix,
      ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
      maxAzs: 2,
      natGateways: cfg.natGateways,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "app", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    vpc.addFlowLog("FlowLogs", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(
        new logs.LogGroup(this, "FlowLogGroup", {
          logGroupName: `/pulsepay/${cfg.name}/vpc-flow`,
          retention: cfg.logRetention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      ),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });
    vpc.addGatewayEndpoint("S3Endpoint", { service: ec2.GatewayVpcEndpointAwsService.S3 });

    // ── Database ──────────────────────────────────────────────────────────────
    const dbSecurityGroup = new ec2.SecurityGroup(this, "DbSecurityGroup", {
      vpc,
      securityGroupName: `${prefix}-db`,
      description: "PulsePay Postgres: API tasks only",
      allowAllOutbound: false,
    });

    const parameterGroup = new rds.ParameterGroup(this, "DbParameters", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_18_3 }),
      parameters: {
        "rds.force_ssl": "1",
        idle_in_transaction_session_timeout: "60000",
        log_min_duration_statement: "2000",
      },
    });

    const database = new rds.DatabaseInstance(this, "Database", {
      instanceIdentifier: cfg.db.instanceIdentifier,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_18_3 }),
      instanceType: cfg.db.instanceType,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSecurityGroup],
      multiAz: cfg.db.multiAz,
      allocatedStorage: cfg.db.allocatedStorageGb,
      maxAllocatedStorage: cfg.db.maxAllocatedStorageGb,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      databaseName: "pulsepay",
      credentials: rds.Credentials.fromGeneratedSecret("pulsepay", {
        secretName: `pulsepay/${cfg.name}/db-master`,
      }),
      parameterGroup,
      backupRetention: cfg.db.backupRetention,
      deletionProtection: cfg.db.deletionProtection,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.SNAPSHOT,
      enablePerformanceInsights: true,
      cloudwatchLogsExports: ["postgresql"],
      cloudwatchLogsRetention: cfg.logRetention,
      autoMinorVersionUpgrade: true,
      publiclyAccessible: false,
    });

    // ── Documents (KYC) ───────────────────────────────────────────────────────
    // Prod keeps the bucket that already holds customers' KYC documents; dev gets its own.
    const documents: s3.IBucket = cfg.existingDocumentsBucket
      ? s3.Bucket.fromBucketName(this, "Documents", cfg.existingDocumentsBucket)
      : new s3.Bucket(this, "Documents", {
          bucketName: `${prefix}-documents-${this.account}`,
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          versioned: true,
          objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
          removalPolicy: RemovalPolicy.RETAIN,
        });

    // ── API service ───────────────────────────────────────────────────────────
    const appSecret = secretsmanager.Secret.fromSecretNameV2(this, "AppSecret", `pulsepay/${cfg.name}/app`);

    const cluster = new ecs.Cluster(this, "Cluster", {
      clusterName: prefix,
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // ── Edge: internal ALB behind CloudFront ─────────────────────────────────
    const albSecurityGroup = new ec2.SecurityGroup(this, "AlbSecurityGroup", {
      vpc,
      securityGroupName: `${prefix}-alb`,
      description: "Internal ALB, reachable only from the CloudFront VPC origin",
    });
    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      loadBalancerName: `${prefix}-api`,
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroup: albSecurityGroup,
      idleTimeout: Duration.seconds(120),
    });

    // DNS-validated in Cloudflare (no Route 53 zone). The stack waits on the validation CNAMEs,
    // which infra/scripts/cloudflare-dns.mjs writes from the pending certificate.
    const apiCertificate = cfg.apiDomains.length
      ? new acm.Certificate(this, "ApiCertificate", {
          domainName: cfg.apiDomains[0],
          subjectAlternativeNames: cfg.apiDomains.slice(1),
          validation: acm.CertificateValidation.fromDns(),
        })
      : undefined;
    const adminCertificate = cfg.adminDomains.length
      ? new acm.Certificate(this, "AdminCertificate", {
          domainName: cfg.adminDomains[0],
          subjectAlternativeNames: cfg.adminDomains.slice(1),
          validation: acm.CertificateValidation.fromDns(),
        })
      : undefined;

    /*
     * Headers that name or fingerprint the software behind each site. They are stripped at the edge
     * for every public hostname (pulsepay.com.ng, www, staff), including on error pages.
     *
     * - Server: the origin's own value (`awselb/2.0` from the load balancer, `AmazonS3` from the
     *   admin bucket). CloudFront then substitutes `Server: CloudFront`, which carries no version
     *   and cannot be removed by a policy.
     * - X-Powered-By: Express already disables it (app.ts), this also covers anything else.
     * - X-Amz-Server-Side-Encryption / X-Amz-Request-Id / X-Amz-Id-2 / X-Amz-Version-Id: S3 response
     *   headers on the admin site that identify the origin as S3.
     *
     * Via, X-Cache and X-Amz-Cf-* are added by CloudFront itself and AWS does not allow removing them.
     */
    const fingerprintHeaders = [
      "Server",
      "X-Powered-By",
      "X-Amz-Server-Side-Encryption",
      "X-Amz-Request-Id",
      "X-Amz-Id-2",
      "X-Amz-Version-Id",
    ];

    // The app sets its own security headers (app.ts), so this policy only removes headers.
    const apiHeaders = new cloudfront.ResponseHeadersPolicy(this, "ApiHeaders", {
      responseHeadersPolicyName: `${prefix}-api-headers`,
      comment: "Strip server identification headers",
      removeHeaders: fingerprintHeaders,
    });

    // ── Edge firewall (AWS WAF) ───────────────────────────────────────────────
    // One web ACL for both distributions (CloudFront scope, so it lives in us-east-1 with this stack).
    // The app keeps its own per-account limiters; these are per-IP ceilings in front of it, set high
    // because Nigerian mobile carriers put many customers behind one address (CGNAT).
    const webAcl = buildEdgeFirewall(this, prefix);

    const apiDistribution = new cloudfront.Distribution(this, "ApiDistribution", {
      comment: `${prefix} customer app and API`,
      webAclId: webAcl.attrArn,
      ...(apiCertificate
        ? {
            certificate: apiCertificate,
            domainNames: cfg.apiDomains,
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
      defaultBehavior: {
        origin: origins.VpcOrigin.withApplicationLoadBalancer(alb, {
          httpPort: 80,
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          vpcOriginName: `${prefix}-api`,
          readTimeout: Duration.seconds(60),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_AND_CLOUDFRONT_2022,
        responseHeadersPolicy: apiHeaders,
        compress: false,
      },
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });
    const cloudFrontOrigins = ec2.PrefixList.fromLookup(this, "CloudFrontOrigins", {
      prefixListName: "com.amazonaws.global.cloudfront.origin-facing",
    });
    albSecurityGroup.addIngressRule(
      ec2.Peer.prefixList(cloudFrontOrigins.prefixListId),
      ec2.Port.tcp(80),
      "CloudFront VPC origin",
    );

    // ── Admin console (static) ────────────────────────────────────────────────
    const adminBucket = new s3.Bucket(this, "AdminSite", {
      bucketName: `${prefix}-admin-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const adminHeaders = new cloudfront.ResponseHeadersPolicy(this, "AdminHeaders", {
      responseHeadersPolicyName: `${prefix}-admin-headers`,
      removeHeaders: fingerprintHeaders,
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          override: true,
          contentSecurityPolicy: [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' https://fonts.gstatic.com",
            "img-src 'self' data: https:",
            `connect-src 'self' https://${apiDistribution.distributionDomainName}${cfg.apiDomains.map((d) => ` https://${d}`).join("")}`,
            "frame-ancestors 'none'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "upgrade-insecure-requests",
          ].join("; "),
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(730),
          includeSubdomains: true,
          preload: true,
          override: true,
        },
      },
      customHeadersBehavior: {
        customHeaders: [
          {
            header: "Permissions-Policy",
            value: "geolocation=(), microphone=(), camera=(), payment=()",
            override: true,
          },
        ],
      },
    });

    const adminDistribution = new cloudfront.Distribution(this, "AdminDistribution", {
      comment: `${prefix} admin console`,
      webAclId: webAcl.attrArn,
      ...(adminCertificate
        ? {
            certificate: adminCertificate,
            domainNames: cfg.adminDomains,
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(adminBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: adminHeaders,
      },
      // SPA routing: unknown paths serve index.html.
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 200,
        responsePagePath: "/index.html",
        ttl: Duration.seconds(0),
      })),
    });

    const apiUrl = `https://${cfg.apiDomains[0] ?? apiDistribution.distributionDomainName}`;
    const adminOrigins = [
      ...cfg.adminDomains.map((d) => `https://${d}`),
      `https://${adminDistribution.distributionDomainName}`,
    ];

    const taskRole = new iam.Role(this, "ApiTaskRole", {
      roleName: `${prefix}-api-task`,
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    });
    documents.grantReadWrite(taskRole);
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:Converse", "bedrock:ConverseStream"],
        resources: [
          "arn:aws:bedrock:*::foundation-model/amazon.nova-*",
          `arn:aws:bedrock:*:${this.account}:inference-profile/us.amazon.nova-*`,
        ],
      }),
    );

    // Claude runs in the cloudspur-management account (040949441432), which can use Anthropic
    // models. The role there trusts only this task role and requires the external ID below.
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: [CLAUDE_ROLE_ARN],
      }),
    );

    // Fin's spoken voice. SynthesizeSpeech has no resource-level permissions, so "*" is the scope.
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["polly:SynthesizeSpeech"],
        resources: ["*"],
      }),
    );

    taskRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [
          `arn:aws:ses:${this.region}:${this.account}:identity/pulsepay.com.ng`,
          `arn:aws:ses:${this.region}:${this.account}:configuration-set/${props.emailConfigurationSet}`,
        ],
      }),
    );

    const logGroup = new logs.LogGroup(this, "ApiLogs", {
      logGroupName: `/pulsepay/${cfg.name}/api`,
      retention: cfg.logRetention,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, "ApiTask", {
      family: `${prefix}-api`,
      cpu: cfg.api.cpu,
      memoryLimitMiB: cfg.api.memoryMiB,
      taskRole,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    const environment: Record<string, string> = {
      NODE_ENV: "production",
      DEPLOY_ENV: cfg.name,
      ...(cfg.bytidSandboxInProd ? { BYTID_ALLOW_SANDBOX_IN_PROD: "true" } : {}),
      PORT: "8080",
      AWS_REGION: this.region,
      AI_BEDROCK_REGION: this.region,
      AI_PROVIDER: "bedrock",
      // Anthropic models are refused for this account's billing country, so model calls assume a
      // role in the cloudspur-management account where Claude is enabled. If that call fails the
      // adapter answers with Amazon Nova in this account. src/ai/identityGuard.ts keeps either
      // model from introducing itself to customers.
      AI_BEDROCK_ROLE_ARN: CLAUDE_ROLE_ARN,
      AI_BEDROCK_ROLE_EXTERNAL_ID: "pulsepay-support-ai",
      BEDROCK_FIN_AI_MODEL: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      BEDROCK_GENERAL_AI_MODEL: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      AI_BEDROCK_FALLBACK_MODEL: "us.amazon.nova-lite-v1:0",
      DOCUMENT_STORAGE: "s3",
      S3_BUCKET: documents.bucketName,
      S3_REGION: this.region,
      PROVIDER_BILLS: "psb,flutterwave",
      SWERV_AMOUNT_UNIT: "major",
      TRUST_CLOUDFRONT_VIEWER_ADDRESS: "true",
      SHUTDOWN_GRACE_MS: "25000",
      GIT_COMMIT_SHA: props.imageTag,
      // Used only when EMAIL_PROVIDER=ses (still resend until SES production access is granted).
      SES_REGION: this.region,
      SES_CONFIGURATION_SET: props.emailConfigurationSet,
      SES_SNS_TOPIC_ARN: props.emailEventsTopicArn,
      APP_URL: apiUrl,
      CORS_ORIGINS: [...adminOrigins, ...cfg.extraCorsOrigins].join(","),
      ADMIN_WEBAUTHN_RP_ID: cfg.adminDomains[0] ?? adminDistribution.distributionDomainName,
      ADMIN_WEBAUTHN_ORIGIN: adminOrigins[0],
    };

    const secrets = Object.fromEntries(
      APP_SECRET_KEYS.map((key) => [key, ecs.Secret.fromSecretsManager(appSecret, key)]),
    );

    taskDefinition.addContainer("api", {
      containerName: "api",
      image: ecs.ContainerImage.fromEcrRepository(repository, props.imageTag),
      environment,
      secrets,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: "api" }),
      portMappings: [{ containerPort: 8080 }],
      // Longer than the app's 25s drain so ECS does not SIGKILL a draining task.
      stopTimeout: Duration.seconds(40),
    });

    const apiSecurityGroup = new ec2.SecurityGroup(this, "ApiSecurityGroup", {
      vpc,
      securityGroupName: `${prefix}-api`,
      description: "PulsePay API tasks",
    });
    dbSecurityGroup.addIngressRule(apiSecurityGroup, ec2.Port.tcp(5432), "API tasks to Postgres");

    const service = new ecs.FargateService(this, "ApiService", {
      serviceName: `${prefix}-api`,
      cluster,
      taskDefinition,
      desiredCount: cfg.api.desiredCount,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [apiSecurityGroup],
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: Duration.seconds(300),
      enableExecuteCommand: !isProd,
    });

    const listener = alb.addListener("Http", { port: 80, open: false });
    const apiTargets = listener.addTargets("Api", {
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: "/api/health",
        healthyHttpCodes: "200",
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    apiSecurityGroup.addIngressRule(albSecurityGroup, ec2.Port.tcp(8080), "ALB to API");

    const adminBuild = new codebuild.Project(this, "AdminBuild", {
      projectName: `${prefix}-admin-build`,
      description: "Builds the admin console (APP_TARGET=admin) and publishes it to S3.",
      source: codebuild.Source.s3({ bucket: sourceBucket, path: "source.zip" }),
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0, computeType: codebuild.ComputeType.LARGE },
      timeout: Duration.minutes(30),
      environmentVariables: {
        API_BASE_URL: { value: apiUrl },
        BUCKET: { value: adminBucket.bucketName },
        DISTRIBUTION_ID: { value: adminDistribution.distributionId },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: "0.2",
        phases: {
          install: {
            "runtime-versions": { nodejs: 22 },
            commands: ["corepack enable", "corepack prepare pnpm@10.34.5 --activate", "pnpm install --frozen-lockfile"],
          },
          build: {
            commands: [
              "APP_TARGET=admin BASE_PATH=/ PORT=3000 VITE_API_BASE_URL=$API_BASE_URL pnpm --filter @workspace/pulsepay-web run build",
            ],
          },
          post_build: {
            commands: [
              "cd artifacts/pulsepay-web/dist/public",
              'aws s3 sync . s3://$BUCKET --delete --exclude index.html --cache-control "public, max-age=31536000, immutable"',
              'aws s3 cp index.html s3://$BUCKET/index.html --cache-control "no-cache, no-store, must-revalidate"',
              'aws cloudfront create-invalidation --distribution-id $DISTRIBUTION_ID --paths "/index.html" "/theme-init.js"',
            ],
          },
        },
      }),
    });
    sourceBucket.grantRead(adminBuild);
    adminBucket.grantReadWrite(adminBuild);
    adminBuild.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/${adminDistribution.distributionId}`],
      }),
    );

    // Migration task: same image, one-off command, run by the deploy script before the service rolls.
    const migrationTask = new ecs.FargateTaskDefinition(this, "MigrationTask", {
      family: `${prefix}-migrate`,
      cpu: 512,
      memoryLimitMiB: 1024,
      taskRole,
    });
    migrationTask.addContainer("migrate", {
      containerName: "migrate",
      image: ecs.ContainerImage.fromEcrRepository(repository, props.imageTag),
      command: ["node", "--enable-source-maps", "artifacts/api-server/dist/migrate_card_transaction_identity.mjs", "prepare"],
      environment,
      secrets,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: "migrate" }),
    });

    // GuardDuty Runtime Monitoring is on in this account and injects its agent as a sidecar into
    // every Fargate task. The sidecar is pulled with the task's execution role, so that role needs
    // pull access to the agent repository or the task fails with CannotPullContainerError (403).
    const guardDutyAgentPull = guardDutyAgentPullStatement(this.region);
    taskDefinition.addToExecutionRolePolicy(guardDutyAgentPull);
    migrationTask.addToExecutionRolePolicy(guardDutyAgentPull);

    // ── Alarms ────────────────────────────────────────────────────────────────
    // One topic per environment; each alarm notifies on breach and on recovery.
    const alerts = new sns.Topic(this, "Alerts", { topicName: `${prefix}-alarms`, enforceSSL: true });
    for (const email of cfg.alertEmails) alerts.addSubscription(new subs.EmailSubscription(email));
    const notify = new cwActions.SnsAction(alerts);
    const alarm = (id: string, metric: cloudwatch.Metric | cloudwatch.MathExpression, threshold: number, description: string, periods = 2) => {
      const a = metric.createAlarm(this, id, {
        alarmName: `${prefix}-${id}`,
        alarmDescription: description,
        threshold,
        evaluationPeriods: periods,
        datapointsToAlarm: periods,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(notify);
      a.addOkAction(notify);
      return a;
    };
    const fiveMin = Duration.minutes(5);
    alarm("api-5xx", alb.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: fiveMin, statistic: "Sum" }), 10,
      "The API returned 10+ server errors in each of two 5-minute windows.");
    alarm("api-unhealthy", apiTargets.metrics.unhealthyHostCount({ period: Duration.minutes(1), statistic: "Maximum" }), 1,
      "An API task is failing its /api/health check.", 3);
    alarm("api-no-healthy", new cloudwatch.MathExpression({
      expression: "IF(h < 1, 1, 0)",
      usingMetrics: { h: apiTargets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: "Minimum" }) },
      period: Duration.minutes(1),
    }), 1, "No healthy API task is serving traffic: the site is down.", 2);
    alarm("api-latency", alb.metrics.targetResponseTime({ period: fiveMin, statistic: "p95" }), 3,
      "p95 API response time is 3s or more.", 3);
    alarm("api-cpu", service.metricCpuUtilization({ period: fiveMin }), 85, "API CPU is at 85% or more.", 3);
    alarm("api-memory", service.metricMemoryUtilization({ period: fiveMin }), 85, "API memory is at 85% or more.", 3);
    alarm("db-cpu", database.metricCPUUtilization({ period: fiveMin }), 80, "Database CPU is at 80% or more.", 3);
    alarm("db-storage-low", new cloudwatch.MathExpression({
      expression: "IF(s < 5368709120, 1, 0)",
      usingMetrics: { s: database.metricFreeStorageSpace({ period: fiveMin, statistic: "Minimum" }) },
      period: fiveMin,
    }), 1, "Database free storage is below 5 GB.", 1);
    alarm("db-connections", database.metricDatabaseConnections({ period: fiveMin, statistic: "Maximum" }), cfg.db.connectionAlarm,
      "Database connections are close to the instance limit.", 2);
    alarm("edge-5xx-rate", apiDistribution.metric5xxErrorRate({ period: fiveMin, statistic: "Average" }), 5,
      "5% or more of requests at the edge are failing.", 2);
    new CfnOutput(this, "AlarmTopicArn", { value: alerts.topicArn });

    new CfnOutput(this, "ApiUrl", { value: `https://${apiDistribution.distributionDomainName}` });
    new CfnOutput(this, "AdminUrl", { value: `https://${adminDistribution.distributionDomainName}` });
    new CfnOutput(this, "ApiDistributionDomain", { value: apiDistribution.distributionDomainName });
    new CfnOutput(this, "AdminDistributionDomain", { value: adminDistribution.distributionDomainName });
    new CfnOutput(this, "DatabaseEndpoint", { value: database.dbInstanceEndpointAddress });
    new CfnOutput(this, "DatabaseSecretArn", { value: database.secret!.secretArn });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "ServiceName", { value: service.serviceName });
    new CfnOutput(this, "MigrationTaskFamily", { value: migrationTask.family });
    new CfnOutput(this, "AppSubnets", {
      value: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds.join(","),
    });
    new CfnOutput(this, "ApiSecurityGroupId", { value: apiSecurityGroup.securityGroupId });
    new CfnOutput(this, "AdminBuildProject", { value: adminBuild.projectName });
    new CfnOutput(this, "NatPublicIps", {
      value: vpc.publicSubnets
        .map((s) => (s.node.tryFindChild("EIP") as ec2.CfnEIP | undefined)?.attrPublicIp)
        .filter(Boolean)
        .join(","),
    });
  }
}

function guardDutyAgentPullStatement(region: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    actions: ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"],
    resources: [`arn:aws:ecr:${region}:593207742271:repository/aws-guardduty-agent-fargate`],
  });
}


/** Paths where a guess is worth something: sign-in, codes, PINs, recovery. POST only. */
export const CREDENTIAL_PATH_PREFIXES = [
  "/api/auth/login",
  "/api/auth/signup",
  "/api/auth/verify-otp",
  "/api/auth/resend-otp",
  "/api/auth/reactivate",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/auth/verify-password",
  "/api/auth/verify-phone",
  "/api/auth/biometric/login",
  "/api/auth/facial-verification",
  "/api/pin/",
  "/api/user/pin/set",
  "/api/security/recovery/",
  "/api/staff/auth/",
  "/api/admin/otp/",
] as const;

/** Requests per client IP per 5 minutes. */
export const EDGE_LIMITS = { credential: 100, general: 3000 } as const;

const startsWith = (path: string): wafv2.CfnWebACL.StatementProperty => ({
  byteMatchStatement: {
    fieldToMatch: { uriPath: {} },
    positionalConstraint: "STARTS_WITH",
    searchString: path,
    textTransformations: [{ priority: 0, type: "LOWERCASE" }],
  },
});

const metric = (name: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
  cloudWatchMetricsEnabled: true,
  metricName: name,
  sampledRequestsEnabled: true,
});

const managed = (name: string, priority: number, count: boolean, excludeCount: string[] = []): wafv2.CfnWebACL.RuleProperty => ({
  name,
  priority,
  overrideAction: count ? { count: {} } : { none: {} },
  statement: {
    managedRuleGroupStatement: {
      vendorName: "AWS",
      name,
      ...(excludeCount.length ? { ruleActionOverrides: excludeCount.map((r) => ({ name: r, actionToUse: { count: {} } })) } : {}),
    },
  },
  visibilityConfig: metric(name),
});

export function buildEdgeFirewall(scope: Construct, prefix: string): wafv2.CfnWebACL {
  const tooMany = { customResponse: { responseCode: 429, customResponseBodyKey: "tooMany" } };
  return new wafv2.CfnWebACL(scope, "EdgeFirewall", {
    name: `${prefix}-edge`,
    scope: "CLOUDFRONT",
    defaultAction: { allow: {} },
    visibilityConfig: metric(`${prefix}-edge`),
    customResponseBodies: {
      tooMany: {
        contentType: "APPLICATION_JSON",
        content: JSON.stringify({ code: "RATE_LIMITED", message: "Too many requests. Please wait a few minutes and try again." }),
      },
    },
    rules: [
      // Addresses AWS has seen attacking (bots, scanners). Blocks.
      managed("AWSManagedRulesAmazonIpReputationList", 0, false),
      // Known exploit payloads (Log4Shell, path traversal, etc.). Blocks.
      managed("AWSManagedRulesKnownBadInputsRuleSet", 1, false),
      // Generic OWASP-style rules: COUNT only for now. Selfies, documents and inbound-email HTML
      // trip its body-size and XSS rules; promote rule by rule once the counts have been reviewed.
      managed("AWSManagedRulesCommonRuleSet", 2, true),
      {
        name: "credential-rate-limit",
        priority: 10,
        action: { block: tooMany },
        statement: {
          rateBasedStatement: {
            limit: EDGE_LIMITS.credential,
            evaluationWindowSec: 300,
            aggregateKeyType: "IP",
            scopeDownStatement: {
              andStatement: {
                statements: [
                  { byteMatchStatement: { fieldToMatch: { method: {} }, positionalConstraint: "EXACTLY", searchString: "POST", textTransformations: [{ priority: 0, type: "NONE" }] } },
                  { orStatement: { statements: CREDENTIAL_PATH_PREFIXES.map(startsWith) } },
                ],
              },
            },
          },
        },
        visibilityConfig: metric(`${prefix}-credential-rate`),
      },
      {
        // Provider webhooks (9PSB, Swerv, Flutterwave, email) are exempt: a settlement burst must
        // never be dropped at the edge. They are authenticated by the app.
        name: "general-rate-limit",
        priority: 11,
        action: { block: tooMany },
        statement: {
          rateBasedStatement: {
            limit: EDGE_LIMITS.general,
            evaluationWindowSec: 300,
            aggregateKeyType: "IP",
            scopeDownStatement: { notStatement: { statement: startsWith("/api/webhooks/") } },
          },
        },
        visibilityConfig: metric(`${prefix}-general-rate`),
      },
    ],
  });
}
